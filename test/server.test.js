'use strict';
// Integration tests: require a disposable Postgres with migrations applied (TEST_DATABASE_URL).
// WARNING: the tables are truncated at the start.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const http = require('node:http');

const DB = process.env.TEST_DATABASE_URL;
const PORT = '3039', base = 'http://127.0.0.1:' + PORT, ORIGIN = base;
const ADMIN = { email: 'admin@teste.local', password: 'senha-admin-123' };
const SECRET = 'segredo-de-teste';
const opts = { skip: DB ? false : 'TEST_DATABASE_URL não definida' };
let child, pg, ids = {}, graph, logs = '';
const TOKEN_ENV = 'EAAtoken-do-sistema-9f3c';
const graphCalls = [];

// Graph falsa: só aceita o token da env; phone 333/waba 444 respondem 190 (token sem acesso).
function startGraph() {
  graph = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    graphCalls.push({ path: url.pathname, auth: req.headers.authorization, after: url.searchParams.get('after') });
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'Bearer ' + TOKEN_ENV || /\/(333|444)(\/|$)/.test(url.pathname)) return send(401, { error: { code: 190, message: 'Error validating access token' } });
    if (/^\/\d+$/.test(url.pathname)) return send(200, { display_phone_number: '+55 21 99999-0000', verified_name: 'Loja A', quality_rating: 'GREEN' });
    if (url.pathname.endsWith('/message_templates')) {
      if (url.searchParams.get('limit') === '1') return send(200, { data: [] });
      const next = `http://127.0.0.1:${graph.address().port}${url.pathname}?limit=100&after=P2`;
      if (!url.searchParams.get('after')) return send(200, { data: [
        { name: 'promo', language: 'pt_BR', category: 'MARKETING', parameter_format: 'POSITIONAL', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Oi {{1}} {{2}}' }] },
      ], paging: { next } });
      return send(200, { data: [{ name: 'video', language: 'pt_BR', category: 'MARKETING', components: [{ type: 'HEADER', format: 'VIDEO' }] }] });
    }
    send(404, { error: { code: 803, message: 'não existe' } });
  });
  return new Promise(r => graph.listen(0, '127.0.0.1', r));
}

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
async function adminLogin(email, password) { return call('/api/admin/login', { body: { email, password } }); }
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
  await startGraph();
  child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT, DATABASE_URL: DB, NODE_ENV: 'test', ADMIN_EMAIL: 'Admin@Teste.local', ADMIN_PASSWORD: ADMIN.password, META_APP_SECRET: SECRET, WHATSAPP_TOKEN: ` ${TOKEN_ENV} `, META_GRAPH_URL: `http://127.0.0.1:${graph.address().port}` }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', d => { logs += d; process.stderr.write(d); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { logs += d; if (d.toString().includes('ouvindo')) resolve(); });
    child.on('error', reject); child.on('exit', c => reject(new Error('Servidor saiu: ' + c)));
  });
});
after(async () => {
  if (child?.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill('SIGTERM'); });
  await pg?.end();
  graph?.close();
});

test('/health 200 com banco', opts, async () => {
  const r = await call('/health');
  assert.equal(r.status, 200); assert.deepEqual(r.data, { status: 'ok' });
});

test('webhook sem assinatura responde 403', opts, async () => {
  const r = await fetch(base + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"object":"whatsapp_business_account"}' });
  assert.equal(r.status, 403);
});

test('login admin certo/errado; ADMIN_EMAIL no login do cliente → 401 genérico', opts, async () => {
  const wrong = await adminLogin(ADMIN.email, 'errada');
  assert.equal(wrong.status, 401); assert.equal(wrong.data.error, 'E-mail ou senha incorretos.');
  const viaClient = await login(ADMIN.email, ADMIN.password);
  assert.equal(viaClient.status, 401); assert.equal(viaClient.data.error, 'E-mail ou senha incorretos.'); assert.equal(viaClient.cookie, null);
  const ok = await adminLogin('  ADMIN@teste.local ', ADMIN.password);
  assert.equal(ok.status, 200); assert.equal(ok.data.redirect, '/admin'); assert.ok(ok.cookie.startsWith('asid='));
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
  const viaAdmin = await adminLogin('ana@a.com', 'senha-ana-1');
  assert.equal(viaAdmin.status, 401); assert.equal(viaAdmin.data.error, 'E-mail ou senha incorretos.'); assert.equal(viaAdmin.cookie, null);
  const ok = await login('ana@a.com', 'senha-ana-1');
  assert.equal(ok.status, 200); assert.equal(ok.data.redirect, '/app'); assert.ok(ok.cookie.startsWith('sid=')); ids.a = ok.cookie;
  ids.b = (await login('bia@b.com', 'senha-bia-1')).cookie;
  const me = await call('/api/me', { cookie: ids.a });
  assert.deepEqual(me.data, { tenant: { id: ids.A, name: 'Cliente A' }, user: { email: 'ana@a.com' } });
});

test('páginas redirecionam conforme a sessão', opts, async () => {
  assert.equal((await call('/')).location, '/login');
  assert.equal((await call('/app')).location, '/login');
  assert.equal((await call('/admin')).location, '/admin/login');
  assert.equal((await call('/login')).status, 200);
  const adminPage = await call('/admin/login');
  assert.equal(adminPage.status, 200); assert.match(adminPage.data, /Administração/); assert.match(adminPage.data, /\/api\/admin\/login/);
  // Só cliente.
  assert.equal((await call('/', { cookie: ids.a })).location, '/app');
  assert.equal((await call('/login', { cookie: ids.a })).location, '/app');
  assert.equal((await call('/app', { cookie: ids.a })).status, 200);
  assert.equal((await call('/admin', { cookie: ids.a })).location, '/admin/login');
  assert.equal((await call('/admin/login', { cookie: ids.a })).status, 200);
  // Só admin: nunca vai para /admin a partir de / ou /login.
  assert.equal((await call('/', { cookie: ids.admin })).location, '/login');
  assert.equal((await call('/login', { cookie: ids.admin })).status, 200);
  assert.equal((await call('/app', { cookie: ids.admin })).location, '/login');
  assert.equal((await call('/admin', { cookie: ids.admin })).status, 200);
  assert.equal((await call('/admin/login', { cookie: ids.admin })).location, '/admin');
});

test('sem a sessão certa → 401: cliente em /api/admin, admin em rota de cliente', opts, async () => {
  assert.equal((await call('/api/campaigns')).status, 401);
  assert.equal((await call('/api/admin/tenants')).status, 401);
  assert.equal((await call('/api/admin/tenants', { cookie: ids.a })).status, 401);
  assert.equal((await call('/api/admin/tenants', { cookie: ids.a, body: { name: 'X' } })).status, 401);
  assert.equal((await call('/api/campaigns', { cookie: ids.admin })).status, 401);
  assert.equal((await call('/api/me', { cookie: ids.admin })).status, 401);
  // Token de uma sessão no cookie da outra não vale.
  const swapA = 'asid=' + ids.a.split('=')[1], swapAdmin = 'sid=' + ids.admin.split('=')[1];
  assert.equal((await call('/api/admin/tenants', { cookie: swapA })).status, 401);
  assert.equal((await call('/api/campaigns', { cookie: swapAdmin })).status, 401);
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
  await pg.query(`insert into connections (tenant_id, phone_id, waba_id) values ($1, 'PHONE-A', 'W')`, [ids.A]);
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

test('migration 002 aplicada: connections não tem mais token_enc', opts, async () => {
  const applied = await pg.query(`select name from schema_migrations where name = '002_remove_token_conexao.sql'`);
  assert.equal(applied.rowCount, 1);
  const cols = (await pg.query(`select column_name from information_schema.columns where table_name = 'connections' order by ordinal_position`)).rows.map(r => r.column_name);
  assert.deepEqual(cols, ['tenant_id', 'phone_id', 'waba_id', 'updated_at']);
});

test('conexão: só phone_id e waba_id; campo token é ignorado e nunca volta', opts, async () => {
  const c = ids.admin;
  assert.equal((await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: c, body: { phoneId: '12a', wabaId: '222' } })).status, 400);
  assert.equal((await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: c, body: { phoneId: '111', wabaId: '2-2' } })).status, 400);
  const saved = await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: c, body: { phoneId: '111', wabaId: '222', token: 'EAAtoken-enviado-no-form-1234' } });
  assert.equal(saved.status, 200);
  assert.deepEqual(Object.keys(saved.data).sort(), ['phoneId', 'updatedAt', 'wabaId']);
  assert.equal(saved.data.phoneId, '111'); assert.equal(saved.data.wabaId, '222');
  const got = await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: c });
  assert.deepEqual(Object.keys(got.data).sort(), ['phoneId', 'updatedAt', 'wabaId']);
  assert.ok(!JSON.stringify([saved.data, got.data]).includes('1234'));
  const row = (await pg.query('select * from connections where tenant_id = $1', [ids.A])).rows[0];
  assert.ok(!JSON.stringify(row).includes('EAAtoken'));
  const tenants = await call('/api/admin/tenants', { cookie: c });
  assert.equal(tenants.data.find(t => t.id === ids.A).has_connection, true);
});

test('conexão: phone_id já usado por outro cliente dá erro', opts, async () => {
  const r = await call(`/api/admin/tenants/${ids.B}/connection`, { cookie: ids.admin, body: { phoneId: '111', wabaId: '555' } });
  assert.equal(r.status, 409); assert.equal(r.data.error, `Este Phone number ID já está conectado ao cliente Cliente A (#${ids.A}). Remova a conexão de lá antes.`);
  assert.equal((await pg.query('select count(*)::int n from connections where tenant_id = $1', [ids.B])).rows[0].n, 0);
});

test('cliente não acessa rotas de conexão do admin', opts, async () => {
  assert.equal((await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: ids.a })).status, 401);
  assert.equal((await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: ids.a, body: { phoneId: '1', wabaId: '2' } })).status, 401);
  assert.equal((await call(`/api/admin/tenants/${ids.A}/connection/test`, { cookie: ids.a, body: {} })).status, 401);
  assert.equal((await call(`/api/admin/tenants/${ids.A}/templates`, { cookie: ids.a })).status, 401);
  assert.equal((await call('/api/templates', { cookie: ids.admin })).status, 401);
});

test('/api/templates: A usa o token da env (com cache); B sem conexão recebe 409', opts, async () => {
  const noConn = await call('/api/templates', { cookie: ids.b });
  assert.equal(noConn.status, 409); assert.equal(noConn.data.error, 'Conta WhatsApp ainda não conectada. Fale com o suporte.');
  graphCalls.length = 0;
  const r = await call('/api/templates', { cookie: ids.a });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.map(t => [t.name, t.supported]), [['promo', true], ['video', false]]);
  assert.deepEqual(r.data[0].body.variables, ['1', '2']); assert.equal(r.data[0].header.type, 'image');
  assert.deepEqual(graphCalls.map(g => [g.path, g.after]), [['/222/message_templates', null], ['/222/message_templates', 'P2']]);
  assert.ok(graphCalls.every(g => g.auth === 'Bearer ' + TOKEN_ENV));
  assert.equal((await call('/api/templates', { cookie: ids.a })).status, 200);
  assert.equal(graphCalls.length, 2, 'segunda chamada vem do cache');
  // Salvar a conexão limpa o cache.
  await call(`/api/admin/tenants/${ids.A}/connection`, { cookie: ids.admin, body: { phoneId: '111', wabaId: '222' } });
  graphCalls.length = 0;
  await call('/api/templates', { cookie: ids.a });
  assert.ok(graphCalls.length > 0 && graphCalls.every(g => g.auth === 'Bearer ' + TOKEN_ENV));
});

test('test connection ok e com erro 190; templates do admin', opts, async () => {
  graphCalls.length = 0;
  const ok = await call(`/api/admin/tenants/${ids.A}/connection/test`, { cookie: ids.admin, body: {} });
  assert.deepEqual(ok.data, { ok: true, displayPhone: '+55 21 99999-0000', verifiedName: 'Loja A', quality: 'GREEN' });
  assert.ok(graphCalls.length === 2 && graphCalls.every(g => g.auth === 'Bearer ' + TOKEN_ENV));
  const adminList = await call(`/api/admin/tenants/${ids.A}/templates`, { cookie: ids.admin });
  assert.deepEqual(adminList.data.map(t => t.name), ['promo', 'video']);
  assert.equal((await call(`/api/admin/tenants/${ids.B}/connection/test`, { cookie: ids.admin, body: {} })).status, 409);
  assert.equal((await call(`/api/admin/tenants/${ids.B}/connection`, { cookie: ids.admin, body: { phoneId: '333', wabaId: '444' } })).status, 200);
  const bad = await call(`/api/admin/tenants/${ids.B}/connection/test`, { cookie: ids.admin, body: {} });
  assert.deepEqual(bad.data, { ok: false, error: 'Token inválido ou expirado.' });
  const badList = await call('/api/templates', { cookie: ids.b });
  assert.equal(badList.status, 502); assert.equal(badList.data.error, 'Token inválido ou expirado.');
});

test('token nunca aparece nas respostas nem nos logs', opts, async () => {
  const bodies = [];
  for (const t of [ids.A, ids.B]) {
    bodies.push((await call(`/api/admin/tenants/${t}/connection`, { cookie: ids.admin })).data);
    bodies.push((await call(`/api/admin/tenants/${t}/connection/test`, { cookie: ids.admin, body: {} })).data);
  }
  bodies.push((await call('/api/admin/tenants', { cookie: ids.admin })).data);
  bodies.push((await call('/api/templates', { cookie: ids.a })).data);
  const all = JSON.stringify(bodies) + logs;
  assert.ok(!all.includes(TOKEN_ENV) && !all.includes('9f3c'), 'vazou o token');
});

test('admin redefine senha e derruba as sessões do usuário', opts, async () => {
  const old = (await login('bia@b.com', 'senha-bia-1')).cookie;
  assert.equal((await call('/api/me', { cookie: old })).status, 200);
  assert.equal((await call(`/api/admin/users/${ids.userB}/password`, { cookie: ids.admin, body: { password: 'nova-senha-bia' } })).status, 200);
  assert.equal((await call('/api/me', { cookie: old })).status, 401);
  assert.equal((await call('/api/me', { cookie: ids.b })).status, 401);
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

test('limite de tentativas bloqueia na 11ª (login do cliente)', opts, async () => {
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

test('com as duas sessões: logout do admin não derruba o cliente e vice-versa', opts, async () => {
  const cli = (await login('ana@a.com', 'senha-ana-1')).cookie, adm = (await adminLogin(ADMIN.email, ADMIN.password)).cookie;
  const both = `${cli}; ${adm}`;
  assert.equal((await call('/api/me', { cookie: both })).status, 200);
  assert.equal((await call('/api/admin/tenants', { cookie: both })).status, 200);
  const out = await call('/api/admin/logout', { cookie: both, body: {} });
  assert.equal(out.status, 200); assert.ok(out.cookie.startsWith('asid='));
  assert.equal((await call('/api/admin/tenants', { cookie: both })).status, 401);
  assert.equal((await call('/api/me', { cookie: both })).status, 200, 'cliente continua logado');

  const cli2 = (await login('ana@a.com', 'senha-ana-1')).cookie, adm2 = (await adminLogin(ADMIN.email, ADMIN.password)).cookie;
  const both2 = `${cli2}; ${adm2}`;
  const out2 = await call('/api/logout', { cookie: both2, body: {} });
  assert.equal(out2.status, 200); assert.ok(out2.cookie.startsWith('sid='));
  assert.equal((await call('/api/me', { cookie: both2 })).status, 401);
  assert.equal((await call('/api/admin/tenants', { cookie: both2 })).status, 200, 'admin continua logado');
});

test('limite de tentativas vale no login do admin e para ADMIN_EMAIL no login do cliente', opts, async () => {
  for (let i = 1; i <= 10; i++) assert.equal((await adminLogin(ADMIN.email, 'errada-' + i)).status, 401, 'tentativa ' + i);
  const blocked = await adminLogin(ADMIN.email, ADMIN.password);
  assert.equal(blocked.status, 429); assert.equal(blocked.data.error, 'Muitas tentativas. Tente em alguns minutos.');
  // 1 tentativa já contou no primeiro teste (ADMIN_EMAIL no login do cliente): faltam 9.
  for (let i = 2; i <= 10; i++) assert.equal((await login(ADMIN.email, ADMIN.password)).status, 401, 'cliente ' + i);
  assert.equal((await login(ADMIN.email, ADMIN.password)).status, 429);
});

// ---------- Fatia 6.2: remover conexão e excluir cliente ----------
const countRows = async tenant => {
  const n = async sql => (await pg.query(sql, [tenant])).rows[0].n;
  return {
    users: await n('select count(*)::int n from users where tenant_id = $1'),
    sessions: await n('select count(*)::int n from sessions s join users u on u.id = s.user_id where u.tenant_id = $1'),
    campaigns: await n('select count(*)::int n from campaigns where tenant_id = $1'),
    messages: await n('select count(*)::int n from messages where tenant_id = $1'),
    optouts: await n('select count(*)::int n from optouts where tenant_id = $1'),
    inbound: await n('select count(*)::int n from inbound_messages where tenant_id = $1'),
    connections: await n('select count(*)::int n from connections where tenant_id = $1'),
    tenants: await n('select count(*)::int n from tenants where id = $1'),
  };
};
// Campanha direto no banco. Mensagem 'processing' deixa a fila quieta (não pega nem conclui).
async function seedCampaign(tenant, status, msgStatus, extra = '') {
  const c = (await pg.query(`insert into campaigns (tenant_id, request_key, name, mode, template_name, language, phone_id, status, scheduled_at)
    values ($1, $2, $3, 'real', 'simples', 'pt_BR', '7001', $3, ${extra || 'null'}) returning id`, [tenant, 'rk62-' + tenant + '-' + status, status])).rows[0].id;
  await pg.query(`insert into messages (campaign_id, tenant_id, phone, data, status) values ($1, $2, '5521977770001', '{}', $3)`, [c, tenant, msgStatus]);
  return c;
}

test('6.2: preparação de dois clientes (C com conexão 7001, D sem conexão)', opts, async () => {
  const adm = ids.admin;
  ids.C = (await call('/api/admin/tenants', { cookie: adm, body: { name: 'Loja C' } })).data.id;
  ids.D = (await call('/api/admin/tenants', { cookie: adm, body: { name: 'Loja D' } })).data.id;
  for (const [t, e] of [[ids.C, 'c@c.com'], [ids.D, 'd@d.com']])
    assert.equal((await call('/api/admin/users', { cookie: adm, body: { tenantId: t, email: e, password: 'senha-teste-1' } })).status, 201);
  assert.equal((await call(`/api/admin/tenants/${ids.C}/connection`, { cookie: adm, body: { phoneId: '7001', wabaId: '8001' } })).status, 200);
  ids.c = (await login('c@c.com', 'senha-teste-1')).cookie; ids.d = (await login('d@d.com', 'senha-teste-1')).cookie;
  ids.cRunning = await seedCampaign(ids.C, 'running', 'processing');
  ids.cScheduled = await seedCampaign(ids.C, 'scheduled', 'pending', "now() + interval '1 day'");
  ids.cDone = await seedCampaign(ids.C, 'completed', 'accepted');
  for (const t of [ids.C, ids.D]) {
    await pg.query(`insert into optouts (tenant_id, phone, source) values ($1, '5521966660001', 'whatsapp')`, [t]);
    await pg.query(`insert into inbound_messages (meta_id, tenant_id, phone, text) values ($1, $2, '5521966660001', 'oi')`, ['wamid.in62-' + t, t]);
  }
  await seedCampaign(ids.D, 'completed', 'accepted');
});

test('6.2: cliente (não admin) nas rotas novas → 401', opts, async () => {
  assert.equal((await call(`/api/admin/tenants/${ids.C}/connection`, { cookie: ids.c, method: 'DELETE', body: {} })).status, 401);
  assert.equal((await call(`/api/admin/tenants/${ids.C}`, { cookie: ids.c, method: 'DELETE', body: { confirmName: 'Loja C' } })).status, 401);
  assert.equal((await call(`/api/admin/tenants/${ids.C}`, { method: 'DELETE', body: { confirmName: 'Loja C' } })).status, 401);
  assert.equal((await countRows(ids.C)).connections, 1);
  assert.equal((await countRows(ids.C)).tenants, 1);
});

test('6.2: phone_id em uso por outro cliente → 409 com o nome do dono', opts, async () => {
  const r = await call(`/api/admin/tenants/${ids.D}/connection`, { cookie: ids.admin, body: { phoneId: '7001', wabaId: '8002' } });
  assert.equal(r.status, 409);
  assert.equal(r.data.error, `Este Phone number ID já está conectado ao cliente Loja C (#${ids.C}). Remova a conexão de lá antes.`);
});

test('6.2: remover conexão apaga a linha, pausa running/scheduled e mantém o histórico; phone_id fica livre', opts, async () => {
  const before = await countRows(ids.C);
  assert.equal((await call('/api/admin/tenants/999999/connection', { cookie: ids.admin, method: 'DELETE', body: {} })).status, 404);
  const r = await call(`/api/admin/tenants/${ids.C}/connection`, { cookie: ids.admin, method: 'DELETE', body: {} });
  assert.equal(r.status, 200); assert.equal(r.data.pausedCampaigns, 2);
  const after = await countRows(ids.C);
  assert.equal(after.connections, 0);
  assert.deepEqual({ ...after, connections: 1 }, before, 'campanhas, mensagens e o resto continuam');
  const st = async id => (await pg.query('select status from campaigns where id = $1', [id])).rows[0].status;
  assert.equal(await st(ids.cRunning), 'paused'); assert.equal(await st(ids.cScheduled), 'paused'); assert.equal(await st(ids.cDone), 'completed');
  assert.equal((await call(`/api/admin/tenants/${ids.C}/connection`, { cookie: ids.admin })).data, null);
  assert.equal((await call('/api/templates', { cookie: ids.c })).status, 409, 'cliente fica sem conexão');
  const reuse = await call(`/api/admin/tenants/${ids.D}/connection`, { cookie: ids.admin, body: { phoneId: '7001', wabaId: '8001' } });
  assert.equal(reuse.status, 200); assert.equal(reuse.data.phoneId, '7001');
});

test('6.2: excluir cliente exige o nome; com o nome certo apaga tudo dele e só dele', opts, async () => {
  const beforeC = await countRows(ids.C), beforeD = await countRows(ids.D);
  assert.ok(beforeC.users && beforeC.sessions && beforeC.campaigns && beforeC.messages && beforeC.optouts && beforeC.inbound);
  for (const confirmName of [undefined, '', 'Loja', 'Loja D']) {
    const r = await call(`/api/admin/tenants/${ids.C}`, { cookie: ids.admin, method: 'DELETE', body: { confirmName } });
    assert.equal(r.status, 400, String(confirmName)); assert.equal(r.data.error, 'Digite o nome do cliente para confirmar.');
  }
  assert.deepEqual(await countRows(ids.C), beforeC, 'nada apagado com nome errado');
  assert.equal((await call('/api/me', { cookie: ids.c })).status, 200);

  const ok = await call(`/api/admin/tenants/${ids.C}`, { cookie: ids.admin, method: 'DELETE', body: { confirmName: '  loja C ' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(await countRows(ids.C), { users: 0, sessions: 0, campaigns: 0, messages: 0, optouts: 0, inbound: 0, connections: 0, tenants: 0 });
  assert.deepEqual(await countRows(ids.D), beforeD, 'outro cliente intacto');
  assert.equal((await call('/api/me', { cookie: ids.c })).status, 401, 'sessão do usuário excluído deixa de valer');
  assert.equal((await call('/api/me', { cookie: ids.d })).status, 200);
  assert.ok(!(await call('/api/admin/tenants', { cookie: ids.admin })).data.some(t => t.id === ids.C));
  assert.equal((await call(`/api/admin/tenants/${ids.C}`, { cookie: ids.admin, method: 'DELETE', body: { confirmName: 'Loja C' } })).status, 404);
});
