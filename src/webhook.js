'use strict';
const express = require('express');
const crypto = require('node:crypto');
const { normalizePhone } = require('./domain');

// Delivery order: a status only overwrites a lower one. "failed" always writes.
const RANK_SQL = s => `case ${s} when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 else 0 end`;

function phoneOf(value) {
  try { return normalizePhone(value); } catch { return String(value).replace(/\D/g, ''); }
}

// Only signed Meta requests may mutate data. Never replies to messages automatically.
module.exports = function installWebhook(app, pool) {
  app.get('/webhook', (req, res) => {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
    if (process.env.VERIFY_TOKEN && mode === 'subscribe' && token === process.env.VERIFY_TOKEN)
      return res.status(200).type('text/plain').send(String(challenge || ''));
    res.sendStatus(403);
  });

  app.post('/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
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

    const client = await pool.connect();
    try {
      await client.query('begin');
      const firstTime = async key =>
        (await client.query('insert into webhook_events (event_key) values ($1) on conflict do nothing', [key])).rowCount === 1;

      for (const entry of event.entry || []) for (const change of entry.changes || []) {
        if (change.field !== 'messages') continue;
        const value = change.value || {};
        for (const status of value.statuses || []) {
          const metaId = String(status.id || '');
          if (!metaId || !['sent', 'delivered', 'read', 'failed'].includes(status.status)) continue;
          if (!await firstTime(`status:${metaId}:${status.status}:${status.timestamp || ''}`)) continue;
          await client.query(
            `update messages set delivery_status = $2::text, delivery_updated_at = now()
              where meta_id = $1 and ($2::text = 'failed' or (delivery_status is distinct from 'failed'
                and ${RANK_SQL('delivery_status')} < ${RANK_SQL('$2::text')}))`,
            [metaId, status.status]
          );
        }
        let tenantId;
        for (const message of value.messages || []) {
          if (!message.id || !message.from) continue;
          if (!await firstTime('inbound:' + String(message.id))) continue;
          if (tenantId === undefined) {
            const phoneId = String(value.metadata?.phone_number_id || '');
            const { rows } = await client.query('select tenant_id from connections where phone_id = $1', [phoneId]);
            tenantId = rows[0]?.tenant_id ?? null;
          }
          const phone = phoneOf(message.from);
          const body = message.type === 'text' ? String(message.text?.body || '') : '';
          await client.query(
            'insert into inbound_messages (meta_id, tenant_id, phone, text) values ($1, $2, $3, $4) on conflict do nothing',
            [String(message.id), tenantId, phone, body]
          );
          if (body.trim().toUpperCase() === 'SAIR' && tenantId !== null) {
            await client.query(
              `insert into optouts (tenant_id, phone, source) values ($1, $2, 'whatsapp') on conflict do nothing`,
              [tenantId, phone]
            );
          }
        }
      }
      await client.query('commit');
      return res.sendStatus(200);
    } catch (error) {
      await client.query('rollback').catch(() => {});
      console.error('Webhook processing error:', error.message);
      return res.sendStatus(500);
    } finally {
      client.release();
    }
  });
};
