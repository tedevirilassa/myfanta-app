'use strict';
require('dotenv').config();
const { Client } = require('pg');

async function run() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  const params = [
    { chiave: 'whatsapp_enabled', valore: 'false', descrizione: 'Abilita l\'invio di notifiche WhatsApp (true/false)' },
    { chiave: 'whatsapp_group_id', valore: '', descrizione: 'ID del gruppo WhatsApp destinatario delle notifiche (es. 120363XXXXXXXX@g.us). Recuperabile da /admin/whatsapp' },
  ];

  for (const p of params) {
    const exists = await client.query('SELECT id FROM parametri WHERE chiave = $1', [p.chiave]);
    if (exists.rows.length === 0) {
      await client.query(
        'INSERT INTO parametri (chiave, valore, descrizione, "createdAt", "updatedAt") VALUES ($1, $2, $3, NOW(), NOW())',
        [p.chiave, p.valore, p.descrizione]
      );
      console.log(`Parametro inserito: ${p.chiave}`);
    } else {
      console.log(`Parametro già esistente (skip): ${p.chiave}`);
    }
  }

  await client.end();
  console.log('Done.');
}

run().catch(err => { console.error(err.message); process.exit(1); });
