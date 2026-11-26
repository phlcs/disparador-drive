'use strict';
// Integração da Fatia 5 (campanha + fila). Precisa de Postgres descartável (TEST_DATABASE_URL).
// ATENÇÃO: as tabelas são apagadas no início.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');

const DB = process.env.TEST_DATABASE_URL;
const PORT = '3041', base = 'http://127.0.0.1:' + PORT;
const ADMIN = { email: 'admin@teste.local', password: 'senha-admin-123' };
const opts = { skip: DB ? false : 'TEST_DATABASE_URL não definida' };
const TOKEN_ENV = 'EAAtoken-sistema-campanha-1a2b';
let child, pg, graph, logs = '', ids = {}, sendMode = 'ok', metaSeq = 0;
const calls = [];

const TEMPLATES = [
  { name: 'promo', language: 'pt_BR', category: 'MARKETING', parameter_format: 'POSITIONAL', components: [
    { type: 'HEADER', format: 'IMAGE' },
    { type: 'BODY', text: 'Oi {{1}}, seu cupom vale até {{2}}.' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver oferta', url: 'https://loja.com/o/{{1}}' }, { type: 'COPY_CODE', example: 'ABC10' }, { type: 'QUICK_REPLY', text: 'Parar' }] },
  ] },
  { name: 'boas_vindas', language: 'pt_BR', category: 'UTILITY', parameter_format: 'NAMED', components: [
    { type: 'HEADER', format: 'TEXT', text: 'Novidades da {{loja}}' },
    { type: 'BODY', text: 'Olá {{nome}}, tudo bem?' },
    { type: 'BUTTONS', buttons: [{ type: 'PHONE_NUMBER', text: 'Ligar', phone_number: '+5521999990000' }] },
  ] },
  { name: 'simples', language: 'pt_BR', category: 'UTILITY', components: [{ type: 'BODY', text: 'Olá {{1}}' }] },
  { name: 'video', language: 'pt_BR', category: 'MARKETING', components: [{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'Veja' }] },
];

function startGraph() {
  graph = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('latin1');
    req.on('data', d => { raw += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const call = { method: req.method, path: url.pathname, auth: req.headers.authorization, raw };
      try { call.json = JSON.parse(raw); } catch {}
      calls.push(call);
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== 'Bearer ' + TOKEN_ENV) return send(401, { error: { code: 190, message: 'Error validating access token' } });
      if (url.pathname.endsWith('/message_templates')) return send(200, { data: TEMPLATES });
      if (req.method === 'POST' && url.pathname.endsWith('/media')) return send(200, { id: 'MEDIA-1' });
      if (req.method === 'POST' && url.pathname.endsWith('/messages')) {
        if (sendMode === 'hang') return; // nunca responde: o cliente estoura o timeout
        if (sendMode === '190') return send(401, { error: { code: 190, message: 'Error validating access token' } });
        if (sendMode === 'slow') return setTimeout(() => send(200, { messages: [{ id: 'wamid.' + ++metaSeq }] }), 150);
        return send(200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.' + ++metaSeq }] });
      }
      send(404, { error: { code: 803, message: 'não existe' } });
    });
  });
  return new Promise(r => graph.listen(0, '127.0.0.1', r));
}

function startServer({ token = TOKEN_ENV } = {}) {
  const env = { ...process.env, PORT, DATABASE_URL: DB, NODE_ENV: 'test', ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, META_GRAPH_URL: `http://127.0.0.1:${graph.address().port}`, WORKER_TICK_MS: '40', META_TIMEOUT_MS: '300' };
  delete env.WHATSAPP_TOKEN;
  if (token) env.WHATSAPP_TOKEN = token;
  child = spawn(process.execPath, ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', d => { logs += d; process.stderr.write(d); });
  child.stdout.on('data', d => { logs += d; });
  return new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (d.toString().includes('ouvindo')) resolve(); });
    child.on('error', reject);
  });
}
const stopServer = () => new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); child.kill('SIGTERM'); });

async function call(route, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', origin: base };
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + route, { method: body !== undefined ? 'POST' : 'GET', headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.get('set-cookie');
  return { status: r.status, data, cookie: set ? set.split(';')[0] : null };
}
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('tempo esgotado esperando condição');
    await new Promise(r => setTimeout(r, 30));
  }
}
const q = async (sql, params) => (await pg.query(sql, params)).rows;
const campaignStatus = async id => (await q('select status from campaigns where id = $1', [id]))[0].status;
const msgs = async id => q('select phone, status, error, meta_id from messages where campaign_id = $1 order by id', [id]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const png = { base64: PNG.toString('base64'), mimeType: 'image/png' };
let keySeq = 0;
const key = () => 'chave-teste-' + ++keySeq;

const promoCsv = 'telefone;nome;validade;codigo;cupom\n21999990001;Ana;31/12;abc123;CUPOM10\n';
const promoMapping = { 'body.1': 'nome', 'body.2': 'validade', 'button.0': 'codigo', 'button.1': 'cupom' };
const promo = extra => ({ name: 'Promo', templateName: 'promo', language: 'pt_BR', csv: promoCsv, mapping: promoMapping, mode: 'real', consent: true, confirmReal: true, image: png, requestKey: key(), ...extra });

// Campanha inserida direto no banco (para estados controlados).
async function insertCampaign(tenant, { mode = 'simulation', status = 'paused', phoneId = '111', phones = [], msgStatus = 'pending' } = {}) {
  const [c] = await q(`insert into campaigns (tenant_id, request_key, name, mode, template_name, language, phone_id, status)
    values ($1, $2, 'Direta', $3, 'simples', 'pt_BR', $4, $5) returning id`, [tenant, key(), mode, phoneId, status]);
  for (const p of phones) await q(`insert into messages (campaign_id, tenant_id, phone, data, status) values ($1, $2, $3, $4, $5)`,
    [c.id, tenant, p, { telefone: p, nome: 'X' }, Array.isArray(msgStatus) ? msgStatus[phones.indexOf(p)] : msgStatus]);
  return c.id;
}

before(async () => {
  if (!DB) return;
  const { Client } = require('pg');
  pg = new Client({ connectionString: DB, ssl: false });
  await pg.connect();
  await pg.query('truncate tenants, users, sessions, connections, campaigns, messages, optouts, webhook_events, inbound_messages restart identity cascade');
  await startGraph();
  await startServer();
  const admin = ids.admin = (await call('/api/admin/login', { body: ADMIN })).cookie;
  for (const [t, phone, waba] of [['A', '111', '222'], ['B', '333', '444']]) {
    const tenant = await call('/api/admin/tenants', { cookie: admin, body: { name: 'Cliente ' + t } });
    ids[t] = tenant.data.id;
    await call('/api/admin/users', { cookie: admin, body: { tenantId: ids[t], email: `${t}@c.com`, password: 'senha-teste-1' } });
    await call(`/api/admin/tenants/${ids[t]}/connection`, { cookie: admin, body: { phoneId: phone, wabaId: waba } });
    ids[t.toLowerCase()] = (await call('/api/login', { body: { email: `${t}@c.com`, password: 'senha-teste-1' } })).cookie;
  }
});
after(async () => {
  if (child) await stopServer();
  await pg?.end();
  graph?.closeAllConnections(); graph?.close();
});

test('payload exato do template (a): upload da imagem + header, body, url e copy_code', opts, async () => {
  calls.length = 0; sendMode = 'ok';
  const r = await call('/api/campaigns', { cookie: ids.a, body: promo() });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.status, 'running'); assert.equal(r.data.total, 1);
  const [row] = await q('select header_media_id, phone_id, mapping, template_snapshot from campaigns where id = $1', [r.data.id]);
  assert.equal(row.header_media_id, 'MEDIA-1'); assert.equal(row.phone_id, '111');
  assert.deepEqual(row.mapping, promoMapping); assert.equal(row.template_snapshot.name, 'promo');

  const media = calls.find(c => c.path === '/111/media');
  assert.equal(media.auth, 'Bearer ' + TOKEN_ENV);
  assert.match(media.raw, /name="messaging_product"\r\n\r\nwhatsapp/);
  assert.match(media.raw, /name="type"\r\n\r\nimage\/png/);
  assert.match(media.raw, /name="file"; filename="imagem.png"\r\nContent-Type: image\/png/);

  await waitFor(async () => (await campaignStatus(r.data.id)) === 'completed');
  const sent = calls.filter(c => c.path === '/111/messages');
  assert.equal(sent.length, 1); assert.equal(sent[0].auth, 'Bearer ' + TOKEN_ENV);
  assert.deepEqual(sent[0].json, { messaging_product: 'whatsapp', to: '5521999990001', type: 'template', template: { name: 'promo', language: { code: 'pt_BR' }, components: [
    { type: 'header', parameters: [{ type: 'image', image: { id: 'MEDIA-1' } }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: '31/12' }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'abc123' }] },
    { type: 'button', sub_type: 'copy_code', index: '1', parameters: [{ type: 'coupon_code', coupon_code: 'CUPOM10' }] },
  ] } });
  const [m] = await msgs(r.data.id);
  assert.equal(m.status, 'accepted'); assert.match(m.meta_id, /^wamid\./);
  const detail = await call('/api/campaigns/' + r.data.id, { cookie: ids.a });
  assert.equal(detail.data.campaign.accepted, 1);
  for (const k of ['simulated', 'accepted', 'error', 'pending', 'blocked', 'uncertain', 'cancelled', 'delivered', 'read', 'failed'])
    assert.equal(typeof detail.data.campaign[k], 'number', k);
});

test('payload exato do NAMED (b): header e body com parameter_name, sem componente de botão de telefone', opts, async () => {
  calls.length = 0;
  const r = await call('/api/campaigns', { cookie: ids.a, body: { name: 'Boas-vindas', templateName: 'boas_vindas', language: 'pt_BR', mode: 'real', consent: true, confirmReal: true, requestKey: key(),
    csv: 'telefone,loja,nome\n21999990002,Loja X,"Bia\n\tSouza"\n', mapping: { 'header.loja': 'loja', 'body.nome': 'nome' } } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await waitFor(async () => (await campaignStatus(r.data.id)) === 'completed');
  assert.equal(calls.filter(c => c.path.endsWith('/media')).length, 0);
  const [sent] = calls.filter(c => c.path === '/111/messages');
  assert.deepEqual(sent.json.template, { name: 'boas_vindas', language: { code: 'pt_BR' }, components: [
    { type: 'header', parameters: [{ type: 'text', text: 'Loja X', parameter_name: 'loja' }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Bia Souza', parameter_name: 'nome' }] },
  ] });
});

test('simulação não chama a Graph para enviar nem para subir mídia', opts, async () => {
  calls.length = 0;
  const r = await call('/api/campaigns', { cookie: ids.a, body: promo({ mode: 'simulation', confirmReal: undefined, csv: promoCsv + '21999990003;Caio;01/01;x;C2\n' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await waitFor(async () => (await campaignStatus(r.data.id)) === 'completed');
  assert.deepEqual((await msgs(r.data.id)).map(m => m.status), ['simulated', 'simulated']);
  assert.equal((await q('select header_media_id from campaigns where id = $1', [r.data.id]))[0].header_media_id, null);
  assert.deepEqual(calls.filter(c => c.method === 'POST'), []);
});

test('CSV com telefone inválido, duplicado e variável vazia: preview lista os motivos e cria só os válidos', opts, async () => {
  const csv = 'telefone,nome\n21999990010,Ana\n123,Bia\n(21) 99999-0010,Ana de novo\n21999990011,\n21999990012,Caio\n';
  const body = { name: 'Lista', templateName: 'simples', language: 'pt_BR', csv, mapping: { 'body.1': 'nome' }, mode: 'simulation' };
  const p = await call('/api/campaigns/preview', { cookie: ids.a, body });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.total, 5); assert.equal(p.data.valid, 2); assert.equal(p.data.optedOut, 0); assert.equal(p.data.invalidCount, 3);
  assert.deepEqual(p.data.invalid, [
    { line: 3, reason: 'telefone inválido' }, { line: 4, reason: 'duplicado' },
    { line: 5, reason: 'Corpo {{1}} sem valor (coluna "nome")' },
  ]);
  assert.deepEqual(p.data.sample.map(s => [s.phone, s.values[0].value]), [['5521999990010', 'Ana'], ['5521999990012', 'Caio']]);
  assert.deepEqual(p.data.missing, []);
  const r = await call('/api/campaigns', { cookie: ids.a, body: { ...body, consent: true, requestKey: key() } });
  assert.equal(r.status, 201);
  assert.deepEqual((await msgs(r.data.id)).map(m => m.phone), ['5521999990010', '5521999990012']);
});

test('preview aponta o que falta (imagem e variável sem coluna); criação sem consentimento ou confirmação é recusada', opts, async () => {
  const p = await call('/api/campaigns/preview', { cookie: ids.a, body: { ...promo(), mapping: { 'body.1': 'nome' }, hasImage: false } });
  assert.equal(p.status, 200);
  assert.ok(p.data.missing.includes('Este modelo exige imagem.'));
  assert.ok(p.data.missing.some(m => /Corpo \{\{2\}\}/.test(m)));
  assert.equal((await call('/api/campaigns', { cookie: ids.a, body: promo({ image: undefined }) })).data.error, 'Este modelo exige imagem.');
  assert.equal((await call('/api/campaigns', { cookie: ids.a, body: promo({ consent: false }) })).status, 400);
  assert.equal((await call('/api/campaigns', { cookie: ids.a, body: promo({ confirmReal: false }) })).status, 400);
});

test('opt-out fica fora na criação; quem sai depois de criada vira blocked', opts, async () => {
  await q(`insert into optouts (tenant_id, phone, source) values ($1, '5521999990020', 'whatsapp')`, [ids.A]);
  const body = { name: 'Opt', templateName: 'simples', language: 'pt_BR', mapping: { 'body.1': 'nome' }, mode: 'simulation', csv: 'telefone,nome\n21999990020,Ana\n21999990021,Bia\n' };
  const p = await call('/api/campaigns/preview', { cookie: ids.a, body });
  assert.equal(p.data.optedOut, 1); assert.equal(p.data.valid, 1); assert.equal(p.data.invalidCount, 0);
  const r = await call('/api/campaigns', { cookie: ids.a, body: { ...body, consent: true, requestKey: key() } });
  assert.deepEqual((await msgs(r.data.id)).map(m => m.phone), ['5521999990021']);

  const id = await insertCampaign(ids.A, { phones: ['5521999990022', '5521999990023'] });
  await q(`insert into optouts (tenant_id, phone, source) values ($1, '5521999990023', 'whatsapp')`, [ids.A]);
  assert.equal((await call(`/api/campaigns/${id}/action`, { cookie: ids.a, body: { action: 'resume' } })).status, 200);
  await waitFor(async () => (await campaignStatus(id)) === 'completed');
  assert.deepEqual((await msgs(id)).map(m => m.status), ['simulated', 'blocked']);
});

test('requestKey repetida não duplica', opts, async () => {
  const body = { name: 'Idem', templateName: 'simples', language: 'pt_BR', mapping: { 'body.1': 'nome' }, mode: 'simulation', consent: true, csv: 'telefone,nome\n21999990030,Ana\n', requestKey: 'chave-idempotente-1' };
  const first = await call('/api/campaigns', { cookie: ids.a, body });
  const second = await call('/api/campaigns', { cookie: ids.a, body });
  assert.equal(first.status, 201); assert.equal(second.status, 200);
  assert.equal(second.data.id, first.data.id);
  assert.equal((await q(`select count(*)::int n from campaigns where request_key = 'chave-idempotente-1'`))[0].n, 1);
  assert.equal((await msgs(first.data.id)).length, 1);
  // Mesma chave em outro cliente é outra campanha.
  const other = await call('/api/campaigns', { cookie: ids.b, body });
  assert.equal(other.status, 201); assert.notEqual(other.data.id, first.data.id);
});

test('cliente A não vê, não pausa, não retoma e não cancela campanha do B (404)', opts, async () => {
  const idB = await insertCampaign(ids.B, { phoneId: '333', phones: ['5521999990040'] });
  assert.equal((await call('/api/campaigns/' + idB, { cookie: ids.a })).status, 404);
  for (const action of ['pause', 'resume', 'cancel'])
    assert.equal((await call(`/api/campaigns/${idB}/action`, { cookie: ids.a, body: { action } })).status, 404, action);
  assert.equal(await campaignStatus(idB), 'paused');
  assert.deepEqual((await msgs(idB)).map(m => m.status), ['pending']);
  assert.ok(!(await call('/api/campaigns', { cookie: ids.a })).data.some(c => c.id === idB));
});

test('pausar, cancelar e retomar real com outro phone_id', opts, async () => {
  const id = await insertCampaign(ids.A, { phones: ['5521999990050', '5521999990051'] });
  assert.equal((await call(`/api/campaigns/${id}/action`, { cookie: ids.a, body: { action: 'pause' } })).status, 409, 'já pausada');
  const c = await call(`/api/campaigns/${id}/action`, { cookie: ids.a, body: { action: 'cancel' } });
  assert.equal(c.status, 200); assert.equal(c.data.status, 'cancelled'); assert.equal(c.data.cancelled, 2);
  assert.equal((await call(`/api/campaigns/${id}/action`, { cookie: ids.a, body: { action: 'resume' } })).status, 409);

  const other = await insertCampaign(ids.A, { mode: 'real', phoneId: '999', phones: ['5521999990052'] });
  const r = await call(`/api/campaigns/${other}/action`, { cookie: ids.a, body: { action: 'resume' } });
  assert.equal(r.status, 409); assert.match(r.data.error, /conexão/);
  assert.equal(await campaignStatus(other), 'paused');
});

test('erro 190 pausa a campanha; timeout vira uncertain', opts, async () => {
  sendMode = '190';
  const body = { name: 'Erro', templateName: 'simples', language: 'pt_BR', mapping: { 'body.1': 'nome' }, mode: 'real', consent: true, confirmReal: true };
  const r = await call('/api/campaigns', { cookie: ids.a, body: { ...body, requestKey: key(), csv: 'telefone,nome\n21999990060,Ana\n21999990061,Bia\n' } });
  await waitFor(async () => (await campaignStatus(r.data.id)) === 'paused');
  const m = await msgs(r.data.id);
  assert.deepEqual(m.map(x => x.status), ['error', 'pending']);
  assert.match(m[0].error, /Token inválido.*190/);

  sendMode = 'hang';
  const t = await call('/api/campaigns', { cookie: ids.a, body: { ...body, requestKey: key(), csv: 'telefone,nome\n21999990062,Ana\n' } });
  await waitFor(async () => (await campaignStatus(t.data.id)) === 'completed');
  const [u] = await msgs(t.data.id);
  assert.equal(u.status, 'uncertain'); assert.match(u.error, /Verifique na Meta/);
  sendMode = 'ok';
});

test('cancelar campanha em andamento marca pendentes como cancelled', opts, async () => {
  sendMode = 'slow';
  const phones = Array.from({ length: 6 }, (_, i) => '219999901' + String(i).padStart(2, '0'));
  const r = await call('/api/campaigns', { cookie: ids.a, body: { name: 'Lenta', templateName: 'simples', language: 'pt_BR', mapping: { 'body.1': 'nome' }, mode: 'real', consent: true, confirmReal: true, requestKey: key(), csv: 'telefone,nome\n' + phones.map(p => p + ',X').join('\n') } });
  const c = await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.a, body: { action: 'cancel' } });
  assert.equal(c.data.status, 'cancelled');
  await waitFor(async () => !(await msgs(r.data.id)).some(m => m.status === 'processing'));
  const st = (await msgs(r.data.id)).map(m => m.status);
  assert.ok(st.includes('cancelled')); assert.ok(!st.includes('pending'));
  assert.ok(st.every(s => ['accepted', 'cancelled'].includes(s)), st.join());
  sendMode = 'ok';
});

test('imagem acima de 5 MB ou de tipo errado é recusada', opts, async () => {
  const before = (await q('select count(*)::int n from campaigns'))[0].n;
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
  const r1 = await call('/api/campaigns', { cookie: ids.a, body: promo({ image: { base64: big.toString('base64'), mimeType: 'image/png' } }) });
  assert.equal(r1.status, 400); assert.equal(r1.data.error, 'A imagem pode ter até 5 MB.');
  const r2 = await call('/api/campaigns', { cookie: ids.a, body: promo({ image: { base64: PNG.toString('base64'), mimeType: 'image/gif' } }) });
  assert.equal(r2.status, 400); assert.equal(r2.data.error, 'A imagem precisa ser JPG ou PNG.');
  const r3 = await call('/api/campaigns', { cookie: ids.a, body: promo({ image: { base64: Buffer.from('GIF89a-falso').toString('base64'), mimeType: 'image/jpeg' } }) });
  assert.equal(r3.status, 400); assert.equal(r3.data.error, 'A imagem precisa ser JPG ou PNG.');
  assert.equal((await q('select count(*)::int n from campaigns'))[0].n, before);
});

test('template não aprovado ou não suportado é recusado', opts, async () => {
  const base = { name: 'X', language: 'pt_BR', mode: 'simulation', consent: true, csv: 'telefone\n21999990070\n', mapping: {} };
  const r1 = await call('/api/campaigns', { cookie: ids.a, body: { ...base, templateName: 'inexistente', requestKey: key() } });
  assert.equal(r1.status, 400); assert.match(r1.data.error, /não encontrado entre os aprovados/);
  const r2 = await call('/api/campaigns', { cookie: ids.a, body: { ...base, templateName: 'video', requestKey: key() } });
  assert.equal(r2.status, 400); assert.match(r2.data.error, /vídeo/);
  const p = await call('/api/campaigns/preview', { cookie: ids.a, body: { ...base, templateName: 'promo', language: 'en_US' } });
  assert.equal(p.status, 400);
});

test('reinício: processing vira uncertain e campanha running continua sendo processada', opts, async () => {
  await stopServer();
  const id = await insertCampaign(ids.A, { status: 'running', phones: ['5521999990080', '5521999990081', '5521999990082'], msgStatus: ['simulated', 'processing', 'pending'] });
  await startServer();
  await waitFor(async () => (await campaignStatus(id)) === 'completed');
  const m = await msgs(id);
  assert.deepEqual(m.map(x => x.status), ['simulated', 'uncertain', 'simulated']);
  assert.equal(m[1].error, 'Envio interrompido. Verifique na Meta antes de repetir.');
});

// ---------- Fatia 6: agendamento ----------
const inMin = min => new Date(Date.now() + min * 60 * 1000).toISOString();
const simples = extra => ({ name: 'Agendada', templateName: 'simples', language: 'pt_BR', mapping: { 'body.1': 'nome' }, mode: 'real', consent: true, confirmReal: true, csv: 'telefone,nome\n21999990201,Ana\n21999990202,Bia\n', requestKey: key(), ...extra });
const sentTo = phone => calls.filter(c => c.method === 'POST' && c.path.endsWith('/messages') && c.json?.to === phone).length;

test('agendada não envia antes da hora; ao passar a hora vira running e envia', opts, async () => {
  sendMode = 'ok'; calls.length = 0;
  const r = await call('/api/campaigns', { cookie: ids.a, body: simples({ scheduleAt: inMin(10) }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.status, 'scheduled');
  assert.ok(Math.abs(new Date(r.data.scheduled_at) - (Date.now() + 10 * 60 * 1000)) < 5000);
  await new Promise(res => setTimeout(res, 400)); // ~10 ticks da fila
  assert.equal(await campaignStatus(r.data.id), 'scheduled');
  assert.deepEqual((await msgs(r.data.id)).map(m => m.status), ['pending', 'pending']);
  assert.equal(sentTo('5521999990201'), 0);
  const list = await call('/api/campaigns', { cookie: ids.a });
  assert.ok(list.data.find(c => c.id === r.data.id).scheduled_at);
  const det = await call('/api/campaigns/' + r.data.id, { cookie: ids.a });
  assert.equal(det.data.campaign.status, 'scheduled'); assert.ok(det.data.campaign.scheduled_at);

  await q(`update campaigns set scheduled_at = now() - interval '1 second' where id = $1`, [r.data.id]);
  await waitFor(async () => (await campaignStatus(r.data.id)) === 'completed');
  assert.deepEqual((await msgs(r.data.id)).map(m => m.status), ['accepted', 'accepted']);
  assert.equal(sentTo('5521999990201'), 1); assert.equal(sentTo('5521999990202'), 1);
});

test('agendada com imagem sobe a mídia na criação', opts, async () => {
  calls.length = 0;
  const r = await call('/api/campaigns', { cookie: ids.a, body: promo({ scheduleAt: inMin(60) }) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.status, 'scheduled');
  assert.equal(calls.filter(c => c.path.endsWith('/media')).length, 1);
  assert.equal((await q('select header_media_id from campaigns where id = $1', [r.data.id]))[0].header_media_id, 'MEDIA-1');
  await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.a, body: { action: 'cancel' } });
});

test('reinício do app mantém a agendada como scheduled', opts, async () => {
  const r = await call('/api/campaigns', { cookie: ids.a, body: simples({ csv: 'telefone,nome\n21999990211,Ana\n', scheduleAt: inMin(30) }) });
  assert.equal(r.data.status, 'scheduled');
  await stopServer(); await startServer();
  await new Promise(res => setTimeout(res, 300));
  assert.equal(await campaignStatus(r.data.id), 'scheduled');
  assert.deepEqual((await msgs(r.data.id)).map(m => m.status), ['pending']);
  await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.a, body: { action: 'cancel' } });
});

test('cancelar agendada cancela tudo; pause/resume em agendada → 409', opts, async () => {
  const r = await call('/api/campaigns', { cookie: ids.a, body: simples({ scheduleAt: inMin(20) }) });
  for (const action of ['pause', 'resume']) {
    const x = await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.a, body: { action } });
    assert.equal(x.status, 409, action); assert.match(x.data.error, /agendada.*cancelar o agendamento/);
  }
  assert.equal(await campaignStatus(r.data.id), 'scheduled');
  const c = await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.a, body: { action: 'cancel' } });
  assert.equal(c.status, 200); assert.equal(c.data.status, 'cancelled'); assert.equal(c.data.cancelled, 2);
  assert.deepEqual((await msgs(r.data.id)).map(m => m.status), ['cancelled', 'cancelled']);
  // Mesmo que a hora chegue, cancelada não volta para a fila.
  await q(`update campaigns set scheduled_at = now() - interval '1 second' where id = $1`, [r.data.id]);
  await new Promise(res => setTimeout(res, 200));
  assert.equal(await campaignStatus(r.data.id), 'cancelled');
});

test('scheduleAt no passado, a menos de 2 min, a mais de 25 dias ou inválido é recusado (criação e preview)', opts, async () => {
  const before = (await q('select count(*)::int n from campaigns'))[0].n;
  const cases = [
    [inMin(-5), 'A data de agendamento já passou.'],
    [inMin(1), 'Agende com pelo menos 2 minutos de antecedência.'],
    [inMin(25 * 24 * 60 + 5), 'Agende para no máximo 25 dias à frente.'],
    ['2030-01-01T10:00', 'Data de agendamento inválida.'],
    ['amanhã', 'Data de agendamento inválida.'],
  ];
  for (const [scheduleAt, error] of cases) {
    const c = await call('/api/campaigns', { cookie: ids.a, body: simples({ scheduleAt }) });
    assert.equal(c.status, 400, scheduleAt); assert.equal(c.data.error, error);
    const p = await call('/api/campaigns/preview', { cookie: ids.a, body: simples({ scheduleAt }) });
    assert.equal(p.status, 400, scheduleAt); assert.equal(p.data.error, error);
  }
  assert.equal((await q('select count(*)::int n from campaigns'))[0].n, before);
  const ok = await call('/api/campaigns/preview', { cookie: ids.a, body: simples({ scheduleAt: inMin(24 * 24 * 60) }) });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  // Mesmo instante (agora + 10 min) escrito com fuso -03:00.
  const offset = new Date(Date.now() - 3 * 60 * 60 * 1000 + 10 * 60 * 1000).toISOString().slice(0, 19) + '-03:00';
  assert.equal((await call('/api/campaigns/preview', { cookie: ids.a, body: simples({ scheduleAt: offset }) })).status, 200, 'aceita fuso com offset');
});

test('cliente A não vê nem cancela agendada do B (404)', opts, async () => {
  const r = await call('/api/campaigns', { cookie: ids.b, body: simples({ scheduleAt: inMin(15) }) });
  assert.equal(r.data.status, 'scheduled');
  assert.equal((await call('/api/campaigns/' + r.data.id, { cookie: ids.a })).status, 404);
  for (const action of ['cancel', 'pause', 'resume'])
    assert.equal((await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.a, body: { action } })).status, 404, action);
  assert.ok(!(await call('/api/campaigns', { cookie: ids.a })).data.some(c => c.id === r.data.id));
  assert.equal(await campaignStatus(r.data.id), 'scheduled');
  assert.deepEqual((await msgs(r.data.id)).map(m => m.status), ['pending', 'pending']);
  await call(`/api/campaigns/${r.data.id}/action`, { cookie: ids.b, body: { action: 'cancel' } });
});

test('logs não têm telefone, valores nem token', opts, async () => {
  for (const s of [TOKEN_ENV, '5521999990001', '21999990001', 'CUPOM10', 'abc123', 'Bia Souza'])
    assert.ok(!logs.includes(s), 'vazou nos logs: ' + s.slice(0, 6));
});

test('sem WHATSAPP_TOKEN: app sobe, erros claros e campanha real em andamento é pausada sem tocar na mensagem', opts, async () => {
  const NO_TOKEN = 'Token da Meta não configurado no servidor.';
  await stopServer();
  const id = await insertCampaign(ids.A, { mode: 'real', status: 'running', phones: ['5521999990090'] });
  const simId = await insertCampaign(ids.A, { status: 'running', phones: ['5521999990091'] });
  calls.length = 0; logs = '';
  await startServer({ token: '' });
  assert.equal((await call('/health')).status, 200);
  await waitFor(async () => (await campaignStatus(id)) === 'paused');
  const [m] = await q('select status, error, updated_at, meta_id from messages where campaign_id = $1', [id]);
  assert.deepEqual(m, { status: 'pending', error: null, updated_at: null, meta_id: null });
  assert.match(logs, new RegExp(`campanha ${id} pausada: ${NO_TOKEN}`));
  await waitFor(async () => (await campaignStatus(simId)) === 'completed');
  assert.deepEqual((await msgs(simId)).map(x => x.status), ['simulated'], 'simulação já criada segue funcionando');

  const test = await call(`/api/admin/tenants/${ids.A}/connection/test`, { cookie: ids.admin, body: {} });
  assert.deepEqual(test.data, { ok: false, error: NO_TOKEN });
  const tpl = await call('/api/templates', { cookie: ids.a });
  assert.equal(tpl.status, 503); assert.equal(tpl.data.error, NO_TOKEN);
  const adminTpl = await call(`/api/admin/tenants/${ids.A}/templates`, { cookie: ids.admin });
  assert.equal(adminTpl.data.error, NO_TOKEN);
  const real = await call('/api/campaigns', { cookie: ids.a, body: promo() });
  assert.equal(real.status, 503); assert.equal(real.data.error, NO_TOKEN);
  assert.equal(calls.length, 0, 'nenhuma chamada à Graph sem token');
  await stopServer();
  await startServer();
});
