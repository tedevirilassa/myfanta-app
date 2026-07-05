"use strict";
require("dotenv").config();
const prisma = require("../src/lib/prisma");
(async () => {
  const rows = await prisma.movimentoFinanziario.findMany({
    orderBy: { id: "desc" },
    take: 6,
    select: { id: true, causale: true, importo: true, creditiPre: true, creditiPost: true, createdAt: true },
  });
  for (const r of rows) {
    console.log(`#${r.id} ${r.causale.padEnd(35)} importo=${String(r.importo).padStart(9)} pre=${String(r.creditiPre).padStart(9)} post=${String(r.creditiPost).padStart(9)}  ${r.createdAt.toISOString()}`);
  }
  await prisma.$disconnect();
})();
