// src/services/notifiche-movimento.service.js
// Hook centralizzato di notifica per ogni MovimentoFinanziario creato.
//
// Pattern:
//   await withMovimentoNotifiche(async () => {
//     await prisma.$transaction(async (tx) => {
//       await modificaCreditiTeam(tx, {..., notify: true /*default*/ });
//     });
//   });
// → dopo il commit vengono inviati:
//   - un BANNER per ciascun movimento tracciato (timeline dettagliata sulla
//     campanella), con importo, saldo pre/post e link
//     `/fanta/movimenti?highlight=<movId>`.
//   - una sola EMAIL per ogni coppia (presidente, causale): se un presidente
//     riceve N movimenti dello stesso tipo nella stessa sessione, riceve una
//     sola email riepilogativa con la lista degli N eventi.
//
// Se il chiamante NON avvolge il codice con `withMovimentoNotifiche`, i
// movimenti vengono creati come sempre ma non vengono inviate notifiche.
// Questa retro-compatibilità permette di migrare i callsite gradualmente.
"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const prisma = require("../lib/prisma");
const { createNotificaBanner } = require("./notifiche.service");
const { sendNotifEmail } = require("./email.service");

const notifStorage = new AsyncLocalStorage();

// Label umane per ogni causale. Un fallback ALTRO copre valori sconosciuti.
const CAUSALE_LABEL = {
  PAGAMENTO_STIPENDIO_RINNOVO:     { emoji: "💸", titolo: "Pagamento stipendio (rinnovo)" },
  PAGAMENTO_STIPENDIO_P2P:         { emoji: "💸", titolo: "Pagamento stipendio (trasferimento)" },
  PAGAMENTO_STIPENDIO_PLURIENNALE: { emoji: "💸", titolo: "Pagamento stipendio pluriennale" },
  STORNO_STIPENDIO_P2P:            { emoji: "💰", titolo: "Storno stipendio (trasferimento)" },
  STORNO_STIPENDIO_INATTIVO:       { emoji: "💰", titolo: "Storno stipendio (svincolo inattivo)" },
  TRASFERIMENTO_P2P_ACQUISTO:      { emoji: "🛒", titolo: "Acquisto giocatore" },
  TRASFERIMENTO_P2P_VENDITA:       { emoji: "💵", titolo: "Vendita giocatore" },
  ATTIVAZIONE_DIFFERITO:           { emoji: "📅", titolo: "Attivazione trasferimento differito" },
  ACQUISTO_ASTA:                   { emoji: "🔨", titolo: "Aggiudicazione asta" },
  PREMIO_CLASSIFICA:               { emoji: "🏆", titolo: "Premio classifica" },
  AGGIUSTAMENTO_MANUALE:           { emoji: "🛠️", titolo: "Aggiustamento manuale (admin)" },
  PENALE_TAGLIO:                   { emoji: "✂️", titolo: "Penale per taglio giocatore" },
  SVINCOLO_RIMBORSO_CLAUSOLA:      { emoji: "💰", titolo: "Rimborso clausola" },
  SVINCOLO_RIMBORSO:               { emoji: "🔓", titolo: "Svincolo giocatore" },
  INCASSO_BOTTEGHINO:              { emoji: "🎟️", titolo: "Incasso botteghino (partita in casa)" },
  ALTRO:                           { emoji: "ℹ️", titolo: "Movimento finanziario" },
};

function _fmt(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return String(n);
  return x.toFixed(2);
}

function _safeParseCtx(s) {
  if (!s) return null;
  if (typeof s === "object") return s;
  try { return JSON.parse(s); } catch { return null; }
}

function _detailsFromCtx(ctxObj) {
  const details = [];
  if (!ctxObj) return details;
  if (ctxObj.giocatoreNome)     details.push(`giocatore: ${ctxObj.giocatoreNome}`);
  if (ctxObj.contropartiteTeam) details.push(`da/verso: ${ctxObj.contropartiteTeam}`);
  if (ctxObj.motivo)            details.push(`motivo: ${ctxObj.motivo}`);
  if (ctxObj.competizione)      details.push(`competizione: ${ctxObj.competizione}`);
  if (ctxObj.giornata)          details.push(`giornata: ${ctxObj.giornata}`);
  if (ctxObj.avversario)        details.push(`avversario: ${ctxObj.avversario}`);
  if (ctxObj.operazione && !ctxObj.giocatoreNome) details.push(`operazione: ${ctxObj.operazione}`);
  return details;
}

/**
 * Titolo "umanizzato" del movimento. Per il botteghino esplicita la competizione
 * (es. "Incasso botteghino — Coppa Gianni") così il presidente sa per quale
 * trofeo riceve i crediti.
 */
function _titoloMovimento(causale, label, ctxObj) {
  if (causale === "INCASSO_BOTTEGHINO" && ctxObj?.competizione) {
    return `${label.titolo} — ${ctxObj.competizione}`;
  }
  return label.titolo;
}

/**
 * Costruisce testo banner + testo email HTML + href per un movimento.
 * Puro: nessuna I/O.
 */
function describeMovimento(mov) {
  const causale = mov.causale || "ALTRO";
  const label = CAUSALE_LABEL[causale] || CAUSALE_LABEL.ALTRO;

  const imp = Number(mov.importo);
  const segno = imp >= 0 ? "+" : "-";
  const abs = Math.abs(imp);
  const pre  = mov.creditiPre  != null ? Number(mov.creditiPre)  : null;
  const post = mov.creditiPost != null ? Number(mov.creditiPost) : null;

  const ctxObj = _safeParseCtx(mov.contesto) || {};
  const titolo = _titoloMovimento(causale, label, ctxObj);
  // Per il botteghino la competizione è già nel titolo: la escludiamo dall'extra
  const details = _detailsFromCtx(ctxObj).filter((d) => !d.startsWith("competizione:"));
  const extra = details.length ? ` (${details.join(", ")})` : "";

  const preStr  = pre  != null ? _fmt(pre)  : "?";
  const postStr = post != null ? _fmt(post) : "?";

  const testoBanner =
    `${label.emoji} ${titolo}${extra}: ${segno}${_fmt(abs)}M · saldo ${preStr}M → ${postStr}M`;

  const subject = `${label.emoji} ${titolo}: ${segno}${_fmt(abs)}M (saldo ${postStr}M)`;

  const testoHtml = `
    <p>è stato registrato un nuovo movimento sulla tua situazione finanziaria:</p>
    <table style="border-collapse:collapse;font-size:.95rem;margin:10px 0;">
      <tr><td style="padding:4px 12px;color:#555;">Operazione</td><td style="padding:4px 12px;"><strong>${titolo}</strong>${extra}</td></tr>
      <tr><td style="padding:4px 12px;color:#555;">Importo</td><td style="padding:4px 12px;"><strong>${segno}${_fmt(abs)} M</strong></td></tr>
      <tr><td style="padding:4px 12px;color:#555;">Saldo prima</td><td style="padding:4px 12px;">${preStr} M</td></tr>
      <tr><td style="padding:4px 12px;color:#555;">Saldo dopo</td><td style="padding:4px 12px;"><strong style="color:${(post != null && post < 0) ? '#c62828' : '#2d6a4f'};">${postStr} M</strong></td></tr>
    </table>
    <p style="margin-top:16px;">
      <a href="/fanta/movimenti?highlight=${mov.id}"
         style="display:inline-block;padding:9px 16px;background:#2d6a4f;color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">
        Vai alla pagina movimenti
      </a>
    </p>
  `;

  return { subject, testoBanner, testoHtml, href: `/fanta/movimenti?highlight=${mov.id}` };
}

/**
 * Costruisce subject + HTML per un'email che raggruppa più movimenti della
 * stessa causale destinati allo stesso presidente.
 * Se `movs` contiene 1 solo elemento restituisce il subject/testoHtml di quel
 * singolo movimento (identico a describeMovimento).
 */
function describeGruppoEmail(causale, movs) {
  if (!movs || movs.length === 0) return null;
  if (movs.length === 1) {
    const single = describeMovimento(movs[0]);
    return { subject: single.subject, testoHtml: single.testoHtml };
  }

  const label = CAUSALE_LABEL[causale] || CAUSALE_LABEL.ALTRO;
  const n = movs.length;

  const totale = movs.reduce((s, m) => s + Number(m.importo || 0), 0);
  const segnoTot = totale >= 0 ? "+" : "-";
  const absTot = Math.abs(totale);

  const first = movs[0];
  const last  = movs[movs.length - 1];
  const preIni  = first.creditiPre  != null ? Number(first.creditiPre)  : null;
  const postFin = last.creditiPost  != null ? Number(last.creditiPost)  : null;
  const preStr  = preIni  != null ? _fmt(preIni)  : "?";
  const postStr = postFin != null ? _fmt(postFin) : "?";

  const subject =
    `${label.emoji} ${n}× ${label.titolo}: ${segnoTot}${_fmt(absTot)}M (saldo ${postStr}M)`;

  const rows = movs.map((m) => {
    const imp = Number(m.importo);
    const segno = imp >= 0 ? "+" : "-";
    const abs = Math.abs(imp);
    const pre  = m.creditiPre  != null ? _fmt(Number(m.creditiPre))  : "?";
    const post = m.creditiPost != null ? _fmt(Number(m.creditiPost)) : "?";
    const ctxObj = _safeParseCtx(m.contesto) || {};
    const details = _detailsFromCtx(ctxObj);
    const dettaglioStr = details.length ? details.join(", ") : "—";
    return `
      <tr>
        <td style="padding:6px 10px;border-bottom:1px solid #eee;color:#555;font-size:.85rem;">${dettaglioStr}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;"><strong>${segno}${_fmt(abs)} M</strong></td>
        <td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;color:#666;">${pre} M</td>
        <td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;"><strong>${post} M</strong></td>
      </tr>`;
  }).join("");

  const highlightHref = `/fanta/movimenti?highlight=${last.id}`;

  const testoHtml = `
    <p>sono stati registrati <strong>${n} movimenti</strong> dello stesso tipo (<strong>${label.titolo}</strong>) sulla tua situazione finanziaria:</p>
    <table style="border-collapse:collapse;font-size:.92rem;margin:12px 0;width:100%;">
      <thead>
        <tr style="background:#f0fdf4;">
          <th style="padding:8px 10px;border-bottom:1px solid #d1fae5;text-align:left;color:#1a3a2a;">Dettaglio</th>
          <th style="padding:8px 10px;border-bottom:1px solid #d1fae5;text-align:right;color:#1a3a2a;">Importo</th>
          <th style="padding:8px 10px;border-bottom:1px solid #d1fae5;text-align:right;color:#1a3a2a;">Saldo prima</th>
          <th style="padding:8px 10px;border-bottom:1px solid #d1fae5;text-align:right;color:#1a3a2a;">Saldo dopo</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
      <tfoot>
        <tr style="background:#fafafa;">
          <td style="padding:8px 10px;border-top:2px solid #d1fae5;"><strong>Totale (${n} movimenti)</strong></td>
          <td style="padding:8px 10px;border-top:2px solid #d1fae5;text-align:right;"><strong>${segnoTot}${_fmt(absTot)} M</strong></td>
          <td style="padding:8px 10px;border-top:2px solid #d1fae5;text-align:right;color:#666;">${preStr} M</td>
          <td style="padding:8px 10px;border-top:2px solid #d1fae5;text-align:right;"><strong style="color:${(postFin != null && postFin < 0) ? '#c62828' : '#2d6a4f'};">${postStr} M</strong></td>
        </tr>
      </tfoot>
    </table>
    <p style="margin-top:16px;">
      <a href="${highlightHref}"
         style="display:inline-block;padding:9px 16px;background:#2d6a4f;color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">
        Vai alla pagina movimenti
      </a>
    </p>
  `;

  return { subject, testoHtml };
}

/**
 * Notifica il presidente di UN singolo movimento (banner + email).
 * Rispetta le preferenze utente notifBanner / notifEmail.
 * Fire-and-forget internamente: errori loggati, non rilanciati.
 */
async function notifyMovimento(movimentoId) {
  try {
    const mov = await prisma.movimentoFinanziario.findUnique({ where: { id: movimentoId } });
    if (!mov) return { ok: false, reason: "movimento non trovato" };

    const team = await prisma.fantaTeam.findUnique({
      where: { id: mov.fantaTeamId },
      include: { user: { select: { id: true, notifBanner: true, notifEmail: true } } },
    });
    if (!team || !team.user) return { ok: false, reason: "team/user non trovato" };

    const { subject, testoBanner, testoHtml, href } = describeMovimento(mov);

    await Promise.allSettled([
      createNotificaBanner(team.user.id, testoBanner, href, 'rosa_movimenti'),
      sendNotifEmail(team.user.id, subject, testoHtml, 'rosa_movimenti'),
    ]);
    return { ok: true };
  } catch (err) {
    console.error(`[notifiche-movimento] notifyMovimento(${movimentoId}) errore: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

/** Notifica una lista di movimenti:
 *  - banner: uno per movimento (timeline sulla campanella).
 *  - email:  una per coppia (presidente, causale). Se un presidente ha più
 *            movimenti della stessa causale nella stessa sessione riceve
 *            un'unica email riepilogativa.
 * Errori loggati, non rilanciati.
 */
async function notifyMovimenti(ids) {
  if (!ids || !ids.length) return;
  try {
    const movimenti = await prisma.movimentoFinanziario.findMany({
      where: { id: { in: ids } },
      orderBy: { id: "asc" },
    });
    if (movimenti.length === 0) return;

    const teamIds = Array.from(new Set(movimenti.map((m) => m.fantaTeamId)));
    const teams = await prisma.fantaTeam.findMany({
      where: { id: { in: teamIds } },
      include: { user: { select: { id: true, notifBanner: true, notifEmail: true } } },
    });
    const teamById = new Map(teams.map((t) => [t.id, t]));

    // 1) BANNER — uno per movimento (rispettando ordine di creazione)
    for (const m of movimenti) {
      const team = teamById.get(m.fantaTeamId);
      if (!team || !team.user) continue;
      const { testoBanner, href } = describeMovimento(m);
      try {
        await createNotificaBanner(team.user.id, testoBanner, href, 'rosa_movimenti');
      } catch (err) {
        console.error(`[notifiche-movimento] banner mov ${m.id}: ${err.message}`);
      }
    }

    // 2) EMAIL — raggruppate per (userId, causale)
    const groups = new Map();
    for (const m of movimenti) {
      const team = teamById.get(m.fantaTeamId);
      if (!team || !team.user) continue;
      const causale = m.causale || "ALTRO";
      const key = `${team.user.id}:${causale}`;
      if (!groups.has(key)) {
        groups.set(key, { userId: team.user.id, causale, movs: [] });
      }
      groups.get(key).movs.push(m);
    }

    for (const g of groups.values()) {
      const desc = describeGruppoEmail(g.causale, g.movs);
      if (!desc) continue;
      try {
        await sendNotifEmail(g.userId, desc.subject, desc.testoHtml, 'rosa_movimenti');
      } catch (err) {
        console.error(`[notifiche-movimento] email gruppo userId=${g.userId} causale=${g.causale}: ${err.message}`);
      }
    }
  } catch (err) {
    console.error(`[notifiche-movimento] notifyMovimenti errore: ${err.message}`);
  }
}

/**
 * API interna: `modificaCreditiTeam` chiama questa per accodare un movimento
 * al contesto di notifica corrente (se esiste).
 * Ritorna true se accodato, false se nessun contesto attivo (retro-compat).
 */
function enqueueMovimento(movimentoId) {
  const queue = notifStorage.getStore();
  if (!queue) return false;
  queue.push(movimentoId);
  return true;
}

/**
 * Wrapper: esegue `fn` dentro un contesto AsyncLocalStorage.
 * Ogni chiamata a `modificaCreditiTeam` con `notify: true` (default) durante
 * l'esecuzione di `fn` accoda l'ID movimento. Al termine di `fn` le notifiche
 * vengono inviate in fire-and-forget (non bloccano il ritorno).
 */
async function withMovimentoNotifiche(fn) {
  const queue = [];
  const result = await notifStorage.run(queue, fn);
  if (queue.length > 0) {
    // Fire-and-forget: non attendiamo l'invio per non ritardare la response HTTP
    Promise.resolve().then(() => notifyMovimenti(queue))
      .catch((err) => console.error(`[notifiche-movimento] flush errore: ${err.message}`));
  }
  return result;
}

module.exports = {
  withMovimentoNotifiche,
  notifyMovimento,
  notifyMovimenti,
  describeMovimento,
  describeGruppoEmail,
  enqueueMovimento, // solo per finanze.service
};
