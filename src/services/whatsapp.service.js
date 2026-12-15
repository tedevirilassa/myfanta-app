// src/services/whatsapp.service.js
// Singleton WhatsApp Web client con sessione persistente su disco (LocalAuth).
// Il client si avvia in background; i metodi send* sono no-op se non è READY.
'use strict';

const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const fs    = require('fs');
const path  = require('path');
const os    = require('os');
const { execSync, execFileSync } = require('child_process');

// Service di alert (email agli admin) — richiesto lazy per evitare cicli di require.
function _alertSvc() {
  return require('./whatsapp-sessione-alert.service');
}

// Stato condiviso accessibile via getStatus()
const _state = {
  status: 'INITIALIZING', // INITIALIZING | QR_PENDING | READY | DISCONNECTED
  qrDataURL: null,
  phone: null,
  lastError: null,        // ultimo errore (diagnostica in /admin/whatsapp)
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

// Finestra (ms) durante la quale un riavvio manuale dell'admin non genera
// l'email "sessione scaduta": l'admin è già sulla pagina del QR.
let _silenziaAlertScadenzaFino = 0;

function _segnalaNonAutorizzato(motivo, stato) {
  if (Date.now() < _silenziaAlertScadenzaFino) return;
  _alertSvc().programmaAlert(motivo, stato || _state.status);
}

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
    return 'dropped';
  }
  // ignora duplicati esatti già in coda
  if (_queue.some(m => m.message === message && m.tipo === tipo)) {
    console.warn('[whatsapp] messaggio duplicato ignorato, tipo:', tipo);
    return 'duplicate';
  }
  _queue.push({ message, tipo, enqueuedAt: Date.now() });
  console.log(`[whatsapp] messaggio in coda (${_queue.length} in attesa), tipo: ${tipo}`);
  _persistQueue(); // fire-and-forget
  return 'queued';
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
  return { status: _state.status, qrDataURL: _state.qrDataURL, phone: _state.phone, lastError: _state.lastError };
}

function isReady() {
  return _state.status === 'READY';
}

async function initWhatsApp() {
  // Un browser rimasto attivo dopo un riavvio del server tiene il lock del
  // profilo: va terminato, altrimenti l'avvio fallisce sempre.
  await _cleanupZombieBrowsers();
  _state.lastError = null;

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
    _state.lastError = null;
    _state.qrDataURL = await QRCode.toDataURL(qrString);
    _initializingStartedAt = null;
    console.log('[whatsapp] QR code pronto — visita /admin/whatsapp per scansionarlo');
    _segnalaNonAutorizzato('Sessione WhatsApp scaduta: serve una nuova scansione del QR', 'QR_PENDING');
  });

  _client.on('ready', () => {
    _state.status = 'READY';
    _state.lastError = null;
    _state.qrDataURL = null;
    _state.phone = _client.info?.wid?.user ?? null;
    _initializingStartedAt = null;
    console.log('[whatsapp] Client connesso. Numero:', _state.phone);
    // Chiude l'episodio di sessione assente: annulla l'alert e svuota l'elenco
    _alertSvc().sessioneRipristinata()
      .catch(err => console.error('[whatsapp] alert sessione ripristinata error:', err.message));
    // Svuota la coda dei messaggi in attesa (anche quelli ripristinati dal DB)
    setTimeout(_flushQueue, 1000);
  });

  _client.on('authenticated', () => {
    console.log('[whatsapp] Sessione autenticata');
  });

  _client.on('auth_failure', (msg) => {
    _state.status = 'DISCONNECTED';
    _state.lastError = `Autenticazione fallita: ${msg}`;
    console.error('[whatsapp] Auth fallita:', msg);
    _segnalaNonAutorizzato(`Autenticazione WhatsApp fallita: ${msg}`, 'DISCONNECTED');
  });

  _client.on('disconnected', (reason) => {
    _state.status = 'DISCONNECTED';
    _state.lastError = `Client disconnesso: ${reason}`;
    _state.qrDataURL = null;
    console.warn('[whatsapp] Client disconnesso:', reason);
    _segnalaNonAutorizzato(`Sessione WhatsApp disconnessa: ${reason}`, 'DISCONNECTED');
  });

  _client.initialize().catch((err) => {
    _state.status = 'DISCONNECTED';
    _state.lastError = `Errore inizializzazione: ${err.message}`;
    console.error('[whatsapp] Errore inizializzazione:', err.message);
    _segnalaNonAutorizzato(`Errore di inizializzazione del client WhatsApp: ${err.message}`, 'DISCONNECTED');
  });

  // Carica storico e coda persistiti dal DB (non-blocking)
  _loadFromDB();

  _startWatchdog();
}

/** Cartella profilo Chromium creata da LocalAuth (clientId assente → "session"). */
function _sessionDir() {
  return path.join(path.resolve('./whatsapp-session'), 'session');
}

/**
 * PID dei processi browser che usano la cartella sessione.
 * Include i browser "zombie" rimasti attivi dopo un riavvio del server: tengono
 * il `lockfile` del profilo e fanno fallire ogni successivo avvio con
 * "The browser is already running for ...".
 */
function _browserPids() {
  const dir = _sessionDir();
  try {
    if (process.platform === 'win32') {
      // NB: niente wmic (non presente sui Windows recenti) e niente shell quoting:
      // execFileSync passa lo script PowerShell come singolo argomento.
      const script = [
        `$ProgressPreference = 'SilentlyContinue'`,
        `$d = '${dir.replace(/'/g, "''")}'`,
        `$names = @('chrome.exe','chromium.exe','msedge.exe','msedgewebview2.exe','brave.exe','opera.exe','vivaldi.exe')`,
        `@(Get-CimInstance Win32_Process | Where-Object { $names -contains $_.Name -and $_.CommandLine -like ('*' + $d + '*') } | ForEach-Object { $_.ProcessId }) -join ','`,
      ].join('; ');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: 20000, windowsHide: true,
      });
      return out.trim().split(',').filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0);
    }
    const out = execSync(`pgrep -f '${dir}'`, { encoding: 'utf8' });
    return out.trim().split(/\s+/).filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n > 0);
  } catch {
    // pgrep esce con 1 quando non trova nulla
    return [];
  }
}

/** Attende che i processi browser sulla sessione siano terminati. */
async function _waitBrowserClosed(maxMs = 10000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (_browserPids().length === 0) return true;
    await new Promise(r => setTimeout(r, 500));
  }
  return _browserPids().length === 0;
}

/** Rimuove i file di lock lasciati da un browser terminato male. */
function _removeStaleLocks() {
  const dir = _sessionDir();
  for (const f of ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { fs.rmSync(path.join(dir, f), { force: true }); } catch (_) {}
  }
}

/** Termina i browser zombie che occupano la cartella sessione (blocca l'avvio). */
async function _cleanupZombieBrowsers() {
  const pids = _browserPids();
  if (pids.length) {
    console.warn(`[whatsapp] processi browser ancora attivi sulla sessione (${pids.join(', ')}) — li termino`);
    _killBrowserProcess();
    if (!await _waitBrowserClosed()) {
      console.warn('[whatsapp] alcuni processi browser non si sono chiusi — l\'avvio potrebbe fallire');
      return;
    }
  }
  // Solo se nessun processo tiene il profilo il lockfile è davvero stale
  if (_browserPids().length === 0) _removeStaleLocks();
}

/** Forza la chiusura dei processi browser legati alla sessione (zombie guard). */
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
    }
  } catch (_) {}
  // Tentativo 2: qualsiasi browser che usa la cartella sessione (zombie da riavvio)
  const pids = _browserPids();
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /F /PID ${pid} /T`, { stdio: 'ignore' });
      } else {
        execSync(`kill -9 ${pid}`, { stdio: 'ignore' });
      }
      console.log(`[whatsapp] browser zombie (PID ${pid}) terminato`);
    } catch (_) {}
  }
  return pids.length;
}

/** Distrugge il client esistente e lo re-inizializza (mostra nuovo QR). */
async function reinitWhatsApp(opts = {}) {
  // Riavvio manuale dall'area admin: l'admin sta già guardando il QR, niente email.
  if (opts.manual) _silenziaAlertScadenzaFino = Date.now() + 5 * 60 * 1000;
  _state.status = 'INITIALIZING';
  _state.qrDataURL = null;
  _state.phone = null;
  if (_client) {
    _killBrowserProcess();
    try { await _client.destroy(); } catch (_) {}
    _client = null;
  }
  // lascia il tempo al processo di rilasciare i lock sui file
  await _waitBrowserClosed(5000);
  await new Promise(r => setTimeout(r, 1500));
  await initWhatsApp();
}

/** Elimina la cartella sessione e re-inizializza (forza nuovo QR). */
async function resetSession() {
  _silenziaAlertScadenzaFino = Date.now() + 5 * 60 * 1000;
  const sessionDir = path.resolve('./whatsapp-session');
  _state.status = 'INITIALIZING';
  _state.qrDataURL = null;
  _state.phone = null;
  _state.lastError = null;
  if (_client) {
    _killBrowserProcess();
    try { await _client.destroy(); } catch (_) {}
    _client = null;
  }
  // I file del profilo restano bloccati finché il browser non è davvero morto
  await _waitBrowserClosed();
  await new Promise(r => setTimeout(r, 1000));

  let errore = null;
  for (let tentativo = 1; tentativo <= 5; tentativo++) {
    try {
      if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
      if (!fs.existsSync(sessionDir)) { errore = null; break; }
      errore = 'cartella sessione ancora presente';
    } catch (err) {
      errore = err.message;
      console.warn(`[whatsapp] reset: eliminazione sessione fallita (tentativo ${tentativo}/5): ${err.code || err.message}`);
      _killBrowserProcess();
      await _waitBrowserClosed(3000);
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  if (errore) {
    // Fallback: svuota il profilo senza rimuovere la cartella (alcuni file possono
    // restare lockati per qualche istante, ma il QR va rigenerato comunque).
    try {
      for (const entry of fs.readdirSync(sessionDir)) {
        fs.rmSync(path.join(sessionDir, entry), { recursive: true, force: true });
      }
      _removeStaleLocks();
      console.warn('[whatsapp] reset: cartella sessione svuotata (rimozione completa non riuscita)');
    } catch (err) {
      console.error('[whatsapp] reset: impossibile svuotare la cartella sessione:', err.message);
    }
  } else {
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
    const esito = _enqueue(message, tipo);
    if (esito !== 'duplicate') {
      _alertSvc().registraNonInviato({
        canale:  'gruppo',
        tipo,
        message,
        motivo:  `Sessione WhatsApp non attiva (${_state.status})`,
        inCoda:  esito === 'queued',
      }).catch(() => {});
    }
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
    // Se l'invio è fallito perché la sessione è caduta, la comunicazione va registrata
    if (!isReady()) {
      _alertSvc().registraNonInviato({
        canale:  'gruppo',
        tipo,
        message,
        motivo:  `Invio fallito: ${err.message}`,
        inCoda:  false,
      }).catch(() => {});
    }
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
  if (!isReady()) {
    // I messaggi diretti non vengono messi in coda: si perdono. Vanno elencati
    // nell'email di alert agli admin.
    let destinatario = `#${userId}`;
    try {
      const prisma = require('../lib/prisma');
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { nickname: true } });
      if (u?.nickname) destinatario = `${u.nickname} (#${userId})`;
    } catch { /* ignora: l'etichetta è solo informativa */ }
    _alertSvc().registraNonInviato({
      canale:  'utente',
      destinatario,
      message,
      motivo:  `Sessione WhatsApp non attiva (${_state.status})`,
      inCoda:  false,
    }).catch(() => {});
    return;
  }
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
    if (!isReady()) {
      _alertSvc().registraNonInviato({
        canale:       'utente',
        destinatario: `#${userId}`,
        message,
        motivo:       `Invio fallito: ${err.message}`,
        inCoda:       false,
      }).catch(() => {});
    }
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

/** Elenco delle comunicazioni non inviate per sessione WhatsApp assente. */
async function getNonInviati() {
  return _alertSvc().getNonInviati();
}

module.exports = { initWhatsApp, reinitWhatsApp, resetSession, getStatus, isReady, sendToGroup, sendToUser, sendToMany, getGroups, refreshGroups, getHistory, getQueue, getNonInviati };
