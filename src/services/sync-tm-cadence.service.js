// src/services/sync-tm-cadence.service.js
// Cadenza dello scraping Transfermarkt automatico in base alla finestra di mercato.
//
// Regola:
//   - IN finestra di mercato (mercato ESTIVO o mercato INVERNALE aperti) il sync
//     gira ogni `sync_tm_giorni_mercato` giorni (default 1 = ogni giorno: le
//     quotazioni si muovono, serve il dato fresco).
//   - FUORI finestra gira ogni `sync_tm_giorni_fuori` giorni (default 4): in quel
//     periodo le quotazioni cambiano poco, non serve interrogare TM ogni giorno.
//
// Il job cron (`cron-sync-tm.job.js`) è schedulato OGNI GIORNO alle 03:00 e usa
// `deveEseguireSync()` come guard: se l'intervallo non è ancora trascorso esce
// subito, senza scraping, senza email di riepilogo e senza WhatsApp.
//
// L'ultima esecuzione REALE è tracciata nel parametro `sync_tm_last_run`
// (ISO string) aggiornato dal job al termine di ogni run non fatale.
"use strict";

const prisma           = require("../lib/prisma");
const parametriService = require("./parametri.service");

const P_GIORNI_MERCATO = "sync_tm_giorni_mercato";
const P_GIORNI_FUORI   = "sync_tm_giorni_fuori";
const P_LAST_RUN       = "sync_tm_last_run";
const P_ENABLED        = "sync_tm_auto_enabled";

const DEFAULT_GIORNI_MERCATO = 1;
const DEFAULT_GIORNI_FUORI   = 4;

const MS_GIORNO = 24 * 60 * 60 * 1000;

// ── Date (chiavi YYYY-MM-DD nel fuso Europe/Rome) ────────────────────────────
function chiaveRome(data = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(new Date(data));
}

function _keyToUTC(key) {
  const [y, m, d] = String(key).split("-").map(Number);
  if (!y || !m || !d) return null;
  return Date.UTC(y, m - 1, d);
}

/** Differenza in giorni interi tra due chiavi (b - a). */
function diffGiorni(aKey, bKey) {
  const a = _keyToUTC(aKey);
  const b = _keyToUTC(bKey);
  if (a == null || b == null) return null;
  return Math.round((b - a) / MS_GIORNO);
}

function addGiorni(key, giorni) {
  const t = _keyToUTC(key);
  if (t == null) return null;
  return new Date(t + Number(giorni || 0) * MS_GIORNO).toISOString().slice(0, 10);
}

/** "dd/mm/yyyy" da chiave YYYY-MM-DD. */
function formattaKey(key) {
  if (!key) return "—";
  const [y, m, d] = String(key).split("-");
  if (!y || !m || !d) return String(key);
  return `${d}/${m}/${y}`;
}

// ── Finestre di mercato (confronto GG-MM, indipendente dall'anno) ────────────
function _parseGGMM(valore, def) {
  const [g, m] = String(valore || def).split("-").map(Number);
  if (!g || !m) {
    const [g2, m2] = String(def).split("-").map(Number);
    return { g: g2, m: m2 };
  }
  return { g, m };
}

/** true se `data` cade nella finestra GG-MM (gestisce le finestre che cavalcano l'anno). */
function isInFinestra(inizio, fine, data = new Date()) {
  const [, mm, dd] = chiaveRome(data).split("-").map(Number);
  const { g: gi, m: mi } = _parseGGMM(inizio, "01-01");
  const { g: gf, m: mf } = _parseGGMM(fine, "31-12");
  const now   = mm * 100 + dd;
  const start = mi * 100 + gi;
  const end   = mf * 100 + gf;
  if (start <= end) return now >= start && now <= end;
  return now >= start || now <= end; // cavalca il capodanno
}

/** Stato delle finestre di mercato per una data (default: oggi). */
function finestreMercato(params, data = new Date()) {
  const estivo    = isInFinestra(params.mercato_estivo_inizio    || "01-07", params.mercato_estivo_fine    || "15-09", data);
  const invernale = isInFinestra(params.mercato_invernale_inizio || "01-01", params.mercato_invernale_fine || "15-02", data);
  const etichette = [];
  if (estivo)    etichette.push("estivo");
  if (invernale) etichette.push("invernale");
  return {
    estivo,
    invernale,
    aperta: estivo || invernale,
    etichetta: etichette.length ? `mercato ${etichette.join(" + ")}` : "fuori finestra di mercato",
    estivoDa:    `${params.mercato_estivo_inizio    || "01-07"} → ${params.mercato_estivo_fine    || "15-09"}`,
    invernaleDa: `${params.mercato_invernale_inizio || "01-01"} → ${params.mercato_invernale_fine || "15-02"}`,
  };
}

function _int(valore, def) {
  const n = parseInt(valore, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function giorniMercato(params) { return _int(params[P_GIORNI_MERCATO], DEFAULT_GIORNI_MERCATO); }
function giorniFuori(params)   { return _int(params[P_GIORNI_FUORI],   DEFAULT_GIORNI_FUORI); }

function isAbilitato(params) {
  return !["false", "0"].includes(String(params[P_ENABLED] ?? "true").toLowerCase());
}

/** Converte il valore di `sync_tm_last_run` (ISO o YYYY-MM-DD) in chiave giorno. */
function _lastRunKey(valore) {
  if (!valore) return null;
  const s = String(valore).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : chiaveRome(d);
}

/**
 * Stato completo della cadenza per una data (default: oggi).
 * `esegui` = true se il job, schedulato in quella data, deve lanciare lo scraping.
 */
async function getStato(data = new Date()) {
  const params = await parametriService.getAll();

  const finestre       = finestreMercato(params, data);
  const cadenzaGiorni  = finestre.aperta ? giorniMercato(params) : giorniFuori(params);
  const mercatoGiorni  = giorniMercato(params);
  const fuoriGiorni    = giorniFuori(params);
  const abilitato      = isAbilitato(params);

  const oggiKey      = chiaveRome(data);
  const ultimoRunKey = _lastRunKey(params[P_LAST_RUN]);
  const giorniDallUltimo = ultimoRunKey ? diffGiorni(ultimoRunKey, oggiKey) : null;

  // Prima esecuzione in assoluto (nessun run tracciato) → esegue
  const esegui = giorniDallUltimo == null || giorniDallUltimo >= cadenzaGiorni;

  // Giorno in cui scatterà la prossima esecuzione (dal timer dell'ultimo run)
  const prossimoRunKey      = ultimoRunKey ? addGiorni(ultimoRunKey, cadenzaGiorni) : null;
  const giorniAlProssimoRun = ultimoRunKey ? Math.max(0, cadenzaGiorni - (giorniDallUltimo ?? 0)) : 0;

  return {
    abilitato,
    oggiKey,
    finestre,
    inFinestra:        finestre.aperta,
    finestreEtichetta: finestre.etichetta,
    cadenzaGiorni,
    mercatoGiorni,
    fuoriGiorni,
    ultimoRunKey,
    ultimoRunFormattato: formattaKey(ultimoRunKey),
    giorniDallUltimo,
    esegui,
    prossimoRunKey,
    prossimoRunFormattato: esegui ? "al prossimo giro (03:00)" : formattaKey(prossimoRunKey),
    giorniAlProssimoRun,
  };
}

/** Motivo leggibile dello skip (per log/UI). */
function motivoSkip(stato) {
  const ultimo = stato.ultimoRunKey
    ? `ultimo sync ${stato.ultimoRunFormattato} (${stato.giorniDallUltimo} gg fa)`
    : "nessun sync precedente tracciato";
  return `${stato.finestreEtichetta} → cadenza ogni ${stato.cadenzaGiorni} gg; ${ultimo}; prossimo ${stato.prossimoRunFormattato}`;
}

/** Registra l'esecuzione reale del sync (chiamato dal job al termine del run). */
async function segnaEseguito(data = new Date()) {
  const valore = new Date(data).toISOString();
  await prisma.parametro.upsert({
    where:  { chiave: P_LAST_RUN },
    update: { valore },
    create: {
      chiave: P_LAST_RUN,
      valore,
      descrizione: "Timestamp dell'ultima esecuzione reale dello scraping Transfermarkt (gestito automaticamente)",
    },
  });
  parametriService.invalidateCache();
  return valore;
}

/** Azzera il timer: il prossimo run schedulato eseguirà subito. */
async function resetTimer() {
  await prisma.parametro.deleteMany({ where: { chiave: P_LAST_RUN } });
  parametriService.invalidateCache();
}

module.exports = {
  DEFAULT_GIORNI_MERCATO,
  DEFAULT_GIORNI_FUORI,
  P_GIORNI_MERCATO,
  P_GIORNI_FUORI,
  P_LAST_RUN,
  P_ENABLED,
  chiaveRome,
  diffGiorni,
  addGiorni,
  formattaKey,
  isInFinestra,
  finestreMercato,
  giorniMercato,
  giorniFuori,
  isAbilitato,
  getStato,
  motivoSkip,
  segnaEseguito,
  resetTimer,
};
