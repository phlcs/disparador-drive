'use strict';
function normalizePhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 10 || digits.length === 11) digits = '55' + digits;
  if (!/^[1-9]\d{9,14}$/.test(digits)) throw new Error('Telefone inválido. Use DDD + número ou formato internacional.');
  return digits;
}
function parseCSV(text) {
  text = String(text).replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/)[0];
  const delimiter = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; }
    else if (c === delimiter && !quoted) { row.push(cell.trim()); cell = ''; }
    else if ((c === '\n' || c === '\r') && !quoted) {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); if (row.some(Boolean)) rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (quoted) throw new Error('CSV com aspas não fechadas.');
  row.push(cell.trim()); if (row.some(Boolean)) rows.push(row);
  if (rows.length < 2) throw new Error('O CSV precisa de cabeçalho e pelo menos um contato.');
  const headers = rows.shift().map(h => h.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim());
  if (!headers.includes('telefone')) throw new Error('Inclua a coluna telefone no CSV.');
  if (new Set(headers).size !== headers.length || headers.some(h => !h)) throw new Error('Cabeçalhos vazios ou repetidos no CSV.');
  if (rows.length > 1000) throw new Error('Esta versão local aceita até 1.000 contatos por importação.');
  return rows.map((r, i) => {
    if (r.length !== headers.length) throw new Error(`Linha ${i + 2}: quantidade de colunas diferente do cabeçalho.`);
    const data = Object.fromEntries(headers.map((h, j) => [h, r[j]]));
    return { ...data, telefone: normalizePhone(data.telefone) };
  });
}
function templatePayload(to, template, language, variables, data, named = false) {
  const parameters = variables.map(key => {
    if (data[key] === undefined || String(data[key]).trim() === '') throw new Error(`Contato ${to}: coluna ${key} vazia ou ausente.`);
    return { type: 'text', ...(named ? { parameter_name: key } : {}), text: String(data[key]) };
  });
  return { messaging_product: 'whatsapp', to: normalizePhone(to), type: 'template', template: {
    name: template, language: { code: language }, ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {})
  }};
}
module.exports = { normalizePhone, parseCSV, templatePayload };
