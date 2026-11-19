'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const pool = require('./db/pool');

const scrypt = promisify(crypto.scrypt);
const KEYLEN = 64;
const SESSION_DAYS = 7;
const GENERIC_ERROR = 'E-mail ou senha incorretos.';
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(String(password), salt, KEYLEN);
  return `scrypt$${salt}$${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, hex] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !salt || !/^[0-9a-f]+$/.test(hex || '')) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = await scrypt(String(password), salt, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Compares strings in constant time regardless of their lengths.
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const normalizeEmail = value => String(value || '').replace(/\s+/g, '').toLowerCase();

// In-memory limiter for failed logins, keyed by email + IP.
const failures = new Map();
function isLimited(key) {
  const entry = failures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.first > WINDOW_MS) { failures.delete(key); return false; }
  return entry.count >= MAX_FAILURES;
}
function recordFailure(key) {
  const now = Date.now();
  for (const [k, v] of failures) if (now - v.first > WINDOW_MS) failures.delete(k);
  const entry = failures.get(key);
  if (entry) entry.count++;
  else failures.set(key, { count: 1, first: now });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(value, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function createSession(res, { userId = null, isAdmin = false }) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query(
    `insert into sessions (token_hash, user_id, is_admin, expires_at) values ($1, $2, $3, now() + interval '${SESSION_DAYS} days')`,
    [sha256(token), userId, isAdmin]
  );
  res.setHeader('Set-Cookie', cookie(token, SESSION_DAYS * 24 * 3600));
}

// Loads the session (if any) into req.session. Inactive users/tenants count as no session.
async function loadSession(req, res, next) {
  try {
    req.session = null;
    const token = parseCookies(req.headers.cookie).sid;
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return next();
    const { rows } = await pool.query(
      `select s.token_hash, s.is_admin, u.id user_id, u.email, t.id tenant_id, t.name tenant_name
         from sessions s
         left join users u on u.id = s.user_id
         left join tenants t on t.id = u.tenant_id
        where s.token_hash = $1 and s.expires_at > now()
          and (s.is_admin or (u.active and t.active))`,
      [sha256(token)]
    );
    if (rows[0]) req.session = rows[0];
    next();
  } catch (err) { next(err); }
}

function requireAdmin(req, res, next) {
  if (!req.session) return res.status(401).json({ error: 'Faça login para continuar.' });
  if (!req.session.is_admin) return res.status(403).json({ error: 'Acesso negado.' });
  next();
}

function requireTenant(req, res, next) {
  if (!req.session) return res.status(401).json({ error: 'Faça login para continuar.' });
  if (req.session.is_admin) return res.status(403).json({ error: 'Acesso negado.' });
  next();
}

async function login(req, res) {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password ?? '');
  const key = email + '|' + req.ip;
  if (isLimited(key)) return res.status(429).json({ error: 'Muitas tentativas. Tente em alguns minutos.' });
  const fail = () => { recordFailure(key); res.status(401).json({ error: GENERIC_ERROR }); };

  const adminEmail = normalizeEmail(process.env.ADMIN_EMAIL);
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminEmail && adminPassword && email === adminEmail) {
    if (!safeEqual(password, adminPassword)) return fail();
    failures.delete(key);
    await createSession(res, { isAdmin: true });
    return res.json({ isAdmin: true, redirect: '/admin' });
  }

  const { rows } = await pool.query(
    `select u.id, u.password_hash, u.active, t.active tenant_active
       from users u join tenants t on t.id = u.tenant_id where u.email = $1`,
    [email]
  );
  const user = rows[0];
  // Runs scrypt even without a user, so response time does not reveal registered e-mails.
  const ok = await verifyPassword(password, user?.password_hash || 'scrypt$00$' + '0'.repeat(KEYLEN * 2));
  if (!user || !ok || !user.active || !user.tenant_active) return fail();
  failures.delete(key);
  await createSession(res, { userId: user.id });
  res.json({ isAdmin: false, redirect: '/app' });
}

async function logout(req, res) {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) await pool.query('delete from sessions where token_hash = $1', [sha256(token)]);
  res.setHeader('Set-Cookie', cookie('', 0));
  res.json({ ok: true });
}

module.exports = { hashPassword, verifyPassword, normalizeEmail, loadSession, requireAdmin, requireTenant, login, logout };
