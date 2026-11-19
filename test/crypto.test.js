'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const KEY = 'a'.repeat(64);

test('cifra e decifra no formato v1:iv:tag:cifra', () => {
  process.env.TOKEN_ENC_KEY = KEY;
  const c = require('../src/crypto');
  const enc = c.encrypt('EAAG-token-secreto-1234');
  assert.match(enc, /^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  assert.ok(!enc.includes('token-secreto'));
  assert.notEqual(c.encrypt('EAAG-token-secreto-1234'), enc, 'IV aleatório');
  assert.equal(c.decrypt(enc), 'EAAG-token-secreto-1234');
  const [v, iv, tag, data] = enc.split(':');
  const tampered = [v, iv, tag, (data[0] === '0' ? '1' : '0') + data.slice(1)].join(':');
  assert.throws(() => c.decrypt(tampered));
  assert.equal(c.last4('EAAG-token-secreto-1234'), '1234');
});

test('app não sobe sem TOKEN_ENC_KEY válida', () => {
  for (const value of [undefined, '', 'abc', 'g'.repeat(64), 'a'.repeat(63)]) {
    const env = { ...process.env, PORT: '0', DATABASE_URL: 'postgres://ninguem@127.0.0.1:1/x' };
    delete env.TOKEN_ENC_KEY;
    if (value !== undefined) env.TOKEN_ENC_KEY = value;
    const r = spawnSync(process.execPath, [require('node:path').join(__dirname, '..', 'src', 'server.js')], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 1, `deveria sair com 1 para ${JSON.stringify(value)}`);
    assert.match(r.stderr, /TOKEN_ENC_KEY ausente ou inválida/);
    assert.ok(!r.stdout.includes('ouvindo'));
  }
});
