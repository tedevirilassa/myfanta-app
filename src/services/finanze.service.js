// src/services/finanze.service.js
// Helper centralizzato per movimentare crediti/stipendi sulla SituazioneFinanziaria.
// Ogni movimento è tracciato in `MovimentoFinanziario` e in `Log` con pre/post,
// così da consentire rollback puntuale.
//
// USO TIPICO (dentro una $transaction Prisma):
//
//   await modificaCreditiTeam(tx, {
//     fantaTeamId,
//     deltaCrediti:  -ingaggio,
//     deltaStipendi: +ingaggio,
//     causale: "PAGAMENTO_STIPENDIO_RINNOVO",
//     contesto: { contrattoId, giocatoreNome },
//     adminId,
//     checkCapienza: true,
//   });
//
// Throw `InsufficientCreditiError` se `checkCapienza && nuovoSaldo < 0`.
//
// NOTIFICA PRESIDENTE (Fase 2):
//   Se opts.notify !== false (default true) e il codice chiamante è avvolto
//   in `withMovimentoNotifiche(...)`, l'ID del movimento viene accodato in
//   una coda ALS e — a $transaction committata — viene inviato al presidente
//   banner + email con importo, saldo pre, saldo post e link alla pagina
//   movimenti. Se il chiamante NON avvolge, il movimento viene comunque
//   creato correttamente ma nessuna notifica viene inviata.

const { enqueueMovimento } = require("./notifiche-movimento.service");

const CAUSALI = Object.freeze({
  PAGAMENTO_STIPENDIO_RINNOVO:     "PAGAMENTO_STIPENDIO_RINNOVO",
  PAGAMENTO_STIPENDIO_P2P:         "PAGAMENTO_STIPENDIO_P2P",
  PAGAMENTO_STIPENDIO_PLURIENNALE: "PAGAMENTO_STIPENDIO_PLURIENNALE",
  STORNO_STIPENDIO_P2P:            "STORNO_STIPENDIO_P2P",
  STORNO_STIPENDIO_INATTIVO:       "STORNO_STIPENDIO_INATTIVO",
  TRASFERIMENTO_P2P_ACQUISTO:      "TRASFERIMENTO_P2P_ACQUISTO",
  TRASFERIMENTO_P2P_VENDITA:       "TRASFERIMENTO_P2P_VENDITA",
  ATTIVAZIONE_DIFFERITO:           "ATTIVAZIONE_DIFFERITO",
  ACQUISTO_ASTA:                   "ACQUISTO_ASTA",
  PREMIO_CLASSIFICA:               "PREMIO_CLASSIFICA",
  AGGIUSTAMENTO_MANUALE:           "AGGIUSTAMENTO_MANUALE",
  PENALE_TAGLIO:                   "PENALE_TAGLIO",
  SVINCOLO_RIMBORSO_CLAUSOLA:      "SVINCOLO_RIMBORSO_CLAUSOLA",
  SVINCOLO_RIMBORSO:               "SVINCOLO_RIMBORSO",
  RISCATTO_PRELAZIONE:             "RISCATTO_PRELAZIONE",
  RICOMPRA_CLAUSOLA_ACQUISTO:      "RICOMPRA_CLAUSOLA_ACQUISTO",  // team che esercita la ricompra paga
  RICOMPRA_CLAUSOLA_VENDITA:       "RICOMPRA_CLAUSOLA_VENDITA",   // team che cede il giocatore incassa
  INCASSO_BOTTEGHINO:              "INCASSO_BOTTEGHINO",          // 2M per partita giocata in casa (giornata)
  ALTRO:                           "ALTRO",
});

class InsufficientCreditiError extends Error {
  constructor(saldoPre, deltaCrediti) {
    super(`Crediti insufficienti: saldo ${saldoPre.toFixed(2)} M, delta ${deltaCrediti.toFixed(2)} M (richiesti ${Math.abs(deltaCrediti).toFixed(2)} M).`);
    this.name = "InsufficientCreditiError";
    this.saldoPre = saldoPre;
    this.deltaCrediti = deltaCrediti;
  }
}

function r2(n) { return Math.round(n * 100) / 100; }

async function _findSF(tx, { sfId, fantaTeamId }) {
  if (sfId) return tx.situazioneFinanziaria.findUnique({ where: { id: sfId } });
  return tx.situazioneFinanziaria.findFirst({
    where: { fantaTeamId },
  });
}

/**
 * Applica un movimento finanziario su SF + scrive Log + MovimentoFinanziario.
 *
 * @param {PrismaClient|TransactionClient} tx
 * @param {object} opts
 * @param {number}   [opts.sfId]                  alternativa a fantaTeamId
 * @param {number}   opts.fantaTeamId
 * @param {number}   opts.deltaCrediti            segno: <0 addebito, >0 accredito
 * @param {number}   [opts.deltaStipendi=0]       segno: <0 storno, >0 nuovo carico
 * @param {number}   [opts.deltaPatrimonio]       default = deltaCrediti; passalo esplicito
 *                                                se il patrimonio cambia in modo differente
 *                                                da crediti (es. cessione: crediti include
 *                                                rimborso stipendio ma patrimonio solo il
 *                                                cartellino).
 * @param {keyof CAUSALI} opts.causale
 * @param {object}   [opts.contesto]              JSON libero: contrattoId, giocatoreNome, ...
 * @param {number}   opts.adminId
 * @param {boolean}  [opts.checkCapienza=true]    se true e deltaCrediti<0 e saldoPost<0 → throw
 * @param {string}   [opts.azioneLog="UPDATE"]
 * @param {boolean}  [opts.notify=true]           se true e caller è dentro withMovimentoNotifiche → accoda notifica al presidente
 * @returns {Promise<{ movimento, log, sf, pre, post }>}
 */
async function modificaCreditiTeam(tx, opts) {
  const {
    sfId, fantaTeamId,
    deltaCrediti = 0,
    deltaStipendi = 0,
    deltaPatrimonio,
    causale,
    contesto = null,
    adminId,
    checkCapienza = true,
    azioneLog = "UPDATE",
    notify = true,
  } = opts;

  if (!CAUSALI[causale]) {
    throw new Error(`Causale non valida: ${causale}. Usa una di: ${Object.keys(CAUSALI).join(", ")}.`);
  }
  if (!Number.isFinite(deltaCrediti) || !Number.isFinite(deltaStipendi)) {
    throw new Error(`Delta non finiti: crediti=${deltaCrediti}, stipendi=${deltaStipendi}.`);
  }
  if (!adminId) throw new Error("adminId obbligatorio per modificaCreditiTeam.");

  const sf = await _findSF(tx, { sfId, fantaTeamId });
  if (!sf) {
    throw new Error(`SituazioneFinanziaria non trovata (sfId=${sfId} fantaTeamId=${fantaTeamId}).`);
  }

  const pre = {
    crediti:    Number(sf.crediti),
    stipendi:   Number(sf.stipendi),
    patrimonio: Number(sf.patrimonio),
  };
  const deltaPatr = Number.isFinite(deltaPatrimonio) ? deltaPatrimonio : deltaCrediti;
  const post = {
    crediti:    r2(pre.crediti + deltaCrediti),
    stipendi:   r2(pre.stipendi + deltaStipendi),
    patrimonio: r2(pre.patrimonio + deltaPatr),
  };

  if (checkCapienza && deltaCrediti < 0 && post.crediti < 0) {
    throw new InsufficientCreditiError(pre.crediti, deltaCrediti);
  }

  await tx.situazioneFinanziaria.update({
    where: { id: sf.id },
    data:  { crediti: post.crediti, stipendi: post.stipendi, patrimonio: post.patrimonio },
  });

  const dettaglio = {
    tipo: "movimento-finanziario",
    causale,
    sfId: sf.id,
    fantaTeamId: sf.fantaTeamId,
    deltaCrediti, deltaStipendi,
    deltaPatrimonio: deltaPatr,
    pre, post,
    contesto: contesto || null,
  };
  const log = await tx.log.create({
    data: {
      azione: azioneLog,
      entita: "movimento_finanziario",
      entitaId: null,
      dettaglio: JSON.stringify(dettaglio),
      adminId,
    },
  });

  const movimento = await tx.movimentoFinanziario.create({
    data: {
      fantaTeamId: sf.fantaTeamId,
      sfId: sf.id,
      importo: deltaCrediti, // segno reale del movimento di crediti
      causale,
      contesto: contesto ? JSON.stringify(contesto) : null,
      logId: log.id,
      creditiPre:  pre.crediti,
      creditiPost: post.crediti,
    },
  });

  // Accoda notifica al presidente (viene inviata a $transaction committata,
  // solo se il codice chiamante è dentro `withMovimentoNotifiche`).
  if (notify !== false) enqueueMovimento(movimento.id);

  return { movimento, log, sf, pre, post };
}

module.exports = {
  modificaCreditiTeam,
  CAUSALI,
  InsufficientCreditiError,
};
