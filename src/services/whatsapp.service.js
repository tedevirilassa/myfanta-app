// src/services/whatsapp.service.js
// Singleton WhatsApp Web client con sessione persistente su disco (LocalAuth).
// Il client si avvia in background; i metodi send* sono no-op se non è READY.
'use strict';

const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const fs    = require('fs');
const path  = require('path');

// Stato condiviso accessibile via getStatus()
const _state = {
  status: 'INITIALIZING', // INITIALIZING | QR_PENDING | READY | DISCONNECTED
  qrDataURL: null,
  phone: null,
};

let _client = null;

function getStatus() {
  return { status: _state.status, qrDataURL: _state.qrDataURL, phone: _state.phone };
}

function isReady() {
  return _state.status === 'READY';
}

async function initWhatsApp() {
  _client = new Client({
    authStrategy: new LocalAuth({ dataPath: './whatsapp-session' }),
    puppeteer: {
      headless: true,
      executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    },
  });

  _client.on('qr', async (qrString) => {
    _state.status = 'QR_PENDING';
    _state.qrDataURL = await QRCode.toDataURL(qrString);
    console.log('[whatsapp] QR code pronto — visita /admin/whatsapp per scansionarlo');
  });

  _client.on('ready', () => {
    _state.status = 'READY';
    _state.qrDataURL = null;
    _state.phone = _client.info?.wid?.user ?? null;
    console.log('[whatsapp] Client connesso. Numero:', _state.phone);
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
}

/** Distrugge il client esistente e lo re-inizializza (mostra nuovo QR). */
async function reinitWhatsApp() {
  _state.status = 'INITIALIZING';
  _state.qrDataURL = null;
  _state.phone = null;
  if (_client) {
    try { await _client.destroy(); } catch (_) {}
    _client = null;
  }
  await initWhatsApp();
}

/** Elimina la cartella sessione e re-inizializza (forza nuovo QR). */
async function resetSession() {
  const sessionDir = path.resolve('./whatsapp-session');
  _state.status = 'INITIALIZING';
  _state.qrDataURL = null;
  _state.phone = null;
  if (_client) {
    try { await _client.destroy(); } catch (_) {}
    _client = null;
  }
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
  if (!isReady()) return;
  try {
    const parametriService = require('./parametri.service');
    const params = await parametriService.getAll();
    if (params.whatsapp_enabled !== 'true' && params.whatsapp_enabled !== true) return;
    let groupId = tipo ? params[`whatsapp_group_${tipo}`] : null;
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) {
      groupId = params.whatsapp_group_id;
    }
    if (!groupId || typeof groupId !== 'string' || !groupId.trim()) return;
    await _client.sendMessage(groupId.trim(), message);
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
 */
async function getGroups() {
  if (!isReady()) return [];
  try {
    return await _client.pupPage.evaluate(() => {
      const col = window.require('WAWebCollections');
      const all = col?.Chat?.getModelsArray?.() || [];
      return all
        .filter(c => c.id?._serialized?.endsWith('@g.us'))
        .map(c => ({ id: c.id._serialized, name: c.name || c.attributes?.name, participants: c.groupMetadata?.participants?.length ?? '?' }));
    });
  } catch (err) {
    console.error('[whatsapp] getGroups error:', err.message);
    return [];
  }
}

module.exports = { initWhatsApp, reinitWhatsApp, resetSession, getStatus, isReady, sendToGroup, sendToUser, sendToMany, getGroups, refreshGroups };
