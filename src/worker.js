'use strict';
// Fila de envio no mesmo processo: uma mensagem por vez. Nunca reenvia sozinha.
// Logs: só id da campanha, id da mensagem e código de erro (nunca telefone, valores ou token).
const meta = require('./meta');
const { rowValues } = require('./domain');

const INTERRUPTED = 'Envio interrompido. Verifique na Meta antes de repetir.';
const PAUSE_CODES = new Set([190, 10, 200]);

module.exports = function createWorker(pool) {
  let timer = null, current = null;

  // Na subida: o que estava em envio vira incerto. Campanhas 'running' seguem 'running'.
  async function recover() {
    const r = await pool.query(
      `update messages set status = 'uncertain', error = $1, updated_at = now() where status = 'processing'`, [INTERRUPTED]);
    if (r.rowCount) console.log(`Fila: ${r.rowCount} mensagem(ns) interrompida(s) marcada(s) como incerta(s).`);
  }

  // Agendadas cuja hora chegou passam a 'running' e entram na fila normal.
  async function startScheduled() {
    const r = await pool.query(`update campaigns set status = 'running' where status = 'scheduled' and scheduled_at <= now() returning id`);
    for (const c of r.rows) console.log(`Fila: campanha ${c.id} agendada iniciada.`);
  }

  async function completeFinished() {
    await pool.query(
      `update campaigns c set status = 'completed' where c.status = 'running'
          and not exists (select 1 from messages m where m.campaign_id = c.id and m.status in ('pending', 'processing'))`);
  }

  // Reserva a próxima mensagem. Simulação e opt-out resolvem aqui; envio real sai como 'processing' já commitado.
  async function claim() {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const { rows } = await client.query(
        `select m.id, m.campaign_id, m.tenant_id, m.phone, m.data, c.mode, c.template_snapshot, c.mapping, c.header_media_id, c.phone_id
           from messages m join campaigns c on c.id = m.campaign_id
          where m.status = 'pending' and c.status = 'running'
          order by c.created_at, c.id, m.id
          limit 1 for update of m skip locked`);
      const m = rows[0];
      if (!m) { await client.query('commit'); return null; }
      const set = (status, error = null) =>
        client.query('update messages set status = $2, error = $3, updated_at = now() where id = $1', [m.id, status, error]);
      const opted = await client.query('select 1 from optouts where tenant_id = $1 and phone = $2', [m.tenant_id, m.phone]);
      if (opted.rowCount) { await set('blocked', 'Contato descadastrado.'); await client.query('commit'); return null; }
      if (m.mode === 'simulation') { await set('simulated'); await client.query('commit'); return null; }

      if (!meta.metaToken()) {
        // Sem token no servidor: pausa sem tocar na mensagem (nada foi enviado).
        await client.query(`update campaigns set status = 'paused' where id = $1 and status = 'running'`, [m.campaign_id]);
        await client.query('commit');
        console.log(`Fila: campanha ${m.campaign_id} pausada: ${meta.NO_TOKEN}`);
        return null;
      }
      const conn = (await client.query('select phone_id from connections where tenant_id = $1', [m.tenant_id])).rows[0];
      if (!conn || conn.phone_id !== m.phone_id) {
        // Conexão sumiu ou mudou de número: pausa sem tocar na mensagem (nada foi enviado).
        await client.query(`update campaigns set status = 'paused' where id = $1 and status = 'running'`, [m.campaign_id]);
        await client.query('commit');
        console.log(`Fila: campanha ${m.campaign_id} pausada (conexão ausente ou com outro número).`);
        return null;
      }
      await set('processing');
      await client.query('commit');
      return m;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function send(m) {
    const template = m.template_snapshot;
    const v = rowValues(template, m.mapping, m.data);
    let r;
    if (v.reason) r = { ok: false, code: null, error: v.reason, uncertain: false };
    else r = await meta.sendTemplate({ phoneId: m.phone_id, to: m.phone, template, values: v.values, headerMediaId: m.header_media_id });

    if (r.ok) {
      await pool.query(`update messages set status = 'accepted', meta_id = $2, error = null, updated_at = now() where id = $1`, [m.id, r.metaId]);
      return;
    }
    await pool.query('update messages set status = $2, error = $3, updated_at = now() where id = $1',
      [m.id, r.uncertain ? 'uncertain' : 'error', r.error]);
    console.log(`Fila: campanha ${m.campaign_id} mensagem ${m.id} ${r.uncertain ? 'sem resposta' : 'erro'} ${r.code ?? '-'}`);
    if (PAUSE_CODES.has(Number(r.code))) {
      await pool.query(`update campaigns set status = 'paused' where id = $1 and status = 'running'`, [m.campaign_id]);
      console.log(`Fila: campanha ${m.campaign_id} pausada (código ${r.code}).`);
    }
  }

  async function tick() {
    if (current) return current;
    current = (async () => {
      try {
        await startScheduled();
        const m = await claim();
        if (m) await send(m);
        await completeFinished();
      } catch (err) {
        console.error('Fila: erro no processamento:', err.message);
      } finally {
        current = null;
      }
    })();
    return current;
  }

  async function start(intervalMs = Number(process.env.WORKER_TICK_MS) || 700) {
    await recover();
    timer = setInterval(tick, intervalMs);
  }

  async function stop() {
    clearInterval(timer); timer = null;
    if (current) await current;
  }

  return { start, stop, tick, recover };
};
