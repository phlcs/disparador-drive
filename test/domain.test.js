'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizePhone, parseCSV, checkMapping, rowValues, checkSchedule } = require('../src/domain');
const { parseTemplate } = require('../src/templates');

test('normaliza DDD 55 sem confundir com código do país', () => {
  assert.equal(normalizePhone('55 99999-1111'), '5555999991111');
  assert.equal(normalizePhone('+55 21 99999-0000'), '5521999990000');
  assert.throws(() => normalizePhone('123'));
});

test('CSV aceita BOM, aspas, ponto e vírgula e quebra de linha; linha conta no arquivo', () => {
  const r = parseCSV('﻿nome;telefone;nota\r\n"Pedro; Lage";21999990000;"duas\nlinhas"\r\nAna;21999990001;x');
  assert.deepEqual(r.headers, ['nome', 'telefone', 'nota']);
  assert.equal(r.rows[0].data.nome, 'Pedro; Lage'); assert.equal(r.rows[0].data.nota, 'duas\nlinhas');
  assert.equal(r.rows[0].phone, '5521999990000'); assert.equal(r.rows[0].line, 2);
  assert.equal(r.rows[1].line, 4, 'a quebra dentro de aspas conta como linha do arquivo');
  assert.deepEqual(r.invalid, []);
});

test('CSV: linha ruim não aborta; inválido, colunas erradas e duplicado vão para invalid', () => {
  const r = parseCSV('telefone,nome\n21999990000,Ana\n123,Bia\n21 99999-0000,Ana de novo\n21999990002\n21999990003,Caio,');
  assert.deepEqual(r.rows.map(x => [x.line, x.phone]), [[2, '5521999990000'], [6, '5521999990003']]);
  assert.deepEqual(r.invalid, [
    { line: 3, reason: 'telefone inválido' }, { line: 4, reason: 'duplicado' },
    { line: 5, reason: 'quantidade de colunas diferente do cabeçalho' },
  ]);
});

test('CSV: erros de estrutura abortam', () => {
  assert.throws(() => parseCSV('nome\nPedro'), /coluna telefone/);
  assert.throws(() => parseCSV('telefone,telefone\n21999990000,21999990000'), /repetidos/);
  assert.throws(() => parseCSV('nome,telefone\n"Pedro,21999990000'), /aspas/);
  assert.throws(() => parseCSV('telefone\n' + Array.from({ length: 1001 }, (_, i) => 21900000000 + i).join('\n')), /1.000/);
  assert.equal(parseCSV('telefone\n' + Array.from({ length: 1000 }, (_, i) => 21900000000 + i).join('\n')).rows.length, 1000);
});

test('mapeamento e valores: obrigatórios, limpeza de texto e limites', () => {
  const t = parseTemplate({ name: 'promo', language: 'pt_BR', components: [
    { type: 'BODY', text: 'Oi {{1}}' },
    { type: 'BUTTONS', buttons: [{ type: 'COPY_CODE' }] },
  ] });
  const missing = checkMapping(t, { 'body.1': 'nome' }, ['telefone', 'nome']);
  assert.deepEqual(missing.missing, ['Ligue "Botão copiar código" a uma coluna do CSV.']);
  assert.match(checkMapping(t, { 'body.1': 'x', 'button.0': 'c' }, ['telefone', 'c']).missing[0], /coluna "x"/);
  const { mapping } = checkMapping(t, { 'body.1': 'Nome', 'button.0': 'cupom', extra: 'y' }, ['telefone', 'nome', 'cupom']);
  assert.deepEqual(mapping, { 'body.1': 'nome', 'button.0': 'cupom' });
  assert.deepEqual(rowValues(t, mapping, { nome: '  Ana\n\tSouza ', cupom: 'ABC' }).values, { 'body.1': 'Ana Souza', 'button.0': 'ABC' });
  assert.match(rowValues(t, mapping, { nome: '  ', cupom: 'ABC' }).reason, /Corpo \{\{1\}\} sem valor/);
  assert.match(rowValues(t, mapping, { nome: 'Ana', cupom: '1234567890123456' }).reason, /mais de 15/);
  assert.match(rowValues(t, mapping, { nome: 'x'.repeat(1025), cupom: 'A' }).reason, /1.024/);
  assert.ok(rowValues(t, mapping, { nome: 'x'.repeat(1024), cupom: '123456789012345' }).values);
});

test('checkSchedule: vazio = agora; limites de 2 min e 25 dias; exige fuso', () => {
  const now = Date.parse('2026-01-10T12:00:00Z');
  assert.deepEqual(checkSchedule(undefined, now), { at: null });
  assert.deepEqual(checkSchedule('', now), { at: null });
  assert.equal(checkSchedule('2026-01-10T12:02:00Z', now).at.toISOString(), '2026-01-10T12:02:00.000Z');
  assert.equal(checkSchedule('2026-01-10T09:05:00-03:00', now).at.toISOString(), '2026-01-10T12:05:00.000Z');
  assert.equal(checkSchedule('2026-01-10T12:01:59Z', now).error, 'Agende com pelo menos 2 minutos de antecedência.');
  assert.equal(checkSchedule('2026-01-10T11:59:00Z', now).error, 'A data de agendamento já passou.');
  assert.ok(checkSchedule('2026-02-04T12:00:00Z', now).at);
  assert.equal(checkSchedule('2026-02-04T12:00:01Z', now).error, 'Agende para no máximo 25 dias à frente.');
  for (const v of ['2026-01-11T12:00', '2026-01-11', 'amanhã', 123, '2026-13-40T99:00:00Z'])
    assert.equal(checkSchedule(v, now).error, 'Data de agendamento inválida.', String(v));
});
