'use strict';
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
pool.on('error', err => console.error('Postgres (cliente ocioso):', err.message));

module.exports = pool;
