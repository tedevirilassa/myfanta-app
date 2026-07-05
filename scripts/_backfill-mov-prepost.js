// scripts/_backfill-mov-prepost.js
// Backfill retroattivo delle colonne creditiPre / creditiPost su
// movimenti_finanziari, limitato ai record creati da ieri (inizio giornata)
// in poi. Fonte: campo `dettaglio` del Log collegato via logId, che contiene
// già pre.crediti / post.crediti da modificaCreditiTeam.
"use strict";

require("dotenv").config();
const prisma = require("../src/lib/prisma");

function startOfYesterday() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  d.setHours(0, 0, 0, 0);
  return d;
}

(async () => {
  const cutoff = startOfYesterday();
  console.log(`→ Backfill movimenti creati da ${cutoff.toISOString()} in poi`);

  const rows = await prisma.movimentoFinanziario.findMany({
    where: {
      createdAt: { gte: cutoff },
      OR: [{ creditiPre: null }, { creditiPost: null }],
    },
    include: { log: { select: { id: true, dettaglio: true } } },
    orderBy: { id: "asc" },
  });
  console.log(`  → ${rows.length} movimenti candidati.`);

  let ok = 0, skip = 0, err = 0;

  for (const r of rows) {
    if (!r.log || !r.log.dettaglio) {
      skip++;
      console.log(`  · #${r.id} skip: log/dettaglio mancante`);
      continue;
    }
    let pre = null, post = null;
    try {
      const d = JSON.parse(r.log.dettaglio);
      pre  = d?.pre?.crediti;
      post = d?.post?.crediti;
    } catch (e) {
      err++;
      console.log(`  · #${r.id} ERR parse dettaglio: ${e.message}`);
      continue;
    }
    if (pre == null || post == null) {
      skip++;
      console.log(`  · #${r.id} skip: pre/post non presenti nel log`);
      continue;
    }
    await prisma.movimentoFinanziario.update({
      where: { id: r.id },
      data:  { creditiPre: pre, creditiPost: post },
    });
    ok++;
  }

  console.log(`\n✅ Backfill completato: ok=${ok} skip=${skip} err=${err}`);
  await prisma.$disconnect();
})().catch((e) => {
  console.error("❌", e.message);
  process.exit(1);
});
