'use strict';
const express = require('express');
const crypto = require('node:crypto');
const { normalizePhone } = require('../local/domain');

// Only registered Meta requests may mutate campaign/contact data.
module.exports = function installWebhook(app, db) {
  db.exec(`CREATE TABLE IF NOT EXISTS webhook_events (
    event_key TEXT PRIMARY KEY, received_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS message_receipts (
    meta_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inbound_messages (
    meta_id TEXT PRIMARY KEY, phone TEXT NOT NULL, text TEXT, received_at TEXT NOT NULL
  );`);

  app.get('/webhook', (req, res) => {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
    if (process.env.VERIFY_TOKEN && mode === 'subscribe' && token === process.env.VERIFY_TOKEN)
      return res.status(200).type('text/plain').send(String(challenge || ''));
    res.sendStatus(403);
  });

  app.post('/webhook', express.raw({ type: 'application/json', limit: '1mb' }), (req, res) => {
    const secret = process.env.META_APP_SECRET;
    const signature = req.header('x-hub-signature-256') || '';
    if (!secret || !/^sha256=[0-9a-f]{64}$/i.test(signature))
      return res.sendStatus(403);
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.body).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(signature.toLowerCase()), Buffer.from(expected)))
      return res.sendStatus(403);

    let event;
    try { event = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
    if (event.object !== 'whatsapp_business_account') return res.sendStatus(200);

    try {
      const now = new Date().toISOString();
      for (const entry of event.entry || []) for (const change of entry.changes || []) {
        if (change.field !== 'messages') continue;
        const value = change.value || {};
        for (const status of value.statuses || []) {
          const metaId = String(status.id || '');
          if (!metaId || !['sent', 'delivered', 'read', 'failed'].includes(status.status)) continue;
          const key = `status:${metaId}:${status.status}:${status.timestamp || ''}`;
          const inserted = db.prepare('INSERT OR IGNORE INTO webhook_events(event_key, received_at) VALUES (?,?)').run(key, now);
          if (!inserted.changes) continue;
          // Delivery metadata is separate from sending status (accepted, uncertain, etc.).
          const known = db.prepare('SELECT meta_id FROM messages WHERE meta_id=?').get(metaId);
          if (known) db.prepare(`INSERT INTO message_receipts(meta_id,status,updated_at) VALUES(?,?,?)
            ON CONFLICT(meta_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`).run(metaId, status.status, now);
        }
        for (const message of value.messages || []) {
          if (!message.id || !message.from) continue;
          const key = 'inbound:' + String(message.id);
          const inserted = db.prepare('INSERT OR IGNORE INTO webhook_events(event_key, received_at) VALUES (?,?)').run(key, now);
          if (!inserted.changes) continue;
          const phone = normalizePhone(message.from);
          const body = message.type === 'text' ? String(message.text?.body || '') : '';
          db.prepare('INSERT OR IGNORE INTO inbound_messages(meta_id,phone,text,received_at) VALUES(?,?,?,?)')
            .run(String(message.id), phone, body, now);
          if (body.trim().toUpperCase() === 'SAIR') {
            // Never respond automatically: only block an already known contact.
            db.prepare('UPDATE contacts SET blocked=1 WHERE phone=?').run(phone);
          }
        }
      }
      return res.sendStatus(200);
    } catch (error) {
      console.error('Webhook processing error:', error.message);
      return res.sendStatus(500);
    }
  });
};
