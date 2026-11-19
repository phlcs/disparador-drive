'use strict';
// Integration tests: require a disposable Postgres with migrations applied (TEST_DATABASE_URL).
// WARNING: the tables are truncated at the start.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const DB = process.env.TEST_DATABASE_URL;
const PORT = '3039', base = 'http://127.0.0.1:' + PORT, ORIGIN = base;
const ADMIN = { email: 'admin@teste.local', password: 'senha-admin-123' };
const SECRET = 'segredo-de-teste';
const opts = { skip: DB ? false : 'TEST_DATABASE_URL não definida' };
let child, pg, ids = {};

async function call(route, { body, cookie, origin = ORIGIN, method } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  const r = await fetch(base + route, { method: method || (body !== undefined ? 'POST' : 'GET'), headers, redirect: 'manual', ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  const set = r.headers.get('set-cookie');
  return { status: r.status, data, cookie: set ? set.split(';')[0] : null, location: r.headers.get('location') };
}
async function login(email, password) { return call('/api/login', { body: { email, password } }); }
async function webhook(payload) {
  const raw = JSON.stringify(payload);
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  return (await fetch(base + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: raw })).status;
}
const wa = (phoneId, value) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneId }, ...value } }] }] });

before(async () => {
  if (!DB) return;
  const { Client } = require('pg');
  pg = new Client({ connectionString: DB, ssl: false });
  await pg.connect();
  await pg.query('truncate tenants, users, sessions, connections, campaigns, messages, optouts, webhook_events, inbound_messages restart identity cascade');
  child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT, DATABASE_URL: DB, NODE_ENV: 'test', ADMIN_EMAIL: 'Admin@Teste.local', ADMIN_PASSWORD: ADMIN.password, META_APP_SECRET: SECRET }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (d.toString().includes('ouvindo')) resolve(); });
    child.on('error', reject); child.on('exit', c => reject(new Error('Servidor saiu: ' + c)));
  });
});
after(async () => {
  if (child?.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill('SIGTERM'); });
  await pg?.end();
});

test('/health 200 com banco', opts, async () => {
  const r = await call('/health');
  assert.equal(r.status, 200); assert.deepEqual(r.data, { status: 'ok' });
});

test('webhook sem assinatura responde 403', opts, async () => {
  const r = await fetch(base + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"object":"whatsapp_business_account"}' });
  assert.equal(r.status, 403);
});

test('login admin certo/errado', opts, async () => {
  const wrong = await login(ADMIN.email, 'errada');
  assert.equal(wrong.status, 401); assert.equal(wrong.data.error, 'E-mail ou senha incorretos.');
  const ok = await login('  ADMIN@teste.local ', ADMIN.password);
  assert.equal(ok.status, 200); assert.equal(ok.data.redirect, '/admin'); assert.ok(ok.cookie.startsWith('sid='));
  ids.admin = ok.cookie;
  assert.equal((await call('/api/admin/tenants', { cookie: ids.admin })).status, 200);
});

test('admin cria clientes e usuários; e-mail duplicado e senha curta dão erro', opts, async () => {
  const c = ids.admin;
  const a = await call('/api/admin/tenants', { cookie: c, body: { name: 'Cliente A' } });
  const b = await call('/api/admin/tenants', { cookie: c, body: { name: 'Cliente B' } });
  assert.equal(a.status, 201); ids.A = a.data.id; ids.B = b.data.id;
  const ua = await call('/api/admin/users', { cookie: c, body: { tenantId: ids.A, email: 'Ana@A.com', password: 'senha-ana-1' } });
  assert.equal(ua.status, 201); assert.equal(ua.data.email, 'ana@a.com'); ids.userA = ua.data.id;
  const ub = await call('/api/admin/users', { cookie: c, body: { tenantId: ids.B, email: 'bia@b.com', password: 'senha-bia-1' } });
  ids.userB = ub.data.id;
  const dup = await call('/api/admin/users', { cookie: c, body: { tenantId: ids.B, email: 'ana@a.com', password: 'outra-senha' } });
  assert.equal(dup.status, 409); assert.match(dup.data.error, /já está cadastrado/);
  assert.equal((await call('/api/admin/users', { cookie: c, body: { tenantId: ids.A, email: 'x@a.com', password: '1234567' } })).status, 400);
  const list = await call(`/api/admin/tenants/${ids.A}/users`, { cookie: c });
  assert.deepEqual(list.data.map(u => u.email), ['ana@a.com']);
  const tenants = await call('/api/admin/tenants', { cookie: c });
  assert.equal(tenants.data.find(t => t.id === ids.A).users, 1);
  assert.equal(tenants.data.find(t => t.id === ids.A).has_connection, false);
});

test('login cliente certo/errado e /api/me', opts, async () => {
  assert.equal((await login('ana@a.com', 'errada-123')).status, 401);
  assert.equal((await login('ninguem@a.com', 'qualquer-1')).data.error, 'E-mail ou senha incorretos.');
  const ok = await login('ana@a.com', 'senha-ana-1');
  assert.equal(ok.status, 200); assert.equal(ok.data.redirect, '/app'); ids.a = ok.cookie;
  ids.b = (await login('bia@b.com', 'senha-bia-1')).cookie;
  const me = await call('/api/me', { cookie: ids.a });
  assert.deepEqual(me.data, { tenant: { id: ids.A, name: 'Cliente A' }, user: { email: 'ana@a.com' } });
});

test('páginas redirecionam conforme a sessão', opts, async () => {
  assert.equal((await call('/app')).location, '/login');
  assert.equal((await call('/admin')).location, '/login');
  assert.equal((await call('/', { cookie: ids.a })).location, '/app');
  assert.equal((await call('/', { cookie: ids.admin })).location, '/admin');
  assert.equal((await call('/app', { cookie: ids.a })).status, 200);
  assert.equal((await call('/admin', { cookie: ids.a })).location, '/app');
});

test('sem sessão → 401; cliente em /api/admin → 403; admin em rota de cliente → 403', opts, async () => {
  assert.equal((await call('/api/campaigns')).status, 401);
  assert.equal((await call('/api/admin/tenants')).status, 401);
  assert.equal((await call('/api/admin/tenants', { cookie: ids.a })).status, 403);
  assert.equal((await call('/api/admin/tenants', { cookie: ids.a, body: { name: 'X' } })).status, 403);
  assert.equal((await call('/api/campaigns', { cookie: ids.admin })).status, 403);
});

test('POST sem Origin correto → 403', opts, async () => {
  assert.equal((await call('/api/login', { body: { email: 'ana@a.com', password: 'senha-ana-1' }, origin: null })).status, 403);
  assert.equal((await call('/api/login', { body: { email: 'ana@a.com', password: 'senha-ana-1' }, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/api/admin/tenants', { cookie: ids.admin, body: { name: 'X' }, origin: 'https://evil.example' })).status, 403);
});

test('isolamento: cliente A não vê campanha do cliente B', opts, async () => {
  const ins = async (tenant, name) => (await pg.query(
    `insert into campaigns (tenant_id, request_key, name, mode, template_name, language, phone_id, status)
     values ($1, $2, $3, 'simulation', 'modelo', 'pt_BR', '999', 'completed') returning id`, [tenant, 'rk-' + name, name])).rows[0].id;
  const campA = await ins(ids.A, 'Campanha A'), campB = await ins(ids.B, 'Campanha B');
  await pg.query(`insert into messages (campaign_id, tenant_id, phone, data, status, meta_id) values
    ($1, $2, '5521900000001', '{}', 'accepted', 'wamid.A1'), ($1, $2, '5521900000002', '{}', 'simulated', null),
    ($3, $4, '5521900000003', '{}', 'accepted', 'wamid.B1')`, [campA, ids.A, campB, ids.B]);
  ids.campA = campA;
  const listA = await call('/api/campaigns', { cookie: ids.a });
  assert.deepEqual(listA.data.map(c => c.name), ['Campanha A']);
  assert.equal(listA.data[0].total, 2); assert.equal(listA.data[0].accepted, 1); assert.equal(listA.data[0].simulated, 1);
  assert.equal((await call('/api/campaigns/' + campB, { cookie: ids.a })).status, 404);
  assert.equal((await call('/api/campaigns/abc', { cookie: ids.a })).status, 404);
  const detail = await call('/api/campaigns/' + campA, { cookie: ids.a });
  assert.equal(detail.status, 200); assert.equal(detail.data.messages.length, 2);
  assert.deepEqual(Object.keys(detail.data.messages[0]).sort(), ['delivery_status', 'error', 'id', 'phone', 'status', 'updated_at']);
});

test('webhook: read atualiza a mensagem certa; delivered depois não rebaixa; failed grava', opts, async () => {
  const st = (id, status, ts) => wa('111', { statuses: [{ id, status, timestamp: ts }] });
  assert.equal(await webhook(st('wamid.A1', 'read', '1')), 200);
  const get = async id => (await pg.query('select delivery_status from messages where meta_id = $1', [id])).rows[0].delivery_status;
  assert.equal(await get('wamid.A1'), 'read'); assert.equal(await get('wamid.B1'), null);
  assert.equal(await webhook(st('wamid.A1', 'delivered', '2')), 200);
  assert.equal(await get('wamid.A1'), 'read');
  assert.equal(await webhook(st('wamid.B1', 'delivered', '3')), 200);
  assert.equal(await webhook(st('wamid.B1', 'failed', '4')), 200);
  assert.equal(await get('wamid.B1'), 'failed');
  const events = await pg.query("select count(*)::int n from webhook_events where event_key like 'status:wamid.A1:%'");
  assert.equal(events.rows[0].n, 2);
});

test('webhook: SAIR do phone_id do cliente A cria opt-out só no A', opts, async () => {
  await pg.query(`insert into connections (tenant_id, phone_id, waba_id, token_enc) values ($1, 'PHONE-A', 'W', 'x')`, [ids.A]);
  const msg = (id, phoneId, text) => wa(phoneId, { messages: [{ id, from: '5521988887777', type: 'text', text: { body: text } }] });
  assert.equal(await webhook(msg('wamid.in1', 'PHONE-A', '  sair ')), 200);
  assert.equal(await webhook(msg('wamid.in1', 'PHONE-A', '  sair ')), 200);
  assert.equal(await webhook(msg('wamid.in2', 'DESCONHECIDO', 'SAIR')), 200);
  const opt = await pg.query('select tenant_id, phone, source from optouts');
  assert.deepEqual(opt.rows, [{ tenant_id: ids.A, phone: '5521988887777', source: 'whatsapp' }]);
  const inbound = await pg.query('select meta_id, tenant_id from inbound_messages order by meta_id');
  assert.deepEqual(inbound.rows, [{ meta_id: 'wamid.in1', tenant_id: ids.A }, { meta_id: 'wamid.in2', tenant_id: null }]);
  assert.equal((await call('/api/optouts', { cookie: ids.a })).data.length, 1);
  assert.equal((await call('/api/optouts', { cookie: ids.b })).data.length, 0);
});

test('admin redefine senha', opts, async () => {
  assert.equal((await call(`/api/admin/users/${ids.userB}/password`, { cookie: ids.admin, body: { password: 'nova-senha-bia' } })).status, 200);
  assert.equal((await login('bia@b.com', 'senha-bia-1')).status, 401);
  assert.equal((await login('bia@b.com', 'nova-senha-bia')).status, 200);
});

test('usuário desativado e cliente desativado não entram', opts, async () => {
  const c = ids.admin;
  assert.equal((await call(`/api/admin/users/${ids.userA}/active`, { cookie: c, body: { active: false } })).status, 200);
  assert.equal((await call('/api/me', { cookie: ids.a })).status, 401, 'desativar apaga as sessões');
  assert.equal((await login('ana@a.com', 'senha-ana-1')).status, 401);
  await call(`/api/admin/users/${ids.userA}/active`, { cookie: c, body: { active: true } });
  assert.equal((await login('ana@a.com', 'senha-ana-1')).status, 200);

  const bia = (await login('bia@b.com', 'nova-senha-bia')).cookie;
  assert.equal((await call(`/api/admin/tenants/${ids.B}/active`, { cookie: c, body: { active: false } })).status, 200);
  assert.equal((await login('bia@b.com', 'nova-senha-bia')).status, 401);
  assert.equal((await call('/api/me', { cookie: bia })).status, 401);
});

test('limite de tentativas bloqueia na 11ª', opts, async () => {
  await call('/api/admin/users', { cookie: ids.admin, body: { tenantId: ids.A, email: 'limite@a.com', password: 'senha-certa-1' } });
  for (let i = 1; i <= 10; i++) assert.equal((await login('limite@a.com', 'errada-' + i)).status, 401, 'tentativa ' + i);
  const blocked = await login('limite@a.com', 'senha-certa-1');
  assert.equal(blocked.status, 429); assert.equal(blocked.data.error, 'Muitas tentativas. Tente em alguns minutos.');
});

test('logout invalida a sessão', opts, async () => {
  const s = (await login('ana@a.com', 'senha-ana-1')).cookie;
  assert.equal((await call('/api/me', { cookie: s })).status, 200);
  assert.equal((await call('/api/logout', { cookie: s, body: {} })).status, 200);
  assert.equal((await call('/api/me', { cookie: s })).status, 401);
  const count = await pg.query('select count(*)::int n from sessions where user_id = $1', [ids.userA]);
  assert.equal(count.rows[0].n, 1, 'só a sessão anterior (do teste de desativação) continua');
});
