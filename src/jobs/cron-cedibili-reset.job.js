// src/jobs/cron-cedibili-reset.job.js
// Il 1° di ogni mese pari (Feb, Apr, Giu, Ago, Ott, Dic) alle 00:00 resetta
// tutti i flag cedibile=true → false su tutta la lega (gli annunci di vendita
// "scadono").
// Prima di rimuoverli, rileva chi aveva giocatori in vendita e li avvisa
// (banner e/o email secondo le preferenze, tipo `cedibile_scaduto`)
// suggerendo di ripubblicare l'annuncio se sono ancora intenzionati a vendere.
'use strict';

const cron   = require('node-cron');
const prisma = require('../lib/prisma');

const TIPO_NOTIF = 'cedibile_scaduto';

function _baseUrl() {
  return process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
}

/**
 * Notifica ai presidenti (banner/email per preferenze) che i loro annunci di
 * vendita sono scaduti e possono essere ripubblicati dalla propria rosa.
 * @param {Array} inVendita righe rosaGiocatore cedibile=true con fantaTeam.user e giocatore
 */
async function _notificaScadenza(inVendita) {
  if (!inVendita || !inVendita.length) return;

  const perOwner = new Map(); // userId -> { teamId, teamNome, players:[{nome,ruolo}] }
  for (const r of inVendita) {
    const user = r.fantaTeam?.user;
    if (!user || !user.isActive) continue; // solo presidenti attivi con team
    if (!perOwner.has(user.id)) {
      perOwner.set(user.id, { teamId: r.fantaTeam.id, teamNome: r.fantaTeam.nome, players: [] });
    }
    perOwner.get(user.id).players.push({ nome: r.giocatore.nome, ruolo: r.giocatore.ruolo });
  }
  if (!perOwner.size) return;

  const { createNotificaBanner } = require('../services/notifiche.service');
  const { sendNotifEmail }       = require('../services/email.service');

  for (const [userId, data] of perOwner) {
    try {
      const href = `/fanta/rose/${data.teamId}`;
      const url  = _baseUrl() + href;
      const n    = data.players.length;
      const nomi = data.players.map((p) => p.nome);
      const lista = n > 1 ? `${nomi.slice(0, -1).join(', ')} e ${nomi[nomi.length - 1]}` : nomi[0];

      const testoBanner = n === 1
        ? `⏰ L'annuncio "in vendita" di ${lista} è scaduto. Se vuoi ancora venderlo, rimettilo in vendita dalla tua rosa.`
        : `⏰ I tuoi ${n} annunci "in vendita" sono scaduti: ${lista}. Se vuoi ancora venderli, rimettili in vendita dalla tua rosa.`;
      const subject = n === 1
        ? `⏰ Annuncio di vendita scaduto: ${lista}`
        : `⏰ ${n} annunci di vendita scaduti (${lista})`;

      const htmlRows = data.players
        .map((p) => `<li><strong>${p.nome}</strong>${p.ruolo ? ` (${p.ruolo})` : ''}</li>`)
        .join('');
      const html = `
        <p>${n === 1
          ? `L'annuncio "in vendita" di <strong>${lista}</strong> è scaduto.`
          : `I tuoi annunci "in vendita" dei seguenti ${n} giocatori sono scaduti:`}</p>
        ${n > 1 ? `<ul>${htmlRows}</ul>` : ''}
        <p>Se sei ancora intenzionato a vendere, ripubblica l'annuncio dalla pagina <strong>La mia Rosa</strong>
        (pulsante <em>🏷️ Cedibile</em> sul giocatore): resterà visibile agli altri presidenti fino al prossimo reset.</p>
        <p style="margin-top:16px;">
          <a href="${url}" style="display:inline-block;padding:10px 18px;background:#166534;color:#fff;text-decoration:none;border-radius:6px;font-weight:700;">
            🏷️ Vai alla mia rosa e ripubblica
          </a>
        </p>`;

      await Promise.allSettled([
        createNotificaBanner(userId, testoBanner, href, TIPO_NOTIF),
        sendNotifEmail(userId, subject, html, TIPO_NOTIF),
      ]);
    } catch (err) {
      console.error(`[cedibili-reset] notifica scadenza error (user ${userId}):`, err.message);
    }
  }

  console.log(`[cedibili-reset] Notificata scadenza annunci a ${perOwner.size} presidenti`);
}

async function _run() {
  try {
    // 1. Rileva gli annunci attualmente in vendita PRIMA del reset (per la notifica)
    const inVendita = await prisma.rosaGiocatore.findMany({
      where: { cedibile: true },
      select: {
        fantaTeam: { select: { id: true, nome: true, user: { select: { id: true, isActive: true } } } },
        giocatore: { select: { id: true, nome: true, ruolo: true } },
      },
    });

    // 2. Reset bimestrale (gli annunci scadono)
    const { count } = await prisma.rosaGiocatore.updateMany({
      where: { cedibile: true },
      data:  { cedibile: false },
    });
    if (count > 0) console.log(`[cedibili-reset] ${count} giocator${count === 1 ? 'e rimosso' : 'i rimossi'} dalla lista cedibili (reset bimestrale)`);

    // 3. Avvisa i proprietari che i loro annunci sono scaduti
    await _notificaScadenza(inVendita);
  } catch (err) {
    console.error('[cedibili-reset] Errore:', err.message);
  }
}

function scheduleCedibiliReset() {
  const cronManager = require('../lib/cron-manager');
  // 0 0 1 */2 * = mezzanotte del 1° di ogni mese pari
  cronManager.schedule('cedibili-reset', '0 0 1 */2 *', 'Reset Flag Cedibili', 'Reset bimestrale flag cedibile + avviso scadenza annunci ai presidenti (mezzanotte 1° mese pari)', _run);
  console.log('[cedibili-reset] Job registrato (1° di ogni mese pari alle 00:00, Europe/Rome)');
}

module.exports = { scheduleCedibiliReset, _run }; // _run esposto per trigger/test manuali

