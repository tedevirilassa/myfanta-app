'use strict';
require('dotenv').config();
const { Client } = require('pg');

async function run() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('ALTER TABLE fantapresidenti ADD COLUMN IF NOT EXISTS "notifWhatsapp" BOOLEAN NOT NULL DEFAULT false');
  await client.query('ALTER TABLE fantapresidenti ADD COLUMN IF NOT EXISTS "whatsappNumber" TEXT');
  console.log('Colonne whatsapp aggiunte con successo.');
  await client.end();
}

run().catch(err => { console.error(err.message); process.exit(1); });
