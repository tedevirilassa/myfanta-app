'use strict';
require('dotenv').config();
const { Client } = require('pg');

async function run() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  // Rimuovi i vecchi parametri generici (sostituiti da quelli specifici)
  const OLD = ['whatsapp_group_mercato', 'whatsapp_group_asta'];
  for (const chiave of OLD) {
    await client.query('DELETE FROM parametri WHERE chiave = $1', [chiave]);
    console.log(`Parametro rimosso: ${chiave}`);
  }

  const params = [
    { chiave: 'whatsapp_group_offerta_mercato',    valore: '', descrizione: 'Gruppo WA — offerta di mercato P2P accettata. Fallback su whatsapp_group_id.' },
    { chiave: 'whatsapp_group_aggiudicazioni_asta', valore: '', descrizione: 'Gruppo WA — riepilogo aggiudicazioni offerte asta (invio offerte da parte dei presidenti). Fallback su whatsapp_group_id.' },
    { chiave: 'whatsapp_group_fine_nomination',    valore: '', descrizione: 'Gruppo WA — fine tempo massimo nomination (nomination inviate + chiusura finestra). Fallback su whatsapp_group_id.' },
    { chiave: 'whatsapp_group_fine_offerte',       valore: '', descrizione: 'Gruppo WA — fine tempo massimo offerte / comunicazione password. Fallback su whatsapp_group_id.' },
    { chiave: 'whatsapp_group_acquisto_p2p',       valore: '', descrizione: 'Gruppo WA — acquisto P2P completato + riepilogo settimanale. Fallback su whatsapp_group_id.' },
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
