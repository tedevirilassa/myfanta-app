'use strict';

// src/services/acquisti-differiti.service.js
// Attivazione degli acquisti d'asta fatti a MERCATO CHIUSO (Art. 20 del regolamento).
//
// Alla decorrenza (apertura della sessione standard: 01/07 o 01/01):
//   1. applica il TAGLIO dichiarato dal presidente (se la rosa era piena);
//   2. calcola lo STIPENDIO sul valore aggiornato (quotazione TM) e lo addebita;
//   3. crea il contratto d'acquisto (dataStipula = MM-YYYY della decorrenza) e
//      inserisce il giocatore in rosa nella categoria scelta alla conferma
//      (se nel frattempo si è riempita → FuoriRosa; se anche quella è piena →
//      RELEASED, nessun rimborso, come per le proposte scadute).
//
// Il PREZZO è già stato pagato al momento dell'aggiudicazione.

const prisma           = require('../lib/prisma');
const parametriService = require('./parametri.service');
const sessioni         = require('./mercato-sessioni.service');
const { modificaCreditiTeam, CAUSALI } = require('./finanze.service');
const { eseguiTaglioCore }      = require('./taglio.service');
const { logAction }    = require('./log.service');
const { createNotificaBanner } = require('./notifiche.service');
const { sendNotifEmail }       = require('./email.service');

const r2 = (n) => Math.round(n * 100) / 100;

/** dataFine contratto dal formato MM-YYYY + durata (stesso algoritmo dei controller asta). */
function calcDataFine(dataStipula, durata, params) {
  const [mm, yyyy] = String(dataStipula).split('-').map(Number);
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
  const fineAnno = mm >= meseInizio ? yyyy + durata : yyyy + durata - 1;
  return '06-' + fineAnno;
}

function _stagione(params) {
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
  const now = new Date();
  const anno = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  return `${anno}-${anno + 1}`;
}

/**
 * Attiva tutti gli acquisti differiti la cui decorrenza è stata raggiunta.
 * @returns {Promise<Array<{propostaId:number, esito:string, messaggio?:string}>>}
 */
async function attivaAcquistiDifferiti({ oggi = new Date(), log = console.log } = {}) {
  const params = await parametriService.getAll();

  const proposte = await prisma.propostaContrattoAsta.findMany({
    where:   { status: 'ACCEPTED_DEFERRED', differitaAl: { lte: oggi } },
    include: {
      giocatore: { select: { id: true, nome: true, ruolo: true, valore: true, eta: true } },
      fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
    orderBy: { differitaAl: 'asc' },
  });

  const esiti = [];
  for (const p of proposte) {
    try {
      const esito = await _attiva(p, params);
      esiti.push({ propostaId: p.id, ...esito });
    } catch (err) {
      log(`[acquisti-differiti] proposta #${p.id} (${p.giocatore.nome}): ${err.message}`);
      esiti.push({ propostaId: p.id, esito: 'ERRORE', messaggio: err.message });
    }
  }
  return esiti;
}

async function _attiva(p, params) {
  const { fantaTeamId, giocatoreId } = p;
  const nickname = p.fantaTeam.user?.nickname || p.fantaTeam.user?.email || '?';
  const dataStipula = sessioni.meseAnno(p.differitaAl);
  const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa || '5', 10);

  // Stipendio: valore aggiornato × % (5% se la decorrenza è invernale, 10% se estiva)
  const ultimaQuot = await prisma.quotazione.findFirst({
    where:   { giocatoreId },
    orderBy: { createdAt: 'desc' },
    select:  { valore: true },
  });
  const valoreAgg = ultimaQuot?.valore != null ? Number(ultimaQuot.valore) : Number(p.giocatore.valore || 0);
  const estiva    = sessioni.isDecorrenzaEstiva(params, p.differitaAl);
  const pct       = parseFloat((estiva ? params.stipendio_percentuale : params.stipendio_percentuale_invernale) || (estiva ? '0.10' : '0.05'));
  const stipendio = r2(valoreAgg * pct);

  const esito = await prisma.$transaction(async (tx) => {
    // ── 1. Taglio dichiarato alla conferma ─────────────────────────────────
    // Usa la STESSA logica del taglio normale (`services/taglio.service.js`):
    // penale di lega = 1 annualità di stipendio per ogni anno di contratto OLTRE
    // il primo (0 penali se resta un solo anno), nessun recupero dello stipendio.
    // Il taglio è obbligatorio per far posto all'acquisto: la penale viene
    // addebitata anche se i crediti non bastano (checkCapienza: false).
    let taglioFatto  = null;
    let taglioInfo   = null;
    if (p.taglioContrattoId) {
      const daTagliare = await tx.contratto.findFirst({
        where:   { id: p.taglioContrattoId, fantaTeamId, valido: true },
        include: { giocatore: true },
      });
      if (daTagliare && daTagliare.giocatoreId !== giocatoreId) {
        const t = await eseguiTaglioCore(daTagliare.id, p.fantaTeam.user?.id || 1, {
          tx,
          contratto:     daTagliare,
          destinazione:  'Taglio mercato chiuso',
          checkCapienza: false,
          tipoTaglio:    'taglio-mercato-chiuso',
          extraLog:      { propostaId: p.id, decorrenza: p.differitaAl },
        });
        taglioFatto = t.giocatoreNome;
        taglioInfo  = { penale: t.costo, anniRim: t.anniRim, stipendio: t.stipendio };
      }
    }
    const taglioPenale = taglioInfo?.penale || 0;

    // ── 2. Stipendio (addebito) ────────────────────────────────────────────
    // checkCapienza: false — il prezzo è già stato pagato all'aggiudicazione
    // (spesso lasciando i crediti a zero): se lo stipendio non fosse addebitabile
    // l'attivazione fallirebbe ogni giorno lasciando l'acquisto bloccato.
    if (stipendio > 0) {
      await modificaCreditiTeam(tx, {
        fantaTeamId,
        deltaCrediti:    -stipendio,
        deltaStipendi:   stipendio,
        causale:         CAUSALI.ATTIVAZIONE_DIFFERITO,
        checkCapienza:   false,
        contesto: {
          tipo:         'acquisto-asta-differito',
          propostaId:   p.id,
          giocatoreId,
          giocatoreNome: p.giocatore.nome,
          prezzo:       Number(p.offerta),
          stipendio,
          decorrenza:   p.differitaAl,
        },
      });
    }

    // ── 3. Contratto ───────────────────────────────────────────────────────
    await tx.contratto.updateMany({ where: { giocatoreId, valido: true }, data: { valido: false } });
    const contratto = await tx.contratto.create({
      data: {
        tipo:              'Acquisto',
        dataStipula,
        durataContratto:   p.durataContratto || 1,
        dataFine:          calcDataFine(dataStipula, p.durataContratto || 1, params),
        giocatoreId,
        fantaTeamId,
        valoreGiocatore:   valoreAgg,
        importoOperazione: stipendio,
        prezzoAcquisto:    Number(p.offerta),
        provenienza:       'Asta',
        destinazione:      nickname,
        valido:            true,
      },
    });

    // ── 4. Rosa: categoria scelta se c'è posto, altrimenti FuoriRosa ───────
    const byCat = await tx.rosaGiocatore.groupBy({ by: ['categoria'], where: { fantaTeamId }, _count: { _all: true } });
    const conta = (c) => byCat.find(r => r.categoria === c)?._count._all || 0;
    const maxInRosa = parseInt(params.rosa_max_giocatori || '25', 10);
    const maxU21    = parseInt(params.rosa_max_under21 || '2', 10);
    let categoria   = p.categoria || 'FuoriRosa';
    if (categoria === 'InRosa' && conta('InRosa') >= maxInRosa) categoria = 'FuoriRosa';
    if (categoria === 'U21'    && conta('U21')    >= maxU21)    categoria = 'FuoriRosa';

    if (categoria === 'FuoriRosa' && conta('FuoriRosa') >= maxFuoriRosa) {
      // Nessuno slot libero: rilascio senza rimborso (stessa regola delle proposte scadute)
      await tx.contratto.update({ where: { id: contratto.id }, data: { valido: false, destinazione: 'Rilasciato (slot pieni)' } });
      await tx.propostaContrattoAsta.update({
        where: { id: p.id },
        data:  { status: 'RELEASED', contrattoId: null, updatedAt: new Date() },
      });
      return { esito: 'RILASCIATO', stipendio, taglioFatto, taglioPenale, taglioInfo, motivo: 'slot pieni alla decorrenza' };
    }

    await tx.rosaGiocatore.deleteMany({ where: { giocatoreId } });
    await tx.rosaGiocatore.create({ data: { fantaTeamId, giocatoreId, categoria, stagione: _stagione(params) } });

    await tx.propostaContrattoAsta.update({
      where: { id: p.id },
      data:  { status: 'ACTIVATED', contrattoId: contratto.id, categoria, dataStipula, updatedAt: new Date() },
    });

    return { esito: 'ATTIVATO', stipendio, taglioFatto, taglioPenale, taglioInfo, categoria, contrattoId: contratto.id, valoreAgg };
  }, { timeout: 20000 });

  // ── 5. Audit + notifiche (fuori transazione) ─────────────────────────────
  await logAction({
    azione:    'UPDATE',
    entita:    'proposta_contratto_asta',
    entitaId:  p.id,
    adminId:   p.fantaTeam.user?.id || 1,
    dettaglio: { tipo: 'attivazione-acquisto-differito', ...esito, giocatoreId, fantaTeamId, decorrenza: p.differitaAl },
  }).catch(() => {});

  const msg = esito.esito === 'ATTIVATO'
    ? `📅 Acquisto a mercato chiuso attivato: ${p.giocatore.nome} è entrato in rosa (${esito.categoria}) — stipendio ${esito.stipendio} M.${esito.taglioFatto ? ` Tagliato ${esito.taglioFatto}${esito.taglioPenale > 0 ? ` (penale ${esito.taglioPenale} M)` : ' (nessuna penale)'}.` : ''}`
    : `⚠️ Acquisto a mercato chiuso di ${p.giocatore.nome}: nessuno slot libero, giocatore rilasciato (nessun rimborso).`;

  try {
    if (p.fantaTeam.user?.id) {
      await createNotificaBanner(p.fantaTeam.user.id, msg, `/fanta/rose/${fantaTeamId}`);
      await sendNotifEmail(p.fantaTeam.user.id, `[FantaLega] ${msg}`, `<p>${msg}</p>`);
    }
  } catch { /* non bloccante */ }

  return esito;
}

module.exports = { attivaAcquistiDifferiti, calcDataFine };
