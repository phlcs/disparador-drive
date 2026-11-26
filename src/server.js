'use strict';
const express = require('express');
const path = require('node:path');
const pool = require('./db/pool');
const auth = require('./auth');
const meta = require('./meta');
const { parseTemplates } = require('./templates');
const { parseCSV, templateSlots, checkMapping, rowValues, checkSchedule } = require('./domain');
const worker = require('./worker')(pool);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const wrap = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);
const views = path.join(__dirname, 'views');
const isId = v => /^\d{1,18}$/.test(String(v));
const isMetaId = v => typeof v === 'string' && /^\d{1,30}$/.test(v);

async function getConnection(tenantId) {
  const { rows } = await pool.query('select phone_id, waba_id, updated_at from connections where tenant_id = $1', [tenantId]);
  if (!rows[0]) return null;
  const c = rows[0];
  return { phoneId: c.phone_id, wabaId: c.waba_id, updatedAt: c.updated_at };
}
const metaFail = (res, err) => {
  if (err instanceof meta.MetaError) return res.status(err.noToken ? 503 : 502).json({ error: err.message });
  throw err;
};

// Cache de templates do cliente: 60s por tenant.
const TEMPLATE_TTL_MS = 60 * 1000;
const templateCache = new Map();

app.get('/health', async (req, res) => {
  try { await pool.query('select 1'); res.json({ status: 'ok' }); }
  catch { res.status(503).json({ status: 'error' }); }
});
require('./webhook')(app, pool);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    const allowed = ['https://' + req.headers.host];
    if (process.env.NODE_ENV !== 'production') allowed.push('http://' + req.headers.host);
    if (!origin || !allowed.includes(origin)) return res.status(403).json({ error: 'Origem não permitida.' });
  }
  next();
});
// CSV e imagem da campanha chegam em JSON: só estas rotas aceitam corpo grande.
const smallJson = express.json({ limit: '100kb' }), bigJson = express.json({ limit: '10mb' });
const BIG_ROUTES = ['/api/campaigns', '/api/campaigns/preview'];
app.use((req, res, next) => (req.method === 'POST' && BIG_ROUTES.includes(req.path) ? bigJson : smallJson)(req, res, next));
app.use(auth.loadSession);

// ---------- Páginas ----------
// Cliente (sessão `sid`) e admin (sessão `asid`) têm logins e páginas separados.
app.get('/', (req, res) => res.redirect(req.session ? '/app' : '/login'));
app.get('/login', (req, res) => (req.session ? res.redirect('/app') : res.sendFile(path.join(views, 'login.html'))));
app.get('/app', (req, res) => (req.session ? res.sendFile(path.join(views, 'app.html')) : res.redirect('/login')));
app.get('/admin', (req, res) => (req.adminSession ? res.sendFile(path.join(views, 'admin.html')) : res.redirect('/admin/login')));
app.get('/admin/login', (req, res) => (req.adminSession ? res.redirect('/admin') : res.sendFile(path.join(views, 'admin-login.html'))));

// ---------- Autenticação ----------
app.post('/api/login', wrap(auth.login));
app.post('/api/logout', wrap(auth.logout));
app.post('/api/admin/login', wrap(auth.adminLogin));
app.post('/api/admin/logout', wrap(auth.adminLogout));

// ---------- Cliente ----------
app.get('/api/me', auth.requireTenant, (req, res) => {
  const s = req.session;
  res.json({ tenant: { id: s.tenant_id, name: s.tenant_name }, user: { email: s.email } });
});

const NO_CONNECTION = 'Conta WhatsApp ainda não conectada. Fale com o suporte.';
async function tenantTemplates(tenantId, c) {
  const key = String(tenantId);
  const cached = templateCache.get(key);
  if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) return cached.data;
  const data = parseTemplates(await meta.listTemplates(c));
  templateCache.set(key, { at: Date.now(), data });
  return data;
}

app.get('/api/templates', auth.requireTenant, wrap(async (req, res) => {
  const c = await getConnection(req.session.tenant_id);
  if (!c) return res.status(409).json({ error: NO_CONNECTION });
  try { res.json(await tenantTemplates(req.session.tenant_id, c)); } catch (err) { metaFail(res, err); }
}));

const COUNTS = [
  ...['simulated', 'accepted', 'error', 'pending', 'blocked', 'uncertain', 'cancelled'].map(st => `count(m.id) filter (where m.status = '${st}')::int ${st}`),
  ...['delivered', 'read', 'failed'].map(st => `count(m.id) filter (where m.delivery_status = '${st}')::int ${st}`),
].join(', ');
const campaignSql = where => `
  select c.id, c.name, c.mode, c.template_name, c.language, c.status, c.scheduled_at, c.created_at,
         count(m.id)::int total, ${COUNTS}
    from campaigns c left join messages m on m.campaign_id = c.id
   where ${where} group by c.id order by c.id desc`;

app.get('/api/campaigns', auth.requireTenant, wrap(async (req, res) => {
  const { rows } = await pool.query(campaignSql('c.tenant_id = $1'), [req.session.tenant_id]);
  res.json(rows);
}));

app.get('/api/campaigns/:id', auth.requireTenant, wrap(async (req, res) => {
  const notFound = () => res.status(404).json({ error: 'Campanha não encontrada.' });
  if (!isId(req.params.id)) return notFound();
  const { rows } = await pool.query(campaignSql('c.tenant_id = $1 and c.id = $2'), [req.session.tenant_id, req.params.id]);
  if (!rows[0]) return notFound();
  const messages = await pool.query(
    `select id, phone, status, delivery_status, error, updated_at from messages
      where campaign_id = $1 and tenant_id = $2 order by id`,
    [rows[0].id, req.session.tenant_id]
  );
  res.json({ campaign: rows[0], messages: messages.rows });
}));

// ---------- Cliente: criação de campanha ----------
const MAX_IMAGE = 5 * 1024 * 1024;
const IMAGE_MAGIC = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47] };

function decodeImage(image) {
  const mimeType = image?.mimeType;
  if (!IMAGE_MAGIC[mimeType]) return { error: 'A imagem precisa ser JPG ou PNG.' };
  if (typeof image.base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64)) return { error: 'Imagem inválida.' };
  const buffer = Buffer.from(image.base64, 'base64');
  if (!buffer.length) return { error: 'Imagem inválida.' };
  if (buffer.length > MAX_IMAGE) return { error: 'A imagem pode ter até 5 MB.' };
  if (!IMAGE_MAGIC[mimeType].every((byte, i) => buffer[i] === byte)) return { error: 'A imagem precisa ser JPG ou PNG.' };
  return { buffer, mimeType };
}

// Valida tudo (modelo, CSV, ligação de variáveis, opt-outs). Usado pelo preview e, de novo, na criação.
async function analyzeCampaign(tenantId, b) {
  const fail = (error, status = 400) => ({ fail: { status, error } });
  const name = String(b.name ?? '').trim();
  if (!name || name.length > 100) return fail('Informe o nome da campanha (até 100 caracteres).');
  if (!['simulation', 'real'].includes(b.mode)) return fail('Escolha o modo: simulação ou envio real.');
  const schedule = checkSchedule(b.scheduleAt);
  if (schedule.error) return fail(schedule.error);
  const conn = await getConnection(tenantId);
  if (!conn) return fail(NO_CONNECTION, 409);
  let list;
  try { list = await tenantTemplates(tenantId, conn); } catch (err) {
    if (err instanceof meta.MetaError) return fail(err.message, err.noToken ? 503 : 502);
    throw err;
  }
  const template = list.find(t => t.name === b.templateName && t.language === b.language);
  if (!template) return fail('Modelo não encontrado entre os aprovados da sua conta.');
  if (!template.supported) return fail(`Modelo não suportado: ${template.unsupportedReason}.`);
  if (typeof b.csv !== 'string' || !b.csv.trim()) return fail('Envie o CSV com os contatos.');
  let csv;
  try { csv = parseCSV(b.csv); } catch (err) { return fail(err.message); }

  const { mapping, missing } = checkMapping(template, b.mapping, csv.headers);
  const mappingOk = missing.length === 0;
  if (template.header.type === 'image' && !b.hasImage) missing.push('Este modelo exige imagem.');
  const opted = new Set((await pool.query('select phone from optouts where tenant_id = $1', [tenantId])).rows.map(r => r.phone));
  const invalid = [...csv.invalid], valid = [];
  let optedOut = 0;
  for (const r of csv.rows) {
    if (opted.has(r.phone)) { optedOut++; continue; }
    if (!mappingOk) { valid.push(r); continue; }
    const v = rowValues(template, mapping, r.data);
    if (v.reason) invalid.push({ line: r.line, reason: v.reason });
    else valid.push({ ...r, values: v.values });
  }
  invalid.sort((x, y) => x.line - y.line);
  return { name, mode: b.mode, scheduledAt: schedule.at, conn, template, mapping, missing, valid, invalid, optedOut, total: csv.rows.length + csv.invalid.length };
}

app.post('/api/campaigns/preview', auth.requireTenant, wrap(async (req, res) => {
  const b = req.body || {};
  const a = await analyzeCampaign(req.session.tenant_id, { ...b, hasImage: b.hasImage === true });
  if (a.fail) return res.status(a.fail.status).json({ error: a.fail.error });
  const slots = templateSlots(a.template);
  res.json({
    total: a.total, valid: a.valid.length, optedOut: a.optedOut, invalidCount: a.invalid.length,
    invalid: a.invalid.slice(0, 50), missing: a.missing,
    sample: a.missing.length ? [] : a.valid.slice(0, 3).map(r => ({ line: r.line, phone: r.phone, values: slots.map(s => ({ key: s.key, label: s.label, value: r.values[s.key] })) })),
  });
}));

const findByKey = async (tenantId, key) =>
  (await pool.query(campaignSql('c.tenant_id = $1 and c.request_key = $2'), [tenantId, key])).rows[0];

app.post('/api/campaigns', auth.requireTenant, wrap(async (req, res) => {
  const b = req.body || {}, tenantId = req.session.tenant_id;
  const requestKey = String(b.requestKey ?? '');
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestKey)) return res.status(400).json({ error: 'Requisição inválida: requestKey ausente.' });
  const existing = await findByKey(tenantId, requestKey);
  if (existing) return res.json(existing);
  if (b.consent !== true) return res.status(400).json({ error: 'Confirme que os contatos autorizaram receber mensagens.' });
  if (b.mode === 'real' && !meta.metaToken()) return res.status(503).json({ error: meta.NO_TOKEN });
  if (b.mode === 'real' && b.confirmReal !== true) return res.status(400).json({ error: 'Confirme que entende que mensagens reais serão enviadas.' });

  const a = await analyzeCampaign(tenantId, { ...b, hasImage: b.image != null });
  if (a.fail) return res.status(a.fail.status).json({ error: a.fail.error });
  if (a.missing.length) return res.status(400).json({ error: a.missing.join(' ') });
  if (!a.valid.length) return res.status(400).json({ error: 'Nenhum contato válido para enviar.' });
  let mediaId = null;
  if (a.template.header.type === 'image') {
    const image = decodeImage(b.image);
    if (image.error) return res.status(400).json({ error: image.error });
    if (a.mode === 'real') {
      try { mediaId = await meta.uploadMedia({ phoneId: a.conn.phoneId, ...image }); } catch (err) { return metaFail(res, err); }
    }
  }

  const client = await pool.connect();
  let id;
  try {
    await client.query('begin');
    const ins = await client.query(
      `insert into campaigns (tenant_id, request_key, name, mode, template_name, language, template_snapshot, mapping, header_media_id, phone_id, status, scheduled_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) on conflict (tenant_id, request_key) do nothing returning id`,
      [tenantId, requestKey, a.name, a.mode, a.template.name, a.template.language, a.template, a.mapping, mediaId, a.conn.phoneId,
       a.scheduledAt ? 'scheduled' : 'running', a.scheduledAt]);
    if (ins.rows[0]) {
      id = ins.rows[0].id;
      await client.query(
        `insert into messages (campaign_id, tenant_id, phone, data)
         select $1, $2, x->>'phone', x->'data' from jsonb_array_elements($3::jsonb) x`,
        [id, tenantId, JSON.stringify(a.valid.map(r => ({ phone: r.phone, data: r.data })))]);
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (!id) return res.json(await findByKey(tenantId, requestKey));
  res.status(201).json((await pool.query(campaignSql('c.id = $1'), [id])).rows[0]);
}));

app.post('/api/campaigns/:id/action', auth.requireTenant, wrap(async (req, res) => {
  const tenantId = req.session.tenant_id, action = req.body?.action;
  if (!isId(req.params.id)) return res.status(404).json({ error: 'Campanha não encontrada.' });
  if (!['pause', 'resume', 'cancel'].includes(action)) return res.status(400).json({ error: 'Ação inválida.' });
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query('select id, mode, status, phone_id from campaigns where id = $1 and tenant_id = $2 for update', [req.params.id, tenantId]);
    const c = rows[0];
    const stop = async (status, error) => { await client.query('rollback'); return res.status(status).json({ error }); };
    if (!c) return stop(404, 'Campanha não encontrada.');
    if (c.status === 'scheduled' && action !== 'cancel') return stop(409, 'Campanha agendada: só é possível cancelar o agendamento.');
    if (action === 'pause') {
      if (c.status !== 'running') return stop(409, 'Só campanhas em andamento podem ser pausadas.');
      await client.query(`update campaigns set status = 'paused' where id = $1`, [c.id]);
    }
    if (action === 'resume') {
      if (c.status !== 'paused') return stop(409, 'Só campanhas pausadas podem ser retomadas.');
      if (c.mode === 'real') {
        const conn = await client.query('select phone_id from connections where tenant_id = $1', [tenantId]);
        if (conn.rows[0]?.phone_id !== c.phone_id) return stop(409, 'A conexão do WhatsApp mudou ou não existe mais. Fale com o suporte antes de retomar.');
      }
      await client.query(`update campaigns set status = 'running' where id = $1`, [c.id]);
    }
    if (action === 'cancel') {
      if (!['running', 'paused', 'scheduled'].includes(c.status)) return stop(409, 'Esta campanha não pode mais ser cancelada.');
      await client.query(`update campaigns set status = 'cancelled' where id = $1`, [c.id]);
      await client.query(`update messages set status = 'cancelled', updated_at = now() where campaign_id = $1 and status = 'pending'`, [c.id]);
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  res.json((await pool.query(campaignSql('c.id = $1'), [req.params.id])).rows[0]);
}));

app.get('/api/optouts', auth.requireTenant, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'select phone, source, created_at from optouts where tenant_id = $1 order by created_at desc',
    [req.session.tenant_id]
  );
  res.json(rows);
}));

// ---------- Admin ----------
const admin = express.Router();
admin.use(auth.requireAdmin);
const bad = (res, error, status = 400) => res.status(status).json({ error });
const validPassword = p => typeof p === 'string' && p.length >= 8 && p.length <= 200;

admin.get('/tenants', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `select t.id, t.name, t.active, t.created_at,
            (select count(*)::int from users u where u.tenant_id = t.id) users,
            exists (select 1 from connections c where c.tenant_id = t.id) has_connection
       from tenants t order by t.id`
  );
  res.json(rows);
}));

admin.post('/tenants', wrap(async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  if (!name || name.length > 100) return bad(res, 'Informe o nome do cliente (até 100 caracteres).');
  const { rows } = await pool.query('insert into tenants (name) values ($1) returning id, name, active, created_at', [name]);
  res.status(201).json(rows[0]);
}));

admin.post('/tenants/:id/active', wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, 'Cliente não encontrado.', 404);
  const r = await pool.query('update tenants set active = $2 where id = $1', [req.params.id, Boolean(req.body?.active)]);
  if (!r.rowCount) return bad(res, 'Cliente não encontrado.', 404);
  res.json({ ok: true });
}));

admin.get('/tenants/:id/users', wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, 'Cliente não encontrado.', 404);
  const t = await pool.query('select 1 from tenants where id = $1', [req.params.id]);
  if (!t.rowCount) return bad(res, 'Cliente não encontrado.', 404);
  const { rows } = await pool.query('select id, email, active, created_at from users where tenant_id = $1 order by id', [req.params.id]);
  res.json(rows);
}));

admin.post('/users', wrap(async (req, res) => {
  const { tenantId, password } = req.body || {};
  const email = auth.normalizeEmail(req.body?.email);
  if (!isId(tenantId)) return bad(res, 'Cliente não encontrado.', 404);
  if (!/^[^@]+@[^@]+\.[^@]+$/.test(email) || email.length > 200) return bad(res, 'E-mail inválido.');
  if (!validPassword(password)) return bad(res, 'A senha precisa ter pelo menos 8 caracteres.');
  const t = await pool.query('select 1 from tenants where id = $1', [tenantId]);
  if (!t.rowCount) return bad(res, 'Cliente não encontrado.', 404);
  try {
    const { rows } = await pool.query(
      'insert into users (tenant_id, email, password_hash) values ($1, $2, $3) returning id, email, active, created_at',
      [tenantId, email, await auth.hashPassword(password)]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return bad(res, 'Este e-mail já está cadastrado.', 409);
    throw err;
  }
}));

admin.post('/users/:id/password', wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, 'Usuário não encontrado.', 404);
  if (!validPassword(req.body?.password)) return bad(res, 'A senha precisa ter pelo menos 8 caracteres.');
  const r = await pool.query('update users set password_hash = $2 where id = $1', [req.params.id, await auth.hashPassword(req.body.password)]);
  if (!r.rowCount) return bad(res, 'Usuário não encontrado.', 404);
  await pool.query('delete from sessions where user_id = $1', [req.params.id]);
  res.json({ ok: true });
}));

admin.post('/users/:id/active', wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, 'Usuário não encontrado.', 404);
  const active = Boolean(req.body?.active);
  const r = await pool.query('update users set active = $2 where id = $1', [req.params.id, active]);
  if (!r.rowCount) return bad(res, 'Usuário não encontrado.', 404);
  if (!active) await pool.query('delete from sessions where user_id = $1', [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Admin: conexão Meta ----------
const tenantExists = async id => isId(id) && (await pool.query('select 1 from tenants where id = $1', [id])).rowCount > 0;

admin.get('/tenants/:id/connection', wrap(async (req, res) => {
  if (!(await tenantExists(req.params.id))) return bad(res, 'Cliente não encontrado.', 404);
  res.json(await getConnection(req.params.id));
}));

admin.post('/tenants/:id/connection', wrap(async (req, res) => {
  if (!(await tenantExists(req.params.id))) return bad(res, 'Cliente não encontrado.', 404);
  const phoneId = String(req.body?.phoneId ?? '').trim();
  const wabaId = String(req.body?.wabaId ?? '').trim();
  if (!isMetaId(phoneId)) return bad(res, 'Phone number ID inválido: use só dígitos.');
  if (!isMetaId(wabaId)) return bad(res, 'WABA ID inválido: use só dígitos.');
  try {
    await pool.query(
      `insert into connections (tenant_id, phone_id, waba_id) values ($1, $2, $3)
       on conflict (tenant_id) do update set phone_id = excluded.phone_id, waba_id = excluded.waba_id, updated_at = now()`,
      [req.params.id, phoneId, wabaId]
    );
  } catch (err) {
    if (err.code === '23505') {
      const owner = (await pool.query('select t.id, t.name from connections c join tenants t on t.id = c.tenant_id where c.phone_id = $1', [phoneId])).rows[0];
      return bad(res, owner ? `Este Phone number ID já está conectado ao cliente ${owner.name} (#${owner.id}). Remova a conexão de lá antes.` : 'Este Phone number ID já está conectado a outro cliente.', 409);
    }
    throw err;
  }
  templateCache.delete(String(req.params.id));
  res.json(await getConnection(req.params.id));
}));

// Executa fn(client) numa transação.
async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Remove a conexão: campanhas em andamento ou agendadas pausam; histórico fica.
admin.delete('/tenants/:id/connection', wrap(async (req, res) => {
  if (!(await tenantExists(req.params.id))) return bad(res, 'Cliente não encontrado.', 404);
  const paused = await inTransaction(async client => {
    await client.query('delete from connections where tenant_id = $1', [req.params.id]);
    const r = await client.query(`update campaigns set status = 'paused' where tenant_id = $1 and status in ('running', 'scheduled')`, [req.params.id]);
    return r.rowCount;
  });
  templateCache.delete(String(req.params.id));
  res.json({ ok: true, pausedCampaigns: paused });
}));

// Exclui o cliente e tudo dele. Exige digitar o nome.
admin.delete('/tenants/:id', wrap(async (req, res) => {
  if (!isId(req.params.id)) return bad(res, 'Cliente não encontrado.', 404);
  const t = (await pool.query('select id, name from tenants where id = $1', [req.params.id])).rows[0];
  if (!t) return bad(res, 'Cliente não encontrado.', 404);
  const typed = String(req.body?.confirmName ?? '').trim().toLowerCase();
  if (!typed || typed !== t.name.trim().toLowerCase()) return bad(res, 'Digite o nome do cliente para confirmar.');
  await inTransaction(async client => {
    await client.query('select id from tenants where id = $1 for update', [t.id]);
    await client.query('delete from sessions where user_id in (select id from users where tenant_id = $1)', [t.id]);
    await client.query('delete from messages where tenant_id = $1', [t.id]);
    await client.query('delete from campaigns where tenant_id = $1', [t.id]);
    await client.query('delete from inbound_messages where tenant_id = $1', [t.id]);
    await client.query('delete from optouts where tenant_id = $1', [t.id]);
    await client.query('delete from connections where tenant_id = $1', [t.id]);
    await client.query('delete from users where tenant_id = $1', [t.id]);
    await client.query('delete from tenants where id = $1', [t.id]);
  });
  templateCache.delete(String(t.id));
  res.json({ ok: true });
}));

admin.post('/tenants/:id/connection/test', wrap(async (req, res) => {
  if (!(await tenantExists(req.params.id))) return bad(res, 'Cliente não encontrado.', 404);
  const c = await getConnection(req.params.id);
  if (!c) return bad(res, 'Cliente sem conexão configurada.', 409);
  res.json(await meta.testConnection(c));
}));

admin.get('/tenants/:id/templates', wrap(async (req, res) => {
  if (!(await tenantExists(req.params.id))) return bad(res, 'Cliente não encontrado.', 404);
  const c = await getConnection(req.params.id);
  if (!c) return bad(res, 'Cliente sem conexão configurada.', 409);
  try { res.json(parseTemplates(await meta.listTemplates(c))); } catch (err) { metaFail(res, err); }
}));

app.use('/api/admin', admin);
app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
app.use((err, req, res, next) => {
  console.error('Erro na solicitação:', err.message);
  if (err.expose && err.status < 500) return res.status(err.status).json({ error: 'Requisição inválida.' });
  res.status(500).json({ error: 'Erro interno. Tente novamente.' });
});

const port = Number(process.env.PORT) || 3030;
const server = app.listen(port, '0.0.0.0', async () => {
  try { await worker.start(); } catch (err) { console.error('Fila: não iniciou:', err.message); }
  console.log(`Disparador ouvindo na porta ${server.address().port}`);
});
function shutdown() { worker.stop().finally(() => server.close(() => pool.end().finally(() => process.exit(0)))); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
