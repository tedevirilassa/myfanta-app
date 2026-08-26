// Importa un CSV calendario nel DB (tabella botteghino_calendario) per una stagione
// e per un trofeo/competizione. Sostituisce SOLO le partite di quel trofeo,
// preservando lo stato "accreditato" delle partite già pagate.
//
// Uso:
//   node scripts/import-botteghino-csv.js [stagione] [competizione] [importo] [percorso-csv] [ospiteIncluso]
//   (default: stagione 2026-2027, competizione Campionato, importo 2,
//    percorso src/data/calendario-botteghino.csv, ospiteIncluso 0)
//   ospiteIncluso = 1 → stesso premio anche alla squadra ospite (casa + ospite)
'use strict';
require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { PrismaClient } = require("@prisma/client");
const { PrismaPg }     = require("@prisma/adapter-pg");
const { Pool }         = require("pg");
const { parseCsv }     = require("../src/data/calendario-botteghino");

const keyOf = (r) => `${r.data}|${r.casa}|${r.competizione}`;

async function main() {
  const stagione = process.argv[2] || "2026-2027";
  const competizione = (process.argv[3] || "Campionato").trim();
  const importoStr = String(process.argv[4] || "2");
  const csvPath  = process.argv[5] || path.join(__dirname, "..", "src", "data", "calendario-botteghino.csv");
  const ospiteIncluso = (process.argv[6] || "0") === "1";

  const text = fs.readFileSync(csvPath, "utf8");
  const righe = parseCsv(text);
  if (!righe.length) throw new Error("Nessuna riga valida nel CSV: " + csvPath);

  // Il form/CLI è autorevole per competizione, importo e flag ospite
  for (const r of righe) {
    r.competizione  = competizione;
    r.importo       = importoStr;
    r.ospiteIncluso = ospiteIncluso;
  }

  // Dedup su [data|casa|competizione]
  const uniche = [];
  const viste = new Set();
  for (const r of righe) {
    const k = keyOf(r);
    if (viste.has(k)) continue;
    viste.add(k);
    uniche.push(r);
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  await prisma.$transaction(async (tx) => {
    // Merge SOLO sul trofeo caricato: gli altri trofei restano intatti
    const esistenti = await tx.botteghinoCalendario.findMany({ where: { stagione, competizione } });
    const byKey = new Map(esistenti.map((e) => [keyOf(e), e]));

    for (const r of uniche) {
      const k = keyOf(r);
      const e = byKey.get(k);
      if (e) {
        await tx.botteghinoCalendario.update({
          where: { id: e.id },
          data:  { giornata: r.giornata, ospite: r.ospite, importo: r.importo, ospiteIncluso: r.ospiteIncluso },
        });
      } else {
        await tx.botteghinoCalendario.create({
          data: { stagione, competizione: r.competizione, importo: r.importo, giornata: r.giornata, casa: r.casa, ospite: r.ospite, data: r.data, ospiteIncluso: r.ospiteIncluso },
        });
      }
    }

    // Elimina le partite di QUESTO trofeo non più presenti nel nuovo CSV
    const newKeys = new Set(uniche.map(keyOf));
    const toDelete = esistenti.filter((e) => !newKeys.has(keyOf(e))).map((e) => e.id);
    if (toDelete.length) {
      await tx.botteghinoCalendario.deleteMany({ where: { id: { in: toDelete } } });
    }
  });

  await prisma.parametro.upsert({
    where:  { chiave: "botteghino_stagione" },
    update: { valore: stagione },
    create: { chiave: "botteghino_stagione", valore: stagione, descrizione: "Stagione del calendario botteghino caricato (es. 2026-2027)" },
  });

  const totali = await prisma.botteghinoCalendario.count({ where: { stagione } });
  const totaliTrofeo = await prisma.botteghinoCalendario.count({ where: { stagione, competizione } });
  const daAccreditare = await prisma.botteghinoCalendario.count({ where: { stagione, accreditato: false } });
  console.log(`[import-botteghino] Stagione ${stagione} · Trofeo "${competizione}" (${importoStr}M, ospiteIncluso=${ospiteIncluso ? 'SÌ' : 'no'}): ${uniche.length} righe importate · ${totaliTrofeo} di questo trofeo · ${totali} totali · ${daAccreditare} da accreditare`);

  await prisma.$disconnect();
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
