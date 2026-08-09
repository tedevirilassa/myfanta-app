'use strict';
require('dotenv').config();
const { Client } = require('pg');

async function run() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const { rows } = await client.query(
    "SELECT chiave, valore FROM parametri WHERE chiave LIKE 'whatsapp%' ORDER BY chiave"
  );
  rows.forEach(r => console.log(r.chiave.padEnd(45), r.valore ? JSON.stringify(r.valore) : '(vuoto)'));
  await client.end();
}
run().catch(e => { console.error(e.message); process.exit(1); });
