'use strict';
// Cliente da Graph API. O token vai só no header e nunca aparece em logs ou mensagens de erro.
const axios = require('axios');

const MAX_PAGES = 50;
const base = () => (process.env.META_GRAPH_URL || `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`).replace(/\/+$/, '');

class MetaError extends Error {}

// Único ponto de leitura do token da Meta (token permanente do usuário do sistema).
const NO_TOKEN = 'Token da Meta não configurado no servidor.';
const metaToken = () => String(process.env.WHATSAPP_TOKEN || '').trim();
function requireToken() {
  const token = metaToken();
  if (!token) throw Object.assign(new MetaError(NO_TOKEN), { noToken: true });
  return token;
}

function friendlyError(err) {
  const e = err.response?.data?.error;
  if (!e) {
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') return 'A Meta não respondeu a tempo. Tente novamente.';
    return 'Não foi possível falar com a Meta. Tente novamente.';
  }
  const code = Number(e.code);
  if (code === 190) return 'Token inválido ou expirado.';
  if (code === 100 || code === 10 || (code >= 200 && code < 300) || /permission/i.test(e.message || '')) {
    return 'Token sem permissão para este número/conta (confira também os IDs).';
  }
  return String(e.message || 'Erro na Meta.').slice(0, 200);
}

async function get(url, params) {
  const token = requireToken();
  try {
    const r = await axios.get(url, { params, headers: { Authorization: `Bearer ${token}` }, timeout: 10000 });
    return r.data;
  } catch (err) {
    throw new MetaError(friendlyError(err));
  }
}

async function testConnection({ phoneId, wabaId }) {
  try {
    const phone = await get(`${base()}/${phoneId}`, { fields: 'display_phone_number,verified_name,quality_rating' });
    await get(`${base()}/${wabaId}/message_templates`, { limit: 1 });
    return { ok: true, displayPhone: phone.display_phone_number || null, verifiedName: phone.verified_name || null, quality: phone.quality_rating || null };
  } catch (err) {
    if (err instanceof MetaError) return { ok: false, error: err.message };
    throw err;
  }
}

async function listTemplates({ wabaId }) {
  const origin = new URL(base()).origin;
  const all = [];
  let page = await get(`${base()}/${wabaId}/message_templates`, {
    status: 'APPROVED', fields: 'name,language,status,category,components,parameter_format', limit: 100,
  });
  for (let i = 1; ; i++) {
    if (Array.isArray(page?.data)) all.push(...page.data);
    const next = page?.paging?.next;
    // Só segue a paginação no mesmo host da Graph, para o token não vazar.
    if (!next || i >= MAX_PAGES || new URL(next).origin !== origin) break;
    page = await get(next);
  }
  return all;
}

const timeoutMs = () => Number(process.env.META_TIMEOUT_MS) || 15000;

// Sobe a imagem do cabeçalho e devolve o id da mídia.
async function uploadMedia({ phoneId, buffer, mimeType }) {
  const token = requireToken();
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([buffer], { type: mimeType }), mimeType === 'image/png' ? 'imagem.png' : 'imagem.jpg');
  let r;
  try {
    r = await fetch(`${base()}/${phoneId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form, signal: AbortSignal.timeout(timeoutMs()) });
  } catch {
    throw new MetaError('Não foi possível enviar a imagem para a Meta. Tente novamente.');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data?.id) throw new MetaError(data?.error ? friendlyError({ response: { data } }) : 'A Meta recusou a imagem.');
  return String(data.id);
}

// Monta o payload de envio a partir do modelo parseado (src/templates.js) e dos valores por campo.
function buildTemplatePayload({ to, template, values = {}, headerMediaId }) {
  const named = template.parameterFormat === 'NAMED';
  const text = (key, name) => ({ type: 'text', text: values[key], ...(named ? { parameter_name: name } : {}) });
  const components = [];
  if (template.header?.type === 'image') components.push({ type: 'header', parameters: [{ type: 'image', image: { id: headerMediaId } }] });
  if (template.header?.type === 'text' && template.header.variables.length)
    components.push({ type: 'header', parameters: template.header.variables.map(v => text('header.' + v, v)) });
  if (template.body?.variables?.length) components.push({ type: 'body', parameters: template.body.variables.map(v => text('body.' + v, v)) });
  for (const b of template.buttons || []) {
    const value = values['button.' + b.index];
    if (b.type === 'url' && b.needsValue) components.push({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text: value }] });
    if (b.type === 'copy_code') components.push({ type: 'button', sub_type: 'copy_code', index: String(b.index), parameters: [{ type: 'coupon_code', coupon_code: value }] });
  }
  return {
    messaging_product: 'whatsapp', to, type: 'template',
    template: { name: template.name, language: { code: template.language }, ...(components.length ? { components } : {}) },
  };
}

function sendErrorMessage(e, status) {
  const code = Number(e?.code);
  if (code === 190) return 'Token inválido ou expirado.';
  if (code === 10 || (code >= 200 && code < 300)) return 'Token sem permissão para enviar por este número.';
  const details = e?.error_data?.details;
  return String(details || e?.message || `Erro HTTP ${status} na Meta.`).slice(0, 300);
}

// Envia um modelo. uncertain=true quando a Meta não respondeu (timeout/rede): pode ou não ter saído.
async function sendTemplate({ phoneId, to, template, values, headerMediaId }) {
  const token = metaToken();
  if (!token) return { ok: false, code: null, error: NO_TOKEN, uncertain: false };
  const payload = buildTemplatePayload({ to, template, values, headerMediaId });
  let r;
  try {
    r = await axios.post(`${base()}/${phoneId}/messages`, payload, { headers: { Authorization: `Bearer ${token}` }, timeout: timeoutMs() });
  } catch (err) {
    if (!err.response) return { ok: false, code: err.code || null, error: 'A Meta não respondeu. Verifique na Meta antes de repetir.', uncertain: true };
    const e = err.response.data?.error;
    const code = e?.code !== undefined ? Number(e.code) : err.response.status;
    return { ok: false, code, error: `${sendErrorMessage(e, err.response.status)} (código ${code})`, uncertain: false };
  }
  const metaId = r.data?.messages?.[0]?.id;
  if (!metaId) return { ok: false, code: null, error: 'A Meta respondeu sem o id da mensagem. Verifique na Meta antes de repetir.', uncertain: true };
  return { ok: true, metaId: String(metaId) };
}

module.exports = { NO_TOKEN, metaToken, testConnection, listTemplates, uploadMedia, buildTemplatePayload, sendTemplate, MetaError };
