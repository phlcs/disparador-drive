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

test('testConnection ok devolve número, nome e qualidade', async () => {
  const r = await meta.testConnection({ phoneId: '111', wabaId: '222', token: 'tok-ok' });
  assert.deepEqual(r, { ok: true, displayPhone: '+55 21 99999-0000', verifiedName: 'Loja A', quality: 'GREEN' });
  const last = calls.slice(-2);
  assert.equal(last[0].query.fields, 'display_phone_number,verified_name,quality_rating');
  assert.equal(last[1].path, '/222/message_templates'); assert.equal(last[1].query.limit, '1');
  assert.ok(last.every(c => c.auth === 'Bearer tok-ok'));
});

test('testConnection com erro 190 e erro de permissão', async () => {
  assert.deepEqual(await meta.testConnection({ phoneId: '111', wabaId: '222', token: 'expirado' }), { ok: false, error: 'Token inválido ou expirado.' });
  const perm = await meta.testConnection({ phoneId: '111', wabaId: '222', token: 'sem-permissao' });
  assert.equal(perm.ok, false); assert.match(perm.error, /sem permissão/);
  const other = await meta.testConnection({ phoneId: '999', wabaId: '222', token: 'tok-ok' });
  assert.deepEqual(other, { ok: false, error: 'Objeto não existe' });
});

test('listTemplates pede só aprovados e segue a paginação', async () => {
  calls.length = 0;
  const list = await meta.listTemplates({ wabaId: '222', token: 'tok-ok' });
  assert.deepEqual(list.map(t => t.name), ['a', 'b', 'c', 'd']);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].query.status, 'APPROVED');
  assert.equal(calls[0].query.fields, 'name,language,status,category,components,parameter_format');
  assert.equal(calls[0].query.limit, '100');
  assert.ok(calls.every(c => c.auth === 'Bearer tok-ok'));
  await assert.rejects(meta.listTemplates({ wabaId: '222', token: 'expirado' }), { message: 'Token inválido ou expirado.' });
});
