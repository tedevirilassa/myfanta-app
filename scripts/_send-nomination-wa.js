'use strict';
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const noms = await prisma.nomination.findMany({
    where: {
      status: { in: ['PENDING', 'COMPLETED'] },
      user: { nickname: { in: ['Giulio', 'Marco'] } },
    },
    include: {
      user: { select: { id: true, nickname: true, fantaTeam: { select: { nome: true } } } },
      giocatore: { select: { nome: true, ruolo: true } },
    },
    orderBy: [{ auctionDate: 'desc' }, { user: { nickname: 'asc' } }],
  });

  if (!noms.length) {
    console.log('Nessuna nomination trovata per Giulio o Marco (status PENDING/CONFIRMED).');
    return;
  }

  // Raggruppa per nominator
  const byUser = {};
  for (const n of noms) {
    const key = n.user.nickname;
    if (!byUser[key]) byUser[key] = { user: n.user, giocatori: [] };
    byUser[key].giocatori.push({ nome: n.giocatore.nome, ruolo: n.giocatore.ruolo });
  }

  for (const [nick, data] of Object.entries(byUser)) {
    const nomi  = data.giocatori.map(g => g.nome);
    const multi = nomi.length > 1;
    const nomList = multi ? nomi.slice(0, -1).join(', ') + ' e ' + nomi[nomi.length - 1] : nomi[0];
    const msg = multi
      ? `🎯 NOMINATION IN! *${nick}* ha messo sul piatto *${nomi.length} giocatori*: ${nomList}\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`
      : `🎯 NOMINATION IN! *${nick}* ha nominato *${nomi[0]}* per l'asta!\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`;
    console.log(`\n--- ${nick} (${data.user.fantaTeam?.nome}) ---`);
    console.log('Messaggio:', msg);
  }

  // Chiedi conferma prima di inviare
  const whatsapp = require('../src/services/whatsapp.service');
  if (!whatsapp.isReady()) {
    console.log('\nWhatsApp non pronto — impossibile inviare.');
    return;
  }

  for (const [nick, data] of Object.entries(byUser)) {
    const nomi  = data.giocatori.map(g => g.nome);
    const multi = nomi.length > 1;
    const nomList = multi ? nomi.slice(0, -1).join(', ') + ' e ' + nomi[nomi.length - 1] : nomi[0];
    const msg = multi
      ? `🎯 NOMINATION IN! *${nick}* ha messo sul piatto *${nomi.length} giocatori*: ${nomList}\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`
      : `🎯 NOMINATION IN! *${nick}* ha nominato *${nomi[0]}* per l'asta!\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`;
    await whatsapp.sendToGroup(msg, 'fine_nomination');
    console.log(`[OK] Messaggio inviato per ${nick}`);
    await new Promise(r => setTimeout(r, 1500));
  }
}

main()
  .catch(e => { console.error('[ERRORE]', e.message); process.exit(1); })
  .finally(() => prisma.$disconnect().then(() => pool.end()));
