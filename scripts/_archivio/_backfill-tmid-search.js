'use strict';
// Fase 1: ricerca TM per ogni giocatore senza transfermarktId.
// Salva proposals in _backfill-tmid-proposals.json — nessuna scrittura DB.
//
// Usage: node scripts/_backfill-tmid-search.js [--from N]
//   --from N  riprende dal giocatore N (1-based) in caso di interruzione

require('dotenv').config();

if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
}

const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { createBrowser } = require('../src/services/transfermarkt.service');

const BASE_URL    = 'https://www.transfermarkt.it';
const OUTPUT_FILE = path.join(__dirname, '_backfill-tmid-proposals.json');
const DELAY_MS    = 1800; // anti-bot delay base tra ricerche

// ── Normalizzazione nome (identica a sync-quotazioni.service.js) ─────────────

const EXTRA_NORM = {"\u00d8":"O","\u00f8":"o","\u0141":"L","\u0142":"l","\u0110":"D","\u0111":"d","\u00c6":"AE","\u00e6":"ae","\u0152":"OE","\u0153":"oe","\u0131":"i","\u0130":"I","\u00df":"ss","\u00de":"Th","\u00fe":"th"};
function normalizeName(str) {
  if (!str) return '';
  let out = str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  out = out.replace(/[\u00d8\u00f8\u0141\u0142\u0110\u0111\u00c6\u00e6\u0152\u0153\u0131\u0130\u00df\u00de\u00fe]/g, ch => EXTRA_NORM[ch] || ch);
  return out.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// ── DB ────────────────────────────────────────────────────────────────────────

async function loadPlayers(pool) {
  const { rows } = await pool.query(`
    SELECT id, nome, squadra, ruolo, "dataNascita"
    FROM giocatori
    WHERE "transfermarktId" IS NULL OR "transfermarktId" = ''
    ORDER BY squadra, nome
  `);
  return rows;
}

// ── Ricerca TM ────────────────────────────────────────────────────────────────

async function searchTm(page, nome) {
  const url = `${BASE_URL}/schnellsuche/ergebnis/schnellsuche?query=${encodeURIComponent(nome)}&Spieler_page=0`;

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

  try {
    await page.locator('#onetrust-accept-btn-handler').click({ timeout: 4000 });
    await page.waitForTimeout(500);
  } catch { /* banner assente */ }

  await page.waitForTimeout(800);

  return page.evaluate(() => {
    const results = [];

    // Cerca tutte le righe con link /profil/spieler/ — indipendente dalla sezione
    const links = document.querySelectorAll('a[href*="/profil/spieler/"]');
    const seen  = new Set();

    links.forEach(link => {
      const href    = link.getAttribute('href') || '';
      const tmMatch = href.match(/\/spieler\/(\d+)/);
      if (!tmMatch) return;
      const tmId = tmMatch[1];
      if (seen.has(tmId)) return;
      seen.add(tmId);

      const nome = (link.textContent || '').trim();
      if (!nome) return;

      // Cerca la data di nascita nella riga padre (tr) o nei td vicini
      const row = link.closest('tr');
      let dataNascita = null;
      if (row) {
        const tds = Array.from(row.querySelectorAll('td'));
        for (const td of tds) {
          const t = td.textContent.trim();
          // Formato dd.mm.yyyy
          const m = t.match(/(\d{2})\.(\d{2})\.(\d{4})/);
          if (m) {
            const yr = parseInt(m[3], 10);
            if (yr >= 1940 && yr <= 2015) {
              dataNascita = `${m[3]}-${m[2]}-${m[1]}`;
              break;
            }
          }
        }
      }

      results.push({ tmId, nome, dataNascita });
    });

    return results;
  });
}

// ── Scoring confidenza ────────────────────────────────────────────────────────

function scoreMatch(player, candidates) {
  if (!candidates.length) return null;

  const normPlayer = normalizeName(player.nome);
  const playerYear = player.dataNascita
    ? new Date(player.dataNascita).getFullYear()
    : null;

  // Filtra per corrispondenza nome normalizzato
  const nameHits = candidates.filter(c => normalizeName(c.nome) === normPlayer);
  if (!nameHits.length) return null;

  if (playerYear) {
    const yearHits = nameHits.filter(c => {
      if (!c.dataNascita) return false;
      return new Date(c.dataNascita).getFullYear() === playerYear;
    });
    if (yearHits.length === 1) return { c: yearHits[0], confidence: 'HIGH' };
    if (yearHits.length > 1)  return { c: yearHits[0], confidence: 'MEDIUM' };
    // Nome esatto, data discordante o mancante
    if (nameHits.length === 1) return { c: nameHits[0], confidence: 'MEDIUM' };
    return { c: nameHits[0], confidence: 'LOW' };
  }

  // Nessuna dataNascita in DB
  if (nameHits.length === 1) return { c: nameHits[0], confidence: 'MEDIUM' };
  return { c: nameHits[0], confidence: 'LOW' };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const fromArg = process.argv.indexOf('--from');
  const startFrom = fromArg !== -1 ? parseInt(process.argv[fromArg + 1], 10) - 1 : 0;

  const pool    = new Pool({ connectionString: process.env.DATABASE_URL });
  const players = await loadPlayers(pool);
  await pool.end();

  console.log(`[backfill] ${players.length} giocatori senza TM ID${startFrom > 0 ? `, riprendo da #${startFrom + 1}` : ''}`);

  // Carica proposals già salvate (per resume)
  let proposals = [];
  if (fs.existsSync(OUTPUT_FILE)) {
    try {
      proposals = JSON.parse(fs.readFileSync(OUTPUT_FILE, 'utf8'));
      console.log(`[backfill] ${proposals.length} proposals già presenti nel file`);
    } catch { proposals = []; }
  }
  const alreadyDone = new Set(proposals.map(p => p.id));

  const browser = await createBrowser();
  const page    = await browser.newPage();

  await page.setExtraHTTPHeaders({
    'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  });

  const counters = { high: 0, medium: 0, low: 0, notFound: 0, errors: 0 };

  try {
    for (let i = startFrom; i < players.length; i++) {
      const p = players[i];

      if (alreadyDone.has(p.id)) {
        process.stdout.write(`[${i+1}/${players.length}] ${p.nome} — già presente, salto.\n`);
        continue;
      }

      process.stdout.write(`[${i+1}/${players.length}] ${p.nome}… `);

      let proposal;
      try {
        const candidates = await searchTm(page, p.nome);
        const match      = scoreMatch(p, candidates);

        const dnDb = p.dataNascita
          ? new Date(p.dataNascita).toISOString().slice(0, 10)
          : null;

        proposal = {
          id:           p.id,
          nome:         p.nome,
          squadra:      p.squadra,
          dataNascita:  dnDb,
          tmIdProposed: match ? match.c.tmId : null,
          // lasciato null: da compilare nella Fase 2 (revisione umana)
          tmIdConfirmed: null,
          tmNomeFound:  match ? match.c.nome : null,
          tmDatFound:   match ? match.c.dataNascita : null,
          tmUrl:        match ? `${BASE_URL}/a/profil/spieler/${match.c.tmId}` : null,
          confidence:   match ? match.confidence : 'NOT_FOUND',
          nCandidati:   candidates.length,
        };

        const conf = proposal.confidence;
        if (conf === 'HIGH')      counters.high++;
        else if (conf === 'MEDIUM') counters.medium++;
        else if (conf === 'LOW')    counters.low++;
        else                        counters.notFound++;

        const icon = conf === 'HIGH' ? '✓' : conf === 'NOT_FOUND' ? '✗' : '~';
        console.log(`${icon} ${conf}${match ? ` → ${match.c.tmId} (${match.c.nome})` : ` (${candidates.length} candidati)`}`);

      } catch (err) {
        counters.errors++;
        console.log(`⚠ errore: ${err.message}`);
        proposal = { id: p.id, nome: p.nome, squadra: p.squadra, confidence: 'ERROR', error: err.message };
      }

      proposals.push(proposal);
      // Salva dopo ogni giocatore (checkpoint continuo)
      fs.writeFileSync(OUTPUT_FILE, JSON.stringify(proposals, null, 2), 'utf8');

      if (i < players.length - 1) {
        await new Promise(r => setTimeout(r, DELAY_MS + Math.floor(Math.random() * 700)));
      }
    }
  } finally {
    await page.close();
    await browser.close();
  }

  console.log('\n══ Riepilogo ══════════════════════════════════════════');
  console.log(`HIGH:      ${counters.high}  (match certo nome+data)`);
  console.log(`MEDIUM:    ${counters.medium}  (match parziale)`);
  console.log(`LOW:       ${counters.low}  (match incerto)`);
  console.log(`NOT_FOUND: ${counters.notFound}  (nessun candidato per nome)`);
  console.log(`ERRORS:    ${counters.errors}`);
  console.log(`Salvato:   ${OUTPUT_FILE}`);
}

main().catch(e => { console.error('[backfill] FATAL:', e.message); process.exit(1); });
