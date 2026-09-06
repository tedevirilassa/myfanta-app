// src/services/nomination-cart.service.js
// "Carrello" privato delle nomination NON ancora inviate.
//
// Contesto: un presidente aggiunge giocatori al proprio carrello (privatissimo,
// visibile solo a lui) e solo quando clicca "Invia Nomination" quei giocatori
// diventano nomination reali (PENDING), visibili a tutti. Fino a quel momento
// NON si tocca `giocatori.availability` e non compare nulla agli altri
// presidenti (né nella pagina nomination, né accanto al nome del giocatore).
//
// Persistenza: riga in `parametri` con chiave `nom_carrello_<userId>_<auctionKey>`
// il cui valore è un JSON array di `giocatoreId` in ordine di aggiunta.
// Scelta "server" (come le vecchie nomination) per sopravvivere a reload/device.
"use strict";

const prisma = require("../lib/prisma");

function cartKey(userId, auctionKey) {
  return `nom_carrello_${userId}_${auctionKey}`;
}

async function _readIds(userId, auctionKey) {
  if (!userId || !auctionKey) return [];
  const row = await prisma.parametro
    .findUnique({ where: { chiave: cartKey(userId, auctionKey) }, select: { valore: true } })
    .catch(() => null);
  if (!row?.valore) return [];
  try {
    const arr = JSON.parse(row.valore);
    if (!Array.isArray(arr)) return [];
    // unici + numeri (mantiene l'ordine di aggiunta)
    const out = [];
    const seen = new Set();
    for (const x of arr) {
      const n = Number(x);
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) { seen.add(n); out.push(n); }
    }
    return out;
  } catch {
    return [];
  }
}

async function _writeIds(userId, auctionKey, ids) {
  const chiave = cartKey(userId, auctionKey);
  const valore = JSON.stringify(ids);
  await prisma.parametro.upsert({
    where:  { chiave },
    update: { valore, descrizione: `Carrello nomination utente ${userId} asta ${auctionKey} (non ancora inviate)` },
    create: { chiave, valore, descrizione: `Carrello nomination utente ${userId} asta ${auctionKey} (non ancora inviate)` },
  });
}

/** Ids (giocatoreId) attualmente nel carrello dell'utente per l'asta. */
async function getCartIds(userId, auctionKey) {
  return _readIds(userId, auctionKey);
}

/** True se il giocatore è già nel carrello dell'utente per l'asta. */
async function isInCart(userId, auctionKey, giocatoreId) {
  const ids = await _readIds(userId, auctionKey);
  return ids.includes(Number(giocatoreId));
}

/** Aggiunge (se non già presente). Ritorna { added:boolean, ids:number[] }. */
async function addToCart(userId, auctionKey, giocatoreId) {
  const ids = await _readIds(userId, auctionKey);
  const gid = Number(giocatoreId);
  if (ids.includes(gid)) return { added: false, ids };
  ids.push(gid);
  await _writeIds(userId, auctionKey, ids);
  return { added: true, ids };
}

/** Rimuove il giocatore dal carrello. Ritorna { removed:boolean, ids:number[] }. */
async function removeFromCart(userId, auctionKey, giocatoreId) {
  const ids = await _readIds(userId, auctionKey);
  const gid = Number(giocatoreId);
  const next = ids.filter((x) => x !== gid);
  if (next.length === ids.length) return { removed: false, ids: next };
  await _writeIds(userId, auctionKey, next);
  return { removed: true, ids: next };
}

/** Svuota il carrello dell'utente per l'asta. */
async function clearCart(userId, auctionKey) {
  if (!userId || !auctionKey) return;
  await prisma.parametro.deleteMany({ where: { chiave: cartKey(userId, auctionKey) } });
}

/**
 * Sostituisce il contenuto del carrello (usato dopo un submit con conflitti,
 * per rimuovere automaticamente i giocatori non più disponibili).
 */
async function setCartIds(userId, auctionKey, ids) {
  await _writeIds(userId, auctionKey, ids);
}

/**
 * Dettagli per la UI: array [{ id, giocatore: { nome, ruolo, squadra, valore } }]
 * nell'ordine di aggiunta (giocatoreId come `id`, così lato client basta per rimuovere).
 */
async function getCartDetails(userId, auctionKey) {
  const ids = await _readIds(userId, auctionKey);
  if (!ids.length) return [];
  const players = await prisma.giocatore.findMany({
    where: { id: { in: ids } },
    select: { id: true, nome: true, ruolo: true, squadra: true, valore: true },
  });
  const map = new Map(players.map((p) => [p.id, p]));
  return ids
    .filter((id) => map.has(id))
    .map((id) => ({ id, giocatore: map.get(id) }));
}

module.exports = {
  cartKey,
  getCartIds,
  isInCart,
  addToCart,
  removeFromCart,
  setCartIds,
  clearCart,
  getCartDetails,
};
