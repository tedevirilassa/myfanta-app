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

const GIORNI_PRELAZIONE = 7;

/**
 * Per ogni giocatore nella lista `rientrati`, controlla se esiste un
 * contratto fanta ancora "vivo" (valido=false ma dataFine futura) e, in caso
 * positivo e se c'è una finestra di mercato aperta, crea una prelazione e
 * notifica il presidente.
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

      // Crea prelazione (se non ne esiste già una PENDING per questo giocatore+team)
      const esistente = await prisma.prelazione.findFirst({
        where: { giocatoreId: g.id, fantaTeamId: c.fantaTeamId, stato: 'PENDING' },
      });
      if (esistente) continue; // prelazione già attiva, non duplicare

      const scadenzaAt = new Date();
      scadenzaAt.setDate(scadenzaAt.getDate() + GIORNI_PRELAZIONE);

      await prisma.prelazione.create({
        data: {
          giocatoreId:     g.id,
          fantaTeamId:     c.fantaTeamId,
          userId:          user.id,
          contrattoPrecId: c.id,
          scadenzaAt,
          stato:           'PENDING',
        },
      });

      const dataFineStr = c.dataFine
        ? new Date(c.dataFine).toLocaleDateString('it-IT', { month: '2-digit', year: 'numeric' })
        : '?';
      const scadenzaStr = scadenzaAt.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });

      const bannerMsg =
        `🔄 ${g.nome} è rientrato in Serie A (${g.squadra})! ` +
        `Avevi un contratto con lui fino a ${dataFineStr}. ` +
        `Hai diritto di prelazione esclusiva fino al ${scadenzaStr} (${finestra.nome}).`;

      const subject = `🔄 ${g.nome} è tornato in Serie A — diritto di prelazione`;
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
          Hai diritto di <strong>prelazione esclusiva</strong>: nessun altro presidente
          potrà nominare ${g.nome} fino al <strong>${scadenzaStr}</strong>.
        </p>
        <p>
          Entro quella data puoi nominarlo normalmente dalla pagina nomination —
          il sistema ti darà accesso esclusivo. Trascorsi i 7 giorni senza che tu
          lo nomini, il diritto decade e chiunque potrà nominarlo.
        </p>
        <p>
          <a href="https://legamanageriale.it/fanta/nominations">Vai alla pagina nomination</a>
        </p>
      `;

      // Banner persistente
      createNotificaBanner(user.id, bannerMsg, '/fanta/nominations').catch(() => {});

      // Email
      sendNotifEmailToMany([user.id], subject, html);

      console.log(`[riscatto-rientro] Prelazione creata per ${user.email} su ${g.nome} (scade ${scadenzaStr})`);
    }
  }
}

/**
 * Restituisce la prelazione PENDING attiva per un dato giocatore (se esiste
 * e non è scaduta). Auto-decada le prelazioni scadute come effetto collaterale.
 * @param {number} giocatoreId
 * @returns {Promise<object|null>}
 */
async function getPrelazioneAttiva(giocatoreId, client = prisma) {
  const ora = new Date();

  // Auto-decade le prelazioni PENDING scadute per questo giocatore
  await client.prelazione.updateMany({
    where: { giocatoreId, stato: 'PENDING', scadenzaAt: { lt: ora } },
    data:  { stato: 'DECADUTA' },
  });

  return client.prelazione.findFirst({
    where: { giocatoreId, stato: 'PENDING', scadenzaAt: { gte: ora } },
  });
}

/**
 * Marca una prelazione come ESERCITATA (chiamato quando il titolare nomina
 * il giocatore durante il periodo di prelazione).
 * @param {number} prelazioneId
 * @param {object} [client] - client Prisma (tx o globale)
 */
async function esercitaPrelazione(prelazioneId, client = prisma) {
  return client.prelazione.update({
    where: { id: prelazioneId },
    data:  { stato: 'ESERCITATA' },
  });
}

module.exports = { checkRientriAndNotify, getPrelazioneAttiva, esercitaPrelazione };
