'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseTemplate } = require('../src/templates');

test('(a) header IMAGE + body {{1}} {{2}} + botão URL com {{1}} + COPY_CODE', () => {
  const t = parseTemplate({
    name: 'promo', language: 'pt_BR', category: 'MARKETING', status: 'APPROVED', parameter_format: 'POSITIONAL',
    components: [
      { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['x'] } },
      { type: 'BODY', text: 'Oi {{1}}, seu cupom vale até {{2}}. Até mais, {{1}}!' },
      { type: 'BUTTONS', buttons: [
        { type: 'URL', text: 'Ver oferta', url: 'https://loja.com/o/{{1}}' },
        { type: 'COPY_CODE', example: 'ABC10' },
        { type: 'QUICK_REPLY', text: 'Parar' },
      ] },
    ],
  });
  assert.equal(t.parameterFormat, 'POSITIONAL');
  assert.deepEqual(t.header, { type: 'image', variables: [] });
  assert.deepEqual(t.body.variables, ['1', '2']);
  assert.deepEqual(t.buttons, [
    { index: 0, type: 'url', text: 'Ver oferta', needsValue: true, variable: '1' },
    { index: 1, type: 'copy_code', text: '', needsValue: true, variable: null },
    { index: 2, type: 'quick_reply', text: 'Parar', needsValue: false, variable: null },
  ]);
  assert.equal(t.supported, true); assert.equal(t.unsupportedReason, null);
});

test('(b) NAMED com header TEXT {{loja}} e body {{nome}}', () => {
  const t = parseTemplate({
    name: 'boas_vindas', language: 'pt_BR', category: 'UTILITY', parameter_format: 'NAMED',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Novidades da {{loja}}' },
      { type: 'BODY', text: 'Olá {{nome}}, tudo bem? {{nome}}' },
      { type: 'BUTTONS', buttons: [{ type: 'PHONE_NUMBER', text: 'Ligar', phone_number: '+5521999990000' }, { type: 'URL', text: 'Site', url: 'https://loja.com' }] },
    ],
  });
  assert.equal(t.parameterFormat, 'NAMED');
  assert.deepEqual(t.header, { type: 'text', variables: ['loja'] });
  assert.deepEqual(t.body.variables, ['nome']);
  assert.deepEqual(t.buttons.map(b => [b.type, b.needsValue]), [['phone', false], ['url', false]]);
  assert.equal(t.supported, true);
});

test('(c) header VIDEO não é suportado', () => {
  const t = parseTemplate({ name: 'video', language: 'en_US', category: 'MARKETING', components: [{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'Veja' }] });
  assert.equal(t.header.type, 'video');
  assert.equal(t.supported, false);
  assert.equal(t.unsupportedReason, 'Cabeçalho de vídeo ainda não suportado');
  assert.deepEqual(t.buttons, []);
  const doc = parseTemplate({ name: 'doc', components: [{ type: 'HEADER', format: 'DOCUMENT' }] });
  assert.equal(doc.unsupportedReason, 'Cabeçalho de documento ainda não suportado');
  assert.equal(parseTemplate({ name: 'sem', components: [{ type: 'BODY', text: 'x' }] }).header.type, 'none');
});
