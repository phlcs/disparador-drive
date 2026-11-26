'use strict';
const MAX_ROWS = 1000;
const MAX_TEXT = 1024;
const MAX_COUPON = 15;

function normalizePhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 10 || digits.length === 11) digits = '55' + digits;
  if (!/^[1-9]\d{9,14}$/.test(digits)) throw new Error('Telefone inválido. Use DDD + número ou formato internacional.');
  return digits;
}

const normalizeHeader = h => String(h).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

// Erros de estrutura (sem cabeçalho, sem coluna telefone, aspas abertas, mais de 1.000 linhas) abortam.
// Linha ruim não aborta: vai para `invalid` com o número da linha no arquivo.
function parseCSV(text) {
  text = String(text).replace(/^﻿/, '');
  const first = text.split(/\r?\n/)[0];
  const delimiter = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
  const records = []; let row = [], cell = '', quoted = false, line = 1, start = 1;
  const endRow = () => { row.push(cell.trim()); if (row.some(Boolean)) records.push({ line: start, cells: row }); row = []; cell = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; }
    else if (c === delimiter && !quoted) { row.push(cell.trim()); cell = ''; }
    else if ((c === '\n' || c === '\r') && !quoted) {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow(); line++; start = line;
    } else { if (c === '\n') line++; cell += c; }
  }
  if (quoted) throw new Error('CSV com aspas não fechadas.');
  endRow();
  if (records.length < 2) throw new Error('O CSV precisa de cabeçalho e pelo menos um contato.');
  const headers = records.shift().cells.map(normalizeHeader);
  if (!headers.includes('telefone')) throw new Error('Inclua a coluna telefone no CSV.');
  if (new Set(headers).size !== headers.length || headers.some(h => !h)) throw new Error('Cabeçalhos vazios ou repetidos no CSV.');
  if (records.length > MAX_ROWS) throw new Error('Esta versão aceita até 1.000 contatos por importação.');

  const rows = [], invalid = [], seen = new Set();
  for (const { line, cells } of records) {
    // Tolera células vazias sobrando no fim (comum em planilhas exportadas).
    while (cells.length > headers.length && cells[cells.length - 1] === '') cells.pop();
    if (cells.length !== headers.length) { invalid.push({ line, reason: 'quantidade de colunas diferente do cabeçalho' }); continue; }
    const data = Object.fromEntries(headers.map((h, j) => [h, cells[j]]));
    let phone;
    try { phone = normalizePhone(data.telefone); } catch { invalid.push({ line, reason: 'telefone inválido' }); continue; }
    if (seen.has(phone)) { invalid.push({ line, reason: 'duplicado' }); continue; }
    seen.add(phone);
    rows.push({ line, data, phone });
  }
  return { headers, rows, invalid };
}

// Campos do modelo que precisam de valor vindo do CSV. Chaves: header.<var>, body.<var>, button.<index>.
function templateSlots(t) {
  const slots = [];
  if (t.header?.type === 'text') for (const v of t.header.variables) slots.push({ key: 'header.' + v, kind: 'text', label: `Cabeçalho {{${v}}}` });
  for (const v of t.body?.variables || []) slots.push({ key: 'body.' + v, kind: 'text', label: `Corpo {{${v}}}` });
  for (const b of t.buttons || []) {
    if (!b.needsValue) continue;
    const coupon = b.type === 'copy_code';
    slots.push({ key: 'button.' + b.index, kind: coupon ? 'coupon' : 'text', label: coupon ? 'Botão copiar código' : `Botão "${b.text}" (link)` });
  }
  return slots;
}

// Confere se cada campo está ligado a uma coluna existente. Devolve só as chaves do modelo.
function checkMapping(template, mapping, headers) {
  const src = mapping && typeof mapping === 'object' ? mapping : {};
  const clean = {}, missing = [];
  for (const s of templateSlots(template)) {
    const col = normalizeHeader(src[s.key] ?? '');
    if (!col) missing.push(`Ligue "${s.label}" a uma coluna do CSV.`);
    else if (!headers.includes(col)) missing.push(`A coluna "${col}" ligada a "${s.label}" não existe no CSV.`);
    else clean[s.key] = col;
  }
  return { mapping: clean, missing };
}

const cleanParam = v => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim();

// Valores que cada campo vai receber para uma linha, ou o motivo de a linha ser inválida.
function rowValues(template, mapping, data) {
  const values = {};
  for (const s of templateSlots(template)) {
    const col = mapping[s.key];
    const v = cleanParam(data[col]);
    if (!v) return { reason: `${s.label} sem valor (coluna "${col}")` };
    if (s.kind === 'coupon' && v.length > MAX_COUPON) return { reason: `${s.label}: código com mais de ${MAX_COUPON} caracteres` };
    if (v.length > MAX_TEXT) return { reason: `${s.label}: mais de 1.024 caracteres` };
    values[s.key] = v;
  }
  return { values };
}

// Agendamento: ISO 8601 com fuso, de 2 minutos a 25 dias à frente (a imagem na Meta vale 30 dias).
const SCHEDULE_MIN_MS = 2 * 60 * 1000;
const SCHEDULE_MAX_MS = 25 * 24 * 60 * 60 * 1000;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
function checkSchedule(value, now = Date.now()) {
  if (value == null || value === '') return { at: null };
  const ms = typeof value === 'string' && ISO_WITH_ZONE.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) return { error: 'Data de agendamento inválida.' };
  if (ms <= now) return { error: 'A data de agendamento já passou.' };
  if (ms - now < SCHEDULE_MIN_MS) return { error: 'Agende com pelo menos 2 minutos de antecedência.' };
  if (ms - now > SCHEDULE_MAX_MS) return { error: 'Agende para no máximo 25 dias à frente.' };
  return { at: new Date(ms) };
}

module.exports = { normalizePhone, parseCSV, templateSlots, checkMapping, rowValues, cleanParam, checkSchedule };
