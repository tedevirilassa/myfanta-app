require("dotenv").config();
const p = require("../src/lib/prisma");

(async () => {
  const contratti = await p.contratto.findMany({
    where: {
      valido: true,
      tipo: "Acquisto",
      OR: [{ importoOperazione: null }, { importoOperazione: 0 }],
    },
    include: {
      giocatore: { select: { nome: true, valore: true } },
      fantaTeam: { select: { id: true, nome: true, user: { select: { email: true, nickname: true } } } },
    },
    orderBy: { id: "asc" },
  });

  console.log(`Contratti Acquisto validi con importoOperazione null/0: ${contratti.length}`);
  console.log("");
  console.log("ID     | Giocatore                 | Team                  | dataStipula | dataFine | durata | valore | prezzoAcq | importoOp | stip 10% suggerito");
  for (const c of contratti) {
    const val = c.valoreGiocatore != null ? Number(c.valoreGiocatore) : null;
    const suggested = val != null ? (val * 0.10).toFixed(2) : "?";
    const importoOp = c.importoOperazione == null ? "null" : String(c.importoOperazione);
    console.log(
      `#${String(c.id).padEnd(5)}| ${(c.giocatore.nome||"?").padEnd(26)}| ${(c.fantaTeam.nome||"?").padEnd(22)}| ${(c.dataStipula||"?").padEnd(12)}| ${(c.dataFine||"?").padEnd(9)}| ${String(c.durataContratto).padStart(6)} | ${val!=null?val.toFixed(2).padStart(6):" ?    "} | ${c.prezzoAcquisto!=null?Number(c.prezzoAcquisto).toFixed(2).padStart(9):" ?       "} | ${importoOp.padStart(9)} | ${suggested.padStart(7)}`
    );
  }

  await p.$disconnect();
})();
