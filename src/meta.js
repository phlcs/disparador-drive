'use strict';
// Cliente da Graph API (leitura). O token vai só no header e nunca aparece em logs ou mensagens de erro.
const axios = require('axios');

const MAX_PAGES = 50;
const base = () => (process.env.META_GRAPH_URL || `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`).replace(/\/+$/, '');

class MetaError extends Error {}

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

async function get(url, token, params) {
  try {
    const r = await axios.get(url, { params, headers: { Authorization: `Bearer ${token}` }, timeout: 10000 });
    return r.data;
  } catch (err) {
    throw new MetaError(friendlyError(err));
  }
}

async function testConnection({ phoneId, wabaId, token }) {
  try {
    const phone = await get(`${base()}/${phoneId}`, token, { fields: 'display_phone_number,verified_name,quality_rating' });
    await get(`${base()}/${wabaId}/message_templates`, token, { limit: 1 });
    return { ok: true, displayPhone: phone.display_phone_number || null, verifiedName: phone.verified_name || null, quality: phone.quality_rating || null };
  } catch (err) {
    if (err instanceof MetaError) return { ok: false, error: err.message };
    throw err;
  }
}

async function listTemplates({ wabaId, token }) {
  const origin = new URL(base()).origin;
  const all = [];
  let page = await get(`${base()}/${wabaId}/message_templates`, token, {
    status: 'APPROVED', fields: 'name,language,status,category,components,parameter_format', limit: 100,
  });
  for (let i = 1; ; i++) {
    if (Array.isArray(page?.data)) all.push(...page.data);
    const next = page?.paging?.next;
    // Só segue a paginação no mesmo host da Graph, para o token não vazar.
    if (!next || i >= MAX_PAGES || new URL(next).origin !== origin) break;
    page = await get(next, token);
  }
  return all;
}

module.exports = { testConnection, listTemplates, MetaError };
