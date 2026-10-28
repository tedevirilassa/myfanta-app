// src/services/whatsapp.service.js
// Singleton WhatsApp Web client con sessione persistente su disco (LocalAuth).
// Il client si avvia in background; i metodi send* sono no-op se non è READY.
'use strict';

const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const fs    = require('fs');
const path  = require('path');
const os    = require('os');
const { execSync } = require('child_process');

// Stato condiviso accessibile via getStatus()
const _state = {
  status: 'INITIALIZING', // INITIALIZING | QR_PENDING | READY | DISCONNECTED
  qrDataURL: null,
  phone: null,
};

/**
 * Risolve un browser Chromium utilizzabile per Puppeteer (whatsapp-web.js).
 * Priorità: env WHATSAPP_CHROME_PATH → Chrome standard → Edge → Chromium di
 * Playwright (ms-playwright). Restituisce null se non trova nulla.
 */
function _findChromePath() {
  const candidates = [];
  if (process.env.WHATSAPP_CHROME_PATH) candidates.push(process.env.WHATSAPP_CHROME_PATH);

  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const home = os.homedir();

  candidates.push(
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    // Chromium installato da Playwright (`npx playwright install chromium`)
    path.join(local, 'ms-playwright', 'chromium-1228', 'chrome-win64', 'chrome.exe'),
    path.join(local, 'ms-playwright', 'chromium-1217', 'chrome-win64', 'chrome.exe'),
    path.join(home, '.cache', 'puppeteer', 'chrome', 'win64-*', 'chrome-win64', 'chrome.exe')
  );

  for (const c of candidates) {
    if (c.includes('*')) continue; // i glob non vengono espansi da existsSync
    try { if (fs.existsSync(c)) return c; } catch (_) {}
  }

  // Ultimo tentativo: cerca ricorsivamente un chrome.exe sotto ms-playwright
  try {
    const base = path.join(local, 'ms-playwright');
    if (fs.existsSync(base)) {
      const found = fs.readdirSync(base)
        .map((d) => path.join(base, d, 'chrome-win64', 'chrome.exe'))
        .find((p) => fs.existsSync(p));
      if (found) return found;
    }
  } catch (_) {}

  return null;
}

let _client = null;
let _watchdogTimer = null;

const WATCHDOG_INTERVAL_MS = 15 * 60 * 1000; // 15 minuti
const WATCHDOG_INITIALIZING_MAX_MS = 5 * 60 * 1000; // 5 minuti max in INITIALIZING

let _initializingStartedAt = null;

function _startWatchdog() {
  if (_watchdogTimer) clearInterval(_watchdogTimer);
  _watchdogTimer = setInterval(async () => {
    if (_state.status === 'READY') return;

    if (_state.status === 'INITIALIZING') {
      // Considera stuck se INITIALIZING dura più di 5 minuti
      if (!_initializingStartedAt) { _initializingStartedAt = Date.now(); return; }
      if (Date.now() - _initializingStartedAt < WATCHDOG_INITIALIZING_MAX_MS) return;
      console.warn('[whatsapp] watchdog: bloccato in INITIALIZING da >5 min — reinit automatico');
      _initializingStartedAt = null;
    } else if (_state.status === 'QR_PENDING') {
      // In attesa di scansione QR: non reinizializzare, la sessione LocalAuth è già sul disco.
      // L'utente deve semplicemente scansionare il QR su /admin/whatsapp.
      _initializingStartedAt = null;
      return;
    } else {
      _initializingStartedAt = null;
      console.warn(`[whatsapp] watchdog: stato ${_state.status} — avvio riconnessione automatica`);
    }

    try {
      await reinitWhatsApp();
    } catch (err) {
      console.error('[whatsapp] watchdog reinit error:', err.message);
    }
  }, WATCHDOG_INTERVAL_MS);
}

// Coda messaggi in attesa che il client diventi READY
const _queue = [];           // [{message, tipo, enqueuedAt}]

// Storico ultimi messaggi inviati — persisto su DB (chiave whatsapp_history)
const _history = [];         // [{message, tipo, sentAt}]
const HISTORY_MAX = 15;
const QUEUE_MAX   = 20;
const QUEUE_TTL_MS = 0; // nessun TTL — messaggi in coda fino alla riconnessione

const WA_HISTORY_KEY = 'whatsapp_history';
const WA_QUEUE_KEY   = 'whatsapp_queue';

async function _persistHistory() {
  try {
    const prisma = require('../lib/prisma');
    const val = JSON.stringify(_history);
    await prisma.parametro.upsert({
      where:  { chiave: WA_HISTORY_KEY },
      update: { valore: val },
      create: { chiave: WA_HISTORY_KEY, valore: val, descrizione: 'Storico ultimi messaggi WA inviati (JSON)' },
    });
  } catch { /* non bloccante */ }
}

async function _persistQueue() {
  try {
    const prisma = require('../lib/prisma');
    const val = JSON.stringify(_queue);
    await prisma.parametro.upsert({
      where:  { chiave: WA_QUEUE_KEY },
      update: { valore: val },
      create: { chiave: WA_QUEUE_KEY, valore: val, descrizione: 'Coda messaggi WA in attesa (JSON)' },
    });
  } catch { /* non bloccante */ }
}

async function _loadFromDB() {
  try {
    const prisma = require('../lib/prisma');
    const [hRow, qRow] = await Promise.all([
      prisma.parametro.findUnique({ where: { chiave: WA_HISTORY_KEY } }),
      prisma.parametro.findUnique({ where: { chiave: WA_QUEUE_KEY } }),
    ]);
    if (hRow?.valore) {
      const loaded = JSON.parse(hRow.valore);
      _history.length = 0;
      _history.push(...loaded.slice(0, HISTORY_MAX));
      console.log(`[whatsapp] storico caricato dal DB (${_history.length} messaggi)`);
    }
    if (qRow?.valore) {
      const loaded = JSON.parse(qRow.valore);
      _queue.length = 0; // evita duplicati in caso di reinit
      _queue.push(...loaded.slice(0, QUEUE_MAX));
      if (loaded.length) {
        console.log(`[whatsapp] coda ripristinata dal DB (${loaded.length} messaggi in attesa)`);
      }
    }
  } catch (err) {
    console.warn('[whatsapp] _loadFromDB error:', err.message);
  }
}

function _addToHistory(message, tipo) {
  _history.unshift({ message, tipo: tipo || null, sentAt: new Date().toISOString() });
  if (_history.length > HISTORY_MAX) _history.length = HISTORY_MAX;
  _persistHistory(); // fire-and-forget
}

function getHistory() {
  return [..._history];
}

function getQueue() {
  return _queue.map(m => ({ ...m }));
}

function _enqueue(message, tipo) {
  if (_queue.length >= QUEUE_MAX) {
    console.warn('[whatsapp] queue piena — messaggio scartato:', tipo);
    return;
  }
  // ignora duplicati esatti già in coda
  if (_queue.some(m => m.message === message && m.tipo === tipo)) {
    console.warn('[whatsapp] messaggio duplicato ignorato, tipo:', tipo);
    return;
  }
  _queue.push({ message, tipo, enqueuedAt: Date.now() });
  console.log(`[whatsapp] messaggio in coda (${_queue.length} in attesa), tipo: ${tipo}`);
  _persistQueue(); // fire-and-forget
}

async function _flushQueue() {
  const fresh = _queue.splice(0, _queue.length);
  if (!fresh.length) {
    _persistQueue();
    return;
  }

  console.log(`[whatsapp] flush coda: ${fresh.length} messaggi da inviare`);
  for (const item of fresh) {
    await sendToGroup(item.message, item.tipo);
  }
  _persistQueue(); // persiste la coda vuota nel DB per evitare re-invio al prossimo riavvio
}

function getStatus() {
  return { status: _state.status, qrDataURL: _state.qrDataURL, phone: _state.phone };
}

function isReady() {
  return _state.status === 'READY';
}

async function initWhatsApp() {
  const chromePath = _findChromePath();
  if (!chromePath) {
    console.error('[whatsapp] Nessun browser Chromium trovato (Chrome/Edge/Playwright). WhatsApp non verrà avviato.');
  } else {
    console.log('[whatsapp] Browser Chromium usato:', chromePath);
  }

  const puppeteerOpts = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  };
  if (chromePath) puppeteerOpts.executablePath = chromePath;

  _client = new Client({
    authStrategy: new LocalAuth({ dataPath: './whatsapp-session' }),
    puppeteer: puppeteerOpts,
  });

  _client.on('qr', async (qrString) => {
    _state.status = 'QR_PENDING';
    _state.qrDataURL = await QRCode.toDataURL(qrString);
    _initializingStartedAt = null;
    console.log('[whatsapp] QR code pronto — visita /admin/whatsapp per scansionarlo');
  });

  _client.on('ready', () => {
    _state.status = 'READY';
    _state.qrDataURL = null;
    _state.phone = _client.info?.wid?.user ?? null;
    _initializingStartedAt = null;
    console.log('[whatsapp] Client connesso. Numero:', _state.phone);
    // Svuota la coda dei messaggi in attesa (anche quelli ripristinati dal DB)
    setTimeout(_flushQueue, 1000);
  });

  _client.on('authenticated', () => {
    console.log('[whatsapp] Sessione autenticata');
  });

  _client.on('auth_failure', (msg) => {
    _state.status = 'DISCONNECTED';
    console.error('[whatsapp] Auth fallita:', msg);
  });

  _client.on('disconnected', (reason) => {
    _state.status = 'DISCONNECTED';
    _state.qrDataURL = null;
    console.warn('[whatsapp] Client disconnesso:', reason);
  });

  _client.initialize().catch((err) => {
    _state.status = 'DISCONNECTED';
    console.error('[whatsapp] Errore inizializzazione:', err.message);
  });

  // Carica storico e coda persistiti dal DB (non-blocking)
  _loadFromDB();

  _startWatchdog();
}

/** Forza la chiusura del processo Chrome gestito da Puppeteer (zombie guard). */
function _killBrowserProcess() {
  // Tentativo 1: kill via PID Puppeteer (preciso)
  try {
    const pid = _client?.pupBrowser?.process()?.pid;
    if (pid) {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore' });
      } else {
        process.kill(-pid, 'SIGKILL');
      }
      console.log(`[whatsapp] Chrome (PID ${pid}) terminato`);
      return;
    }
  } catch (_) {}
  // Tentativo 2: kill per cmdline contenente "whatsapp-session" (fallback zombie)
  try {
    if (process.platform === 'win32') {
      execSync(
        `wmic process where "(name='chrome.exe' or name='msedge.exe') and commandline like '%whatsapp-session%'" call terminate`,
        { stdio: 'ignore', shell: true }
      );
    } else {
      execSync('pkill -9 -f "(chrome|chromium|msedge).*whatsapp-session"', { stdio: 'ignore' });
    }
    console.log('[whatsapp] processi browser (whatsapp-session) terminati via fallback');
  } catch (_) {}
}

/** Distrugge il client esistente e lo re-inizializza (mostra nuovo QR). */
async function reinitWhatsApp() {
  _state.status = 'INITIALIZING';
  _state.qrDataURL = null;
  _state.phone = null;
  if (_client) {
    _killBrowserProcess();
    try { await _client.destroy(); } catch (_) {}
    _client = null;
  }
  // lascia il tempo al processo di rilasciare i lock sui file
  await new Promise(r => setTimeout(r, 1500));
  await initWhatsApp();
}

/** Elimina la cartella sessione e re-inizializza (forza nuovo QR). */
async function resetSession() {
  const sessionDir = path.resolve('./whatsapp-session');
  _state.status = 'INITIALIZING';
  _state.qrDataURL = null;
  _state.phone = null;
  if (_client) {
    _killBrowserProcess();
    try { await _client.destroy(); } catch (_) {}
    _client = null;
  }
  await new Promise(r => setTimeout(r, 2000));
  if (fs.existsSync(sessionDir)) {
    fs.rmSync(sessionDir, { recursive: true, force: true });
    console.log('[whatsapp] Cartella sessione eliminata:', sessionDir);
  }
  await initWhatsApp();
}

/**
 * Invia un messaggio al gruppo configurato.
 * @param {string} message
 * @param {string|null} tipo  chiave senza prefisso: 'mercato', 'asta', 'gestione_rosa'.
 *                           Se omesso o il parametro specifico è vuoto, usa whatsapp_group_id.
 */
async function sendToGroup(message, tipo = null) {
  if (!isReady()) {
    console.warn(`[whatsapp] client non READY (${_state.status}) — messaggio in coda, tipo: ${tipo}`);
    _enqueue(message, tipo);
    return;
  }
  try {
    const parametriService = require('./parametri.service');
    const params = await parametriService.getAll();
    if (params.whatsapp_enabled !== 'true' && params.whatsapp_enabled !== true) {
      console.warn('[whatsapp] sendToGroup skip — whatsapp_enabled non è true');
      return;
    }
    let groupId = tipo ? params[`whatsapp_group_${tipo}`] : null;
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) {
      groupId = params.whatsapp_group_id;
    }
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) {
      console.warn(`[whatsapp] sendToGroup skip — nessun group_id configurato (tipo: ${tipo})`);
      return;
    }
    console.log(`[whatsapp] sendToGroup → ${groupId} (tipo: ${tipo})`);
    await _client.sendMessage(groupId.trim(), message);
    _addToHistory(message, tipo);
  } catch (err) {
    console.error('[whatsapp] sendToGroup error:', err.message);
  }
}

/**
 * Recupera i gruppi WA e salva il risultato in whatsapp_groups_cache.
 */
async function refreshGroups() {
  const groups = await getGroups();
  try {
    const prisma = require('../lib/prisma');
    await prisma.parametro.upsert({
      where:  { chiave: 'whatsapp_groups_cache' },
      update: { valore: JSON.stringify(groups) },
      create: { chiave: 'whatsapp_groups_cache', valore: JSON.stringify(groups), descrizione: 'JSON array [{id,name}] gruppi WhatsApp. Aggiornato automaticamente.' },
    });
    const { invalidateCache } = require('./parametri.service');
    invalidateCache();
  } catch (err) {
    console.error('[whatsapp] refreshGroups save error:', err.message);
  }
  return groups;
}

/**
 * Invia un messaggio diretto a un utente (se ha notifWhatsapp=true e whatsappNumber impostato).
 * Fire-and-forget sicuro.
 */
async function sendToUser(userId, message) {
  if (!isReady()) return;
  try {
    const parametriService = require('./parametri.service');
    const params = await parametriService.getAll();
    if (params.whatsapp_enabled !== 'true' && params.whatsapp_enabled !== true) return;

    const prisma = require('../lib/prisma');
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { notifWhatsapp: true, whatsappNumber: true } });
    if (!user?.notifWhatsapp || !user?.whatsappNumber) return;

    // Normalizza numero: +39XXXXXXXXXX → 39XXXXXXXXXX@c.us
    const raw = user.whatsappNumber.replace(/\D/g, '');
    const chatId = `${raw}@c.us`;
    await _client.sendMessage(chatId, message);
  } catch (err) {
    console.error('[whatsapp] sendToUser error:', err.message);
  }
}

/**
 * Invia a una lista di utenti (controlla preferenza per ciascuno).
 */
async function sendToMany(userIds, message) {
  for (const id of userIds) {
    await sendToUser(id, message);
  }
}

/**
 * Ritorna la lista dei gruppi WhatsApp a cui il client è iscritto.
 * Ritenta fino a 3 volte con 2s di attesa se il risultato è vuoto
 * (WhatsApp Web può non aver ancora caricato i modelli delle chat).
 */
async function getGroups() {
  if (!isReady()) return [];

  // Verifica che il client sia effettivamente connesso a livello WA (non solo READY in stato locale)
  try {
    const waState = await _client.getState();
    if (waState !== 'CONNECTED') {
      console.warn(`[whatsapp] getGroups skip — WAState: ${waState} (atteso CONNECTED)`);
      return [];
    }
  } catch (err) {
    console.warn('[whatsapp] getGroups: getState() fallito:', err.message);
    return [];
  }

  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const groups = await _client.pupPage.evaluate(() => {
        const col = window.require('WAWebCollections');
        const all = col?.Chat?.getModelsArray?.() || [];
        return all
          .filter(c => c.id?._serialized?.endsWith('@g.us'))
          .map(c => ({ id: c.id._serialized, name: c.name || c.attributes?.name, participants: c.groupMetadata?.participants?.length ?? '?' }));
      });
      if (groups.length > 0 || attempt === MAX_ATTEMPTS) return groups;
      // Gruppi non ancora caricati: attendi e riprova
      console.log(`[whatsapp] getGroups: tentativo ${attempt}/${MAX_ATTEMPTS} — 0 gruppi, riprovo in 2s…`);
      await new Promise(r => setTimeout(r, 2000));
    } catch (err) {
      console.error('[whatsapp] getGroups error:', err.message);
      return [];
    }
  }
  return [];
}

module.exports = { initWhatsApp, reinitWhatsApp, resetSession, getStatus, isReady, sendToGroup, sendToUser, sendToMany, getGroups, refreshGroups, getHistory, getQueue };
