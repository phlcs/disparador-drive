'use strict';
// Cifra do token da Meta (AES-256-GCM). Formato salvo: "v1:<iv hex>:<tag hex>:<cifra hex>".
const crypto = require('node:crypto');

const KEY_ERROR = 'TOKEN_ENC_KEY ausente ou inválida: defina 64 caracteres hexadecimais (32 bytes). Gere com: openssl rand -hex 32';
let key;

function getKey() {
  if (key) return key;
  const hex = String(process.env.TOKEN_ENC_KEY || '');
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(KEY_ERROR);
  key = Buffer.from(hex, 'hex');
  return key;
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('hex'), cipher.getAuthTag().toString('hex'), data.toString('hex')].join(':');
}

function decrypt(stored) {
  const [version, iv, tag, data] = String(stored || '').split(':');
  if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('Token salvo em formato desconhecido.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'hex')), decipher.final()]).toString('utf8');
}

const last4 = token => String(token).slice(-4);

module.exports = { getKey, encrypt, decrypt, last4 };
