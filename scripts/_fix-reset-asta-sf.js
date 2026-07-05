'use strict';
/**
 * Correzione: per ogni fantaTeam affected dal reset, ripristina la SF ai
 * valori sfPre della proposta con id MINORE (quella creata per prima), che
 * corrisponde allo stato "pre-asta" del team.
 *
 * NOTE: si basa sui log 'reset-manuale-admin' scritti dallo script
 *       _reset-pending-proposte-asta.js. Legge sfPre da lì.
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');

const APPLY = process.argv.includes('--apply');

async function main() {
  // Recupera tutti i log reset-manuale scritti nell'ultima ora
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const logs = await prisma.log.findMany({
    where: { entita: 'proposta_contratto_asta', azione: 'UPDATE', createdAt: { gte: since } },
    orderBy: { entitaId: 'asc' },
  });

  // Aggrega per sfId → tieni sfPre della proposta con entitaId MINORE
  const bySf = new Map(); // sfId → { sfPre, propostaId }
  for (const l of logs) {
    let d;
    try { d = JSON.parse(l.dettaglio); } catch { continue; }
    if (d.tipo !== 'reset-manuale-admin') continue;
    const sfId = d.sfIdRipristinata;
    if (!sfId) continue;
    if (!bySf.has(sfId)) {
      bySf.set(sfId, { sfPre: d.sfPre, propostaId: l.entitaId });
    }
  }

  console.log(`SF da correggere: ${bySf.size}`);
  for (const [sfId, v] of bySf) {
    const cur = await prisma.situazioneFinanziaria.findUnique({ where: { id: sfId } });
    console.log(`  sf#${sfId}  attuale c=${cur.crediti}/p=${cur.patrimonio}/s=${cur.stipendi}  →  target (da proposta #${v.propostaId}) c=${v.sfPre.crediti}/p=${v.sfPre.patrimonio}/s=${v.sfPre.stipendi}`);
  }

  if (!APPLY) {
    console.log('\nDRY-RUN. Rilancia con --apply per correggere.');
    await prisma.$disconnect();
    return;
  }

  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN', isActive: true } });
  const adminId = admin?.id || 1;

  for (const [sfId, v] of bySf) {
    await prisma.$transaction(async (tx) => {
      const pre = await tx.situazioneFinanziaria.findUnique({ where: { id: sfId } });
      await tx.situazioneFinanziaria.update({
        where: { id: sfId },
        data:  {
          crediti:    v.sfPre.crediti,
          patrimonio: v.sfPre.patrimonio,
          stipendi:   v.sfPre.stipendi,
        },
      });
      await tx.log.create({
        data: {
          azione:    'UPDATE',
          entita:    'situazione_finanziaria',
          entitaId:  sfId,
          dettaglio: JSON.stringify({
            tipo:   'fix-reset-asta-sf',
            motivo: 'correzione ordine ripristino sfPre',
            sfPre:  { crediti: pre.crediti, patrimonio: pre.patrimonio, stipendi: pre.stipendi },
            sfPost: v.sfPre,
          }),
          adminId,
        },
      });
    });
    console.log(`  ✓ sf#${sfId} corretta`);
  }

  await prisma.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
