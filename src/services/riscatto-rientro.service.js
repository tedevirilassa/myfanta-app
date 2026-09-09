// src/services/riscatto-rientro.service.js
// Quando un giocatore che era uscito dalla Serie A (active=false) ritorna
// (active=true, rilevato dallo scraping), controlla se qualche presidente
// aveva ancora un contratto valido con lui (valido=false, dataFine futura).
// Se siamo in una finestra di mercato, crea una Prelazione + PropostaRiscatto
// e notifica il presidente con un link diretto alla pagina di conferma.

'use strict';

const prisma = require('../lib/prisma');
const parametriService = require('./parametri.service');

const APP_URL = process.env.APP_URL || 'https://legamanageriale.it';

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

/** Calcola la percentuale stipendio in base al mese corrente. */
function _getStipendioParam(oggi, params) {
  const mm   = oggi.getMonth() + 1;
  const invI = parseInt((params.mercato_invernale_inizio || '01-01').split('-')[1], 10) || 1;
  const invF = parseInt((params.mercato_invernale_fine   || '15-02').split('-')[1], 10) || 2;
  return mm >= invI && mm <= invF
    ? parseFloat(params.stipendio_percentuale_invernale || '0.05')
    : parseFloat(params.stipendio_percentuale           || '0.10');
}

// ── export principale ─────────────────────────────────────────────────────────

const GIORNI_PRELAZIONE = 7;

// Prelazione al rientro: il contratto INATTIVO (valido=false) deve avere ancora
// una durata residua di almeno questi mesi per dare diritto di prelazione.
const MESI_RESIDUI_MIN = 4;

/**
 * Per ogni giocatore nella lista `rientrati`, controlla se esiste un
 * contratto fanta INATTIVO (valido=false) con scadenza ancora ad almeno
 * MESI_RESIDUI_MIN mesi da oggi, purché il giocatore non sia di proprietà di
 * un altro presidente; se c'è una finestra di mercato aperta crea una
 * Prelazione e una PropostaRiscatto, poi notifica il presidente con link.
 *
 * @param {Array<{id:number, nome:string, squadra:string}>} rientrati
 */
async function checkRientriAndNotify(rientrati) {
  if (!rientrati.length) return;

  const finestra = await _finestraAperta();
  if (!finestra) return; // fuori mercato → nessuna notifica

  const params = await parametriService.getAll();
  const oggi   = new Date();
  const stipendioPct = _getStipendioParam(oggi, params);

  const { createNotificaBanner } = require('./notifiche.service');
  const { sendNotifEmail }  = require('./email.service');

  for (const g of rientrati) {
    // Regola prelazione al rientro in Serie A:
    //  1. il giocatore è rientrato (è nella lista `rientrati`);
    //  2. il contratto è INATTIVO (valido=false);
    //  3. NON esiste un altro contratto in essere con un altro presidente
    //     (il giocatore non è stato venduto/ad oggi non è di proprietà di
    //     nessuno): se c'è un contratto valido=true è già tesserato → niente
    //     prelazione;
    //  4. la data di scadenza del contratto è successiva ad oggi di almeno
    //     MESI_RESIDUI_MIN (4 mesi).
    const contrattoAttivo = await prisma.contratto.findFirst({
      where: { giocatoreId: g.id, valido: true },
    });
    if (contrattoAttivo) continue; // già di proprietà (es. venduto ad altro presidente)

    // Cerca i contratti INATTIVI (valido=false) con scadenza ancora
    // ≥ oggi + MESI_RESIDUI_MIN. NESSUN filtro su `destinazione`: ciò che conta
    // è solo che il giocatore non sia di un altro presidente (check sopra) e
    // che il contratto abbia una durata residua sufficiente.
    const sogliaFine = new Date();
    sogliaFine.setMonth(sogliaFine.getMonth() + MESI_RESIDUI_MIN);
    const contratti = await prisma.contratto.findMany({
      where: {
        giocatoreId: g.id,
        valido:      false,
        dataFine:    { gte: sogliaFine },
      },
      include: {
        fantaTeam: {
          include: { user: { select: { id: true, nickname: true, email: true } } },
        },
      },
    });

    if (!contratti.length) continue;

    // Valore TM del giocatore per calcolare il costo riscatto
    const giocatoreRec = await prisma.giocatore.findUnique({
      where:  { id: g.id },
      select: { valore: true },
    });
    const valTM       = giocatoreRec?.valore ? Number(giocatoreRec.valore) : 0;
    const stipendio   = Math.round(valTM * stipendioPct * 100) / 100;
    const costoTotale = Math.round((valTM + stipendio) * 100) / 100;
    const dataStipula = `${String(oggi.getMonth() + 1).padStart(2, '0')}-${oggi.getFullYear()}`;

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

      const prelazione = await prisma.prelazione.create({
        data: {
          giocatoreId:     g.id,
          fantaTeamId:     c.fantaTeamId,
          userId:          user.id,
          contrattoPrecId: c.id,
          scadenzaAt,
          stato:           'PENDING',
        },
      });

      // Crea PropostaRiscatto collegata
      await prisma.propostaRiscatto.create({
        data: {
          giocatoreId:    g.id,
          userId:         user.id,
          fantaTeamId:    c.fantaTeamId,
          prelazioneId:   prelazione.id,
          prezzoRiscatto: valTM,
          stipendio,
          costoTotale,
          scadenzaAt,
          dataStipula,
          status:         'PENDING',
        },
      });

      const dataFineStr = c.dataFine || '?';
      const scadenzaStr = scadenzaAt.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
      const costoStr    = costoTotale.toFixed(2);

      const bannerMsg =
        `🔄 ${g.nome} è rientrato in Serie A (${g.squadra})! ` +
        `Avevi un contratto con lui fino a ${dataFineStr}. ` +
        `Hai diritto di prelazione esclusiva fino al ${scadenzaStr} (${finestra.nome}).`;

      const subject = `🔄 ${g.nome} è tornato in Serie A — scegli il riscatto`;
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
          potrà acquisire ${g.nome} fino al <strong>${scadenzaStr}</strong>.
        </p>
        <p>
          È stata preparata una <strong>bozza di riscatto</strong> direttamente a tuo nome.
          Entro quella data puoi scegliere durata del contratto e posizione in rosa —
          senza passare dall'asta.
        </p>
        <p>
          <strong>Costo riscatto stimato: ${costoStr} M</strong>
          (valore TM ${valTM.toFixed(2)} M + stipendio ${stipendio.toFixed(2)} M)
        </p>
        <p>
          <a href="${APP_URL}/fanta/proposte-riscatto">Vai alla pagina riscatto</a>
        </p>
      `;

      // Banner persistente (atteso: garantisce la creazione; rispetta notifBanner)
      try {
        await createNotificaBanner(user.id, bannerMsg, '/fanta/proposte-riscatto');
      } catch (err) {
        console.error(`[riscatto-rientro] Banner fallito per ${user.email} su ${g.nome}: ${err.message}`);
      }

      // Email (attesa: garantisce l'invio; rispetta notifEmail)
      try {
        const res = await sendNotifEmail(user.id, subject, html);
        if (res && res.skipped) {
          console.log(`[riscatto-rientro] Email saltata (preferenza) per ${user.email}`);
        }
      } catch (err) {
        console.error(`[riscatto-rientro] Email fallita per ${user.email} su ${g.nome}: ${err.message}`);
      }

      console.log(`[riscatto-rientro] Prelazione + PropostaRiscatto create per ${user.email} su ${g.nome} (scade ${scadenzaStr})`);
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
 * Marca una prelazione come ESERCITATA e cancella l'eventuale PropostaRiscatto
 * PENDING collegata (chiamato quando il titolare nomina il giocatore).
 * @param {number} prelazioneId
 * @param {object} [client] - client Prisma (tx o globale)
 */
async function esercitaPrelazione(prelazioneId, client = prisma) {
  await client.propostaRiscatto.updateMany({
    where: { prelazioneId, status: 'PENDING' },
    data:  { status: 'CANCELLED' },
  });
  return client.prelazione.update({
    where: { id: prelazioneId },
    data:  { stato: 'ESERCITATA' },
  });
}

module.exports = { checkRientriAndNotify, getPrelazioneAttiva, esercitaPrelazione };
