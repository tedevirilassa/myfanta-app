/**
 * Utility centralizzata per il calcolo degli anni residui di un contratto.
 *
 * REGOLA DI BUSINESS (vedi project.md / linee guida):
 * - Per i contratti con scadenza a Luglio, durante il mese di Giugno
 *   l'anno residuo deve essere mostrato come 0 se la scadenza coincide
 *   con l'anno solare corrente (per permettere la gestione anticipata
 *   dei rinnovi prima della scadenza effettiva).
 *
 * Ogni calcolo "anni residui" nell'app DEVE passare da qui.
 */

/**
 * Converte un input flessibile (Date | "MM-YYYY" | ISO string) in Date.
 * Restituisce null se il valore non è interpretabile.
 */
function parseExpiry(expiryDate) {
  if (!expiryDate) return null;
  if (expiryDate instanceof Date) {
    return isNaN(expiryDate.getTime()) ? null : expiryDate;
  }
  if (typeof expiryDate === "string") {
    // Formato applicativo standard: "MM-YYYY"
    const m = /^(\d{2})-(\d{4})$/.exec(expiryDate);
    if (m) {
      const mm = parseInt(m[1], 10);
      const yyyy = parseInt(m[2], 10);
      if (mm >= 1 && mm <= 12) return new Date(yyyy, mm - 1, 1);
      return null;
    }
    const d = new Date(expiryDate);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Calcola gli anni residui di un contratto sulla base dei mesi rimanenti
 * fino alla scadenza. Applica anche la "Regola di Giugno".
 *
 * Regola conversione mesi → anni:
 *   - mesi rimanenti <= 0  → 0
 *   - 1..12                → 1
 *   - 13..24               → 2
 *   - 25..36               → 3
 *   - ...e così via (Math.ceil(mesi / 12))
 *
 * @param {Date|string} expiryDate Data di scadenza (Date, "MM-YYYY" o ISO)
 * @param {Date} [today] Riferimento "oggi" (override per i test)
 * @returns {number|null} Anni residui (>= 0); null se input non valido.
 */
function getRemainingContractYears(expiryDate, today = new Date()) {
  const dataScadenza = parseExpiry(expiryDate);
  if (!dataScadenza) return null;

  const annoOggi = today.getFullYear();
  const meseOggi = today.getMonth();          // 0 = Gennaio, 5 = Giugno

  const annoScadenza = dataScadenza.getFullYear();
  const meseScadenza = dataScadenza.getMonth(); // 6 = Luglio

  // Regola di Giugno: durante Giugno, se la scadenza è nell'anno corrente,
  // mostra 0 per abilitare la gestione anticipata dei rinnovi.
  if (annoOggi === annoScadenza && meseOggi === 5) {
    return 0;
  }

  const mesiRimanenti = (annoScadenza - annoOggi) * 12 + (meseScadenza - meseOggi);
  if (mesiRimanenti <= 0) return 0;
  return Math.ceil(mesiRimanenti / 12);
}

/**
 * PENALE PER IL TAGLIO DI UN CONTRATTO (regola di lega).
 *
 * - 1 anno residuo (o 0)  → NESSUNA penale, e lo stipendio NON viene rimborsato;
 * - 2 o più anni residui  → 1 annualità di stipendio per OGNI anno oltre il primo
 *                           (2 anni → 1 stipendio, 3 anni → 2 stipendi, ...).
 *
 * `stipendio` = annualità del contratto = `importoOperazione`.
 * Ogni flusso che taglia un giocatore (taglio diretto, richieste di taglio,
 * mercato P2P, attivazione degli acquisti a mercato chiuso) DEVE passare da qui.
 *
 * @param {object} contratto { dataFine, durataContratto, importoOperazione }
 * @param {Date} [today] Riferimento "oggi" (override per i test)
 * @returns {{anniRim:number, stipendio:number, penale:number}}
 */
function calcolaPenaleTaglio(contratto = {}, today = new Date()) {
  const anniRim   = getRemainingContractYears(contratto.dataFine, today) ?? contratto.durataContratto ?? 0;
  const stipendio = contratto.importoOperazione ? Number(contratto.importoOperazione) : 0;
  const penale    = anniRim > 1 ? Math.round((anniRim - 1) * stipendio * 100) / 100 : 0;
  return { anniRim, stipendio, penale };
}

/**
 * STIPENDIO = quotazione × percentuale, arrotondato a 2 decimali.
 * Usato da tutti i flussi che creano un contratto (P2P, scambi, asta differita).
 */
function calcolaStipendio(quotazioneValore, pct) {
  return Math.round(Number(quotazioneValore) * Number(pct) * 100) / 100;
}

/**
 * true se la decorrenza (formato "MM-YYYY") cade nel periodo estivo (lug–dic).
 * Senza decorrenza (trasferimento immediato) usa il mese corrente.
 */
function isDecorrenzaEstiva(dataDecorrenza) {
  const mm = parseInt((dataDecorrenza || "").split("-")[0], 10);
  if (!mm) return (new Date().getMonth() + 1) >= 7;
  return mm >= 7;
}

/**
 * Rimborso stipendio al venditore in un trasferimento P2P:
 * 100% della vecchia annualità in sessione estiva, 50% in quella invernale.
 */
function calcolaRimborsoStipendio(stipendioVecchio, dataDecorrenza) {
  return isDecorrenzaEstiva(dataDecorrenza)
    ? Math.round(Number(stipendioVecchio) * 100) / 100
    : Math.round(Number(stipendioVecchio) * 0.5 * 100) / 100;
}

module.exports = {
  getRemainingContractYears,
  calcolaPenaleTaglio,
  calcolaStipendio,
  isDecorrenzaEstiva,
  calcolaRimborsoStipendio,
};
