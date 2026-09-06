// src/services/sostituzione-svincolato.service.js
// Gestisce la sostituzione obbligatoria quando uno svincolo di un giocatore
// inattivo (uscito dalla Serie A) crea un "buco" nella rosa del presidente
// che lo aveva sotto contratto (giocatori in rosa InRosa < rosa_min_giocatori).
//
// Flusso:
//  1. approveSvincoliInattivi (admin) chiama `creaSostituzioneSvincolato` dopo
//     ogni svincolo applicato. Se il team ha un buco in rosa (InRosa sotto il
//     minimo) viene creata una SostituzioneSvincolato PENDING e il presidente
//     viene notificato (banner e/o email secondo le sue preferenze, tipo
//     `svincolo_sostituzione`) con link a "La mia Rosa".
//  2. Sulla pagina "La mia Rosa" (`/fanta/rose/:fantaTeamId`) appare una Tile
//     che propone i giocatori dello stesso reparto (P/D/C/A) in FuoriRosa o
//     U21. Il presidente ne sceglie uno da promuovere in rosa al posto dello
//     svincolato (`promuoviSostituto`).
"use strict";

const prisma = require("../lib/prisma");
const parametriService = require("./parametri.service");
const { logAction } = require("./log.service");
const { createNotificaBanner } = require("./notifiche.service");
const { sendNotifEmail } = require("./email.service");

// Limiti slot InRosa per ruolo (stessa regola di spostaCategoriaRosa / mercato P2P)
const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
const ROLE_LABEL = { P: "Portieri", D: "Difensori", C: "Centrocampisti", A: "Attaccanti" };

// Tipo notifica catalog (deve esistere in notifica-preferenze.service.js)
const TIPO_NOTIFICA = "svincolo_sostituzione";

// ── Finestra sostituzione obbligatoria (scadenza auto) ──
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_GIORNI_SOSTITUZIONE = 7;
// Minimo InRosa per ruolo: parametri DB `rosa_min_<ruolo>` (fallback qui sotto)
const RUOLO_MIN_PARAM   = { P: "rosa_min_portieri", D: "rosa_min_difensori", C: "rosa_min_centrocampisti", A: "rosa_min_attaccanti" };
const RUOLO_MIN_DEFAULT = { P: 3, D: 8, C: 8, A: 6 };

function _baseUrl() {
  return process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
}

function _hrefRosa(fantaTeamId) {
  return `/fanta/rose/${fantaTeamId}`;
}

/**
 * Conta i giocatori in rosa InRosa del team (gli slot che compongono i "25 in
 * rosa"). Fonte autoritativa per i limiti di slot: rosa_giocatori.
 */
function _contaInRosa(fantaTeamId) {
  return prisma.rosaGiocatore.count({
    where: { fantaTeamId, categoria: "InRosa" },
  });
}

/**
 * True se il team ha un "buco" in rosa: giocatori InRosa sotto il minimo
 * (`rosa_min_giocatori`, default 25).
 */
async function haBucoRosa(fantaTeamId, params = null) {
  const p = params || await parametriService.getAll();
  const minGiocatori = parseInt(p.rosa_min_giocatori || "25", 10);
  const inRosa = await _contaInRosa(fantaTeamId);
  return { buco: inRosa < minGiocatori, inRosa, minGiocatori };
}

/**
 * Crea (se necessario) una SostituzioneSvincolato PENDING per lo svincolo di
 * `giocatore` dal team `fantaTeamId` e notifica il presidente (secondo le sue
 * preferenze banner/email) con il link a "La mia Rosa".
 *
 * Viene chiamata DOPO che lo svincolo è già stato applicato (contratto
 * invalidato e rosa_giocatori aggiornata). Nessuna eccezione propagata: gli
 * errori vengono solo loggati.
 *
 * @param {object} opts
 * @param {number}  opts.fantaTeamId
 * @param {object}  opts.giocatore       { id, nome, ruolo, squadra }
 * @param {number}  opts.contrattoId
 * @param {boolean} opts.eraInRosa       true se il giocatore occupava uno slot InRosa
 *                                       prima dello svincolo (solo in quel caso si
 *                                       crea un buco nei 25). Se false → nessuna
 *                                       sostituzione.
 * @param {number}  opts.userId          id del presidente (destinatario notifica)
 * @param {string}  opts.teamNome        nome del FantaTeam (per i testi)
 * @param {string}  opts.presNome        nickname/email del presidente (per i testi)
 * @param {number}  opts.adminId         admin che ha eseguito lo svincolo (audit)
 */
async function creaSostituzioneSvincolato({ fantaTeamId, giocatore, contrattoId, eraInRosa, userId, teamNome, presNome, adminId }) {
  try {
    if (!fantaTeamId || !giocatore?.id) return;

    // Un buco nei 25 si crea solo se il giocatore occupava uno slot InRosa
    if (eraInRosa === false) return;

    // Crea il buco solo se il team ha davvero un buco in rosa (InRosa sotto il minimo)
    const { buco, inRosa, minGiocatori } = await haBucoRosa(fantaTeamId);
    if (!buco) return;

    // Evita duplicati PENDING per lo stesso giocatore/team
    const esistente = await prisma.sostituzioneSvincolato.findFirst({
      where: { fantaTeamId, giocatoreId: giocatore.id, stato: "PENDING" },
      select: { id: true },
    });
    if (esistente) return;

    await prisma.sostituzioneSvincolato.create({
      data: {
        fantaTeamId,
        giocatoreId: giocatore.id,
        ruolo:       giocatore.ruolo || "A",
        contrattoId: contrattoId ?? null,
        stato:       "PENDING",
      },
    });

    await logAction({
      azione:   "CREATE",
      entita:   "sostituzione_svincolato",
      entitaId: null,
      dettaglio: {
        tipo: "svincolo-giocatore-inattivo-buco-rosa",
        fantaTeamId,
        teamNome,
        giocatoreId: giocatore.id,
        giocatoreNome: giocatore.nome,
        ruolo: giocatore.ruolo,
        contrattoId: contrattoId ?? null,
        inRosa,
        minGiocatori,
      },
      adminId: adminId ?? userId,
    });

    // ── Notifica al presidente (banner e/o email secondo preferenze) ──
    const nome = giocatore.nome || "Giocatore";
    const ruoloLabel = ROLE_LABEL[giocatore.ruolo] || giocatore.ruolo || "";
    const href = _hrefRosa(fantaTeamId);
    const url  = _baseUrl() + href;
    const mancanti = minGiocatori - inRosa;

    const testoBanner =
      `🔁 ${nome} non è più in Serie A: la tua rosa è sotto il minimo (${inRosa}/${minGiocatori}). ` +
      `Sostituiscilo promuovendo un ${ruoloLabel} dalla tua rosa.`;

    const testoEmail = `
      <p>Il giocatore <strong>${nome}</strong> (${ruoloLabel}) è stato <strong>svincolato</strong> perché non è più presente in Serie A.</p>
      <p>Dopo questa uscita la tua rosa è <strong>sotto il minimo di ${minGiocatori} giocatori</strong> (ora ${inRosa}/${minGiocatori}${mancanti > 0 ? `, ne mancano ${mancanti}` : ""}).</p>
      <p>Per non restare inadempiente, sostituiscilo scegliendo un giocatore dello <strong>stesso reparto (${ruoloLabel})</strong> tra quelli in <strong>Fuori Rosa</strong> o <strong>U21</strong> della tua squadra.</p>
      <p style="margin-top:16px;">
        <a href="${url}" style="display:inline-block;padding:10px 18px;background:#2d6a4f;color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">
          Vai alla pagina "La mia Rosa"
        </a>
      </p>
      <p style="color:#666;font-size:.85em;">Operazione eseguita dall'amministratore. Per contestazioni contatta il commissioner.</p>`;

    const subject = `🔁 Sostituisci ${nome} nella tua rosa (${inRosa}/${minGiocatori})`;

    await Promise.allSettled([
      createNotificaBanner(userId, testoBanner, href, TIPO_NOTIFICA),
      sendNotifEmail(userId, subject, testoEmail, TIPO_NOTIFICA),
    ]);
  } catch (err) {
    console.error("[sostituzione-svincolato] creaSostituzioneSvincolato error:", err.message);
  }
}

/**
 * Recupera le sostituzioni PENDING del team, ciascuna con la lista dei
 * candidati idonei: giocatori in FuoriRosa o U21 dello stesso ruolo.
 */
async function getSostituzioniPending(fantaTeamId) {
  const params = await parametriService.getAll();
  const maxInRosa    = parseInt(params.rosa_max_giocatori || "25", 10);
  const minGiocatori = parseInt(params.rosa_min_giocatori || "25", 10);
  const giorni       = _giorniScadenza(params);

  const inRosaCount = await _contaInRosa(fantaTeamId);

  const pending = await prisma.sostituzioneSvincolato.findMany({
    where: { fantaTeamId, stato: "PENDING" },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true } } },
    orderBy: { createdAt: "asc" },
  });
  if (pending.length === 0) return { sostituzioni: [], inRosa: inRosaCount, minGiocatori, maxInRosa, buco: inRosaCount < minGiocatori, giorni };

  // Candidati: giocatori del team in FuoriRosa/U21 con lo stesso ruolo
  const rosa = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId, categoria: { in: ["FuoriRosa", "U21"] } },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true, squadra: true, valore: true } } },
  });

  // Slot InRosa già occupati (per mostrare/disabilitare i candidati non promuovibili)
  const rosaInRosa = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId, categoria: "InRosa" },
    select:  { giocatore: { select: { ruolo: true } } },
  });
  const countByRuolo = {};
  for (const r of rosaInRosa) {
    const ru = r.giocatore.ruolo;
    countByRuolo[ru] = (countByRuolo[ru] || 0) + 1;
  }

  const sostituzioni = pending.map((s) => {
    const candidati = rosa
      .filter((r) => r.giocatore.ruolo === s.ruolo)
      .map((r) => {
        const ruoloFull  = (countByRuolo[s.ruolo] || 0) >= ROLE_MAX[s.ruolo];
        const inRosaFull = inRosaCount >= maxInRosa;
        return {
          id:            r.giocatore.id,
          nome:          r.giocatore.nome,
          ruolo:         r.giocatore.ruolo,
          eta:           r.giocatore.eta,
          squadra:       r.giocatore.squadra,
          valore:        r.giocatore.valore ? Number(r.giocatore.valore) : null,
          categoria:     r.categoria,
          promuovibile:  !ruoloFull && !inRosaFull,
        };
      })
      .sort((a, b) => a.nome.localeCompare(b.nome));

    const ruoloFull  = (countByRuolo[s.ruolo] || 0) >= ROLE_MAX[s.ruolo];
    const inRosaFull = inRosaCount >= maxInRosa;
    // Scadenza della finestra: createdAt + giorni (stessa soglia usata dal job)
    const scadenza      = new Date(s.createdAt.getTime() + giorni * DAY_MS);
    const giorniRimasti = Math.max(0, Math.ceil((scadenza.getTime() - Date.now()) / DAY_MS));
    return {
      id:           s.id,
      giocatore:    s.giocatore,
      ruolo:        s.ruolo,
      ruoloLabel:   ROLE_LABEL[s.ruolo] || s.ruolo,
      candidati,
      slotPieno:    ruoloFull,
      inRosaFull,
      creatoIl:     s.createdAt,
      scadenza,
      scadenzaFormattata: _formatData(scadenza),
      giorni,
      giorniRimasti,
    };
  });

  return { sostituzioni, inRosa: inRosaCount, minGiocatori, maxInRosa, buco: inRosaCount < minGiocatori, giorni };
}

/**
 * Promuove `sostitutoId` in rosa al posto dello svincolato e risolve la
 * SostituzioneSvincolato. Ritorna { ok, error?, message? }.
 */
async function promuoviSostituto({ fantaTeamId, sostituzioneId, sostitutoId, userId }) {
  const params = await parametriService.getAll();
  const maxInRosa = parseInt(params.rosa_max_giocatori || "25", 10);

  const sost = await prisma.sostituzioneSvincolato.findUnique({
    where:   { id: sostituzioneId },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
  });
  if (!sost || sost.fantaTeamId !== fantaTeamId) {
    return { ok: false, error: "Sostituzione non trovata." };
  }
  if (sost.stato !== "PENDING") {
    return { ok: false, error: "Sostituzione già risolta o non più valida." };
  }

  const rosaSostituto = await prisma.rosaGiocatore.findUnique({
    where:   { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId: sostitutoId } },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
  });
  if (!rosaSostituto) {
    return { ok: false, error: "Il giocatore scelto non è nella tua rosa." };
  }
  if (!["FuoriRosa", "U21"].includes(rosaSostituto.categoria)) {
    return { ok: false, error: "Puoi promuovere solo giocatori in FuoriRosa o U21." };
  }
  if (rosaSostituto.giocatore.ruolo !== sost.ruolo) {
    return { ok: false, error: `Il giocatore scelto deve essere dello stesso reparto (${ROLE_LABEL[sost.ruolo] || sost.ruolo}).` };
  }

  // Limiti slot InRosa
  const rosaInRosa = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId, categoria: "InRosa" },
    select:  { giocatore: { select: { ruolo: true } } },
  });
  const inRosaCount = rosaInRosa.length;
  if (inRosaCount >= maxInRosa) {
    return { ok: false, error: `Slot In Rosa pieni (${inRosaCount}/${maxInRosa}).` };
  }
  const roleMax = ROLE_MAX[sost.ruolo];
  const countRuolo = rosaInRosa.filter((r) => r.giocatore.ruolo === sost.ruolo).length;
  if (roleMax !== undefined && countRuolo >= roleMax) {
    return { ok: false, error: `Slot ${sost.ruolo} in Rosa esauriti (${countRuolo}/${roleMax}).` };
  }

  await prisma.$transaction([
    prisma.rosaGiocatore.update({
      where: { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId: sostitutoId } },
      data:  { categoria: "InRosa" },
    }),
    prisma.sostituzioneSvincolato.update({
      where: { id: sostituzioneId },
      data:  { stato: "RESOLVED", sostitutoId, resolvedAt: new Date() },
    }),
  ]);

  await logAction({
    azione:   "UPDATE",
    entita:   "sostituzione_svincolato",
    entitaId: sostituzioneId,
    dettaglio: {
      tipo: "promozione-sostituto-svincolato",
      fantaTeamId,
      svincolatoId: sost.giocatoreId,
      svincolatoNome: sost.giocatore.nome,
      sostitutoId,
      sostitutoNome: rosaSostituto.giocatore.nome,
      ruolo: sost.ruolo,
    },
    adminId: userId,
  });

  // ── WhatsApp al gruppo acquisti P2P ──
  // Annuncia la sostituzione avvenuta: presidente che ha promosso il sostituto,
  // giocatore svincolato sostituito e nuovo giocatore (che era FuoriRosa/U21).
  try {
    const whatsapp = require('./whatsapp.service');
    const team = await prisma.fantaTeam.findUnique({
      where:   { id: fantaTeamId },
      include: { user: { select: { nickname: true, email: true } } },
    });
    const presNome = team?.user?.nickname || team?.user?.email || 'un presidente';
    const catLabel = rosaSostituto.categoria === 'U21' ? 'U21' : 'FuoriRosa';
    const waMsg =
      `🔁 Sostituzione dopo svincolo!\n` +
      `Il presidente *${presNome}* ha sostituito il giocatore svincolato *${sost.giocatore.nome}* ` +
      `con *${rosaSostituto.giocatore.nome}* che era ${catLabel}.`;
    whatsapp.sendToGroup(waMsg, 'acquisto_p2p').catch((err) => console.error('[sostituzione-svincolato] wa error:', err?.message));
  } catch (err) {
    console.error('[sostituzione-svincolato] wa error:', err.message);
  }

  return {
    ok: true,
    message: `${rosaSostituto.giocatore.nome} promosso in rosa al posto di ${sost.giocatore.nome}.`,
  };
}

/**
 * Marca una SostituzioneSvincolato come IGNORED (l'utente non vuole/dpuò
 * sostituire ora). Ritorna { ok, error? }.
 */
async function ignoraSostituzione({ fantaTeamId, sostituzioneId, userId }) {
  const sost = await prisma.sostituzioneSvincolato.findUnique({ where: { id: sostituzioneId } });
  if (!sost || sost.fantaTeamId !== fantaTeamId) {
    return { ok: false, error: "Sostituzione non trovata." };
  }
  if (sost.stato !== "PENDING") {
    return { ok: false, error: "Sostituzione già risolta o non più valida." };
  }
  await prisma.sostituzioneSvincolato.update({
    where: { id: sostituzioneId },
    data:  { stato: "IGNORED", resolvedAt: new Date() },
  });
  await logAction({
    azione:   "UPDATE",
    entita:   "sostituzione_svincolato",
    entitaId: sostituzioneId,
    dettaglio: { tipo: "ignora-sostituzione-svincolato", fantaTeamId, giocatoreId: sost.giocatoreId },
    adminId: userId,
  });
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// Scadenza finestra: auto-risoluzione delle sostituzioni PENDING scadute
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Giorni di finestra per la sostituzione (parametro
 * `sostituzione_svincolato_giorni`, default 7).
 */
function _giorniScadenza(params) {
  const g = parseInt(params?.sostituzione_svincolato_giorni ?? DEFAULT_GIORNI_SOSTITUZIONE, 10);
  return Number.isFinite(g) && g > 0 ? g : DEFAULT_GIORNI_SOSTITUZIONE;
}

/**
 * Minimo InRosa per ruolo (parametri `rosa_min_<ruolo>`, fallback P:3 D:8 C:8 A:6).
 */
function _minRuolo(params, ruolo) {
  const key = RUOLO_MIN_PARAM[ruolo];
  const val = key ? parseInt(params?.[key] ?? RUOLO_MIN_DEFAULT[ruolo], 10) : RUOLO_MIN_DEFAULT[ruolo];
  return Number.isFinite(val) ? val : RUOLO_MIN_DEFAULT[ruolo];
}

/**
 * Candidati promuovibili (FuoriRosa/U21, stesso reparto, slot InRosa liberi),
 * ordinati per nome — lo stesso ordine mostrato nella Tile UI. Alla scadenza
 * della finestra viene promosso automaticamente il PRIMO della lista.
 */
async function _candidatiPromuovibili(fantaTeamId, ruolo) {
  const params = await parametriService.getAll();
  const maxInRosa = parseInt(params.rosa_max_giocatori || "25", 10);

  const [rosa, rosaInRosa] = await Promise.all([
    prisma.rosaGiocatore.findMany({
      where:   { fantaTeamId, categoria: { in: ["FuoriRosa", "U21"] } },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true } } },
    }),
    prisma.rosaGiocatore.findMany({
      where:   { fantaTeamId, categoria: "InRosa" },
      select:  { giocatore: { select: { ruolo: true } } },
    }),
  ]);

  const countByRuolo = {};
  for (const r of rosaInRosa) {
    countByRuolo[r.giocatore.ruolo] = (countByRuolo[r.giocatore.ruolo] || 0) + 1;
  }

  const ruoloFull  = (countByRuolo[ruolo] || 0) >= ROLE_MAX[ruolo];
  const inRosaFull = rosaInRosa.length >= maxInRosa;
  if (ruoloFull || inRosaFull) return [];

  return rosa
    .filter((r) => r.giocatore.ruolo === ruolo)
    .map((r) => ({ giocatoreId: r.giocatore.id, nome: r.giocatore.nome, categoria: r.categoria }))
    .sort((a, b) => a.nome.localeCompare(b.nome));
}

/** Conta gli InRosa del team per un ruolo. */
function _contaRuoloInRosa(fantaTeamId, ruolo) {
  return prisma.rosaGiocatore.count({
    where: { fantaTeamId, categoria: "InRosa", giocatore: { ruolo } },
  });
}

function _nomePresidente(sost) {
  return sost?.fantaTeam?.user?.nickname || sost?.fantaTeam?.user?.email || "un presidente";
}

function _formatData(d) {
  const gg = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${gg}/${mm}/${d.getFullYear()}`;
}

/**
 * Promuove automaticamente il sostituto `candidato` al posto dello svincolato e
 * risolve la SostituzioneSvincolato (stesso identico effetto di promuoviSostituto).
 */
async function _autoPromuovi(sost, candidato) {
  await prisma.$transaction([
    prisma.rosaGiocatore.update({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: sost.fantaTeamId, giocatoreId: candidato.giocatoreId } },
      data:  { categoria: "InRosa" },
    }),
    prisma.sostituzioneSvincolato.update({
      where: { id: sost.id },
      data:  { stato: "RESOLVED", sostitutoId: candidato.giocatoreId, resolvedAt: new Date() },
    }),
  ]);

  await logAction({
    azione:   "UPDATE",
    entita:   "sostituzione_svincolato",
    entitaId: sost.id,
    dettaglio: {
      tipo: "promozione-automatica-sostituto-scadenza",
      fantaTeamId: sost.fantaTeamId,
      svincolatoId: sost.giocatoreId,
      svincolatoNome: sost.giocatore.nome,
      sostitutoId: candidato.giocatoreId,
      sostitutoNome: candidato.nome,
      ruolo: sost.ruolo,
    },
    adminId: null,
  });
}

/** Risolve senza sostituto: il reparto è tornato al minimo (presidente ha comprato). */
async function _risolviSenzaSostituto(sost) {
  await prisma.sostituzioneSvincolato.update({
    where: { id: sost.id },
    data:  { stato: "RESOLVED", resolvedAt: new Date() },
  });
  await logAction({
    azione:   "UPDATE",
    entita:   "sostituzione_svincolato",
    entitaId: sost.id,
    dettaglio: {
      tipo: "risoluzione-scadenza-reparto-ok",
      fantaTeamId: sost.fantaTeamId,
      giocatoreId: sost.giocatoreId,
      giocatoreNome: sost.giocatore.nome,
      ruolo: sost.ruolo,
      motivo: "reparto tornato al minimo (acquisto del presidente)",
    },
    adminId: null,
  });
}

/** Marca la sostituzione come ESCALATED: serve l'assegnazione di un giocatore d'ufficio. */
async function _escala(sost, inRosaRuolo, minRuolo) {
  await prisma.sostituzioneSvincolato.update({
    where: { id: sost.id },
    data:  { stato: "ESCALATED", resolvedAt: new Date() },
  });
  await logAction({
    azione:   "UPDATE",
    entita:   "sostituzione_svincolato",
    entitaId: sost.id,
    dettaglio: {
      tipo: "assegnazione-ufficio-svincolato",
      fantaTeamId: sost.fantaTeamId,
      giocatoreId: sost.giocatoreId,
      giocatoreNome: sost.giocatore.nome,
      ruolo: sost.ruolo,
      inRosaRuolo,
      minRuolo,
    },
    adminId: null,
  });
}

/**
 * Auto-risoluzione delle SostituzioniSvincolato PENDING scadute (finestra
 * `sostituzione_svincolato_giorni`, default 7 giorni). Chiamata dal job cron
 * giornaliero. Per ogni sostituzione scaduta:
 *
 *  1. Se esiste almeno un sostituto idoneo (FuoriRosa/U21 stesso reparto, slot
 *     liberi) → promuove automaticamente il PRIMO e risolve (RESOLVED),
 *     annunciando su WhatsApp (gruppo acquisto P2P).
 *  2. Se NON ci sono sostituti idonei:
 *     - se il reparto è ancora sotto il minimo (il presidente non ha comprato)
 *       → stato ESCALATED + WhatsApp al GRUPPO DI DEFAULT: va assegnato un
 *       giocatore d'ufficio al presidente.
 *     - se il reparto ha di nuovo il minimo (ha comprato) → risolve senza
 *       sostituto (RESOLVED).
 */
async function processaSostituzioniScadute() {
  const params = await parametriService.getAll();
  const giorni = _giorniScadenza(params);
  const soglia = new Date(Date.now() - giorni * DAY_MS);

  const pendenti = await prisma.sostituzioneSvincolato.findMany({
    where:   { stato: "PENDING", createdAt: { lte: soglia } },
    include: {
      giocatore: { select: { id: true, nome: true, ruolo: true } },
      fantaTeam: { include: { user: { select: { nickname: true, email: true } } } },
    },
  });
  if (pendenti.length === 0) return { processate: 0, promosse: 0, risolte: 0, escalate: 0 };

  const whatsapp = require("./whatsapp.service");
  const risultato = { processate: 0, promosse: 0, risolte: 0, escalate: 0 };

  for (const sost of pendenti) {
    try {
      const candidati = await _candidatiPromuovibili(sost.fantaTeamId, sost.ruolo);
      if (candidati.length > 0) {
        // 1) Ci sono sostituti idonei → prendi il primo e promuovi automaticamente
        const primo = candidati[0];
        await _autoPromuovi(sost, primo);
        whatsapp.sendToGroup(
          `🔁 Sostituzione automatica dopo svincolo!\n` +
          `Il presidente *${_nomePresidente(sost)}* non ha scelto un sostituto entro i ${giorni} giorni previsti: ` +
          `*${primo.nome}* (${ROLE_LABEL[sost.ruolo] || sost.ruolo}, era ${primo.categoria === "U21" ? "U21" : "FuoriRosa"}) ` +
          `è stato promosso in rosa al posto dello svincolato *${sost.giocatore.nome}*.`,
          "acquisto_p2p"
        ).catch((err) => console.error("[sostituzione-svincolato] wa auto-promozione error:", err?.message));
        risultato.promosse++;
      } else {
        // 2) Nessun sostituto idoneo → il reparto è sotto il minimo?
        const inRosaRuolo = await _contaRuoloInRosa(sost.fantaTeamId, sost.ruolo);
        const minRuolo    = _minRuolo(params, sost.ruolo);
        if (inRosaRuolo < minRuolo) {
          // Il presidente non ha comprato in quel reparto → assegnazione d'ufficio
          await _escala(sost, inRosaRuolo, minRuolo);
          whatsapp.sendToGroup(
            `⚠️ Assegnazione d'ufficio necessaria!\n` +
            `Il presidente *${_nomePresidente(sost)}* non ha sostituito lo svincolato *${sost.giocatore.nome}* ` +
            `(${ROLE_LABEL[sost.ruolo] || sost.ruolo}) entro i ${giorni} giorni previsti.\n` +
            `Il reparto ${ROLE_LABEL[sost.ruolo] || sost.ruolo} è sotto il minimo (${inRosaRuolo}/${minRuolo}): ` +
            `è necessario assegnare un giocatore d'ufficio a questo presidente.`
          ).catch((err) => console.error("[sostituzione-svincolato] wa assegnazione-ufficio error:", err?.message));
          risultato.escalate++;
        } else {
          // Il reparto è tornato al minimo (ha comprato) → risolvi senza sostituto
          await _risolviSenzaSostituto(sost);
          risultato.risolte++;
        }
      }
      risultato.processate++;
    } catch (err) {
      console.error(`[sostituzione-svincolato] processaSostituzioniScadute error su sostituzione ${sost.id}:`, err.message);
    }
  }

  if (risultato.processate > 0) {
    console.log(`[sostituzione-svincolato] scadute processate: ${risultato.processate} (promosse: ${risultato.promosse}, risolte: ${risultato.risolte}, da assegnare d'ufficio: ${risultato.escalate})`);
  }
  return risultato;
}

module.exports = {
  ROLE_MAX,
  ROLE_LABEL,
  haBucoRosa,
  creaSostituzioneSvincolato,
  getSostituzioniPending,
  promuoviSostituto,
  ignoraSostituzione,
  processaSostituzioniScadute,
};
