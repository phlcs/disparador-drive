'use strict';
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizePhone, parseCSV, templatePayload } = require('../local/domain');
const { enviarTemplate } = require('../whatsapp');
// Cloud variant of Sistema B. Data lives on a persistent Railway volume.
const dataDir = process.env.LOCAL_DATA_DIR || '/data';
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(dataDir, 'workspace.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY, phone TEXT UNIQUE NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, blocked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS campaigns (id INTEGER PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL, template TEXT NOT NULL, language TEXT NOT NULL, variables TEXT NOT NULL, named INTEGER NOT NULL DEFAULT 0, phone_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, campaign_id INTEGER NOT NULL, phone TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', meta_id TEXT, error TEXT, updated_at TEXT);
`);
// A request interrupted after submission may have reached Meta: never automatically retry it.
db.exec("UPDATE messages SET status='uncertain', error='Execução interrompida. Verifique na Meta antes de repetir.' WHERE status='processing'; UPDATE campaigns SET status='paused' WHERE status='running';");
const settingsFile = path.join(dataDir, 'connection.json');
let connection = { appId: '1010573852080330', phoneId: '831954436678642', wabaId: '2237012020123283', token: '', ...readSettings() };
function readSettings() { return fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {}; }
const csrf = crypto.randomBytes(32).toString('hex');
const app = express();
app.disable('x-powered-by');
app.get('/health', (req, res) => res.json({ status: 'ok' }));
require('./webhook')(app, db);
app.use((req, res, next) => {
  const expectedUser = process.env.ADMIN_USERNAME;
  const expectedPassword = process.env.ADMIN_PASSWORD;
  if (!expectedUser || !expectedPassword) return res.status(503).send('Acesso administrativo não configurado.');
  const match = /^Basic (.+)$/i.exec(req.headers.authorization || '');
  const pair = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
  const colon = pair.indexOf(':');
  const user = colon >= 0 ? pair.slice(0, colon) : '';
  const password = colon >= 0 ? pair.slice(colon + 1) : '';
  const equal = (a, b) => {
    const x = crypto.createHash('sha256').update(a).digest();
    const y = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(x, y);
  };
  if (!equal(user, expectedUser) || !equal(password, expectedPassword)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Disparador Drive"');
    return res.status(401).send('Autenticação necessária.');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    const expectedOrigin = 'https://' + req.headers.host;
    if (origin && origin !== expectedOrigin) return res.status(403).json({ error: 'Origem não permitida.' });
    if (req.method !== 'GET' && req.headers['x-local-csrf'] !== csrf) return res.status(403).json({ error: 'Recarregue o painel para continuar.' });
  }
  next();
});
app.use(express.json({ limit: '2mb' }));
const publicConnection = () => ({ ...connection, token: undefined, hasToken: Boolean(connection.token) });
const wrap = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
function campaigns() {
  return db.prepare(`SELECT c.*, COUNT(m.id) total,
    SUM(m.status='simulated') simulated, SUM(m.status='accepted') accepted,
    SUM(m.status='error') errors, SUM(m.status='pending') pending,
    SUM(m.status='blocked') blocked, SUM(m.status='uncertain') uncertain
    FROM campaigns c LEFT JOIN messages m ON m.campaign_id=c.id GROUP BY c.id ORDER BY c.id DESC`).all();
}
app.get('/api/state', (req, res) => res.json({ csrf, connection: publicConnection(), campaigns: campaigns(), contacts: db.prepare('SELECT id, phone, name, data, blocked FROM contacts ORDER BY id DESC').all().map(c => ({ ...c, data: JSON.parse(c.data) })) }));
app.post('/api/connection', (req, res) => {
  if (db.prepare("SELECT id FROM campaigns WHERE mode='real' AND status='running'").get()) return res.status(409).json({ error: 'Pause o envio real antes de alterar a conexão.' });
  for (const key of ['appId', 'phoneId', 'wabaId']) {
    if (!/^\d{5,25}$/.test(String(req.body[key] || ''))) return res.status(400).json({ error: 'Preencha os três identificadores numéricos da Meta.' });
  }
  const token = req.body.clearToken ? '' : (String(req.body.token || '').trim() || connection.token);
  if (token.length > 4096) return res.status(400).json({ error: 'Token inválido.' });
  connection = { appId: String(req.body.appId), phoneId: String(req.body.phoneId), wabaId: String(req.body.wabaId), token };
  fs.writeFileSync(settingsFile + '.tmp', JSON.stringify(connection), { mode: 0o600 });
  fs.renameSync(settingsFile + '.tmp', settingsFile);
  res.json(publicConnection());
});
app.post('/api/contacts/import', (req, res) => {
  const rows = parseCSV(req.body.csv); let added = 0, duplicates = 0;
  const insert = db.prepare('INSERT OR IGNORE INTO contacts (phone,name,data) VALUES (?,?,?)');
  db.exec('BEGIN');
  try {
    for (const row of rows) { const r = insert.run(row.telefone, row.nome || 'Sem nome', JSON.stringify(row)); r.changes ? added++ : duplicates++; }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  res.json({ added, duplicates });
});
app.post('/api/contacts/:id/block', (req, res) => {
  const r = db.prepare('UPDATE contacts SET blocked=? WHERE id=?').run(req.body.blocked ? 1 : 0, Number(req.params.id));
  if (!r.changes) return res.status(404).json({ error: 'Contato não encontrado.' });
  res.json({ ok: true });
});
function prepareCampaign(body) {
  if (!String(body.name || '').trim() || String(body.name).length > 100) throw new Error('Dê um nome à campanha (até 100 caracteres).');
  if (!['simulation', 'real'].includes(body.mode)) throw new Error('Selecione simulação ou envio real.');
  if (!/^[a-z0-9_]{1,100}$/.test(body.template || '')) throw new Error('Informe o nome exato do modelo aprovado na Meta.');
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(body.language || '')) throw new Error('Idioma inválido. Exemplo: pt_BR ou en_US.');
  const variables = String(body.variables || '').split(',').map(x => x.trim()).filter(Boolean);
  if (variables.length > 20 || variables.some(v => !/^[a-z0-9_]+$/.test(v))) throw new Error('Variáveis: use nomes de colunas separados por vírgulas.');
  const ids = [...new Set(body.contactIds || [])];
  if (!ids.length || ids.length > 1000 || ids.some(id => !Number.isInteger(id))) throw new Error('Selecione entre 1 e 1.000 contatos.');
  const rows = ids.map(id => db.prepare('SELECT * FROM contacts WHERE id=?').get(id));
  if (rows.some(r => !r)) throw new Error('Um contato selecionado não existe mais. Atualize a lista.');
  const eligible = rows.filter(r => !r.blocked);
  if (!eligible.length) throw new Error('Nenhum contato apto: todos estão descadastrados.');
  for (const r of eligible) templatePayload(r.phone, body.template, body.language, variables, JSON.parse(r.data), Boolean(body.named));
  return { variables, eligible, excluded: rows.length - eligible.length };
}
app.post('/api/campaigns/preview', (req, res) => {
  const p = prepareCampaign(req.body);
  res.json({ count: p.eligible.length, excluded: p.excluded, sample: p.eligible.slice(0, 3).map(c => ({ name: c.name, phone: c.phone, parameters: p.variables.map(v => ({ column: v, value: JSON.parse(c.data)[v] })) })) });
});
app.post('/api/campaigns', (req, res) => {
  const b = req.body;
  if (!/^[a-zA-Z0-9-]{10,80}$/.test(b.requestKey || '')) return res.status(400).json({ error: 'Identificador de envio inválido.' });
  const previous = db.prepare('SELECT id FROM campaigns WHERE request_key=?').get(b.requestKey);
  if (previous) return res.json({ id: previous.id });
  const p = prepareCampaign(b);
  if (!b.consent) return res.status(400).json({ error: 'Confirme que os contatos autorizaram o recebimento.' });
  if (b.mode === 'real' && (!connection.token || b.confirmReal !== true)) return res.status(400).json({ error: 'Configure o token e confirme explicitamente o envio real.' });
  db.exec('BEGIN');
  try {
    const r = db.prepare('INSERT INTO campaigns (request_key,name,mode,template,language,variables,named,phone_id,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(b.requestKey, b.name.trim(), b.mode, b.template, b.language, JSON.stringify(p.variables), b.named ? 1 : 0, connection.phoneId, 'running', new Date().toISOString());
    const insert = db.prepare('INSERT INTO messages (campaign_id,phone,name,data) VALUES (?,?,?,?)');
    for (const c of p.eligible) insert.run(r.lastInsertRowid, c.phone, c.name, c.data);
    db.exec('COMMIT'); res.status(201).json({ id: Number(r.lastInsertRowid) });
  } catch (e) { db.exec('ROLLBACK'); throw e; }
});
app.get('/api/campaigns/:id', (req, res) => {
  const campaign = campaigns().find(c => c.id === Number(req.params.id));
  if (!campaign) return res.status(404).json({ error: 'Campanha não encontrada.' });
  res.json({ campaign, messages: db.prepare('SELECT id,phone,name,status,meta_id,error,updated_at FROM messages WHERE campaign_id=? ORDER BY id').all(campaign.id) });
});
app.post('/api/campaigns/:id/action', (req, res) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id=?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Campanha não encontrada.' });
  const action = req.body.action;
  if (!['pause', 'resume', 'cancel'].includes(action)) return res.status(400).json({ error: 'Ação inválida.' });
  if (!['running', 'paused'].includes(c.status)) return res.status(409).json({ error: 'Esta campanha já foi encerrada.' });
  if (action === 'resume' && c.mode === 'real' && (!connection.token || connection.phoneId !== c.phone_id)) return res.status(400).json({ error: 'Configure o token da conta original desta campanha.' });
  if (action === 'cancel') db.prepare("UPDATE messages SET status='cancelled' WHERE campaign_id=? AND status='pending'").run(c.id);
  db.prepare('UPDATE campaigns SET status=? WHERE id=?').run({ pause: 'paused', resume: 'running', cancel: 'cancelled' }[action], c.id);
  res.json({ ok: true });
});
let busy = false;
async function tick() {
  if (busy) return; busy = true;
  try {
    const c = db.prepare("SELECT * FROM campaigns WHERE status='running' ORDER BY id LIMIT 1").get();
    if (!c) return;
    const m = db.prepare("SELECT * FROM messages WHERE campaign_id=? AND status='pending' ORDER BY id LIMIT 1").get(c.id);
    if (!m) { db.prepare("UPDATE campaigns SET status='completed' WHERE id=?").run(c.id); return; }
    const blocked = db.prepare('SELECT blocked FROM contacts WHERE phone=?').get(m.phone)?.blocked;
    let result, status;
    if (blocked) status = 'blocked';
    else if (c.mode === 'simulation') status = 'simulated';
    else {
      if (!connection.token || c.phone_id !== connection.phoneId) { db.prepare("UPDATE campaigns SET status='paused' WHERE id=?").run(c.id); return; }
      db.prepare("UPDATE messages SET status='processing' WHERE id=?").run(m.id);
      const data = JSON.parse(m.data), variables = JSON.parse(c.variables);
      result = await enviarTemplate(m.phone, c.template, c.language, data, { token: connection.token, phoneId: c.phone_id }, variables, [], { named: Boolean(c.named) });
      status = result.sucesso ? 'accepted' : (result.codigoErro === 'ERRO_DESCONHECIDO' ? 'uncertain' : 'error');
      if (!result.sucesso && [190, 10, 200].includes(result.codigoErro)) db.prepare("UPDATE campaigns SET status='paused' WHERE id=? AND status='running'").run(c.id);
    }
    db.prepare('UPDATE messages SET status=?,meta_id=?,error=?,updated_at=? WHERE id=?').run(status, result?.messageId || null, result?.erro || null, new Date().toISOString(), m.id);
  } finally { busy = false; }
}
const timer = setInterval(() => tick().catch(e => console.error('Fila local:', e.message)), Number(process.env.LOCAL_TICK_MS) || 700);
app.use(express.static(path.join(__dirname, '../local/public')));
app.use((err, req, res, next) => { console.error('Solicitação local:', err.message); res.status(err.status || 400).json({ error: err.type === 'entity.too.large' ? 'Arquivo muito grande (máximo 2 MB).' : err.message }); });
const port = Number(process.env.PORT) || 3030;
const server = app.listen(port, '0.0.0.0', () => console.log(`Disparador local: http://127.0.0.1:${server.address().port}`));
function shutdown() { clearInterval(timer); server.close(() => process.exit(0)); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
