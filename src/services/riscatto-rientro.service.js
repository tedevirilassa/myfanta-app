// src/services/riscatto-rientro.service.js
// Quando un giocatore che era uscito dalla Serie A (active=false) ritorna
// (active=true, rilevato dallo scraping), controlla se qualche presidente
// aveva ancora un contratto valido con lui (valido=false, dataFine futura).
// Se siamo in una finestra di mercato, notifica quel presidente del diritto
// di riscatto senza asta.

'use strict';

const prisma = require('../lib/prisma');
const parametriService = require('./parametri.service');

// ── helpers ───────────────────────────────────────────────────────────────────

/** Restituisce true se `oggi` cade nell'intervallo [inizioStr, fineStr] (GG-MM). */
function _inFinestra(oggi, inizioStr, fineStr) {
  const [giI, meI] = inizioStr.split('-').map(Number);
  const [giF, meF] = fineStr.split('-').map(Number);
  const n  = (oggi.getMonth() + 1) * 100 + oggi.getDate();
  const nI = meI * 100 + giI;
  const nF = meF * 100 + giF;
  if (nI <= nF) return n >= nI && n <= nF;
  return n >= nI || n <= nF; // finestra a cavallo di capodanno
}

/** Restituisce il nome della finestra aperta oggi, o null. */
async function _finestraAperta() {
  const params = await parametriService.getAll();
  const oggi = new Date();
  const finestre = [
    { nome: 'Mercato estivo',    i: params.mercato_estivo_inizio    || '01-07', f: params.mercato_estivo_fine    || '15-09' },
    { nome: 'Mercato invernale', i: params.mercato_invernale_inizio || '01-01', f: params.mercato_invernale_fine || '15-02' },
  ];
  return finestre.find(w => _inFinestra(oggi, w.i, w.f)) || null;
}

// ── export principale ─────────────────────────────────────────────────────────

/**
 * Per ogni giocatore nella lista `rientrati`, controlla se esiste un
 * contratto fanta ancora "vivo" (valido=false ma dataFine futura) e, in caso
 * positivo e se c'è una finestra di mercato aperta, notifica il presidente.
 *
 * @param {Array<{id:number, nome:string, squadra:string}>} rientrati
 */
async function checkRientriAndNotify(rientrati) {
  if (!rientrati.length) return;

  const finestra = await _finestraAperta();
  if (!finestra) return; // fuori mercato → nessuna notifica

  const { createNotificaBanner } = require('./notifiche.service');
  const { sendNotifEmailToMany }  = require('./email.service');

  for (const g of rientrati) {
    // Cerca contratti con valido=false e dataFine ancora futura
    // (= contratto non scaduto naturalmente, decaduto per inattività giocatore)
    const contratti = await prisma.contratto.findMany({
      where: {
        giocatoreId: g.id,
        valido:      false,
        dataFine:    { gt: new Date() },
      },
      include: {
        fantaTeam: {
          include: { user: { select: { id: true, nickname: true, email: true } } },
        },
      },
    });

    if (!contratti.length) continue;

    for (const c of contratti) {
      const user = c.fantaTeam?.user;
      if (!user) continue;

      const dataFineStr = c.dataFine
        ? new Date(c.dataFine).toLocaleDateString('it-IT', { month: '2-digit', year: 'numeric' })
        : '?';

      const bannerMsg =
        `🔄 ${g.nome} è rientrato in Serie A (${g.squadra})! ` +
        `Avevi un contratto con lui fino a ${dataFineStr}. ` +
        `Puoi riscattarlo senza asta (${finestra.nome}).`;

      const subject = `🔄 ${g.nome} è tornato in Serie A — diritto di riscatto`;
      const html = `
        <p>
          <strong>${g.nome}</strong> è stato acquistato da <strong>${g.squadra}</strong>
          ed è tornato in Serie A.
        </p>
        <p>
          Il tuo team <strong>${c.fantaTeam.nome}</strong> aveva ancora un contratto
          con lui (scadenza: <strong>${dataFineStr}</strong>).
        </p>
        <p>
          Durante la finestra di <strong>${finestra.nome}</strong> puoi esercitare
          il <strong>diritto di riscatto</strong> e riacquistarlo senza asta,
          concordando le condizioni con l'amministratore.
        </p>
        <p>
          <a href="/fanta/nominations">Vai alla pagina nomination / mercato</a>
          per maggiori informazioni.
        </p>
      `;

      // Banner persistente
      createNotificaBanner(user.id, bannerMsg, '/fanta/nominations').catch(() => {});

      // Email
      sendNotifEmailToMany([user.id], subject, html);

      console.log(`[riscatto-rientro] Notificato ${user.email} per ${g.nome} (contratto #${c.id})`);
    }
  }
}

module.exports = { checkRientriAndNotify };
