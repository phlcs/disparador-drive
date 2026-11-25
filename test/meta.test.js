'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const meta = require('../src/meta');

let server, base;
const calls = [];

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, base);
    calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization });
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization === 'Bearer expirado') return send(401, { error: { code: 190, message: 'Error validating access token' } });
    if (req.headers.authorization === 'Bearer sem-permissao') return send(403, { error: { code: 200, message: 'Permissions error' } });
    if (url.pathname === '/111') return send(200, { display_phone_number: '+55 21 99999-0000', verified_name: 'Loja A', quality_rating: 'GREEN', id: '111' });
    if (url.pathname === '/222/message_templates') {
      const after = url.searchParams.get('after');
      if (url.searchParams.get('limit') === '1') return send(200, { data: [{ name: 'x' }] });
      if (!after) return send(200, { data: [{ name: 'a' }, { name: 'b' }], paging: { next: `${base}/222/message_templates?limit=100&after=P2` } });
      if (after === 'P2') return send(200, { data: [{ name: 'c' }], paging: { next: `${base}/222/message_templates?limit=100&after=P3` } });
      return send(200, { data: [{ name: 'd' }], paging: { cursors: {} } });
    }
    send(404, { error: { code: 803, message: 'Objeto não existe' } });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.META_GRAPH_URL = base;
});
after(() => server.close());

const useToken = t => { if (t === undefined) delete process.env.WHATSAPP_TOKEN; else process.env.WHATSAPP_TOKEN = t; };

test('testConnection ok devolve número, nome e qualidade (token da env, com trim)', async () => {
  useToken('  tok-ok \n');
  const r = await meta.testConnection({ phoneId: '111', wabaId: '222' });
  assert.deepEqual(r, { ok: true, displayPhone: '+55 21 99999-0000', verifiedName: 'Loja A', quality: 'GREEN' });
  const last = calls.slice(-2);
  assert.equal(last[0].query.fields, 'display_phone_number,verified_name,quality_rating');
  assert.equal(last[1].path, '/222/message_templates'); assert.equal(last[1].query.limit, '1');
  assert.ok(last.every(c => c.auth === 'Bearer tok-ok'));
});

test('testConnection com erro 190 e erro de permissão', async () => {
  useToken('expirado');
  assert.deepEqual(await meta.testConnection({ phoneId: '111', wabaId: '222' }), { ok: false, error: 'Token inválido ou expirado.' });
  useToken('sem-permissao');
  const perm = await meta.testConnection({ phoneId: '111', wabaId: '222' });
  assert.equal(perm.ok, false); assert.match(perm.error, /sem permissão/);
  useToken('tok-ok');
  const other = await meta.testConnection({ phoneId: '999', wabaId: '222' });
  assert.deepEqual(other, { ok: false, error: 'Objeto não existe' });
});

test('listTemplates pede só aprovados e segue a paginação', async () => {
  calls.length = 0;
  useToken('tok-ok');
  const list = await meta.listTemplates({ wabaId: '222' });
  assert.deepEqual(list.map(t => t.name), ['a', 'b', 'c', 'd']);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].query.status, 'APPROVED');
  assert.equal(calls[0].query.fields, 'name,language,status,category,components,parameter_format');
  assert.equal(calls[0].query.limit, '100');
  assert.ok(calls.every(c => c.auth === 'Bearer tok-ok'));
  useToken('expirado');
  await assert.rejects(meta.listTemplates({ wabaId: '222' }), { message: 'Token inválido ou expirado.' });
});

test('sem WHATSAPP_TOKEN: erro claro e nenhuma chamada à Graph', async () => {
  for (const t of [undefined, '   ']) {
    useToken(t); calls.length = 0;
    assert.deepEqual(await meta.testConnection({ phoneId: '111', wabaId: '222' }), { ok: false, error: 'Token da Meta não configurado no servidor.' });
    await assert.rejects(meta.listTemplates({ wabaId: '222' }), { message: 'Token da Meta não configurado no servidor.', noToken: true });
    await assert.rejects(meta.uploadMedia({ phoneId: '111', buffer: Buffer.from('x'), mimeType: 'image/png' }), { noToken: true });
    const r = await meta.sendTemplate({ phoneId: '111', to: '1', template: { name: 's', language: 'en', header: { type: 'none' }, body: { variables: [] }, buttons: [] } });
    assert.equal(r.ok, false); assert.equal(r.error, 'Token da Meta não configurado no servidor.');
    assert.equal(calls.length, 0);
  }
  useToken('tok-ok');
});

const { parseTemplate } = require('../src/templates');
const fixtureA = parseTemplate({ name: 'promo', language: 'pt_BR', parameter_format: 'POSITIONAL', components: [
  { type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Oi {{1}}, até {{2}}' },
  { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver', url: 'https://l.com/{{1}}' }, { type: 'COPY_CODE' }, { type: 'QUICK_REPLY', text: 'Parar' }] },
] });
const fixtureB = parseTemplate({ name: 'boas_vindas', language: 'pt_BR', parameter_format: 'NAMED', components: [
  { type: 'HEADER', format: 'TEXT', text: 'Novidades da {{loja}}' }, { type: 'BODY', text: 'Olá {{nome}}' },
  { type: 'BUTTONS', buttons: [{ type: 'PHONE_NUMBER', text: 'Ligar' }] },
] });

test('buildTemplatePayload: fixture (a) e NAMED (b)', () => {
  const a = meta.buildTemplatePayload({ to: '5521999990000', template: fixtureA, headerMediaId: 'M1', values: { 'body.1': 'Ana', 'body.2': '31/12', 'button.0': 'x1', 'button.1': 'CUPOM' } });
  assert.deepEqual(a, { messaging_product: 'whatsapp', to: '5521999990000', type: 'template', template: { name: 'promo', language: { code: 'pt_BR' }, components: [
    { type: 'header', parameters: [{ type: 'image', image: { id: 'M1' } }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: '31/12' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'x1' }] },
    { type: 'button', sub_type: 'copy_code', index: '1', parameters: [{ type: 'coupon_code', coupon_code: 'CUPOM' }] },
  ] } });
  const b = meta.buildTemplatePayload({ to: '5521999990000', template: fixtureB, values: { 'header.loja': 'Loja X', 'body.nome': 'Bia' } });
  assert.deepEqual(b.template.components, [
    { type: 'header', parameters: [{ type: 'text', text: 'Loja X', parameter_name: 'loja' }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Bia', parameter_name: 'nome' }] },
  ]);
  const plain = meta.buildTemplatePayload({ to: '1', template: parseTemplate({ name: 's', language: 'en', components: [{ type: 'BODY', text: 'oi' }] }) });
  assert.equal(plain.template.components, undefined);
});
