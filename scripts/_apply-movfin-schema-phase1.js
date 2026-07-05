// scripts/_apply-movfin-schema-phase1.js
// Fase 1 · Fondazione dati:
//  · Aggiunge colonne creditiPre / creditiPost a movimenti_finanziari (nullable)
//  · Aggiunge nuovi valori all'enum CausaleFinanziaria
// Idempotente: usa IF NOT EXISTS / DO $$ EXISTS-check.
"use strict";

require("dotenv").config();
const { Client } = require("pg");

const STATEMENTS = [
  {
    label: "MF: add column creditiPre",
    sql:   `ALTER TABLE "movimenti_finanziari" ADD COLUMN IF NOT EXISTS "creditiPre"  DECIMAL(10,2)`,
  },
  {
    label: "MF: add column creditiPost",
    sql:   `ALTER TABLE "movimenti_finanziari" ADD COLUMN IF NOT EXISTS "creditiPost" DECIMAL(10,2)`,
  },
  ...[
    "TRASFERIMENTO_P2P_ACQUISTO",
    "TRASFERIMENTO_P2P_VENDITA",
    "ATTIVAZIONE_DIFFERITO",
    "ACQUISTO_ASTA",
    "PREMIO_CLASSIFICA",
    "AGGIUSTAMENTO_MANUALE",
    "SVINCOLO_RIMBORSO_CLAUSOLA",
  ].map((val) => ({
    label: `ENUM: add ${val}`,
    sql: `
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_enum
          WHERE enumtypid = '"CausaleFinanziaria"'::regtype
            AND enumlabel = '${val}'
        ) THEN
          ALTER TYPE "CausaleFinanziaria" ADD VALUE '${val}';
        END IF;
      END $$`,
  })),
];

(async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  console.log("→ Connesso al DB");
  try {
    for (const s of STATEMENTS) {
      process.stdout.write(`  · ${s.label} ... `);
      await client.query(s.sql);
      console.log("OK");
    }
    console.log("\n✅ Fase 1 DDL applicata.");
  } catch (e) {
    console.error(`\n❌ Errore: ${e.message}`);
    process.exit(1);
  } finally {
    await client.end();
  }
})();
