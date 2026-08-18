// src/utils/nomination.js
'use strict';

/**
 * Default calendar values (used as fallback when DB params are not yet configured).
 *   astaGiorno  : 0=Dom, 1=Lun, 2=Mar, 3=Mer, 4=Gio, 5=Ven, 6=Sab
 *   oraChiusura : 0-23 (ora locale in cui nomination chiudono / offerte aprono)
 *   maxPerAsta  : numero massimo di nomination per presidente per sessione
 */
const DEFAULTS = {
  astaGiorno:  1,   // Lunedì
  oraChiusura: 23,  // 23:00
  maxPerAsta:  2,
};

/**
 * Parses nomination_date_override into a sorted array of Date,
 * each at 12:00 UTC (same format as the auctionDate stored in DB).
 * Supporta sia array JSON che singola stringa YYYY-MM-DD.
 */
function parseOverrideDates(dateOverride) {
  if (!dateOverride) return [];
  let dates = [];
  try {
    const parsed = JSON.parse(dateOverride);
    dates = Array.isArray(parsed) ? parsed : [String(parsed)];
  } catch {
    dates = [dateOverride];
  }
  return dates
    .map(s => new Date(s + 'T12:00:00.000Z'))
    .filter(d => !isNaN(d.getTime()))
    .sort((a, b) => a - b);
}

/**
 * Offer phase for an auction day `d` (Date at 12:00 UTC):
 *   start = d's local calendar day at oraChiusura
 *   end   = next local calendar day at oraChiusura
 * Con dateOverride le offerte di un'asta D aprono D alle 23:00 e chiudono D+1 alle 23:00.
 */
function offerPhase(d, oraChiusura = DEFAULTS.oraChiusura) {
  const start = new Date(d);
  start.setHours(oraChiusura, 0, 0, 0);
  const end = new Date(d);
  end.setDate(end.getDate() + 1);
  end.setHours(oraChiusura, 0, 0, 0);
  return { start, end };
}

/**
 * Returns the next occurrence of astaGiorno starting from `from`.
 * If `from` is already that weekday, returns the same day.
 * Stored as UTC noon (12:00:00) to be timezone-safe.
 * Se nomination_date_override è configurato, usa la prossima data dell'elenco.
 */
function getNextAstaDay(from = new Date(), astaGiorno = DEFAULTS.astaGiorno, dateOverride = null) {
  if (dateOverride) {
    const today = new Date(Date.UTC(from.getFullYear(), from.getMonth(), from.getDate()));
    const future = parseOverrideDates(dateOverride)
      .filter(d => d >= today)
      .sort((a, b) => a - b);
    if (future.length > 0) return future[0];
  }
  const d = new Date(from);
  const day = d.getDay(); // 0=Sun, ..., 6=Sat
  const daysUntil = day === astaGiorno ? 0 : (astaGiorno - day + 7) % 7;
  const result = new Date(d);
  result.setDate(result.getDate() + daysUntil);
  return new Date(Date.UTC(
    result.getFullYear(),
    result.getMonth(),
    result.getDate(),
    12, 0, 0, 0,
  ));
}

/** Backward-compatible alias (always targets Monday = day 1). */
function getNextMonday(from) { return getNextAstaDay(from, 1); }

/**
 * Nomination window is open every day EXCEPT:
 *   - offertaGiorno  (day after astaGiorno)  → always closed
 *   - astaGiorno at/after oraChiusura        → closed
 */
function isNominationWindowOpen(
  now = new Date(),
  astaGiorno  = DEFAULTS.astaGiorno,
  oraChiusura = DEFAULTS.oraChiusura,
  dateOverride = null,
) {
  if (dateOverride) {
    // Con dateOverride: nomination chiuse solo durante le fasi offerte
    // (dall'asta alle 23:00 al giorno dopo alle 23:00). Tutto il resto è aperto.
    for (const d of parseOverrideDates(dateOverride)) {
      const { start, end } = offerPhase(d, oraChiusura);
      if (now >= start && now < end) return false;
    }
    return true;
  }
  const day  = now.getDay();
  const hour = now.getHours();
  const offertaGiorno = (astaGiorno + 1) % 7;
  if (day === offertaGiorno) return false;
  if (day === astaGiorno && hour >= oraChiusura) return false;
  return true;
}

/**
 * Offer window: opens on astaGiorno at oraChiusura, closes on offertaGiorno at oraChiusura.
 * Es. nomination_asta_giorno=3 (mer), nomination_ora_chiusura=23:
 *   - apre mercoledì alle 23:00
 *   - chiude giovedì alle 23:00
 */
function isOfferWindowOpen(
  now = new Date(),
  astaGiorno  = DEFAULTS.astaGiorno,
  oraChiusura = DEFAULTS.oraChiusura,
  dateOverride = null,
) {
  if (dateOverride) {
    // Con dateOverride: offerte aperte da D alle 23:00 a D+1 alle 23:00 per ogni data D.
    for (const d of parseOverrideDates(dateOverride)) {
      const { start, end } = offerPhase(d, oraChiusura);
      if (now >= start && now < end) return true;
    }
    return false;
  }
  const day  = now.getDay();
  const hour = now.getHours();
  const offertaGiorno = (astaGiorno + 1) % 7;
  return (day === astaGiorno && hour >= oraChiusura) ||
         (day === offertaGiorno && hour < oraChiusura);
}

/**
 * REGOLA FISSA: il termine delle OFFERTE è SEMPRE 24 ore dopo il termine delle
 * nomination, cioè auctionDate+1 alle oraChiusura (es. asta lun 23:00 →
 * offerte entro mar 23:00). NON dipende da `now`: identica sia che la notifica
 * parta il giorno dell'asta sia durante la fase offerte (catch-up).
 */
function getOffersDeadline(auctionDate, oraChiusura = DEFAULTS.oraChiusura) {
  const d = new Date(auctionDate);
  d.setDate(d.getDate() + 1);
  d.setHours(oraChiusura, 0, 0, 0);
  return d;
}

/**
 * Termine NOMINATION per un'asta: auctionDate alle oraChiusura (23:00).
 */
function getNominationDeadline(auctionDate, oraChiusura = DEFAULTS.oraChiusura) {
  const d = new Date(auctionDate);
  d.setHours(oraChiusura, 0, 0, 0);
  return d;
}

/**
 * Returns the auction day that is currently in the offer phase.
 * Call this only when isOfferWindowOpen() is true.
 */
function getAuctionDayForOffers(
  from = new Date(),
  astaGiorno  = DEFAULTS.astaGiorno,
  oraChiusura = DEFAULTS.oraChiusura,
  dateOverride = null,
) {
  if (dateOverride) {
    // Con dateOverride: ritorna la data D dell'asta attualmente in fase offerte.
    for (const d of parseOverrideDates(dateOverride)) {
      const { start, end } = offerPhase(d, oraChiusura);
      if (from >= start && from < end) return new Date(d);
    }
    // Nessuna fase attiva tra le date override → fallback alla logica settimanale.
  }
  const d   = new Date(from);
  const day = d.getDay();
  const offertaGiorno = (astaGiorno + 1) % 7;
  // If we are on offertaGiorno the auction day was yesterday
  if (day === offertaGiorno) d.setDate(d.getDate() - 1);
  // If we are on astaGiorno >= oraChiusura, today IS the auction day (no adjustment)
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0));
}

/** Backward-compatible alias (Monday=1, 23:00). */
function getAuctionMondayForOffers(from) { return getAuctionDayForOffers(from, 1, 23); }

module.exports = {
  DEFAULTS,
  parseOverrideDates,
  getNextAstaDay,
  getNextMonday,
  isNominationWindowOpen,
  isOfferWindowOpen,
  getOffersDeadline,
  getNominationDeadline,
  getAuctionDayForOffers,
  getAuctionMondayForOffers,
};
