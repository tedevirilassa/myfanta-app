'use strict';
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { sendNotifEmail } = require('../src/services/email.service');
const { createNotificaBanner } = require('../src/services/notifiche.service');

async function main() {
  // Carica dati contratto Palestra
  const c = await prisma.contratto.findUnique({
    where: { id: 262 },
    include: {
      giocatore: true,
      fantaTeam: { include: { user: true } },
    },
  });
  if (!c) { console.log('Contratto non trovato'); return; }

  const userId = c.fantaTeam.user?.id;
  if (!userId) { console.log('Nessun user associato al fantateam'); return; }

  const nomeGiocatore    = c.giocatore.nome;
  const rimborso         = c.tipo === 'Acquisto' && c.giocatore.valore ? Number(c.giocatore.valore) : 0;
  const testoRimborso    = rimborso > 0
    ? `Recuperati <strong>${rimborso} crediti</strong> (valore TM).`
    : 'Nessun rimborso (contratto non Acquisto).';

  console.log(`Invio notifiche per: ${nomeGiocatore} | userId: ${userId} | rimborso: ${rimborso} cr`);
  console.log(`Presidente: ${c.fantaTeam.user.email} | Team: ${c.fantaTeam.nome}`);

  // Email
  const emailResult = await sendNotifEmail(
    userId,
    `⚽ Svincolo automatico: ${nomeGiocatore}`,
    `<p>Il giocatore <strong>${nomeGiocatore}</strong> (${c.giocatore.ruolo} - ${c.giocatore.squadra || '—'})
     è stato <strong>svincolato automaticamente</strong> perché non è più presente nella rosa
     di nessuna squadra di Serie A.</p>
     <p>${testoRimborso}</p>
     ${rimborso > 0 ? `<p>I tuoi crediti disponibili sono stati aggiornati di conseguenza.</p>` : ''}
     <p style="color:#666;font-size:.9em;">Operazione eseguita dall'amministratore.
     Per contestazioni contatta il commissioner.</p>`
  );
  console.log('Email result:', JSON.stringify(emailResult));

  // Banner
  const msgBanner = rimborso > 0
    ? `🚪 Svincolato ${nomeGiocatore} — recuperati ${rimborso} crediti`
    : `🚪 Svincolato ${nomeGiocatore} (nessun rimborso)`;
  const bannerResult = await createNotificaBanner(userId, msgBanner, '/fanta/movimenti');
  console.log('Banner result:', JSON.stringify(bannerResult));
}

main().catch(e => console.error(e.message)).finally(() => prisma.$disconnect());
