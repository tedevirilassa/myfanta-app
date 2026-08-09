// scripts/_check-mrdownload-rosa.js
require("dotenv").config();
const prisma = require("../src/lib/prisma");

(async () => {
  const user = await prisma.user.findFirst({
    where: { email: { contains: "mrdownload", mode: "insensitive" } },
  });
  if (!user) { console.log("user mrdownload non trovato"); process.exit(1); }
  const teams = await prisma.fantaTeam.findMany({ where: { userId: user.id } });
  console.log(`user #${user.id} ${user.email} → team: ${teams.map(t=>t.nome).join(", ") || "-"}`);
  for (const team of teams) {
    console.log("");
    console.log(`═══ Team #${team.id} ${team.nome} ═══`);
    const rosa = await prisma.rosaGiocatore.findMany({
      where: { fantaTeamId: team.id },
      include: { giocatore: { select: { id: true, nome: true } } },
      orderBy: { id: "asc" },
    });
    console.log(`Rosa: ${rosa.length} giocatori`);

    // Contratti validi del team
    const contratti = await prisma.contratto.findMany({
      where: { fantaTeamId: team.id, valido: true },
      include: { giocatore: { select: { id: true, nome: true } } },
      orderBy: { id: "asc" },
    });
    console.log(`Contratti validi: ${contratti.length}`);

    // Movimenti stipendio pluriennale recenti per il team
    const lookback = new Date(); lookback.setDate(lookback.getDate() - 45);
    const mov = await prisma.movimentoFinanziario.findMany({
      where: {
        fantaTeamId: team.id,
        causale: "PAGAMENTO_STIPENDIO_PLURIENNALE",
        createdAt: { gte: lookback },
      },
    });
    const idsPagati = new Map();
    for (const m of mov) {
      let ctx = {}; try { ctx = JSON.parse(m.contesto || "{}"); } catch {}
      if (ctx.contrattoId) idsPagati.set(ctx.contrattoId, { movId: m.id, ctx, importo: Number(m.importo) });
    }
    console.log(`Movimenti stipendio pluriennale ultimi 45gg: ${mov.length}`);

    console.log("");
    console.log("Giocatore                     | contrattoId | tipo       | dataStipula | dataFine | importoOp | stipPagato");
    for (const r of rosa) {
      const c = contratti.find(cc => cc.giocatoreId === r.giocatoreId);
      const paid = c ? idsPagati.get(c.id) : null;
      const nome = r.giocatore.nome.padEnd(28);
      if (!c) {
        console.log(`${nome} | (nessun contratto valido!)`);
        continue;
      }
      const importoOp = c.importoOperazione != null ? Number(c.importoOperazione).toFixed(2) : "?";
      const stipStr = paid ? `-${paid.importo.toFixed(2)}` : "❌ NON PAGATO";
      console.log(`${nome} | #${String(c.id).padEnd(9)} | ${(c.tipo||"?").padEnd(10)} | ${(c.dataStipula||"?").padEnd(11)} | ${(c.dataFine||"?").padEnd(8)} | ${importoOp.padStart(8)} | ${stipStr}`);
    }
  }
  await prisma.$disconnect();
})();
