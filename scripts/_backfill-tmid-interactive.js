'use strict';
// Backfill transfermarktId interattivo: un giocatore alla volta, sessione Chrome fresca per ognuno.
// Usage: node scripts/_backfill-tmid-interactive.js [--from N]
//   --from N  salta i primi N-1 giocatori (1-based)
//
// Comandi al prompt:
//   [Invio]      → salva il TM ID trovato e vai al prossimo
//   s            → salta senza salvare
//   <ID numerico>→ salva quell'ID (override manuale)
//   q            → esci

require('dotenv').config();

if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
}

const readline = require('readline');
const { Pool }  = require('pg');
const { createBrowser } = require('../src/services/transfermarkt.service');

const BASE_URL = 'https://www.transfermarkt.it';

// ── Normalizzazione nome ──────────────────────────────────────────────────────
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
    WHERE active = false AND ("transfermarktId" IS NULL OR "transfermarktId" = '')
    ORDER BY squadra, nome
  `);
  return rows;
}

async function saveTmId(pool, id, tmId) {
  await pool.query('UPDATE giocatori SET "transfermarktId" = $1 WHERE id = $2', [String(tmId), id]);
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
    const links   = document.querySelectorAll('a[href*="/profil/spieler/"]');
    const seen    = new Set();

    links.forEach(link => {
      const href    = link.getAttribute('href') || '';
      const tmMatch = href.match(/\/spieler\/(\d+)/);
      if (!tmMatch) return;
      const tmId = tmMatch[1];
      if (seen.has(tmId)) return;
      seen.add(tmId);

      const nome = (link.textContent || '').trim();
      if (!nome) return;

      const row = link.closest('tr');
      let dataNascita = null;
      if (row) {
        for (const td of Array.from(row.querySelectorAll('td'))) {
          const m = td.textContent.trim().match(/(\d{2})\.(\d{2})\.(\d{4})/);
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

  const nameHits = candidates.filter(c => normalizeName(c.nome) === normPlayer);
  if (!nameHits.length) return null;

  if (playerYear) {
    const yearHits = nameHits.filter(c => c.dataNascita && new Date(c.dataNascita).getFullYear() === playerYear);
    if (yearHits.length === 1) return { c: yearHits[0], confidence: 'HIGH' };
    if (yearHits.length > 1)  return { c: yearHits[0], confidence: 'MEDIUM' };
    if (nameHits.length === 1) return { c: nameHits[0], confidence: 'MEDIUM' };
    return { c: nameHits[0], confidence: 'LOW' };
  }

  if (nameHits.length === 1) return { c: nameHits[0], confidence: 'MEDIUM' };
  return { c: nameHits[0], confidence: 'LOW' };
}

// ── Prompt ────────────────────────────────────────────────────────────────────
function ask(rl, prompt) {
  return new Promise(resolve => rl.question(prompt, resolve));
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const fromArg   = process.argv.indexOf('--from');
  const startFrom = fromArg !== -1 ? parseInt(process.argv[fromArg + 1], 10) - 1 : 0;

  const pool    = new Pool({ connectionString: process.env.DATABASE_URL });
  const players = await loadPlayers(pool);

  if (!players.length) {
    console.log('[backfill] Nessun giocatore senza transfermarktId. Fine.');
    await pool.end();
    return;
  }

  console.log(`\n[backfill] ${players.length} giocatori senza TM ID${startFrom > 0 ? `, inizio da #${startFrom + 1}` : ''}`);
  console.log('[backfill] Comandi: [Invio] salva+prossimo | [s] salta | [ID numerico] override | [q] esci\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  let saved = 0, skipped = 0;

  try {
    for (let i = startFrom; i < players.length; i++) {
      const p     = players[i];
      const dnStr = p.dataNascita ? new Date(p.dataNascita).toISOString().slice(0, 10) : 'n/d';

      console.log(`\n${'─'.repeat(52)}`);
      console.log(`[${i + 1}/${players.length}]  ${p.nome}`);
      console.log(`           squadra: ${p.squadra || '—'}  |  ruolo: ${p.ruolo || '—'}  |  nato: ${dnStr}`);

      // Sessione Chrome fresca
      const browser = await createBrowser();
      const page    = await browser.newPage();
      await page.setExtraHTTPHeaders({
        'Accept-Language': 'it-IT,it;q=0.9,en-US;q=0.8',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      });

      let match      = null;
      let candidates = [];
      try {
        candidates = await searchTm(page, p.nome);
        match      = scoreMatch(p, candidates);
      } catch (err) {
        console.log(`   ⚠ Errore ricerca: ${err.message}`);
      } finally {
        await page.close();
        await browser.close();
      }

      // Mostra risultato
      if (match) {
        const icon = match.confidence === 'HIGH' ? '✓' : '~';
        console.log(`\n   ${icon} ${match.confidence}  →  ID: ${match.c.tmId}  |  "${match.c.nome}"  |  nato: ${match.c.dataNascita || 'n/d'}`);
        console.log(`      ${BASE_URL}/a/profil/spieler/${match.c.tmId}`);
      } else {
        console.log(`\n   ✗ Nessun match  (${candidates.length} candidati trovati su TM)`);
      }

      const defaultId  = match ? match.c.tmId : null;
      const promptLine = defaultId
        ? `\n   [Invio] salva ${defaultId} | [s] salta | [ID] override | [q] esci → `
        : `\n   [s] salta | [ID numerico] salva manuale | [q] esci → `;

      const answer = (await ask(rl, promptLine)).trim().toLowerCase();

      if (answer === 'q') {
        console.log('\n[backfill] Uscita.');
        break;
      }

      if (answer === 's') {
        console.log('   Saltato.');
        skipped++;
        continue;
      }

      // Determina ID da salvare
      let tmIdToSave = null;
      if (answer === '' && defaultId) {
        tmIdToSave = defaultId;
      } else if (/^\d+$/.test(answer)) {
        tmIdToSave = answer;
      } else {
        console.log('   Input non riconosciuto — saltato.');
        skipped++;
        continue;
      }

      try {
        await saveTmId(pool, p.id, tmIdToSave);
        console.log(`   ✓ Salvato  transfermarktId = ${tmIdToSave}`);
        saved++;
      } catch (err) {
        // unique constraint: quell'ID è già usato da un altro giocatore
        if (err.code === '23505') {
          console.log(`   ⚠ ID ${tmIdToSave} già assegnato ad un altro giocatore — saltato.`);
          skipped++;
        } else {
          throw err;
        }
      }
    }
  } finally {
    rl.close();
    await pool.end();
  }

  console.log(`\n${'═'.repeat(52)}`);
  console.log(`Salvati: ${saved}   Saltati: ${skipped}`);
}

main().catch(e => { console.error('[backfill] FATAL:', e.message); process.exit(1); });
