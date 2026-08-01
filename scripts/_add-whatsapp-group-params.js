'use strict';
require('dotenv').config();
const { Client } = require('pg');

async function run() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  const params = [
    { chiave: 'whatsapp_groups_cache',      valore: '[]',  descrizione: 'JSON array [{id, name}] dei gruppi WhatsApp disponibili. Aggiornato da /admin/whatsapp/refresh-groups.' },
    { chiave: 'whatsapp_group_mercato',      valore: '',   descrizione: 'ID gruppo WhatsApp per notifiche mercato P2P (trasferimenti, riepilogo settimanale). Fallback su whatsapp_group_id.' },
    { chiave: 'whatsapp_group_asta',         valore: '',   descrizione: 'ID gruppo WhatsApp per notifiche asta (nomination, invio offerte). Fallback su whatsapp_group_id.' },
    { chiave: 'whatsapp_group_gestione_rosa', valore: '', descrizione: 'ID gruppo WhatsApp per notifiche gestione rosa (tagli, svincoli). Fallback su whatsapp_group_id.' },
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
