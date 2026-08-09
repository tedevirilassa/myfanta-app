// src/services/parametri.service.js
// Servizio per leggere i parametri dal DB con cache in-memory.
"use strict";

const prisma = require("../lib/prisma");

let _cache = null;
let _cacheAt = 0;
const CACHE_TTL = 60 * 1000; // 1 minuto

/**
 * Ritorna tutti i parametri come oggetto { chiave: valore }.
 * I valori numerici vengono convertiti automaticamente.
 */
async function getAll() {
  const now = Date.now();
  if (_cache && now - _cacheAt < CACHE_TTL) return _cache;

  const rows = await prisma.parametro.findMany();
  const map = {};
  for (const r of rows) {
    // Prova a convertire in numero, altrimenti lascia stringa
    const num = Number(r.valore);
    map[r.chiave] = isNaN(num) ? r.valore : num;
  }
  _cache = map;
  _cacheAt = now;
  return map;
}

/**
 * Ritorna un singolo parametro per chiave.
 */
async function get(chiave) {
  const all = await getAll();
  return all[chiave];
}

/**
 * Invalida la cache (dopo un update admin).
 */
function invalidateCache() {
  _cache = null;
  _cacheAt = 0;
}

// ── Ruoli Transfermarkt ──────────────────────────────────────────────────────

const DEFAULT_RUOLI_TM = [
  { slug: 'portiere',            nome: 'Portiere',            ruolo: 'P' },
  { slug: 'difensore_centrale',  nome: 'Difensore centrale',  ruolo: 'D' },
  { slug: 'terzino_sinistro',    nome: 'Terzino sinistro',    ruolo: 'D' },
  { slug: 'terzino_destro',      nome: 'Terzino destro',      ruolo: 'D' },
  { slug: 'mediano',             nome: 'Mediano',             ruolo: 'C' },
  { slug: 'centrocampista',      nome: 'Centrocampista',      ruolo: 'C' },
  { slug: 'trequartista',        nome: 'Trequartista',        ruolo: 'C' },
  { slug: 'esterno_di_sinistra', nome: 'Esterno di sinistra', ruolo: 'A' },
  { slug: 'esterno_di_destra',   nome: 'Esterno di destra',  ruolo: 'A' },
  { slug: 'ala_sinistra',        nome: 'Ala sinistra',        ruolo: 'A' },
  { slug: 'ala_destra',          nome: 'Ala destra',          ruolo: 'A' },
  { slug: 'seconda_punta',       nome: 'Seconda punta',       ruolo: 'A' },
  { slug: 'punta_centrale',      nome: 'Punta centrale',      ruolo: 'A' },
];

/**
 * Ritorna la mappa { slug → ruolo } per i ruoli Transfermarkt configurati in DB.
 */
async function getRuoliTM() {
  const rows = await prisma.parametro.findMany({
    where: { chiave: { startsWith: 'ruolo_tm_' } },
  });
  const map = {};
  for (const r of rows) {
    const slug = r.chiave.slice('ruolo_tm_'.length);
    map[slug] = r.valore;
  }
  return map;
}

/**
 * Inserisce i ruoli TM predefiniti (non sovrascrive quelli già configurati).
 */
async function initRuoliTM() {
  for (const def of DEFAULT_RUOLI_TM) {
    await prisma.parametro.upsert({
      where:  { chiave: `ruolo_tm_${def.slug}` },
      update: {},   // non sovrascrivere
      create: { chiave: `ruolo_tm_${def.slug}`, valore: def.ruolo, descrizione: def.nome },
    });
  }
  invalidateCache();
}

/**
 * Registra un ruolo TM sconosciuto con valore di default 'C' (se non esiste già).
 */
async function upsertRuoloTM(slug, nome) {
  await prisma.parametro.upsert({
    where:  { chiave: `ruolo_tm_${slug}` },
    update: {},
    create: { chiave: `ruolo_tm_${slug}`, valore: 'C', descrizione: nome },
  });
  invalidateCache();
}

// ── Serie A Teams ────────────────────────────────────────────────────────────

const PARAM_KEY_SERIE_A = 'serie_a_teams';
const PARAM_KEY_CATALOGO = 'serie_a_catalogo';

/**
 * Ritorna l'array di nomi squadre attualmente in Serie A (dal parametro DB).
 * Se non configurato, ritorna null (= usare la lista hardcoded completa).
 */
async function getSerieATeamNames() {
  const row = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY_SERIE_A } });
  if (!row) return null;
  try {
    return JSON.parse(row.valore);
  } catch {
    return null;
  }
}

/**
 * Salva l'elenco delle squadre di Serie A nel parametro DB.
 */
async function saveSerieATeamNames(teamNames) {
  const valore = JSON.stringify(teamNames);
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_KEY_SERIE_A },
    update: { valore },
    create: { chiave: PARAM_KEY_SERIE_A, valore, descrizione: 'Squadre attualmente in Serie A' },
  });
  invalidateCache();
}

/**
 * Ritorna il catalogo completo delle squadre [{nome, slug}] dal DB.
 * Se non configurato, ritorna null (= usare SERIE_A_TEAMS hardcoded).
 */
async function getSerieACatalogo() {
  const row = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY_CATALOGO } });
  if (!row) return null;
  try {
    return JSON.parse(row.valore);
  } catch {
    return null;
  }
}

/**
 * Salva il catalogo completo delle squadre nel parametro DB.
 */
async function saveSerieACatalogo(teams) {
  const valore = JSON.stringify(teams);
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_KEY_CATALOGO },
    update: { valore },
    create: { chiave: PARAM_KEY_CATALOGO, valore, descrizione: 'Catalogo completo squadre con slug Transfermarkt' },
  });
  invalidateCache();
}

// ── Calendario Nomination ─────────────────────────────────────────────────────

const _NOM_DEFAULTS = { astaGiorno: 1, oraChiusura: 23, maxPerAsta: 2 };

/**
 * Returns the nomination/auction calendar params from DB.
 * Falls back to hardcoded defaults if not yet configured.
 */
async function getCalendarioNomination() {
  const p = await getAll();
  const g = parseInt(p.nomination_asta_giorno,  10);
  const o = parseInt(p.nomination_ora_chiusura, 10);
  const m = parseInt(p.nomination_max_per_asta, 10);
  const dateOverride = p.nomination_date_override || null;
  return {
    astaGiorno:  (Number.isFinite(g) && g >= 0 && g <= 6)  ? g : _NOM_DEFAULTS.astaGiorno,
    oraChiusura: (Number.isFinite(o) && o >= 0 && o <= 23) ? o : _NOM_DEFAULTS.oraChiusura,
    maxPerAsta:  (Number.isFinite(m) && m >= 1)             ? m : _NOM_DEFAULTS.maxPerAsta,
    dateOverride,
  };
}

// ── Tracking ultimo scraping TM per squadra ─────────────────────────────────

const PARAM_KEY_SCRAPING_OGGI    = 'scraping_tm_oggi';
const PARAM_KEY_SCRAPING_STORICO = 'scraping_tm_storico';

/**
 * Ritorna l'array di squadre già scrapate oggi.
 */
async function getSquadreScrapeOggi() {
  const oggi = new Date().toISOString().slice(0, 10);
  const row = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY_SCRAPING_OGGI } });
  if (!row) return [];
  try {
    const data = JSON.parse(row.valore);
    if (data.data !== oggi) return [];
    return data.squadre || [];
  } catch { return []; }
}

/**
 * Aggiunge una squadra all'elenco di quelle scrapate oggi
 * e aggiorna lo storico per squadra { nomeSquadra: 'YYYY-MM-DD' }.
 */
async function markSquadraScrapataOggi(nomeSquadra) {
  const oggi = new Date().toISOString().slice(0, 10);

  // Elenco odierno
  const current = await getSquadreScrapeOggi();
  if (!current.includes(nomeSquadra)) current.push(nomeSquadra);
  const valoreOggi = JSON.stringify({ data: oggi, squadre: current });
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_KEY_SCRAPING_OGGI },
    update: { valore: valoreOggi },
    create: { chiave: PARAM_KEY_SCRAPING_OGGI, valore: valoreOggi, descrizione: 'Squadre già scrapate oggi da TM' },
  });

  // Storico per squadra
  const rowStorico = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY_SCRAPING_STORICO } });
  let storico = {};
  try { if (rowStorico) storico = JSON.parse(rowStorico.valore); } catch {}
  storico[nomeSquadra] = oggi;
  const valoreStorico = JSON.stringify(storico);
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_KEY_SCRAPING_STORICO },
    update: { valore: valoreStorico },
    create: { chiave: PARAM_KEY_SCRAPING_STORICO, valore: valoreStorico, descrizione: 'Data ultimo scraping TM per squadra' },
  });
}

/**
 * Ritorna lo storico { nomeSquadra: 'YYYY-MM-DD' }.
 */
async function getScrapingStorico() {
  const row = await prisma.parametro.findUnique({ where: { chiave: PARAM_KEY_SCRAPING_STORICO } });
  if (!row) return {};
  try { return JSON.parse(row.valore); } catch { return {}; }
}

/**
 * Controlla se TUTTE le squadre attive sono state scrapate entro maxGiorni giorni.
 */
async function tutteLeSquadreScrapeRecenti(activeTeamNames, maxGiorni = 2) {
  const storico = await getScrapingStorico();
  const limite = new Date();
  limite.setDate(limite.getDate() - maxGiorni);
  const limiteStr = limite.toISOString().slice(0, 10);
  return activeTeamNames.every(nome => storico[nome] && storico[nome] >= limiteStr);
}

module.exports = { getAll, get, invalidateCache, getRuoliTM, initRuoliTM, upsertRuoloTM, DEFAULT_RUOLI_TM, getSerieATeamNames, saveSerieATeamNames, getSerieACatalogo, saveSerieACatalogo, getCalendarioNomination, getSquadreScrapeOggi, markSquadraScrapataOggi, getScrapingStorico, tutteLeSquadreScrapeRecenti };
