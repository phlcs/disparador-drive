'use strict';
const express = require('express');
const path = require('node:path');
const pool = require('./db/pool');
const auth = require('./auth');
const tokenCrypto = require('./crypto');
const meta = require('./meta');
const { parseTemplates } = require('./templates');

try { tokenCrypto.getKey(); } catch (err) { console.error('Erro de configuração:', err.message); process.exit(1); }

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const wrap = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);
const views = path.join(__dirname, 'views');
const isId = v => /^\d{1,18}$/.test(String(v));
const isMetaId = v => typeof v === 'string' && /^\d{1,30}$/.test(v);

async function getConnection(tenantId) {
  const { rows } = await pool.query('select phone_id, waba_id, token_enc, updated_at from connections where tenant_id = $1', [tenantId]);
  if (!rows[0]) return null;
  const c = rows[0];
  return { phoneId: c.phone_id, wabaId: c.waba_id, token: tokenCrypto.decrypt(c.token_enc), updatedAt: c.updated_at };
}
const publicConnection = c => (c ? { phoneId: c.phoneId, wabaId: c.wabaId, tokenLast4: tokenCrypto.last4(c.token), updatedAt: c.updatedAt } : null);
const metaFail = (res, err) => {
  if (err instanceof meta.MetaError) return res.status(502).json({ error: err.message });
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
app.use(express.json({ limit: '100kb' }));
app.use(auth.loadSession);

// ---------- Páginas ----------
const home = s => (s ? (s.is_admin ? '/admin' : '/app') : '/login');
app.get('/', (req, res) => res.redirect(home(req.session)));
app.get('/login', (req, res) => (req.session ? res.redirect(home(req.session)) : res.sendFile(path.join(views, 'login.html'))));
app.get('/app', (req, res) => (req.session && !req.session.is_admin ? res.sendFile(path.join(views, 'app.html')) : res.redirect(home(req.session))));
app.get('/admin', (req, res) => (req.session?.is_admin ? res.sendFile(path.join(views, 'admin.html')) : res.redirect(home(req.session))));

// ---------- Autenticação ----------
app.post('/api/login', wrap(auth.login));
app.post('/api/logout', wrap(auth.logout));

// ---------- Cliente ----------
app.get('/api/me', auth.requireTenant, (req, res) => {
  const s = req.session;
  res.json({ tenant: { id: s.tenant_id, name: s.tenant_name }, user: { email: s.email } });
});

app.get('/api/templates', auth.requireTenant, wrap(async (req, res) => {
  const tenantId = String(req.session.tenant_id);
  const cached = templateCache.get(tenantId);
  if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) return res.json(cached.data);
  const c = await getConnection(tenantId);
  if (!c) return res.status(409).json({ error: 'Conta WhatsApp ainda não conectada. Fale com o suporte.' });
  try {
    const data = parseTemplates(await meta.listTemplates(c));
    templateCache.set(tenantId, { at: Date.now(), data });
    res.json(data);
  } catch (err) { metaFail(res, err); }
}));

const COUNTS = ['simulated', 'accepted', 'error', 'pending', 'blocked', 'uncertain', 'cancelled']
  .map(st => `count(m.id) filter (where m.status = '${st}')::int ${st}`).join(', ');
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
  res.json(publicConnection(await getConnection(req.params.id)));
}));

admin.post('/tenants/:id/connection', wrap(async (req, res) => {
  if (!(await tenantExists(req.params.id))) return bad(res, 'Cliente não encontrado.', 404);
  const phoneId = String(req.body?.phoneId ?? '').trim();
  const wabaId = String(req.body?.wabaId ?? '').trim();
  const token = String(req.body?.token ?? '').trim();
  if (!isMetaId(phoneId)) return bad(res, 'Phone number ID inválido: use só dígitos.');
  if (!isMetaId(wabaId)) return bad(res, 'WABA ID inválido: use só dígitos.');
  if (token && (token.length > 2000 || /\s/.test(token))) return bad(res, 'Token inválido.');
  try {
    if (token) {
      await pool.query(
        `insert into connections (tenant_id, phone_id, waba_id, token_enc) values ($1, $2, $3, $4)
         on conflict (tenant_id) do update set phone_id = excluded.phone_id, waba_id = excluded.waba_id,
           token_enc = excluded.token_enc, updated_at = now()`,
        [req.params.id, phoneId, wabaId, tokenCrypto.encrypt(token)]
      );
    } else {
      const r = await pool.query('update connections set phone_id = $2, waba_id = $3, updated_at = now() where tenant_id = $1', [req.params.id, phoneId, wabaId]);
      if (!r.rowCount) return bad(res, 'Informe o token.');
    }
  } catch (err) {
    if (err.code === '23505') return bad(res, 'Este Phone number ID já está conectado a outro cliente.', 409);
    throw err;
  }
  templateCache.delete(String(req.params.id));
  res.json(publicConnection(await getConnection(req.params.id)));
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
const server = app.listen(port, '0.0.0.0', () => console.log(`Disparador ouvindo na porta ${server.address().port}`));
function shutdown() { server.close(() => pool.end().finally(() => process.exit(0))); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
