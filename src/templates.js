'use strict';
// Converte templates da Meta no formato que o painel usa. Função pura.

const BUTTON_TYPES = { URL: 'url', COPY_CODE: 'copy_code', QUICK_REPLY: 'quick_reply', PHONE_NUMBER: 'phone' };
const HEADER_TYPES = { TEXT: 'text', IMAGE: 'image', VIDEO: 'video', DOCUMENT: 'document' };
const UNSUPPORTED = { video: 'Cabeçalho de vídeo ainda não suportado', document: 'Cabeçalho de documento ainda não suportado' };

function variables(text, format) {
  const found = [];
  for (const m of String(text || '').matchAll(/\{\{\s*([^{}\s]+)\s*\}\}/g)) {
    const name = m[1];
    const valid = format === 'NAMED' ? /^[a-z_][a-z0-9_]*$/i.test(name) : /^\d+$/.test(name);
    if (valid && !found.includes(name)) found.push(name);
  }
  return format === 'NAMED' ? found : found.sort((a, b) => Number(a) - Number(b));
}

function parseTemplate(t) {
  const parameterFormat = String(t.parameter_format || '').toUpperCase() === 'NAMED' ? 'NAMED' : 'POSITIONAL';
  const components = Array.isArray(t.components) ? t.components : [];
  const find = type => components.find(c => String(c.type || '').toUpperCase() === type);

  const h = find('HEADER');
  const headerFormat = String(h?.format || '').toUpperCase();
  const header = { type: h ? (HEADER_TYPES[headerFormat] || headerFormat.toLowerCase() || 'none') : 'none', variables: [] };
  if (header.type === 'text') header.variables = variables(h.text, parameterFormat);

  const body = { variables: variables(find('BODY')?.text, parameterFormat) };

  const buttons = (find('BUTTONS')?.buttons || []).map((b, index) => {
    const type = BUTTON_TYPES[String(b.type || '').toUpperCase()] || 'other';
    let needsValue = false, variable = null;
    if (type === 'url') {
      variable = variables(b.url, 'POSITIONAL')[0] || variables(b.url, 'NAMED')[0] || null;
      needsValue = variable !== null;
    }
    if (type === 'copy_code') needsValue = true;
    return { index, type, text: b.text || '', needsValue, variable };
  });

  let unsupportedReason = UNSUPPORTED[header.type] || null;
  if (!unsupportedReason && !['none', 'text', 'image'].includes(header.type)) unsupportedReason = 'Tipo de cabeçalho ainda não suportado';

  return {
    name: t.name, language: t.language, category: t.category, parameterFormat,
    header, body, buttons, supported: !unsupportedReason, unsupportedReason,
  };
}

const parseTemplates = list => (Array.isArray(list) ? list : []).map(parseTemplate);

module.exports = { parseTemplate, parseTemplates };
