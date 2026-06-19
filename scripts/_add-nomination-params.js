/**
 * scripts/_add-nomination-params.js
 * Inserisce i 3 parametri del calendario nomination se non esistono già.
 *
 * Usage: node scripts/_add-nomination-params.js
 */
'use strict';

const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });

const PARAMS = [
  {
    chiave:     'nomination_asta_giorno',
    valore:     '1',
    descrizione: "Giorno della settimana in cui si svolge l'asta (0=Dom, 1=Lun, 2=Mar, 3=Mer, 4=Gio, 5=Ven, 6=Sab)",
  },
  {
    chiave:     'nomination_ora_chiusura',
    valore:     '23',
    descrizione: 'Ora di chiusura nomination e apertura offerte (0–23)',
  },
  {
    chiave:     'nomination_max_per_asta',
    valore:     '2',
    descrizione: 'Numero massimo di nomination per presidente per sessione',
  },
];

async function run() {
  const client = await pool.connect();
  try {
    for (const p of PARAMS) {
      const res = await client.query(
        `INSERT INTO "parametri" (chiave, valore, descrizione, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, NOW(), NOW())
         ON CONFLICT (chiave) DO NOTHING
         RETURNING chiave`,
        [p.chiave, p.valore, p.descrizione],
      );
      if (res.rowCount > 0) {
        console.log(`✅ Inserito: ${p.chiave} = ${p.valore}`);
      } else {
        console.log(`ℹ️  Già presente: ${p.chiave}`);
      }
    }
    console.log('\nDone.');
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(err => { console.error(err.message); process.exit(1); });
