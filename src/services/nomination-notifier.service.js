// src/services/nomination-notifier.service.js
// Debounce delle notifiche nomination: accumula le nomination di uno stesso
// presidente nella stessa sessione d'asta e invia UN'UNICA email + banner
// consolidata a tutti gli altri presidenti.
//
// Logica:
//   - Ogni chiamata a scheduleNominationNotif() aggiunge il giocatore alla coda
//     e (ri)avvia un timer di DEBOUNCE_MS.
//   - Allo scadere del timer, viene inviata UNA sola email e UN solo banner
//     che elenca tutti i giocatori nominati in quella sessione.

'use strict';

const DEBOUNCE_MS = 45_000; // 45 s di inattività dopo l'ultima nomination

// pendingByKey[`${userId}_${auctionDateStr}`] = { timer, nominations[], nominatorTag, teamNome, nominatorUserId }
const _pending = new Map();

/**
 * Accoda una nomination e (ri)programma l'invio consolidato.
 * Fire-and-forget: non blocca il chiamante.
 *
 * @param {object} opts
 * @param {number} opts.nominatorUserId
 * @param {string} opts.nominatorTag       - nickname o parte email del nominator
 * @param {string} opts.teamNome
 * @param {Date}   opts.auctionDate
 * @param {string} opts.giocatoreNome
 * @param {string} opts.giocatoreRuolo
 */
function scheduleNominationNotif({ nominatorUserId, nominatorTag, teamNome, auctionDate, giocatoreNome, giocatoreRuolo }) {
  const key = `${nominatorUserId}_${_dateKey(auctionDate)}`;

  const existing = _pending.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    existing.nominations.push({ nome: giocatoreNome, ruolo: giocatoreRuolo });
    existing.timer = setTimeout(() => _flush(key), DEBOUNCE_MS);
  } else {
    const entry = {
      nominatorUserId,
      nominatorTag,
      teamNome,
      nominations: [{ nome: giocatoreNome, ruolo: giocatoreRuolo }],
      timer: setTimeout(() => _flush(key), DEBOUNCE_MS),
    };
    _pending.set(key, entry);
  }
}

function _dateKey(d) {
  return (d instanceof Date ? d : new Date(d)).toISOString().split('T')[0];
}

async function _flush(key) {
  const entry = _pending.get(key);
  if (!entry) return;
  _pending.delete(key);

  const { nominatorUserId, nominatorTag, teamNome, nominations } = entry;

  try {
    const prisma               = require('../lib/prisma');
    const { sendNotifEmailToMany } = require('./email.service');
    const { createNotificaBanner } = require('./notifiche.service');

    // Destinatari: tutti i presidenti attivi con team, escluso il nominator
    const altri = await prisma.user.findMany({
      where:  { isActive: true, id: { not: nominatorUserId }, fantaTeam: { isNot: null } },
      select: { id: true },
    });
    const altriIds = altri.map(u => u.id);
    if (!altriIds.length) return;

    const nomi  = nominations.map(n => n.nome);
    const multi = nomi.length > 1;

    // ── Testo banner ─────────────────────────────────────────────────────────
    const nomList = multi
      ? nomi.slice(0, -1).join(', ') + ' e ' + nomi[nomi.length - 1]
      : nomi[0];
    const bannerMsg = multi
      ? `🎯 ${nominatorTag} ha nominato ${nomi.length} giocatori: ${nomList}`
      : `🎯 ${nominatorTag} ha nominato ${nomi[0]}`;

    // ── Email ─────────────────────────────────────────────────────────────────
    const subject = multi
      ? `🎯 ${nominatorTag} ha nominato ${nomi.length} giocatori`
      : `🎯 ${nominatorTag} ha nominato ${nomi[0]}`;

    const htmlRows = nominations
      .map(n => `<li><strong>${n.nome}</strong>${n.ruolo ? ` (${n.ruolo})` : ''}</li>`)
      .join('');

    const htmlContent = multi
      ? `<p><strong>${nominatorTag}</strong> (${teamNome}) ha nominato i seguenti ${nomi.length} giocatori per l'asta di questa settimana:</p>
         <ul>${htmlRows}</ul>
         <p>Vai alla <a href="https://legamanageriale.it/fanta/nominations">pagina nomination</a> per vedere tutti i giocatori in asta.</p>`
      : `<p><strong>${nominatorTag}</strong> (${teamNome}) ha nominato <strong>${nomi[0]}</strong> per l'asta di questa settimana.</p>
         <p>Vai alla <a href="https://legamanageriale.it/fanta/nominations">pagina nomination</a> per vedere tutti i giocatori in asta.</p>`;

    // Invia email (fire-and-forget)
    sendNotifEmailToMany(altriIds, subject, htmlContent);

    // Crea un banner per ciascun altro presidente
    for (const uid of altriIds) {
      createNotificaBanner(uid, bannerMsg, '/fanta/nominations').catch(() => {});
    }

    // WhatsApp al gruppo (fire-and-forget)
    const whatsapp = require('./whatsapp.service');
    const waMsg = multi
      ? `� NOMINATION IN! *${nominatorTag}* ha messo sul piatto *${nomi.length} giocatori*: ${nomList}\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`
      : `🎯 NOMINATION IN! *${nominatorTag}* ha nominato *${nomi[0]}* per l'asta!\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`;
    whatsapp.sendToGroup(waMsg, 'fine_nomination').catch(() => {});
  } catch (err) {
    console.error('[nomination-notifier] _flush error:', err.message);
  }
}

/**
 * Invia subito la notifica per una lista di nominations, bypassando il debounce.
 * Usato quando il presidente clicca "Invia Nominations".
 *
 * @param {object} opts
 * @param {number}   opts.nominatorUserId
 * @param {string}   opts.nominatorTag
 * @param {string}   opts.teamNome
 * @param {Date}     opts.auctionDate
 * @param {Array<{nome:string,ruolo:string}>} opts.nominations
 */
async function flushNominationNotif({ nominatorUserId, nominatorTag, teamNome, auctionDate, nominations }) {
  // Annulla eventuale timer debounce pendente per questo utente+asta
  const key = `${nominatorUserId}_${_dateKey(auctionDate)}`;
  const existing = _pending.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    _pending.delete(key);
  }
  // Invia subito
  await _flush_data({ nominatorUserId, nominatorTag, teamNome, nominations });
}

/** Versione interna di _flush che lavora su dati già passati (senza key Map). */
async function _flush_data({ nominatorUserId, nominatorTag, teamNome, nominations }) {
  try {
    const prisma               = require('../lib/prisma');
    const { sendNotifEmailToMany } = require('./email.service');
    const { createNotificaBanner } = require('./notifiche.service');

    const altri = await prisma.user.findMany({
      where:  { isActive: true, id: { not: nominatorUserId }, fantaTeam: { isNot: null } },
      select: { id: true },
    });
    const altriIds = altri.map(u => u.id);
    if (!altriIds.length) return;

    const nomi  = nominations.map(n => n.nome);
    const multi = nomi.length > 1;

    const nomList = multi
      ? nomi.slice(0, -1).join(', ') + ' e ' + nomi[nomi.length - 1]
      : nomi[0];
    const bannerMsg = multi
      ? `🎯 ${nominatorTag} ha nominato ${nomi.length} giocatori: ${nomList}`
      : `🎯 ${nominatorTag} ha nominato ${nomi[0]}`;

    const subject = multi
      ? `🎯 ${nominatorTag} ha nominato ${nomi.length} giocatori`
      : `🎯 ${nominatorTag} ha nominato ${nomi[0]}`;

    const htmlRows = nominations.map(n => `<li><strong>${n.nome}</strong>${n.ruolo ? ` (${n.ruolo})` : ''}</li>`).join('');
    const htmlContent = multi
      ? `<p><strong>${nominatorTag}</strong> (${teamNome}) ha nominato i seguenti ${nomi.length} giocatori per l'asta di questa settimana:</p>
         <ul>${htmlRows}</ul>
         <p>Vai alla <a href="https://legamanageriale.it/fanta/nominations">pagina nomination</a>.</p>`
      : `<p><strong>${nominatorTag}</strong> (${teamNome}) ha nominato <strong>${nomi[0]}</strong> per l'asta di questa settimana.</p>
         <p>Vai alla <a href="https://legamanageriale.it/fanta/nominations">pagina nomination</a>.</p>`;

    sendNotifEmailToMany(altriIds, subject, htmlContent);
    for (const uid of altriIds) {
      createNotificaBanner(uid, bannerMsg, '/fanta/nominations').catch(() => {});
    }

    // WhatsApp al gruppo (fire-and-forget)
    const whatsapp = require('./whatsapp.service');
    const waMsg2 = multi
      ? `� NOMINATION IN! *${nominatorTag}* ha messo sul piatto *${nomi.length} giocatori*: ${nomList}\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`
      : `🎯 NOMINATION IN! *${nominatorTag}* ha nominato *${nomi[0]}* per l'asta!\nL'asta si avvicina — chi farà l'offerta migliore? ⚡`;
    whatsapp.sendToGroup(waMsg2, 'fine_nomination').catch(() => {});
  } catch (err) {
    console.error('[nomination-notifier] _flush_data error:', err.message);
  }
}

module.exports = { scheduleNominationNotif, flushNominationNotif };
