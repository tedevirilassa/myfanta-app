// src/controllers/admin.controller.js
const prisma = require("../lib/prisma");
const authService = require("../services/auth.service");
const { logAction, sfRollbackSQL } = require("../services/log.service");
const { cleanNickname } = require("../lib/sanitize");
const parametriService = require("../services/parametri.service");
const { sendNotifEmail } = require("../services/email.service");
const { createNotificaBanner } = require("../services/notifiche.service");
const { isNominationWindowOpen, isOfferWindowOpen, getAuctionDayForOffers } = require("../utils/nomination");
const { syncQuotazioni: runSyncQuotazioni } = require("../services/sync-quotazioni.service");
const { scrapeSerieA, SERIE_A_TEAMS, scrapeSquadFromBrowser, createBrowser, slugifyRuolo } = require("../services/transfermarkt.service");
const { spawn } = require("child_process");
const path = require("path");
const { modificaCreditiTeam, CAUSALI } = require("../services/finanze.service");
const snapshotSvc = require("../services/snapshot-finanze.service");
const { parseCsv } = require("../data/calendario-botteghino");

const DEFAULT_PASSWORD = "primalogin2026";

// GET /admin/users
async function listUsers(req, res) {
  const [users, tuttiTeam, giocatoriIncompleti] = await Promise.all([
    prisma.user.findMany({ orderBy: { createdAt: "asc" }, include: { fantaTeam: true } }),
    prisma.fantaTeam.findMany({ orderBy: { nome: "asc" } }),
    prisma.giocatore.findMany({
      where: { active: true, OR: [{ squadra: null }, { squadra: "" }, { eta: null }, { valore: null }] },
      orderBy: { nome: "asc" },
    }),
  ]);
  const reset = req.query.reset === "1";
  res.render("admin/users", {
    users,
    tuttiTeam,
    giocatoriIncompleti,
    currentUser: req.user,
    message: reset                  ? "Password reimpostata. L'utente dovrà cambiarla al prossimo accesso."
           : req.query.roleSaved    ? "Ruolo aggiornato con successo."
           : req.query.teamAssigned ? "FantaTeam assegnato con successo."
           : req.query.fieldSaved   ? "Dati utente aggiornati con successo."
           : req.query.userDeleted  ? "Utente eliminato con successo."
           : null,
    roleError: req.query.roleError || null,
    error: req.query.teamError   ? decodeURIComponent(req.query.teamError)
         : req.query.fieldError  ? decodeURIComponent(req.query.fieldError)
         : req.query.deleteError ? decodeURIComponent(req.query.deleteError)
         : null,
    inviteMessage: req.query.inviteOk   ? decodeURIComponent(req.query.inviteOk)   : null,
    inviteError:   req.query.inviteErr  ? decodeURIComponent(req.query.inviteErr)   : null,
  });
}

// POST /admin/users/:id/toggle
async function toggleActive(req, res) {
  const id = parseInt(req.params.id, 10);

  if (id === req.user.id) {
    const users = await prisma.user.findMany({ orderBy: { createdAt: "asc" } });
    return res.render("admin/users", {
      users,
      currentUser: req.user,
      error: "Non puoi disabilitare il tuo account.",
      message: null,
    });
  }

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) return res.redirect("/admin/users");

  await prisma.user.update({ where: { id }, data: { isActive: !user.isActive } });
  await logAction({ azione: "UPDATE", entita: "utente", entitaId: id,
    dettaglio: {
      prima: { isActive: user.isActive },
      dopo:  { isActive: !user.isActive },
    },
    adminId: req.user.id });
  res.redirect("/admin/users");
}

// POST /admin/users/:id/delete
async function deleteUser(req, res) {
  const id = parseInt(req.params.id, 10);

  if (id === req.user.id) {
    return res.redirect("/admin/users?deleteError=" + encodeURIComponent("Non puoi eliminare il tuo account."));
  }

  const user = await prisma.user.findUnique({ where: { id }, include: { fantaTeam: true } });
  if (!user) return res.redirect("/admin/users");

  await prisma.$transaction(async (tx) => {
    // Disconnect FantaTeam
    if (user.fantaTeam) {
      await tx.fantaTeam.update({ where: { id: user.fantaTeam.id }, data: { userId: null } });
    }
    // Nullify invitedById for users invited by this user
    await tx.user.updateMany({ where: { invitedById: id }, data: { invitedById: null } });
    // Delete logs authored by this user
    await tx.log.deleteMany({ where: { adminId: id } });
    // Delete the user
    await tx.user.delete({ where: { id } });
  });

  await logAction({ azione: "DELETE", entita: "utente", entitaId: id,
    dettaglio: { prima: { email: user.email, nickname: user.nickname, role: user.role }, dopo: null },
    adminId: req.user.id });

  res.redirect("/admin/users?userDeleted=1");
}

// POST /admin/users/:id/reset-password
async function resetPassword(req, res) {
  const id = parseInt(req.params.id, 10);
  const userPre = await prisma.user.findUnique({ where: { id }, select: { email: true, mustChangePassword: true } });
  const hash = await authService.hashPassword(DEFAULT_PASSWORD);
  await prisma.user.update({
    where: { id },
    data: { passwordHash: hash, mustChangePassword: true },
  });
  await logAction({ azione: "UPDATE", entita: "utente", entitaId: id,
    dettaglio: {
      prima: { email: userPre?.email, mustChangePassword: userPre?.mustChangePassword },
      dopo:  { email: userPre?.email, mustChangePassword: true, note: "password reimpostata" },
    },
    adminId: req.user.id });
  res.redirect("/admin/users?reset=1");
}

// GET /admin/users/invite  (redirect al tab utenti per retrocompatibilità)
function showInvite(req, res) {
  res.redirect("/admin/users#invita");
}

// POST /admin/users/invite
async function inviteUser(req, res) {
  const { email, role, sendEmail } = req.body;

  if (!email || !role) {
    return res.redirect("/admin/users?inviteErr=" + encodeURIComponent("Email e ruolo sono obbligatori.") + "#invita");
  }

  const validRoles = ["ADMIN", "USER", "POWER_USER"];
  if (!validRoles.includes(role)) {
    return res.redirect("/admin/users?inviteErr=" + encodeURIComponent("Ruolo non valido.") + "#invita");
  }

  const existing = await prisma.user.findUnique({
    where: { email: email.toLowerCase().trim() },
  });
  if (existing) {
    return res.redirect("/admin/users?inviteErr=" + encodeURIComponent("Un utente con questa email esiste già.") + "#invita");
  }

  const hash = await authService.hashPassword(DEFAULT_PASSWORD);
  const newUser = await prisma.user.create({
    data: {
      email: email.toLowerCase().trim(),
      passwordHash: hash,
      role,
      mustChangePassword: true,
      invitedById: req.user.id,
    },
  });
  await logAction({ azione: "CREATE", entita: "utente", entitaId: newUser.id,
    dettaglio: {
      prima: null,
      dopo:  { email: newUser.email, role, mustChangePassword: true },
    },
    adminId: req.user.id });

  // Invio email di benvenuto se richiesto
  let emailNote = "";
  if (sendEmail === "1") {
    const { sendEmailTo } = require("../services/email.service");
    const appUrl = process.env.APP_URL || "";
    const htmlInvito = `
      <p>Sei stato invitato ad unirsi alla <strong>Lega Manageriale</strong>!</p>
      <p>Ecco le tue credenziali per accedere:</p>
      <table style="border-collapse:collapse; margin:16px 0;">
        <tr><td style="padding:6px 14px 6px 0; color:#6b7280; font-weight:700;">Email</td><td style="padding:6px 0;"><strong>${newUser.email}</strong></td></tr>
        <tr><td style="padding:6px 14px 6px 0; color:#6b7280; font-weight:700;">Password temporanea</td><td style="padding:6px 0;"><code style="background:#f3f4f6; padding:2px 8px; border-radius:4px;">${DEFAULT_PASSWORD}</code></td></tr>
      </table>
      <p style="color:#b45309;">&#128274; Al primo accesso ti verrà chiesto di cambiare la password.</p>
      ${appUrl ? `<p><a href="${appUrl}" style="display:inline-block; padding:10px 22px; background:#1a3a2a; color:#fff; border-radius:6px; text-decoration:none; font-weight:700;">Accedi ora</a></p>` : ""}
    `;
    try {
      await sendEmailTo(newUser.email, "Benvenuto in Lega Manageriale", htmlInvito);
      emailNote = " Email di benvenuto inviata.";
    } catch (_) {
      emailNote = " (email non inviata — controlla la configurazione SMTP).";
    }
  }

  return res.redirect(
    "/admin/users?inviteOk=" +
    encodeURIComponent(`Utente ${newUser.email} creato con successo.${emailNote} Password predefinita: ${DEFAULT_PASSWORD}`) +
    "#invita"
  );
}

// GET /admin/users/:id/edit-profile
async function showEditProfile(req, res) {
  const id = parseInt(req.params.id, 10);
  const user = await prisma.user.findUnique({ where: { id }, include: { fantaTeam: true } });
  if (!user) return res.redirect("/admin/users");
  res.render("admin/edit-profile", {
    editUser: user,
    currentUser: req.user,
    success: null,
    error: null,
  });
}

// POST /admin/users/:id/edit-profile
async function saveEditProfile(req, res) {
  const id = parseInt(req.params.id, 10);
  const user = await prisma.user.findUnique({ where: { id }, include: { fantaTeam: true } });
  if (!user) return res.redirect("/admin/users");

  const nick = cleanNickname(req.body.nickname);
  const team = (req.body.teamName  || "").trim().slice(0, 60);
  const whatsappNumber = (req.body.whatsappNumber || "").trim().slice(0, 20) || null;

  try {
    const prima = { nickname: user.nickname, teamName: user.fantaTeam?.nome, whatsappNumber: user.whatsappNumber };

    const updated = await prisma.user.update({
      where: { id },
      data: { nickname: nick, whatsappNumber },
      include: { fantaTeam: true },
    });

    // Aggiorna il nome del fantaTeam se esiste
    if (updated.fantaTeam && team) {
      await prisma.fantaTeam.update({
        where: { id: updated.fantaTeam.id },
        data: { nome: team },
      });
      updated.fantaTeam.nome = team;
    }

    await logAction({
      azione: "UPDATE", entita: "utente", entitaId: id,
      dettaglio: { prima, dopo: { nickname: nick, teamName: team || prima.teamName } },
      adminId: req.user.id,
    });

    res.render("admin/edit-profile", {
      editUser: updated,
      currentUser: req.user,
      success: "Profilo aggiornato con successo.",
      error: null,
    });
  } catch (err) {
    console.error("Admin edit-profile error:", err.message);
    res.render("admin/edit-profile", {
      editUser: user,
      currentUser: req.user,
      success: null,
      error: "Errore durante il salvataggio. Riprova.",
    });
  }
}

// POST /admin/users/:id/change-role
async function changeRole(req, res) {
  const id = parseInt(req.params.id, 10);

  if (id === req.user.id) {
    return res.redirect("/admin/users?roleError=self");
  }

  const { role } = req.body;
  const validRoles = ["ADMIN", "USER", "POWER_USER"];
  if (!validRoles.includes(role)) {
    return res.redirect("/admin/users?roleError=invalid");
  }

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) return res.redirect("/admin/users");

  await prisma.user.update({ where: { id }, data: { role } });
  await logAction({
    azione: "UPDATE",
    entita: "utente",
    entitaId: id,
    dettaglio: { prima: { role: user.role }, dopo: { role } },
    adminId: req.user.id,
  });

  res.redirect("/admin/users?roleSaved=1");
}

// POST /admin/fanta-teams/:id/assign
async function assignFantaTeam(req, res) {
  const teamId = parseInt(req.params.id, 10);
  const userId = parseInt(req.body.userId, 10);

  if (!userId) {
    return res.redirect("/admin/users?teamError=" + encodeURIComponent("Seleziona un presidente."));
  }

  // Verifica che il team esista e sia senza owner
  const team = await prisma.fantaTeam.findUnique({ where: { id: teamId } });
  if (!team) {
    return res.redirect("/admin/users?teamError=" + encodeURIComponent("FantaTeam non trovato."));
  }
  if (team.userId !== null) {
    return res.redirect("/admin/users?teamError=" + encodeURIComponent("Questo FantaTeam è già assegnato a un utente."));
  }

  // Verifica che l'utente non abbia già un team
  const esistente = await prisma.fantaTeam.findFirst({ where: { userId } });
  if (esistente) {
    return res.redirect("/admin/users?teamError=" + encodeURIComponent("Questo presidente ha già un FantaTeam assegnato."));
  }

  await prisma.fantaTeam.update({ where: { id: teamId }, data: { userId } });
  await logAction({
    azione: "UPDATE",
    entita: "fantateam",
    entitaId: teamId,
    dettaglio: { prima: { userId: null }, dopo: { userId } },
    adminId: req.user.id,
  });

  res.redirect("/admin/users?teamAssigned=1");
}

// ── POST /admin/situazione-finanziaria/:id/crediti ────────────────────────────
async function adjustCrediti(req, res) {
  const id = parseInt(req.params.id, 10);
  const importo = parseFloat(req.body.importo);
  const motivo = (req.body.motivo || "").trim();

  if (isNaN(id)) {
    return res.redirect("/admin/situazione-finanziaria?error=" + encodeURIComponent("ID non valido."));
  }
  if (!importo || isNaN(importo)) {
    return res.redirect("/admin/situazione-finanziaria?error=" + encodeURIComponent("Importo non valido."));
  }

  const situazione = await prisma.situazioneFinanziaria.findUnique({ where: { id } });
  if (!situazione) {
    return res.redirect("/admin/situazione-finanziaria?error=" + encodeURIComponent("Record non trovato."));
  }

  const creditiPre = parseFloat(situazione.crediti);
  const nuoviCrediti = Math.round((creditiPre + importo) * 100) / 100;
  const patrimonioPre = parseFloat(situazione.patrimonio);
  const nuovoPatrimonio = Math.round((patrimonioPre + importo) * 100) / 100;

  await prisma.situazioneFinanziaria.update({
    where: { id },
    data: { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio },
  });

  await logAction({
    azione: "UPDATE",
    entita: "situazione_finanziaria",
    entitaId: id,
    dettaglio: {
      operazione: "aggiustamento_crediti",
      importo,
      motivo: motivo || null,
      prima: { crediti: creditiPre, patrimonio: patrimonioPre },
      dopo:  { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio },
      rollbackSQL: sfRollbackSQL(id, { crediti: creditiPre, patrimonio: patrimonioPre }),
    },
    adminId: req.user.id,
  });

  res.redirect("/admin/situazione-finanziaria?saved=1&adj=" + importo);
}

// ── POST /admin/sync-quotazioni (SSE streaming — vecchio endpoint) ─────────────
async function syncQuotazioni(req, res) {
  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();

  const send = (data) => {
    try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* client disconnected */ }
  };

  const squadraFiltro = (req.body && req.body.squadra) || null;

  try {
    const stats = await runSyncQuotazioni(send, squadraFiltro, req.user.id);
    send({ type: "done", stats });
  } catch (err) {
    send({ type: "error", msg: err.message });
  } finally {
    res.end();
  }
}

// ── GET /admin/sync-transfermarkt ────────────────────────────────────────────
async function showSyncTransfermarkt(req, res) {
  const catalogo = await parametriService.getSerieACatalogo() || SERIE_A_TEAMS;
  const activeTeamNames = await parametriService.getSerieATeamNames();
  const serieATeams = activeTeamNames || catalogo.map(t => t.nome);
  res.render("admin/sync-transfermarkt", { currentUser: req.user, serieATeams });
}

// ── POST /admin/sync-transfermarkt/scrape (SSE) ──────────────────────────────
// Esegue solo lo scraping + diff con DB; NON scrive nel DB.
// Emette eventi SSE e alla fine un evento "done" con l'array preview.
async function runScrapeTransfermarkt(req, res) {
  res.setHeader("Content-Type",  "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection",    "keep-alive");
  res.flushHeaders();

  const send = (data) => {
    try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* client disconnected */ }
  };

  const { squadra, forceRescrape } = req.body; // null = tutte; forceRescrape = array squadre da forzare
  const forceSet = new Set(Array.isArray(forceRescrape) ? forceRescrape : []);

  try {
    // Determina catalogo squadre (DB o hardcoded) e filtra per quelle attive
    const catalogo = await parametriService.getSerieACatalogo() || SERIE_A_TEAMS;
    const activeTeamNames = await parametriService.getSerieATeamNames();
    const baseTeams = activeTeamNames
      ? catalogo.filter(t => activeTeamNames.includes(t.nome))
      : catalogo;

    // Filtra squadre se richiesto
    const teamsFiltrati = squadra
      ? baseTeams.filter(t => t.nome === squadra)
      : baseTeams;

    if (teamsFiltrati.length === 0) {
      send({ type: "error", msg: `Squadra "${squadra}" non trovata nella lista.` });
      return res.end();
    }

    send({ type: "log", msg: `🚀 Scraping ${teamsFiltrati.length} squadra/e…` });

    const ruoliMap = await parametriService.getRuoliTM();
    const browser  = await createBrowser();

    // Identifica le squadre già scrapate oggi; vengono saltate a meno che non siano in forceSet
    let squadreGiaScrape = new Set();
    const giaScrape = await parametriService.getSquadreScrapeOggi();
    giaScrape.forEach(s => squadreGiaScrape.add(s));

    // Raccoglie tutti i giocatori scrapati con il team associato
    const allScraped = [];
    const errori = [];
    const squadreScrapateOk = new Set(); // solo squadre effettivamente scrapate con successo

    const RETRY_MAX   = 3;
    const RETRY_DELAY = 10_000;

    for (const team of teamsFiltrati) {
      // Salta squadre già scrapate oggi, a meno che non siano forzate dall'utente
      if (squadreGiaScrape.has(team.nome) && !forceSet.has(team.nome)) {
        send({ type: "log", msg: `â­ ${team.nome}: già scrapata oggi, salto.` });
        continue;
      }

      send({ type: "log", msg: `[TM] Scraping ${team.nome}…` });

      let players = null;
      let lastErr = null;

      for (let attempt = 1; attempt <= RETRY_MAX; attempt++) {
        try {
          players = await scrapeSquadFromBrowser(browser, team, (msg) => send({ type: "log", msg }), ruoliMap);
          lastErr = null;
          break; // successo
        } catch (err) {
          lastErr = err;
          if (attempt < RETRY_MAX) {
            send({ type: "warn", msg: `  ↺ ${team.nome}: tentativo ${attempt}/${RETRY_MAX} fallito (${err.message}). Nuovo tentativo in ${RETRY_DELAY / 1000}s…` });
            await new Promise(r => setTimeout(r, RETRY_DELAY));
          }
        }
      }

      if (players === null || lastErr) {
        errori.push(team.nome);
        const errMsg = lastErr ? lastErr.message : "errore scraping";
        send({ type: "warn", msg: `  ✗ ${team.nome}: tutti i ${RETRY_MAX} tentativi falliti. Ultimo errore: ${errMsg}` });
      } else {
        allScraped.push(...players);
        squadreScrapateOk.add(team.nome);
        await parametriService.markSquadraScrapataOggi(team.nome);
        send({ type: "scraped", team: team.nome, players });
        const delay = 2000 + Math.floor(Math.random() * 2000);
        await new Promise(r => setTimeout(r, delay));
      }
    }

    await browser.close();
    send({ type: "log", msg: `[TM] Browser chiuso.` });

    // Auto-registra ruoli sconosciuti nel DB (l'admin potrà configurarli)
    for (const p of allScraped) {
      if (p.ruoloEsteso) {
        const slug = slugifyRuolo(p.ruoloEsteso);
        if (!ruoliMap[slug]) {
          await parametriService.upsertRuoloTM(slug, p.ruoloEsteso);
          ruoliMap[slug] = 'C'; // evita doppie scritture nel loop
        }
      }
    }

    // ── Diff con DB ──────────────────────────────────────────────────────
    send({ type: "log", msg: `ðŸ” Confronto con il database…` });

    const preview = [];
    const _paramsForStag = await parametriService.getAll();
    const STAGIONE_CORRENTE = getStagioneCorrente(_paramsForStag);

    // Normalizza nome per matching. Match SOLO per nome (no transfermarktId,
    // no squadra). Gestisce: NFD strip diacritici, lettere estese non
    // decomponibili (\u00d8\u2192o, \u0131\u2192i, \u0142\u2192l, \u00e6\u2192ae\u2026), separatori (- ' . /) \u2192 spazi.
    const EXTRA = {"\u00d8":"O","\u00f8":"o","\u0141":"L","\u0142":"l","\u0110":"D","\u0111":"d","\u00c6":"AE","\u00e6":"ae","\u0152":"OE","\u0153":"oe","\u0131":"i","\u0130":"I","\u00df":"ss","\u00de":"Th","\u00fe":"th"};
    function normName(s) {
      if (!s) return "";
      let out = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      out = out.replace(/[\u00d8\u00f8\u0141\u0142\u0110\u0111\u00c6\u00e6\u0152\u0153\u0131\u0130\u00df\u00de\u00fe]/g, (ch) => EXTRA[ch] || ch);
      return out.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
    }

    // Carica TUTTI i giocatori (non filtrati per squadra) perché un giocatore
    // scraped può essere migrato da una squadra all'altra.
    const dbGiocatori = await prisma.giocatore.findMany({
      select: { id: true, nome: true, squadra: true, valore: true, active: true, ruolo: true, ruoloEsteso: true, eta: true, dataNascita: true },
    });
    const dbByNome = new Map(dbGiocatori.map((g) => [normName(g.nome), g]));
    const scrapatiIds = new Set();

    for (const p of allScraped) {
      const existing = dbByNome.get(normName(p.nome));
      if (existing) {
        scrapatiIds.add(existing.id);
        // Confronto campi: aggiornamento solo se qualcosa è realmente cambiato
        const valDB  = existing.valore != null ? Math.round(Number(existing.valore) * 10) : null;
        const valTM  = p.valore        != null ? Math.round(Number(p.valore)        * 10) : null;
        const dnDB   = existing.dataNascita ? new Date(existing.dataNascita).toISOString().slice(0, 10) : null;
        const dnTM   = p.dataNascita ? String(p.dataNascita).slice(0, 10) : null;
        const isChanged =
          existing.squadra    !== p.squadra ||
          valDB               !== valTM ||
          (p.ruolo      && existing.ruolo      !== p.ruolo)      ||
          (p.ruoloEsteso && existing.ruoloEsteso !== p.ruoloEsteso) ||
          (p.eta != null && existing.eta       !== p.eta)        ||
          (dnTM  && dnDB !== dnTM)                               ||
          !existing.active;
        // rilevante = solo dati tecnici cambiati (esclude squadra e riattivazioni)
        const isRilevante =
          valDB               !== valTM ||
          (p.ruolo      && existing.ruolo      !== p.ruolo)      ||
          (p.ruoloEsteso && existing.ruoloEsteso !== p.ruoloEsteso) ||
          (p.eta != null && existing.eta       !== p.eta)        ||
          (dnTM  && dnDB !== dnTM);
        preview.push({ tipo: isChanged ? 'update' : 'invariato', rilevante: isRilevante, dbId: existing.id, ...p, stagione: STAGIONE_CORRENTE });
      } else {
        preview.push({ tipo: "nuovo", dbId: null, ...p, stagione: STAGIONE_CORRENTE });
      }
    }

    // Inattivi: in DB active=true ma non trovati in nessuna rosa scraped.
    // Calcolato SOLO sui giocatori delle squadre effettivamente scrapate con successo.
    // Squadre skippate (già scrapate oggi e non forzate) o con errori NON generano inattivi.

    const attiviNonTrovati = dbGiocatori.filter((g) => g.active && !scrapatiIds.has(g.id) && squadreScrapateOk.has(g.squadra));
    for (const g of attiviNonTrovati) {
      preview.push({ tipo: "inattivo", dbId: g.id, nome: g.nome, squadra: g.squadra, valore: g.valore ? Number(g.valore) : null, stagione: STAGIONE_CORRENTE });
    }

    // Warning per squadre Serie A non scrapate in questo run
    const squadreNonScrapate = baseTeams.filter(t => !squadreScrapateOk.has(t.nome) && !errori.includes(t.nome));
    if (squadreNonScrapate.length > 0) {
      send({ type: "warn", msg: `\u26a0 Squadre non scrapate (giocatori NON marcati inattivi): ${squadreNonScrapate.map(t => t.nome).join(', ')}` });
    }

    send({ type: "done", preview });

  } catch (err) {
    send({ type: "error", msg: err.message });
  } finally {
    res.end();
  }
}

// ── POST /admin/parametri/init-ruoli-tm ──────────────────────────────────────
async function initRuoliTM(req, res) {
  await parametriService.initRuoliTM();
  res.redirect("/admin/parametri?saved=1");
}

// ── POST /admin/sync-transfermarkt/import ────────────────────────────────────
// Riceve l'array players confermato dall'utente e lo persiste nel DB.
async function importTransfermarkt(req, res) {
  const { players } = req.body;

  if (!Array.isArray(players) || players.length === 0) {
    return res.status(400).json({ error: "Nessun giocatore da importare." });
  }

  const stats = { nuovi: 0, aggiornati: 0, invariati: 0, inattivi: 0, quotazioni: 0, errori: 0 };
  console.log('[importTM] players ricevuti:', players.length, '| primo:', JSON.stringify(players[0]));

  // Pre-carica quali giocatori "update" erano inattivi nel DB: sono i potenziali rientri
  const updateIds = players.filter(p => p.tipo === 'update' && p.dbId).map(p => p.dbId);
  const eranoinattivi = updateIds.length
    ? await prisma.giocatore.findMany({
        where:  { id: { in: updateIds }, active: false },
        select: { id: true, nome: true },
      })
    : [];
  const eranoInativiSet = new Set(eranoinattivi.map(g => g.id));
  const rientrati = []; // giocatori che tornano active=true dopo essere stati inattivi

  // Helper: converte stringa "YYYY-MM-DD" in Date per Prisma
  function toDate(s) {
    if (!s) return null;
    if (s instanceof Date) return s;
    // Aggiunge T00:00:00Z se è solo una data
    return new Date(/T/.test(s) ? s : s + 'T00:00:00.000Z');
  }
  const _impParams = await parametriService.getAll();
  const STAGIONE_CORRENTE = getStagioneCorrente(_impParams);

  for (const p of players) {
    try {
      if (p.tipo === 'invariato') {
        // Nessuna modifica ai dati, ma aggiorna updatedAt ("appello: alla data X c'è ancora")
        // e salva la quotazione per l'auto-inattivazione.
        if (p.dbId) {
          await prisma.giocatore.update({
            where: { id: p.dbId },
            data:  {
              updatedAt: new Date(),
              // Aggiorna transfermarktId se mancante
              ...(p.transfermarktId ? { transfermarktId: p.transfermarktId } : {}),
            },
          });
          await prisma.quotazione.create({
            data: { giocatoreId: p.dbId, valore: p.valore, fonte: 'transfermarkt' },
          });
          stats.quotazioni++;
        }
        stats.invariati++;
        continue;
      }

      if (p.tipo === "inattivo") {
        if (p.dbId) {
          await prisma.giocatore.update({ where: { id: p.dbId }, data: { active: false } });
          await logAction({ azione: "UPDATE", entita: "giocatore", entitaId: p.dbId, dettaglio: { prima: { active: true }, dopo: { active: false } }, adminId: req.user.id });
          stats.inattivi++;
        }
        continue;
      }

      if (p.tipo === "update" && p.dbId) {
        const updateData = {
          squadra:         p.squadra,
          valore:          p.valore,
          active:          true,
          ...(p.ruolo            && { ruolo: p.ruolo }),
          ...(p.ruoloEsteso      && { ruoloEsteso: p.ruoloEsteso }),
          ...(p.dataNascita      && { dataNascita: toDate(p.dataNascita) }),
          ...(p.eta != null       && { eta: p.eta }),
          ...(p.transfermarktId  && { transfermarktId: p.transfermarktId }),
        };
        await prisma.giocatore.update({ where: { id: p.dbId }, data: updateData });
        await prisma.quotazione.create({
          data: { giocatoreId: p.dbId, valore: p.valore, fonte: "transfermarkt" },
        });
        await logAction({ azione: "UPDATE", entita: "giocatore", entitaId: p.dbId, dettaglio: { dopo: updateData }, adminId: req.user.id });
        if (p.rilevante) stats.aggiornati++;
        stats.quotazioni++;
        // Traccia rientri (era inattivo, ora torna active=true)
        if (eranoInativiSet.has(p.dbId)) {
          rientrati.push({ id: p.dbId, nome: p.nome, squadra: p.squadra });
        }

      } else if (p.tipo === "nuovo") {
        const g = await prisma.giocatore.create({
          data: {
            nome:            p.nome,
            ruolo:           p.ruolo || "C",
            ruoloEsteso:     p.ruoloEsteso   || null,
            squadra:         p.squadra,
            transfermarktId: p.transfermarktId || null,
            valore:          p.valore,
            dataNascita:     toDate(p.dataNascita),
            eta:             p.eta           ?? null,
            active:          true,
          },
        });
        await prisma.quotazione.create({
          data: { giocatoreId: g.id, valore: p.valore, fonte: "transfermarkt" },
        });
        await logAction({ azione: "CREATE", entita: "giocatore", entitaId: g.id, dettaglio: { dopo: { nome: p.nome, ruolo: p.ruolo, squadra: p.squadra, valore: p.valore } }, adminId: req.user.id });
        stats.nuovi++;
        stats.quotazioni++;
      }
    } catch (err) {
      stats.errori++;
    }
  }

  // ── Auto-inattivazione se tutte le squadre Serie A sono state scrapate di recente ──
  stats.autoInattivati = 0;
  try {
    const activeTeamNames = await parametriService.getSerieATeamNames();
    if (activeTeamNames && activeTeamNames.length > 0) {
      const tutteRecenti = await parametriService.tutteLeSquadreScrapeRecenti(activeTeamNames, 2);
      if (tutteRecenti) {
        // Trova giocatori attivi con squadra in Serie A ma senza quotazione negli ultimi 2 giorni
        const due_giorni_fa = new Date();
        due_giorni_fa.setDate(due_giorni_fa.getDate() - 2);

        const attivi = await prisma.giocatore.findMany({
          where: { active: true, squadra: { in: activeTeamNames } },
          select: { id: true, nome: true, squadra: true,
            quotazioni: { where: { createdAt: { gte: due_giorni_fa } }, select: { id: true }, take: 1 },
          },
        });

        const candidatiInattivi = attivi.filter(g => g.quotazioni.length === 0);
        for (const g of candidatiInattivi) {
          await prisma.giocatore.update({ where: { id: g.id }, data: { active: false } });
          await logAction({ azione: "UPDATE", entita: "giocatore", entitaId: g.id,
            dettaglio: { prima: { active: true }, dopo: { active: false }, motivo: "auto-inattivazione scraping completo" },
            adminId: req.user.id });
          stats.autoInattivati++;
        }
        if (stats.autoInattivati > 0) {
          console.log(`[importTM] Auto-inattivati ${stats.autoInattivati} giocatori (scraping completo rilevato)`);
        }

        // Inattiva anche giocatori di squadre non presenti in Serie A configurata
        const daInattivarePerSquadra = await prisma.giocatore.findMany({
          where: { active: true, squadra: { notIn: activeTeamNames } },
          select: { id: true, nome: true, squadra: true },
        });
        for (const g of daInattivarePerSquadra) {
          await prisma.giocatore.update({ where: { id: g.id }, data: { active: false } });
          await logAction({ azione: "UPDATE", entita: "giocatore", entitaId: g.id,
            dettaglio: { prima: { active: true }, dopo: { active: false }, motivo: `squadra non in Serie A: ${g.squadra}` },
            adminId: req.user.id });
          stats.autoInattivati++;
        }
        if (daInattivarePerSquadra.length > 0) {
          console.log(`[importTM] Inattivati ${daInattivarePerSquadra.length} giocatori di squadre non in Serie A`);
        }
      }
    }
  } catch (autoErr) {
    console.error('[importTM] Errore auto-inattivazione:', autoErr.message);
  }

  // Notifica presidenti con diritto di riscatto su giocatori rientrati in Serie A
  if (rientrati.length > 0) {
    const { checkRientriAndNotify } = require('../services/riscatto-rientro.service');
    checkRientriAndNotify(rientrati).catch(e =>
      console.error('[importTM] Errore checkRientriAndNotify:', e.message)
    );
  }

  res.json(stats);
}

// ── GET /admin/realign-ruoli ─────────────────────────────────────────────────
// Mostra anteprima: per ogni giocatore con ruoloEsteso, ricalcola il ruolo P/D/C/A
// secondo la ruoliMap attuale e segnala i cambi. Nessuna scrittura.
async function showRealignRuoli(req, res) {
  const ruoliMap = await parametriService.getRuoliTM();

  const giocatori = await prisma.giocatore.findMany({
    where: { active: true },
    select: { id: true, nome: true, squadra: true, ruolo: true, ruoloEsteso: true },
    orderBy: [{ squadra: "asc" }, { nome: "asc" }],
  });

  const cambi = [];
  let invariati = 0;
  let senzaRuoloEsteso = 0;
  let mappingMancante = 0;

  for (const g of giocatori) {
    if (!g.ruoloEsteso) { senzaRuoloEsteso++; continue; }
    const slug = slugifyRuolo(g.ruoloEsteso);
    const nuovoRuolo = ruoliMap[slug];
    if (!nuovoRuolo) {
      mappingMancante++;
      cambi.push({ id: g.id, nome: g.nome, squadra: g.squadra, ruoloEsteso: g.ruoloEsteso, slug, ruoloAttuale: g.ruolo, ruoloNuovo: null, stato: "no_map" });
      continue;
    }
    if (nuovoRuolo !== g.ruolo) {
      cambi.push({ id: g.id, nome: g.nome, squadra: g.squadra, ruoloEsteso: g.ruoloEsteso, slug, ruoloAttuale: g.ruolo, ruoloNuovo: nuovoRuolo, stato: "cambio" });
    } else {
      invariati++;
    }
  }

  res.render("admin/realign-ruoli", {
    currentUser: req.user,
    cambi,
    totaleGiocatori: giocatori.length,
    invariati,
    senzaRuoloEsteso,
    mappingMancante,
    applied: req.query.applied || null,
    error: req.query.error ? decodeURIComponent(req.query.error) : null,
  });
}

// ── POST /admin/realign-ruoli/apply ──────────────────────────────────────────
// Applica i cambi di ruolo P/D/C/A in base alla ruoliMap corrente.
// Aggiorna solo giocatori il cui ruolo calcolato differisce da quello in DB.
async function applyRealignRuoli(req, res) {
  try {
    const ruoliMap = await parametriService.getRuoliTM();

    const giocatori = await prisma.giocatore.findMany({
      where: { active: true, NOT: { ruoloEsteso: null } },
      select: { id: true, ruolo: true, ruoloEsteso: true },
    });

    let aggiornati = 0;
    let skipNoMap = 0;

    for (const g of giocatori) {
      const slug = slugifyRuolo(g.ruoloEsteso);
      const nuovoRuolo = ruoliMap[slug];
      if (!nuovoRuolo) { skipNoMap++; continue; }
      if (nuovoRuolo === g.ruolo) continue;

      await prisma.giocatore.update({
        where: { id: g.id },
        data:  { ruolo: nuovoRuolo },
      });
      aggiornati++;
    }

    await logAction({
      azione:   "UPDATE",
      entita:   "giocatori",
      entitaId: null,
      dettaglio: { tipo: "realign-ruoli", aggiornati, skipNoMap, totaleScansionati: giocatori.length },
      adminId:  req.user.id,
    });

    res.redirect(`/admin/realign-ruoli?applied=${aggiornati}`);
  } catch (err) {
    res.redirect(`/admin/realign-ruoli?error=${encodeURIComponent(err.message)}`);
  }
}

// ── Premi classifica (fine stagione) ─────────────────────────────────────────
// Le percentuali vengono lette dalla tabella Parametro (premi_class_pos_1..10).
// Fallback ai valori storici nel caso un parametro non esista ancora.
const PERCENTUALI_CLASSIFICA_DEFAULT = {
  10: 1.23, 9: 1.16, 8: 0.93, 7: 0.91, 6: 0.76,
  5: 0.73,  4: 0.71, 3: 0.67, 2: 0.61, 1: 0.53,
};
async function getPercentualiClassifica() {
  const params = await parametriService.getAll();
  const map = {};
  for (let i = 1; i <= 10; i++) {
    const v = parseFloat(params[`premi_class_pos_${i}`]);
    map[i] = Number.isFinite(v) ? v : PERCENTUALI_CLASSIFICA_DEFAULT[i];
  }
  return map;
}

// GET /admin/premi/classifica
async function showPremiClassifica(req, res) {
  // Giocatore più costoso dall'ultimo scraping
  const topQuotazione = await prisma.quotazione.findFirst({
    orderBy: { valore: "desc" },
    where: { valore: { not: null } },
    select: { valore: true, giocatore: { select: { nome: true } }, createdAt: true },
  });
  const maxValore = topQuotazione ? Number(topQuotazione.valore) : 0;

  // Mappa nickname → nome fantateam
  const utenti = await prisma.user.findMany({
    select: { nickname: true, fantaTeam: { select: { nome: true } } },
    where: { fantaTeam: { isNot: null } },
  });
  const teamByNickname = new Map(utenti.map(u => [u.nickname, u.fantaTeam?.nome]));

  // Tutti i record SF, uno per presidente (il più recente per data di aggiornamento)
  const tuttiSf = await prisma.situazioneFinanziaria.findMany({
    orderBy: [{ nomePresidente: "asc" }, { updatedAt: "desc" }],
    select: { id: true, nomePresidente: true, fantaTeamId: true, crediti: true, updatedAt: true },
  });
  // Dedup: tieni solo il più recente per nomePresidente, aggiungi nomeTeam
  const seen = new Set();
  const sfList = tuttiSf
    .filter(r => {
      if (seen.has(r.nomePresidente)) return false;
      seen.add(r.nomePresidente);
      return true;
    })
    .map(r => ({ ...r, nomeTeam: teamByNickname.get(r.nomePresidente) || null }));

  // Ultimi premi classifica erogati (per mostrare info)
  let ultimiPremi = [];
  try {
    ultimiPremi = await prisma.premioErogato.findMany({
      where: { tipo: "Classifica" },
      orderBy: { createdAt: "desc" },
      take: 3,
    });
  } catch { /* tabella potrebbe non esistere */ }

  // Blocco soft: erogato negli ultimi N giorni (da parametro)
  const _paramsPremi = await parametriService.getAll();
  const bloccoDays = parseInt(_paramsPremi.premi_classifica_blocco_giorni) || 30;
  const sogliaBlocco = new Date(Date.now() - bloccoDays * 24 * 60 * 60 * 1000);
  const giaErogato = ultimiPremi.find(p => new Date(p.createdAt) > sogliaBlocco) || null;
  const percentuali = await getPercentualiClassifica();

  res.render("admin/premi-classifica", {
    currentUser: req.user,
    sfList,
    maxValore,
    topGiocatore: topQuotazione ? topQuotazione.giocatore.nome : null,
    percentuali,
    ultimiPremi,
    giaErogato,
    error:   req.query.error ? decodeURIComponent(req.query.error) : null,
    success: req.query.success === "1",
  });
}

// POST /admin/premi/classifica
async function savePremiClassifica(req, res) {
  // Blocco soft: già erogato negli ultimi N giorni (da parametro)
  try {
    const _p = await parametriService.getAll();
    const bloccoDays = parseInt(_p.premi_classifica_blocco_giorni) || 30;
    const sogliaBlocco = new Date(Date.now() - bloccoDays * 24 * 60 * 60 * 1000);
    const recente = await prisma.premioErogato.findFirst({
      where: { tipo: "Classifica", createdAt: { gte: sogliaBlocco } },
    });
    if (recente) {
      return res.redirect("/admin/premi/classifica?error=" +
        encodeURIComponent(`Premi classifica già erogati il ${new Date(recente.createdAt).toLocaleDateString("it-IT")}. Attendi ${bloccoDays} giorni o rimuovi il blocco manualmente.`));
    }
  } catch { /* ignore */ }

  // Giocatore più costoso
  const topQuotazione = await prisma.quotazione.findFirst({
    orderBy: { valore: "desc" },
    where: { valore: { not: null } },
    select: { valore: true },
  });
  const maxValore = topQuotazione ? Number(topQuotazione.valore) : 0;
  if (maxValore <= 0) {
    return res.redirect("/admin/premi/classifica?error=" +
      encodeURIComponent("Nessuna quotazione trovata. Eseguire prima il sync Transfermarkt."));
  }

  // Parse classifica: req.body.classifica = { [sfId]: posizione }
  const classificaBody = req.body.classifica || {};
  const posizioni = [];
  const usedPositions = new Set();

  for (const [sfIdStr, posStr] of Object.entries(classificaBody)) {
    const sfId = parseInt(sfIdStr, 10);
    const pos = parseInt(posStr, 10);
    if (!Number.isFinite(sfId) || !Number.isFinite(pos) || pos < 1 || pos > 10) continue;
    if (usedPositions.has(pos)) {
      return res.redirect("/admin/premi/classifica?error=" +
        encodeURIComponent(`Posizione ${pos} assegnata a più di un presidente.`));
    }
    usedPositions.add(pos);
    posizioni.push({ sfId, pos });
  }

  if (posizioni.length === 0) {
    return res.redirect("/admin/premi/classifica?error=" +
      encodeURIComponent("Nessuna posizione assegnata."));
  }

  // Fetch SF records
  const sfIds = posizioni.map(p => p.sfId);
  const sfList = await prisma.situazioneFinanziaria.findMany({
    where: { id: { in: sfIds } },
  });
  const sfById = new Map(sfList.map(s => [s.id, s]));

  // Calcola premi
  let totale = 0;
  const movimenti = [];

  const percMap = await getPercentualiClassifica();

  await prisma.$transaction(async (tx) => {
    for (const { sfId, pos } of posizioni) {
      const percentuale = percMap[pos];
      if (!percentuale) continue;
      const premio = Math.round(maxValore * percentuale * 100) / 100;
      totale = Math.round((totale + premio) * 100) / 100;

      const sf = sfById.get(sfId);
      if (!sf) continue;
      const creditiPre = parseFloat(sf.crediti);
      const patrimonioPre = parseFloat(sf.patrimonio);
      const creditiNuovi = Math.round((creditiPre + premio) * 100) / 100;
      const patrimonioNuovo = Math.round((patrimonioPre + premio) * 100) / 100;

      await tx.situazioneFinanziaria.update({
        where: { id: sf.id },
        data: { crediti: creditiNuovi, patrimonio: patrimonioNuovo },
      });

      movimenti.push({
        sfId: sf.id,
        presidente: sf.nomePresidente,
        posizione: pos,
        percentuale: Math.round(percentuale * 100) + "%",
        premio,
        prima: { crediti: creditiPre, patrimonio: patrimonioPre },
        dopo:  { crediti: creditiNuovi, patrimonio: patrimonioNuovo },
      });
    }

    await tx.premioErogato.create({
      data: {
        tipo: "Classifica",
        totale,
        numBenef: posizioni.length,
        adminId: req.user.id,
      },
    });
  });

  await logAction({
    azione: "CREATE",
    entita: "premi_erogati",
    entitaId: null,
    dettaglio: {
      tipo: "Classifica",
      totale,
      maxValore,
      numBenef: posizioni.length,
      movimenti,
      rollbackSQL: movimenti.map(m => sfRollbackSQL(m.sfId, m.prima)).filter(Boolean),
    },
    adminId: req.user.id,
  });

  try {
    const _p = await parametriService.getAll();
    await snapshotSvc.creaSnapshot({
      stagione: _p.stagione_corrente || String(new Date().getFullYear()),
      trigger:  'premi_classifica',
      label:    'Post-premi classifica',
      adminId:  req.user.id,
    });
  } catch (e) { console.error('[snapshot] Errore premi classifica:', e.message); }

  res.redirect("/admin/premi/classifica?success=1");
}

// ── GET /admin/calendario-azioni ──────────────────────────────────────────────
// GET /admin/calendario-azioni — redirect a /admin/parametri (sezione unificata)
async function showCalendarioAzioni(req, res) {
  return res.redirect("/admin/parametri#calendario");
}
async function _showCalendarioAzioniOld(req, res, next) {
  try {
    const params = await parametriService.getAll();
    const stagione = getStagioneCorrente(params);

    // Stato apertura mercati
    const oggi = new Date();
    const dd = oggi.getDate();
    const mm = oggi.getMonth() + 1;

    function isOpen(inizio, fine) {
      const inizioStr = String(inizio || "01-07");
      const fineStr = String(fine || "15-09");
      const [gi, mi] = inizioStr.split("-").map(Number);
      const [gf, mf] = fineStr.split("-").map(Number);
      const now = mm * 100 + dd;
      const start = mi * 100 + gi;
      const end = mf * 100 + gf;
      if (start <= end) return now >= start && now <= end;
      return now >= start || now <= end; // cavalca anno
    }

    const stati = {
      mercatoEstivo: isOpen(params.mercato_estivo_inizio, params.mercato_estivo_fine),
      mercatoInvernale: isOpen(params.mercato_invernale_inizio, params.mercato_invernale_fine),
      mercatoPrivato: isOpen(params.mercato_privato_inizio, params.mercato_privato_fine),
    };

    let premiInizioErogato = null;
    let premiGennaioErogato = null;
    let proposteRinnovoPending = 0;
    let contrattiValidi = 0;
    let ultimaQuotazione = null;

    // Query con fallback per tabelle che potrebbero non esistere
    const results = await Promise.allSettled([
      prisma.premioErogato.findFirst({ where: { tipo: "InizioStagione", stagione } }),
      prisma.premioErogato.findFirst({ where: { tipo: "Gennaio", stagione } }),
      prisma.propostaRinnovo.count({ where: { status: "PENDING" } }),
      prisma.contratto.count({ where: { valido: true } }),
      prisma.quotazione.findFirst({ orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    ]);

    if (results[0].status === "fulfilled") premiInizioErogato = results[0].value;
    if (results[1].status === "fulfilled") premiGennaioErogato = results[1].value;
    if (results[2].status === "fulfilled") proposteRinnovoPending = results[2].value;
    if (results[3].status === "fulfilled") contrattiValidi = results[3].value;
    if (results[4].status === "fulfilled") ultimaQuotazione = results[4].value;

    const message = req.query.saved ? "Date aggiornate con successo." : null;
    const error = req.query.error ? decodeURIComponent(req.query.error) : null;

    res.render("admin/calendario-azioni", {
      params,
      stagione,
      stati,
      premiInizioErogato,
      premiGennaioErogato,
      proposteRinnovoPending,
      contrattiValidi,
      ultimaQuotazione: ultimaQuotazione ? ultimaQuotazione.createdAt : null,
      currentUser: req.user,
      message,
      error,
    });
  } catch (err) {
    console.error("[calendario-azioni] ERROR:", err.message);
    next(err);
  }
}

// ── POST /admin/calendario-azioni/date ───────────────────────────────────────
async function saveCalendarioDate(req, res) {
  const { gruppo, inizio, fine } = req.body;

  const mapping = {
    mercato_estivo:    ["mercato_estivo_inizio", "mercato_estivo_fine"],
    mercato_invernale: ["mercato_invernale_inizio", "mercato_invernale_fine"],
    mercato_privato:   ["mercato_privato_inizio", "mercato_privato_fine"],
    stagione:          ["stagione_inizio", "stagione_fine"],
  };

  const chiavi = mapping[gruppo];
  if (!chiavi) {
    return res.redirect("/admin/calendario-azioni?error=" + encodeURIComponent("Gruppo non valido."));
  }

  // Validazione formato GG-MM
  const re = /^\d{2}-\d{2}$/;
  if (!re.test(inizio) || !re.test(fine)) {
    return res.redirect("/admin/parametri?error=" + encodeURIComponent("Formato date non valido. Usare GG-MM (es. 01-07)."));
  }

  await prisma.parametro.updateMany({ where: { chiave: chiavi[0] }, data: { valore: inizio } });
  await prisma.parametro.updateMany({ where: { chiave: chiavi[1] }, data: { valore: fine } });
  parametriService.invalidateCache();

  await logAction({
    azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { gruppo, inizio, fine }, adminId: req.user.id,
  });

  res.redirect("/admin/parametri?calsaved=1");
}

// ── POST /admin/parametri/nomination-calendario ────────────────────────────────
async function saveNominationCalendario(req, res) {
  const rawDates = (req.body.auctionDate || '').trim(); // JSON array o stringa vuota
  const oVal = parseInt(req.body.oraChiusura, 10);
  const mVal = parseInt(req.body.maxPerAsta,  10);

  if (isNaN(oVal) || oVal < 0 || oVal > 23)
    return res.redirect("/admin/parametri?error=" + encodeURIComponent("Ora chiusura non valida (0-23)."));
  if (isNaN(mVal) || mVal < 1 || mVal > 10)
    return res.redirect("/admin/parametri?error=" + encodeURIComponent("Max nomination non valido (1-10)."));

  let gVal;
  let dateOverride = '';

  if (rawDates) {
    let dates = [];
    try {
      const parsed = JSON.parse(rawDates);
      dates = Array.isArray(parsed) ? parsed.filter(Boolean) : (parsed ? [String(parsed)] : []);
    } catch {
      dates = rawDates ? [rawDates] : [];
    }

    // Valida formato YYYY-MM-DD e filtra date passate
    const today = new Date().toISOString().split('T')[0];
    const valid = dates.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today).sort();

    if (valid.length > 0) {
      // Usa il giorno della settimana della prima data selezionata per sincronizzare la logica finestra
      gVal = new Date(valid[0] + 'T12:00:00.000Z').getUTCDay();
      dateOverride = JSON.stringify(valid);
    } else {
      const cur = await parametriService.getCalendarioNomination();
      gVal = cur.astaGiorno;
    }
  } else {
    const cur = await parametriService.getCalendarioNomination();
    gVal = cur.astaGiorno;
  }

  const upsert = (chiave, valore, descrizione) =>
    prisma.parametro.upsert({
      where:  { chiave },
      update: { valore: String(valore) },
      create: { chiave, valore: String(valore), descrizione },
    });

  await Promise.all([
    upsert('nomination_asta_giorno',   gVal,         "Giorno della settimana in cui si svolge l'asta (0=Dom, 1=Lun, 6=Sab)"),
    upsert('nomination_ora_chiusura',  oVal,         'Ora di chiusura nomination e apertura offerte (0-23)'),
    upsert('nomination_max_per_asta',  mVal,         'Numero massimo di nomination per presidente per sessione'),
    upsert('nomination_date_override', dateOverride, 'JSON array di date aste selezionate (YYYY-MM-DD[]). Vuoto = ricorrenza settimanale.'),
  ]);
  parametriService.invalidateCache();

  await logAction({
    azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { tipo: "nomination-calendario", astaGiorno: gVal, oraChiusura: oVal, maxPerAsta: mVal, dateOverride },
    adminId: req.user.id,
  });

  res.redirect("/admin/parametri?calsaved=1");
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/log/:id/rollback

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// POST /admin/log/:id/rollback — Annulla l'operazione registrata nel log
// Supporta tre formati di dettaglio:
//  A) Standard: { tipo_operazione, stato_precedente, stato_successivo }
//  B) Legacy:   { prima, dopo }
//  C) Flat keys (con entitaId nello schema Log): DELETE ricostruisce da prima/dopo
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
async function rollbackLog(req, res) {
  const logId = parseInt(req.params.id, 10);
  if (isNaN(logId)) return res.status(400).json({ error: "ID log non valido." });

  const logRecord = await prisma.log.findUnique({ where: { id: logId } });
  if (!logRecord) return res.status(404).json({ error: "Log non trovato." });
  if (logRecord.rollbacked) return res.status(400).json({ error: "Questa azione è già stata annullata." });

  let det;
  try { det = JSON.parse(logRecord.dettaglio || "{}"); } catch {
    return res.status(400).json({ error: "Il dettaglio del log non è un JSON valido." });
  }

  // Normalizza: supporta sia il formato standard { tipo_operazione, stato_precedente, stato_successivo }
  // sia il formato legacy { prima, dopo }
  let tipoOp = det.tipo_operazione || null;
  let statoPrecedente = det.stato_precedente || det.prima || null;
  let statoSuccessivo = det.stato_successivo || det.dopo || null;

  // Se tipo_operazione non è esplicito, deducilo dall'azione del log
  if (!tipoOp) {
    if (logRecord.azione === "CREATE") tipoOp = "INSERT";
    else if (logRecord.azione === "UPDATE") tipoOp = "UPDATE";
    else if (logRecord.azione === "DELETE") tipoOp = "DELETE";
  }

  if (!tipoOp || !["INSERT", "UPDATE", "DELETE"].includes(tipoOp)) {
    return res.status(400).json({ error: `Impossibile determinare il tipo di operazione da annullare (azione: ${logRecord.azione}).` });
  }

  // Mappa entita → modello Prisma
  const ENTITA_MAP = {
    contratto:                "contratto",
    giocatore:                "giocatore",
    utente:                   "user",
    profilo:                  "user",
    situazione_finanziaria:   "situazioneFinanziaria",
    trattativa_mercato:       "trattativaMercato",
    rosa_giocatore:           "rosaGiocatore",
    parametro:                "parametro",
    premio_erogato:           "premioErogato",
    prelazione:               "prelazione",
  };

  const modelName = ENTITA_MAP[logRecord.entita] || logRecord.entita;
  const model = prisma[modelName];
  if (!model) {
    return res.status(400).json({ error: `Modello Prisma non trovato per entità "${logRecord.entita}" (cercato: ${modelName}).` });
  }

  // Determina la primary key
  const entityId = logRecord.entitaId || statoSuccessivo?.id || statoPrecedente?.id;
  if (!entityId && tipoOp !== "INSERT") {
    return res.status(400).json({ error: "Impossibile determinare l'ID dell'entità da ripristinare." });
  }

  try {
    await prisma.$transaction(async (tx) => {
      const txModel = tx[modelName];

      switch (tipoOp) {
        case "INSERT": {
          // Rollback INSERT = DELETE del record creato
          const targetId = statoSuccessivo?.id || entityId;
          if (!targetId) throw new Error("ID del record da eliminare non trovato nel dettaglio.");
          await txModel.delete({ where: { id: targetId } });
          break;
        }

        case "UPDATE": {
          // Rollback UPDATE = ripristino stato precedente
          if (!statoPrecedente) throw new Error("stato_precedente/prima non presente nel dettaglio: impossibile ripristinare.");
          // Blocca rollback se il log è marcato come non rollbackable
          if (statoPrecedente._non_rollbackable) throw new Error(statoPrecedente._non_rollbackable);
          const targetId = entityId || statoPrecedente.id;
          if (!targetId) throw new Error("ID del record da ripristinare non trovato.");
          // Rimuovi campi non-data (id, createdAt, updatedAt, relations, campi _*)
          const dataToRestore = { ...statoPrecedente };
          delete dataToRestore.id;
          delete dataToRestore.createdAt;
          delete dataToRestore.updatedAt;
          // Rimuovi chiavi relation (oggetti annidati) e campi interni (_*)
          for (const [k, v] of Object.entries(dataToRestore)) {
            if (k.startsWith("_")) { delete dataToRestore[k]; continue; }
            if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
              delete dataToRestore[k];
            }
          }
          await txModel.update({ where: { id: targetId }, data: dataToRestore });
          break;
        }

        case "DELETE": {
          // Rollback DELETE = re-INSERT del record
          if (!statoPrecedente) throw new Error("stato_precedente/prima non presente nel dettaglio: impossibile reinserire.");
          const dataToInsert = { ...statoPrecedente };
          // Rimuovi id (lascia autoincrement) e timestamps gestiti da Prisma
          delete dataToInsert.id;
          delete dataToInsert.createdAt;
          delete dataToInsert.updatedAt;
          // Rimuovi eventuali chiavi relation
          for (const [k, v] of Object.entries(dataToInsert)) {
            if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
              delete dataToInsert[k];
            }
          }
          await txModel.create({ data: dataToInsert });
          break;
        }
      }

      // Marca il log originale come rollbacked
      await tx.log.update({ where: { id: logId }, data: { rollbacked: true } });
    });

    // Log del rollback stesso
    await logAction({
      azione:    "UPDATE",
      entita:    "log_rollback",
      entitaId:  logId,
      dettaglio: {
        tipo_operazione: "ROLLBACK",
        log_originale_id: logId,
        azione_annullata: logRecord.azione,
        entita_annullata: logRecord.entita,
        entitaId_annullata: entityId,
      },
      adminId: req.user.id,
    });

    return res.json({ ok: true, message: `Rollback completato per log #${logId} (${tipoOp} su ${logRecord.entita}).` });

  } catch (err) {
    return res.status(400).json({ error: `Rollback fallito: ${err.message}` });
  }
}

// ── GET /admin/sync-transfermarkt/check-oggi ────────────────────────────────
// Restituisce le squadre già scrapate oggi (basato sul parametro DB aggiornato live).
async function checkScrapingOggi(req, res) {
  const squadre = await parametriService.getSquadreScrapeOggi();
  let jobStatus = null;
  try {
    const row = await prisma.parametro.findUnique({ where: { chiave: 'sync_tm_status' } });
    if (row) jobStatus = JSON.parse(row.valore);
  } catch { /* ignore */ }
  res.json({ squadre: squadre.sort(), jobStatus });
}

// ── GET /admin/prelazioni ────────────────────────────────────────────────────
// Lista tutte le prelazioni con stato e dati del giocatore/team/utente.
async function listPrelazioni(req, res) {
  const ora = new Date();
  // Auto-decade le prelazioni scadute prima di mostrare la lista
  await prisma.prelazione.updateMany({
    where: { stato: 'PENDING', scadenzaAt: { lt: ora } },
    data:  { stato: 'DECADUTA' },
  });

  const prelazioni = await prisma.prelazione.findMany({
    orderBy: { createdAt: 'desc' },
    include: { propostaRiscatto: { select: { id: true, status: true } } },
  });

  // Arricchisce con dati giocatore, team, utente in bulk
  const gIds  = [...new Set(prelazioni.map(p => p.giocatoreId))];
  const ftIds = [...new Set(prelazioni.map(p => p.fantaTeamId))];
  const uIds  = [...new Set(prelazioni.map(p => p.userId))];

  const [giocatori, teams, users] = await Promise.all([
    prisma.giocatore.findMany({ where: { id: { in: gIds } }, select: { id: true, nome: true, squadra: true, ruolo: true } }),
    prisma.fantaTeam.findMany({ where: { id: { in: ftIds } }, select: { id: true, nome: true } }),
    prisma.user.findMany({ where: { id: { in: uIds } }, select: { id: true, nickname: true, email: true } }),
  ]);

  const gMap  = Object.fromEntries(giocatori.map(g => [g.id, g]));
  const ftMap = Object.fromEntries(teams.map(t => [t.id, t]));
  const uMap  = Object.fromEntries(users.map(u => [u.id, u]));

  const rows = prelazioni.map(p => ({
    ...p,
    giocatore: gMap[p.giocatoreId]  || null,
    fantaTeam: ftMap[p.fantaTeamId] || null,
    user:      uMap[p.userId]       || null,
  }));

  res.render('admin/prelazioni', {
    currentUser: req.user,
    prelazioni:  rows,
    message: req.query.msg  || null,
    error:   req.query.err  || null,
  });
}

// ── POST /admin/prelazioni/:id/decadi ────────────────────────────────────────
// Permette all'admin di far decadere manualmente una prelazione.
async function decadiPrelazione(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.redirect('/admin/prelazioni?err=ID+non+valido');
  const pre = await prisma.prelazione.findUnique({ where: { id }, select: { stato: true, giocatoreId: true, userId: true, fantaTeamId: true } });
  if (!pre) return res.redirect('/admin/prelazioni?err=Prelazione+non+trovata');
  await prisma.prelazione.update({ where: { id }, data: { stato: 'DECADUTA' } });
  await logAction({
    azione: 'UPDATE', entita: 'prelazione', entitaId: id,
    dettaglio: {
      tipo_operazione: 'UPDATE',
      stato_precedente: { stato: pre.stato },
      stato_successivo: { stato: 'DECADUTA' },
    },
    adminId: req.user.id,
  });
  res.redirect('/admin/prelazioni?msg=Prelazione+annullata');
}

// ── POST /admin/prelazioni/:id/crea-proposta ──────────────────────────────────
// Crea una PropostaRiscatto per una Prelazione PENDING (o la ricrea se mancante)
// e re-invia l'email al presidente con il link diretto alla pagina riscatto.
async function creaPropostaRiscatto(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.redirect('/admin/prelazioni?err=ID+non+valido');

  try {
    const prelazione = await prisma.prelazione.findUnique({
      where:   { id },
      include: { propostaRiscatto: { select: { id: true, status: true } } },
    });

    if (!prelazione) return res.redirect('/admin/prelazioni?err=Prelazione+non+trovata');
    if (prelazione.stato !== 'PENDING') return res.redirect('/admin/prelazioni?err=Prelazione+non+attiva');
    if (prelazione.propostaRiscatto && prelazione.propostaRiscatto.status === 'PENDING') {
      return res.redirect('/admin/prelazioni?err=Proposta+riscatto+già+attiva');
    }

    const parametriService = require('../services/parametri.service');
    const params = await parametriService.getAll();
    const oggi   = new Date();
    const mm     = oggi.getMonth() + 1;
    const invI   = parseInt((params.mercato_invernale_inizio || '01-01').split('-')[1], 10) || 1;
    const invF   = parseInt((params.mercato_invernale_fine   || '15-02').split('-')[1], 10) || 2;
    const stipendioPct = (mm >= invI && mm <= invF)
      ? parseFloat(params.stipendio_percentuale_invernale || '0.05')
      : parseFloat(params.stipendio_percentuale           || '0.10');

    const [giocatoreRec, user] = await Promise.all([
      prisma.giocatore.findUnique({ where: { id: prelazione.giocatoreId }, select: { nome: true, squadra: true, valore: true } }),
      prisma.user.findUnique({ where: { id: prelazione.userId }, select: { id: true, email: true, nickname: true } }),
    ]);

    const valTM       = giocatoreRec?.valore ? Number(giocatoreRec.valore) : 0;
    const stipendio   = Math.round(valTM * stipendioPct * 100) / 100;
    const costoTotale = Math.round((valTM + stipendio) * 100) / 100;
    const dataStipula = `${String(oggi.getMonth() + 1).padStart(2, '0')}-${oggi.getFullYear()}`;
    const scadenzaStr = new Date(prelazione.scadenzaAt).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });

    await prisma.propostaRiscatto.create({
      data: {
        giocatoreId:    prelazione.giocatoreId,
        userId:         prelazione.userId,
        fantaTeamId:    prelazione.fantaTeamId,
        prelazioneId:   prelazione.id,
        prezzoRiscatto: valTM,
        stipendio,
        costoTotale,
        scadenzaAt:     prelazione.scadenzaAt,
        dataStipula,
        status:         'PENDING',
      },
    });

    const APP_URL = process.env.APP_URL || 'https://legamanageriale.it';
    const { sendNotifEmailToMany } = require('../services/email.service');
    const nomeGiocatore = giocatoreRec?.nome || `Giocatore #${prelazione.giocatoreId}`;
    const subject = `🔄 ${nomeGiocatore} — bozza di riscatto disponibile`;
    const html = `
      <p>
        Il tuo diritto di prelazione su <strong>${nomeGiocatore}</strong>
        (${giocatoreRec?.squadra || '?'}) è ancora attivo fino al <strong>${scadenzaStr}</strong>.
      </p>
      <p>
        È stata preparata una <strong>bozza di riscatto</strong> direttamente a tuo nome.
        Scegli durata del contratto e posizione in rosa, senza passare dall'asta.
      </p>
      <p>
        <strong>Costo riscatto stimato: ${costoTotale.toFixed(2)} M</strong>
        (valore TM ${valTM.toFixed(2)} M + stipendio ${stipendio.toFixed(2)} M)
      </p>
      <p>
        <a href=”${APP_URL}/fanta/proposte-riscatto”>Vai alla pagina riscatto</a>
      </p>
    `;
    sendNotifEmailToMany([user.id], subject, html);

    await logAction({
      azione:    'CREATE',
      entita:    'proposta_riscatto',
      entitaId:  prelazione.id,
      dettaglio: { tipo: 'admin-crea-proposta-riscatto', giocatoreId: prelazione.giocatoreId, userId: prelazione.userId },
      adminId:   req.user.id,
    });

    res.redirect('/admin/prelazioni?msg=Proposta+riscatto+creata+e+email+inviata');
  } catch (err) {
    console.error('[creaPropostaRiscatto]', err.message);
    res.redirect('/admin/prelazioni?err=' + encodeURIComponent(err.message));
  }
}

// ── GET /admin/export-quotazioni-csv ─────────────────────────────────────────
// Genera e restituisce un CSV (sep=;) con tutti i giocatori attivi e l'ultima
// quotazione Transfermarkt. Formato: Num;Nome;RuoloEsteso;Ruolo;Squadra;Eta;QuotAggiornata
async function exportQuotazioniCsv(req, res) {
  const giocatori = await prisma.giocatore.findMany({
    where:   { active: true },
    select: {
      id:          true,
      nome:        true,
      ruoloEsteso: true,
      ruolo:       true,
      squadra:     true,
      eta:         true,
      quotazioni:  { orderBy: { createdAt: 'desc' }, take: 1, select: { valore: true } },
    },
    orderBy: [{ ruolo: 'asc' }, { nome: 'asc' }],
  });

  function esc(v) {
    if (v == null) return '';
    const s = String(v);
    return s.includes(';') || s.includes('"') || s.includes('\n')
      ? `"${s.replace(/"/g, '""')}"` : s;
  }

  const lines = ['Num;Nome;RuoloEsteso;Ruolo;Squadra;Eta;QuotAggiornata'];
  for (const g of giocatori) {
    const quot = g.quotazioni[0]?.valore != null ? Number(g.quotazioni[0].valore) : '';
    lines.push([
      esc(g.id),
      esc(g.nome),
      esc(g.ruoloEsteso),
      esc(g.ruolo),
      esc(g.squadra),
      esc(g.eta),
      esc(quot),
    ].join(';'));
  }

  const csv      = lines.join('\r\n');
  const today    = new Date().toISOString().slice(0, 10);
  const filename = `quotazioni_${today}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send('\uFEFF' + csv); // BOM UTF-8 per compatibilità Excel
}

// GET /admin/dashboard
async function showAdminDashboard(req, res) {
  try {
    const now = new Date();

    // ── Proposte contratto asta pending ──────────────────────────────────────
    const pending = await prisma.propostaContrattoAsta.findMany({
      where: { status: 'PENDING' },
      include: {
        giocatore: { select: { nome: true, ruolo: true, squadra: true } },
        fantaTeam: { select: { nome: true } },
        user:      { select: { nickname: true, email: true } },
      },
      orderBy: { scadenzaAt: 'asc' },
    });
    const pendingPerTeam = {};
    for (const p of pending) {
      const key = p.fantaTeam?.nome || '—';
      if (!pendingPerTeam[key]) pendingPerTeam[key] = { presidente: p.user?.nickname || p.user?.email || '—', proposte: [] };
      pendingPerTeam[key].proposte.push(p);
    }

    // ── Trattative differite ─────────────────────────────────────────────────
    const differiti = await prisma.trattativaMercato.findMany({
      where:   { stato: 'COMPLETED_DEFERRED' },
      orderBy: { createdAt: 'asc' },
      include: {
        giocatore:          { select: { nome: true, ruolo: true, squadra: true } },
        fantaTeamMittente:  { select: { nome: true, user: { select: { nickname: true, email: true } } } },
        fantaTeamRicevente: { select: { nome: true, user: { select: { nickname: true, email: true } } } },
      },
    });

    // ── Prelazioni PENDING ───────────────────────────────────────────────────
    const prelazioniRaw = await prisma.prelazione.findMany({
      where:   { stato: 'PENDING' },
      orderBy: { scadenzaAt: 'asc' },
    });
    const gIds  = [...new Set(prelazioniRaw.map(p => p.giocatoreId))];
    const ftIds = [...new Set(prelazioniRaw.map(p => p.fantaTeamId))];
    const uIds  = [...new Set(prelazioniRaw.map(p => p.userId))];
    const [gList, ftList, uList] = await Promise.all([
      gIds.length  ? prisma.giocatore.findMany({ where: { id: { in: gIds  } }, select: { id: true, nome: true, squadra: true, ruolo: true } }) : [],
      ftIds.length ? prisma.fantaTeam.findMany({ where: { id: { in: ftIds } }, select: { id: true, nome: true } }) : [],
      uIds.length  ? prisma.user.findMany(     { where: { id: { in: uIds  } }, select: { id: true, nickname: true, email: true } }) : [],
    ]);
    const gMap  = Object.fromEntries(gList.map(g => [g.id, g]));
    const ftMap = Object.fromEntries(ftList.map(t => [t.id, t]));
    const uMap  = Object.fromEntries(uList.map(u => [u.id, u]));
    const prelazioni = prelazioniRaw.map(p => ({
      ...p,
      giocatore: gMap[p.giocatoreId]  || null,
      fantaTeam: ftMap[p.fantaTeamId] || null,
      user:      uMap[p.userId]       || null,
    }));
    const prelazioniPerTeam = {};
    for (const p of prelazioni) {
      const key = p.fantaTeam?.nome || '—';
      if (!prelazioniPerTeam[key]) prelazioniPerTeam[key] = { presidente: p.user?.nickname || p.user?.email || '—', rows: [] };
      prelazioniPerTeam[key].rows.push(p);
    }

    // ── Plusvalenze / Minusvalenze per team ──────────────────────────────────
    const CAUSALI_ENTRATE = ['TRASFERIMENTO_P2P_VENDITA', 'SVINCOLO_RIMBORSO', 'SVINCOLO_RIMBORSO_CLAUSOLA'];
    const CAUSALI_USCITE  = ['ACQUISTO_ASTA', 'TRASFERIMENTO_P2P_ACQUISTO', 'PENALE_TAGLIO'];
    const movPL = await prisma.movimentoFinanziario.findMany({
      where: { causale: { in: [...CAUSALI_ENTRATE, ...CAUSALI_USCITE] } },
      select: { fantaTeamId: true, causale: true, importo: true },
    });
    const allTeams = await prisma.fantaTeam.findMany({
      where: { OR: [{ userId: null }, { user: { isActive: true } }] },
      select: { id: true, nome: true, user: { select: { nickname: true, email: true } } },
      orderBy: { nome: 'asc' },
    });
    const plByTeam = {};
    for (const t of allTeams) {
      plByTeam[t.id] = { nome: t.nome, presidente: t.user?.nickname || t.user?.email || '—', entrate: 0, uscite: 0 };
    }
    for (const m of movPL) {
      const entry = plByTeam[m.fantaTeamId];
      if (!entry) continue;
      const imp = Number(m.importo);
      if (CAUSALI_ENTRATE.includes(m.causale)) entry.entrate += imp;
      else entry.uscite += Math.abs(imp);
    }
    const plRanking = Object.values(plByTeam).map(e => ({
      ...e,
      entrate: Math.round(e.entrate * 100) / 100,
      uscite:  Math.round(e.uscite  * 100) / 100,
      netto:   Math.round((e.entrate - e.uscite) * 100) / 100,
    })).sort((a, b) => b.netto - a.netto);

    // ── Rivalutazioni/svalutazioni rosa (delta tra ultimi 2 scraping) ────────
    const ultimeDate = await prisma.$queryRaw`
      SELECT DISTINCT DATE("createdAt" AT TIME ZONE 'Europe/Rome')::text AS data
      FROM quotazioni ORDER BY data DESC LIMIT 2
    `;
    let rivalutazioni = [];
    let rivalutazioniMeta = null;
    if (ultimeDate.length === 2) {
      const dataRecente    = ultimeDate[0].data;
      const dataPrecedente = ultimeDate[1].data;
      rivalutazioniMeta = { dataRecente, dataPrecedente };
      const deltaRows = await prisma.$queryRaw`
        WITH
          contratti_validi AS (
            SELECT DISTINCT ON (c."giocatoreId") c."giocatoreId", c."fantaTeamId"
            FROM contratti c WHERE c."valido" = true
          ),
          quot_recente AS (
            SELECT DISTINCT ON ("giocatoreId") "giocatoreId", valore
            FROM quotazioni
            WHERE DATE("createdAt" AT TIME ZONE 'Europe/Rome') = ${dataRecente}::date
            ORDER BY "giocatoreId", "createdAt" DESC
          ),
          quot_prec AS (
            SELECT DISTINCT ON ("giocatoreId") "giocatoreId", valore
            FROM quotazioni
            WHERE DATE("createdAt" AT TIME ZONE 'Europe/Rome') = ${dataPrecedente}::date
            ORDER BY "giocatoreId", "createdAt" DESC
          )
        SELECT cv."fantaTeamId",
               SUM(COALESCE(qr.valore,0) - COALESCE(qp.valore,0)) AS delta
        FROM contratti_validi cv
        LEFT JOIN quot_recente qr ON qr."giocatoreId" = cv."giocatoreId"
        LEFT JOIN quot_prec    qp ON qp."giocatoreId" = cv."giocatoreId"
        WHERE qr.valore IS NOT NULL OR qp.valore IS NOT NULL
        GROUP BY cv."fantaTeamId"
      `;
      const teamNomi = Object.fromEntries(allTeams.map(t => [t.id, { nome: t.nome, presidente: t.user?.nickname || t.user?.email || '—' }]));
      rivalutazioni = deltaRows.map(r => {
        const tid = Number(r.fantaTeamId ?? r.fantaTeamid);
        return {
          nome:        teamNomi[tid]?.nome || '—',
          presidente:  teamNomi[tid]?.presidente || '—',
          delta:       Math.round(Number(r.delta) * 100) / 100,
        };
      }).sort((a, b) => b.delta - a.delta);
    }

    // ── Offerte asta: partecipazione presidenti (solo conteggio, senza dettagli) ─
    const { astaGiorno, oraChiusura, dateOverride } = await parametriService.getCalendarioNomination();
    const isOfferOpen = isOfferWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride);

    // Prendi sempre l'ultima auctionDate dal DB: se la finestra è aperta è quella
    // corrente (Danilo e gli altri stanno offrendo adesso), altrimenti è l'ultima.
    // Se la finestra è aperta ma nessuno ha ancora offerto, il DB non ha righe per
    // la data corrente → mostriamo 0/N che è corretto.
    let auctionDateOfferte = null;
    if (isOfferOpen) {
      auctionDateOfferte = getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura, dateOverride);
    }
    // Fallback: ultima asta in DB (usato quando la finestra è chiusa)
    if (!auctionDateOfferte) {
      const lastOffer = await prisma.offertaAsta.findFirst({
        orderBy: { auctionDate: 'desc' },
        select:  { auctionDate: true },
      });
      auctionDateOfferte = lastOffer?.auctionDate ?? null;
    }

    let presidentiCheHannoOfferto = 0;
    if (auctionDateOfferte) {
      // groupBy userId: una riga per presidente, senza esporre per chi ha offerto
      const perPresidente = await prisma.offertaAsta.groupBy({
        by:   ['userId'],
        where: { auctionDate: auctionDateOfferte },
      });
      presidentiCheHannoOfferto = perPresidente.length;
    }

    // Stesso pattern di allTeams già usato sopra (query da FantaTeam, non da User)
    const totalePresidenti = await prisma.fantaTeam.count({
      where: { user: { isActive: true } },
    });

    // ── Presidenti che hanno salvato la modifica rosa (finestra corrente) ──
    // Il lock `rosa_mod_salvata_<fantaTeamId>` vale `signature` della finestra:
    // conta solo chi ha salvato nella finestra attuale.
    const winSvcRosa = require("../services/modifica-rosa-window.service");
    const winRosa    = await winSvcRosa.getFinestra();
    let rosaModSalvati = [];
    if (winRosa && winRosa.attiva) {
      const rosaModParams = await prisma.parametro.findMany({
        where: { chiave: { startsWith: 'rosa_mod_salvata_' } },
        select: { chiave: true, valore: true, updatedAt: true },
        orderBy: { updatedAt: 'desc' },
      });
      const rosaModTeamIds = [...new Set(
        rosaModParams
          .filter(p => p.valore === winRosa.signature)
          .map(p => parseInt(p.chiave.replace('rosa_mod_salvata_', ''), 10))
          .filter(id => !isNaN(id))
      )];
      const rosaModTeams = rosaModTeamIds.length
        ? await prisma.fantaTeam.findMany({
            where: { id: { in: rosaModTeamIds } },
            select: { id: true, nome: true, user: { select: { nickname: true, email: true } } },
          })
        : [];
      const teamById = Object.fromEntries(rosaModTeams.map(t => [t.id, t]));
      rosaModSalvati = rosaModParams
        .filter(p => p.valore === winRosa.signature)
        .map(p => {
          const teamId = parseInt(p.chiave.replace('rosa_mod_salvata_', ''), 10);
          const team = teamById[teamId];
          return {
            teamId,
            teamNome:   team?.nome || null,
            presidente: team?.user?.nickname || team?.user?.email || '—',
            savedAt:    p.updatedAt,
          };
        })
        .filter(r => r.teamNome); // solo team esistenti
    }

    res.render('admin/dashboard', {
      currentUser: req.user,
      pending,
      pendingPerTeam,
      differiti,
      prelazioni,
      prelazioniPerTeam,
      totale:           pending.length,
      totaleifferiti:   differiti.length,
      totalePrelazioni: prelazioni.length,
      plRanking,
      rivalutazioni,
      rivalutazioniMeta,
      presidentiCheHannoOfferto,
      totalePresidenti,
      auctionDateOfferte,
      isOfferOpen,
      rosaModSalvati,
      rosaModSalvatiTotale: rosaModSalvati.length,
    });
  } catch (err) {
    console.error('showAdminDashboard error:', err.message, err.stack);
    res.render('admin/dashboard', {
      currentUser: req.user,
      pending: [], pendingPerTeam: {},
      differiti: [],
      prelazioni: [], prelazioniPerTeam: {},
      totale: 0, totaleifferiti: 0, totalePrelazioni: 0,
      plRanking: [],
      rivalutazioni: [],
      rivalutazioniMeta: null,
      presidentiCheHannoOfferto: 0,
      totalePresidenti: 0,
      rosaModSalvati: [],
      rosaModSalvatiTotale: 0,
      auctionDateOfferte: null,
      isOfferOpen: false,
    });
  }
}

// ── GET /admin/whatsapp ───────────────────────────────────────────────────────
async function getWhatsappPage(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  const { status, qrDataURL, phone, lastError } = whatsappService.getStatus();
  const groups = status === 'READY' ? await whatsappService.getGroups() : [];
  const history = whatsappService.getHistory();
  const queue   = whatsappService.getQueue();
  const message = req.query.message ? decodeURIComponent(req.query.message) : null;

  // Carica parametri WA e lista gruppi (con fallback cache)
  const params = await parametriService.getAll();
  let waGroupsList = [];
  if (status === 'READY' && groups.length > 0) {
    waGroupsList = groups;
  } else {
    try {
      const cacheRaw = params.whatsapp_groups_cache;
      if (cacheRaw) waGroupsList = JSON.parse(cacheRaw);
    } catch { /* cache malformata */ }
  }

  // Assicura esistenza parametro cedibili (upsert silenzioso al primo accesso)
  await prisma.parametro.upsert({
    where:  { chiave: 'whatsapp_group_cedibili' },
    update: {},
    create: { chiave: 'whatsapp_group_cedibili', valore: '', descrizione: 'Gruppo WA per notifiche giocatori cedibili' },
  }).catch(() => {});

  const waParams = await prisma.parametro.findMany({
    where: {
      chiave: {
        startsWith: 'whatsapp_',
        notIn: ['whatsapp_non_inviati', 'whatsapp_sessione_alert_at'],
      },
    },
  });

  const nonInviati = await whatsappService.getNonInviati();

  res.render('admin/whatsapp', { currentUser: req.user, status, qrDataURL, phone, lastError, groups, history, queue, nonInviati, message, waParams, waGroupsList });
}

async function resendWhatsapp(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  const { status } = whatsappService.getStatus();
  if (status !== 'READY') {
    return res.json({ ok: false, error: `Client non pronto (stato: ${status})` });
  }
  const { message, tipo } = req.body || {};
  if (!message || typeof message !== 'string') {
    return res.json({ ok: false, error: 'Messaggio mancante' });
  }
  await whatsappService.sendToGroup(message, tipo || null);
  res.json({ ok: true });
}

async function getWhatsappStatus(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  res.json(whatsappService.getStatus());
}

async function getWhatsappGroups(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  res.json(await whatsappService.getGroups());
}

async function reinitWhatsapp(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  whatsappService.reinitWhatsApp({ manual: true }).catch(err => console.error('[whatsapp] reinit error:', err.message));
  res.redirect('/admin/whatsapp?message=' + encodeURIComponent('Reinizializzazione avviata — attendi qualche secondo e ricarica.'));
}

async function resetWhatsappSession(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  whatsappService.resetSession().catch(err => console.error('[whatsapp] reset error:', err.message));
  res.redirect('/admin/whatsapp?message=' + encodeURIComponent('Sessione eliminata e reinizializzazione avviata — attendi e scansiona il nuovo QR.'));
}

async function sendWhatsappTest(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  const { status } = whatsappService.getStatus();
  if (status !== 'READY') {
    return res.json({ ok: false, error: `Client non pronto (stato: ${status})` });
  }
  const msg = req.body?.message || `[Test] Messaggio di prova inviato il ${new Date().toLocaleString('it-IT')}`;
  await whatsappService.sendToGroup(msg);
  res.json({ ok: true, message: msg });
}

async function refreshWhatsappGroups(req, res) {
  const whatsappService = require('../services/whatsapp.service');
  if (!whatsappService.isReady()) {
    return res.redirect('/admin/parametri?waerror=' + encodeURIComponent('Client WhatsApp non pronto (stato: ' + whatsappService.getStatus().status + '). Connettiti prima da /admin/whatsapp.'));
  }
  const groups = await whatsappService.refreshGroups();
  if (groups.length === 0) {
    return res.redirect('/admin/parametri?waerror=' + encodeURIComponent('Nessun gruppo trovato. Il numero WhatsApp connesso non partecipa ad alcun gruppo, oppure i gruppi non sono ancora stati caricati — riprova tra qualche secondo.'));
  }
  res.redirect('/admin/parametri?warefreshed=' + groups.length);
}

module.exports = { listUsers, toggleActive, resetPassword, showInvite, inviteUser, showEditProfile, saveEditProfile, showPannello, showAdminDashboard, showManualOld, showCronJobs, saveCronExpr, resetCronExpr, runCronJob, inlineEditUser, showNuovoContratto, saveNuovoContratto, listContrattiRiepilogo, showContrattiGhost, saveEditContratto, annullaContratto, listLog, rollbackLog, changeRole, createGiocatore, updateGiocatore, deleteGiocatore, deleteUser, assignFantaTeam, listSituazioneFinanziaria, assignFantaTeamToSituazione, adjustCrediti, saveUserFields, listParametri, saveParametro, saveSerieATeams, addSerieATeam, removeSerieATeam, initRuoliTM, listRosa, showRosa, saveRosa, syncQuotazioni, showSyncTransfermarkt, checkScrapingOggi, runScrapeTransfermarkt, importTransfermarkt, exportQuotazioniCsv, showPremi, savePremi, showPremiCombinati, showPremiClassifica, savePremiClassifica, showRealignRuoli, applyRealignRuoli, listSvincoliInattivi, approveSvincoliInattivi, startImpersonate, stopImpersonate, showCalendarioAzioni, saveCalendarioDate, saveNominationCalendario, listPrelazioni, decadiPrelazione, creaPropostaRiscatto, saveParametroRoseMod, saveParametroRosaModAuto, saveParametroSyncTmCadenza, resetSyncTmTimer, saveBotteghinoConfig, uploadBotteghinoCalendario, showRoseModTest, saveRoseModCategorie, getWhatsappPage, getWhatsappStatus, getWhatsappGroups, reinitWhatsapp, resetWhatsappSession, sendWhatsappTest, refreshWhatsappGroups, resendWhatsapp, showRegolamentoAdmin, uploadRegolamento };

// ── GET /admin/cron-jobs ──────────────────────────────────────────────────────
function showCronJobs(req, res) {
  const cronManager = require('../lib/cron-manager');
  const jobs = cronManager.getAll();
  // Aggiunge step2b come voce statica (disabilitato by design)
  const STEP2B = {
    id: 'step2b',
    label: 'Step 2B — Stipendi Pluriennali',
    desc: 'Addebito stipendi contratti pluriennali: 1° luglio 03:00 — disabilitato, solo esecuzione manuale.',
    defaultExpr: '0 3 1 7 *',
    expr: '0 3 1 7 *',
    isCustom: false,
    disabled: true,
  };
  res.render('admin/cron-jobs', {
    currentUser: req.user,
    jobs: [...jobs, STEP2B],
    message: req.query.msg   ? decodeURIComponent(req.query.msg)   : null,
    error:   req.query.error ? decodeURIComponent(req.query.error)  : null,
  });
}

// ── POST /admin/cron-jobs/:id/save ────────────────────────────────────────────
async function saveCronExpr(req, res) {
  const { id } = req.params;
  const expr = (req.body.expr || '').trim();
  try {
    const cronManager = require('../lib/cron-manager');
    await cronManager.setExpr(id, expr);
    await logAction({
      azione: 'UPDATE', entita: 'cron_job', entitaId: null,
      dettaglio: JSON.stringify({ jobId: id, expr }),
      adminId: req.user.id,
    });
    res.redirect('/admin/cron-jobs?msg=' + encodeURIComponent(`✅ Job "${id}" rieschedulato: ${expr}`))
  } catch (err) {
    res.redirect('/admin/cron-jobs?error=' + encodeURIComponent(err.message));
  }
}

// ── POST /admin/cron-jobs/:id/reset ──────────────────────────────────────────
async function resetCronExpr(req, res) {
  const { id } = req.params;
  try {
    const cronManager = require('../lib/cron-manager');
    await cronManager.resetExpr(id);
    await logAction({
      azione: 'UPDATE', entita: 'cron_job', entitaId: null,
      dettaglio: JSON.stringify({ jobId: id, action: 'reset_to_default' }),
      adminId: req.user.id,
    });
    res.redirect('/admin/cron-jobs?msg=' + encodeURIComponent(`✅ Job "${id}" ripristinato al default`))
  } catch (err) {
    res.redirect('/admin/cron-jobs?error=' + encodeURIComponent(err.message));
  }
}

// ── POST /admin/cron-jobs/:id/run ───────────────────────────────────────────
// "Avvia ora": forza l'esecuzione manuale di un job, indipendentemente dalla cadenza.
async function runCronJob(req, res) {
  const { id } = req.params;
  try {
    let result;
    if (id === 'step2b') {
      // Step 2B non è nel registro cron-manager (statico e disabilitato by design):
      // usa la runAuto dedicata che preserva idempotenza e guard capienza.
      const step2b = require('../jobs/step2b.job');
      result = await step2b.runAuto({ source: 'http-manual', adminId: req.user.id });
    } else {
      const cronManager = require('../lib/cron-manager');
      // `ignoraCadenza`: l'esecuzione manuale del sync quotazioni bypassa il guard
      // di cadenza (in finestra 1 gg / fuori finestra 4 gg). Altri job lo ignorano.
      result = await cronManager.runNow(id, { adminId: req.user.id, ignoraCadenza: true });
    }

    await logAction({
      azione: 'UPDATE', entita: 'cron_job', entitaId: null,
      dettaglio: JSON.stringify({ jobId: id, action: 'run_now', result: result && result.skipped ? { skipped: result.reason } : { ok: true } }),
      adminId: req.user.id,
    });

    let msg;
    if (result && result.skipped) {
      msg = `⏭️ Job "${id}" NON eseguito: ${result.reason}`;
    } else {
      msg = `✅ Job "${id}" eseguito manualmente`;
    }
    res.redirect('/admin/cron-jobs?msg=' + encodeURIComponent(msg));
  } catch (err) {
    res.redirect('/admin/cron-jobs?error=' + encodeURIComponent(`Esecuzione manuale di "${id}" fallita: ${err.message}`));
  }
}

// ── GET /admin/manual-old ─────────────────────────────────────────────────────
async function showManualOld(req, res) {
  const params = await parametriService.getAll();
  res.render('admin/manual-old', {
    currentUser: req.user,
    params,
    message: req.query.msg   ? decodeURIComponent(req.query.msg)   : null,
    error:   req.query.error ? decodeURIComponent(req.query.error)  : null,
  });
}

// ── POST /admin/users/:id/impersonate ─────────────────────────────────────
// Genera un JWT in cui `sub` = utente target e `impersonator` = admin reale.
// Durante l'impersonificazione tutti i logAction taggano automaticamente
// `impersonatedBy` con i dati dell'admin (via AsyncLocalStorage).
async function startImpersonate(req, res) {
  const jwt = require("jsonwebtoken");
  const { COOKIE_NAME } = require("../middleware/auth.middleware");
  const targetId = parseInt(req.params.id, 10);
  if (!Number.isFinite(targetId)) return res.redirect("/admin/users?error=" + encodeURIComponent("Id non valido."));
  if (targetId === req.user.id)   return res.redirect("/admin/users?error=" + encodeURIComponent("Non puoi impersonificare te stesso."));

  const target = await prisma.user.findUnique({ where: { id: targetId } });
  if (!target || !target.isActive) {
    return res.redirect("/admin/users?error=" + encodeURIComponent("Utente non trovato o non attivo."));
  }

  const token = jwt.sign(
    { sub: target.id, role: target.role, impersonator: req.user.id },
    process.env.JWT_SECRET,
    { expiresIn: "8h" },
  );
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 8 * 60 * 60 * 1000,
  });

  await logAction({
    azione: "IMPERSONATE_START", entita: "utente", entitaId: target.id,
    dettaglio: {
      impersonatore: { id: req.user.id, email: req.user.email, nickname: req.user.nickname },
      target:        { id: target.id, email: target.email, nickname: target.nickname },
    },
    adminId: req.user.id,
  });

  res.redirect("/");
}

// ── POST /admin/stop-impersonate ──────────────────────────────────────────
// Ripristina il JWT all'admin originale (req.impersonatorId).
// Non richiede requireAdmin: l'utente effettivo è l'impersonato, che potrebbe
// non essere admin. È sufficiente che la sessione abbia un impersonator.
async function stopImpersonate(req, res) {
  if (!req.impersonatorId) {
    return res.redirect("/?error=" + encodeURIComponent("Nessuna impersonificazione attiva."));
  }
  const jwt = require("jsonwebtoken");
  const { COOKIE_NAME } = require("../middleware/auth.middleware");
  const admin = await prisma.user.findUnique({ where: { id: req.impersonatorId } });
  if (!admin || !admin.isActive) {
    res.clearCookie(COOKIE_NAME);
    return res.redirect("/auth/login");
  }

  const token = jwt.sign(
    { sub: admin.id, role: admin.role },
    process.env.JWT_SECRET,
    { expiresIn: "8h" },
  );
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 8 * 60 * 60 * 1000,
  });

  await logAction({
    azione: "IMPERSONATE_STOP", entita: "utente", entitaId: req.user.id,
    dettaglio: {
      impersonatore: { id: admin.id, email: admin.email, nickname: admin.nickname },
      target:        { id: req.user.id, email: req.user.email, nickname: req.user.nickname },
    },
    adminId: admin.id,
  });

  res.redirect("/admin/users");
}

// ── GET /admin/svincoli-inattivi ─────────────────────────────────────────────
// Riepilogo contratti validi su giocatori diventati inattivi (active=false)
// dopo lo scraping Transfermarkt: non sono più in nessuna rosa di Serie A.
// Pagina readonly con preview rimborsi: admin sceglie quali approvare.
async function listSvincoliInattivi(req, res) {
  // Helper: stagione corrente da params
  const params = await parametriService.getAll();
  const stagioneInizio = params.stagione_inizio || "01-07";
  const meseInizio = parseInt(stagioneInizio.split("-")[1], 10) || 7;
  const oggi = new Date();
  const meseOggi = oggi.getMonth() + 1;
  const annoStagione = meseOggi >= meseInizio ? oggi.getFullYear() : oggi.getFullYear() - 1;
  const stagione = `${annoStagione}-${annoStagione + 1}`;

  const contratti = await prisma.contratto.findMany({
    where: { valido: true, giocatore: { active: false } },
    include: {
      giocatore:  { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, updatedAt: true } },
      fantaTeam:  { select: { id: true, nome: true, user: { select: { nickname: true, email: true } } } },
    },
    orderBy: [{ fantaTeamId: "asc" }, { id: "asc" }],
  });

  // Categoria di rosa di ogni contratto: un giocatore in slot U21 è svincolabile
  // come gli altri (l'admin decide caso per caso) e lo svincolo libera lo slot
  // U21 senza creare un "buco" nei 25 InRosa.
  const teamIdsContratti = [...new Set(contratti.map((c) => c.fantaTeam.id))];
  const rosaRows = teamIdsContratti.length
    ? await prisma.rosaGiocatore.findMany({
        where: { fantaTeamId: { in: teamIdsContratti } },
        select: { fantaTeamId: true, giocatoreId: true, categoria: true },
      })
    : [];
  const catByKey = new Map(rosaRows.map((r) => [`${r.fantaTeamId}:${r.giocatoreId}`, r.categoria]));

  // Ultima quotazione disponibile: fallback se `giocatori.valore` è null
  // (regola: il rimborso è l'ultima quotazione TM, non zero).
  const senzaValore = contratti
    .filter((c) => c.tipo === "Acquisto" && (c.giocatore.valore == null || Number(c.giocatore.valore) === 0))
    .map((c) => c.giocatore.id);
  const ultimeQuot = new Map();
  if (senzaValore.length) {
    const quotazioni = await prisma.quotazione.findMany({
      where: { giocatoreId: { in: senzaValore } },
      orderBy: { createdAt: "desc" },
      select: { giocatoreId: true, valore: true },
    });
    for (const q of quotazioni) {
      if (!ultimeQuot.has(q.giocatoreId)) ultimeQuot.set(q.giocatoreId, Number(q.valore));
    }
  }

  // Annota rimborso preview e SF target
  const candidati = [];
  for (const c of contratti) {
    const valoreDisponibile = (c.giocatore.valore != null && Number(c.giocatore.valore) > 0)
      ? Number(c.giocatore.valore)
      : (ultimeQuot.get(c.giocatore.id) ?? null);
    const rimborso = (c.tipo === "Acquisto" && valoreDisponibile) ? valoreDisponibile : 0;
    const presNome = c.fantaTeam.user ? (c.fantaTeam.user.nickname || c.fantaTeam.user.email) : null;
    let sf = await prisma.situazioneFinanziaria.findFirst({
      where: { fantaTeamId: c.fantaTeam.id },
    });
    if (!sf && presNome) {
      sf = await prisma.situazioneFinanziaria.findFirst({
        where: { nomePresidente: presNome },
      });
    }
    candidati.push({
      contratto: c,
      categoria: catByKey.get(`${c.fantaTeam.id}:${c.giocatore.id}`) || null,
      rimborso,
      sfTarget: sf,
      sfMancante: !sf,
    });
  }

  res.render("admin/svincoli-inattivi", {
    currentUser: req.user,
    candidati, params, stagione,
    message: req.query.applied ? `Applicati ${req.query.applied} svincoli.` : null,
    error:   req.query.error ? decodeURIComponent(req.query.error) : null,
  });
}

// ── POST /admin/svincoli-inattivi/applica ────────────────────────────────────
// Body: contrattiIds[] = lista id contratti selezionati.
// Per ciascuno (transazione per contratto):
//  - Contratto.valido = false.
//  - Se Acquisto: SF (stagione corrente) crediti += giocatore.valore, patrimonio += giocatore.valore.
//  - Log SVINCOLO_INATTIVO con prima/dopo.
async function approveSvincoliInattivi(req, res) {
  const params = await parametriService.getAll();
  const stagioneInizio = params.stagione_inizio || "01-07";
  const meseInizio = parseInt(stagioneInizio.split("-")[1], 10) || 7;
  const oggi = new Date();
  const meseOggi = oggi.getMonth() + 1;
  const annoStagione = meseOggi >= meseInizio ? oggi.getFullYear() : oggi.getFullYear() - 1;
  const stagione = `${annoStagione}-${annoStagione + 1}`;

  const raw = req.body.contrattiIds;
  const ids = (Array.isArray(raw) ? raw : raw ? [raw] : [])
    .map((x) => parseInt(x, 10))
    .filter((x) => Number.isFinite(x));

  if (ids.length === 0) {
    return res.redirect("/admin/svincoli-inattivi?error=" + encodeURIComponent("Nessun contratto selezionato."));
  }

  let applicati = 0;
  const errori = [];

  // WhatsApp: deduplica per giocatore - un solo messaggio anche se il calciatore
  // ha piu contratti (proprieta + prestito). Viene preferito il messaggio del
  // contratto Acquisto (proprietario, con rimborso).
  const waByGiocatore = new Map();

  const { withMovimentoNotifiche } = require("../services/notifiche-movimento.service");

  await withMovimentoNotifiche(async () => {
  for (const cid of ids) {
    try {
      const c = await prisma.contratto.findUnique({
        where: { id: cid },
        include: { giocatore: true, fantaTeam: { include: { user: true } } },
      });
      if (!c)               { errori.push(`#${cid}: non trovato`); continue; }
      if (!c.valido)        { errori.push(`#${cid}: già scaduto`); continue; }
      if (c.giocatore.active) { errori.push(`#${cid}: giocatore tornato attivo`); continue; }

      // Categoria rosa PRIMA dello svincolo: il "buco" nei 25 si crea solo se il
      // giocatore era in uno slot InRosa. FuoriRosa e U21 sono svincolabili come
      // gli altri (scelta dell'admin): liberano il proprio slot, nessun buco.
      const rosaPre = await prisma.rosaGiocatore.findFirst({
        where: { fantaTeamId: c.fantaTeamId, giocatoreId: c.giocatoreId },
        select: { categoria: true },
      });
      const categoriaPre = rosaPre?.categoria || null;
      const eraInRosa = categoriaPre === "InRosa";

      const isAcquisto = c.tipo === "Acquisto";
      // Rimborso = ultima quotazione disponibile (fallback sulla tabella quotazioni
      // se `giocatori.valore` è null/0, così l'ultimo valore TM non va perso)
      let valoreRimborso = c.giocatore.valore != null ? Number(c.giocatore.valore) : 0;
      if (isAcquisto && !valoreRimborso) {
        const ultimaQuot = await prisma.quotazione.findFirst({
          where: { giocatoreId: c.giocatoreId },
          orderBy: { createdAt: "desc" },
          select: { valore: true },
        });
        valoreRimborso = ultimaQuot?.valore ? Number(ultimaQuot.valore) : 0;
      }
      const rimborso = isAcquisto ? valoreRimborso : 0;

      const presNome = c.fantaTeam.user ? (c.fantaTeam.user.nickname || c.fantaTeam.user.email) : null;
      let sf = await prisma.situazioneFinanziaria.findFirst({
        where: { fantaTeamId: c.fantaTeam.id },
      });
      if (!sf && presNome) {
        sf = await prisma.situazioneFinanziaria.findFirst({
          where: { nomePresidente: presNome },
        });
      }
      if (isAcquisto && rimborso > 0 && !sf) {
        errori.push(`#${cid}: SF mancante per ${c.fantaTeam.nome}`);
        continue;
      }

      await prisma.$transaction(async (tx) => {
        await tx.contratto.update({
          where: { id: cid },
          data:  { valido: false },
        });
        // Sincronizza rosa_giocatori: il giocatore esce dalla rosa del team
        // (stessa regola di annullaContratto e fine-stagione step 3 — evita ORPHAN_ROSA)
        await tx.rosaGiocatore.deleteMany({
          where: { fantaTeamId: c.fantaTeamId, giocatoreId: c.giocatoreId },
        });
        let creditiPrima = null, creditiDopo = null, patrimonioPrima = null, patrimonioDopo = null;
        if (isAcquisto && sf) {
          const stipendio = c.importoOperazione ? Number(c.importoOperazione) : 0;
          // Rimborso: quotazione aggiornata + stipendio → MovimentoFinanziario + notifica
          await modificaCreditiTeam(tx, {
            sfId:            sf.id,
            fantaTeamId:     c.fantaTeamId,
            deltaCrediti:    +(rimborso + stipendio), // quotazione aggiornata + stipendio
            deltaStipendi:   -stipendio,              // rimuovi dal monte stipendi
            deltaPatrimonio: +stipendio,              // netto: valoreRose -quota, crediti +quota+stip
            causale:         CAUSALI.SVINCOLO_RIMBORSO,
            contesto: {
              contrattoId:   cid,
              giocatoreNome: c.giocatore.nome,
              giocatoreId:   c.giocatoreId,
              quotazione:    rimborso,
              stipendio,
              motivo:        'inattivo - non presente in Serie A',
            },
            adminId:         req.user.id,
            checkCapienza:   false,
          });
          creditiPrima    = Number(sf.crediti);
          creditiDopo     = Math.round((creditiPrima    + rimborso + stipendio) * 100) / 100;
          patrimonioPrima = Number(sf.patrimonio);
          patrimonioDopo  = Math.round((patrimonioPrima + stipendio) * 100) / 100;
        }
        await logAction({
          azione: "DELETE", entita: "contratto", entitaId: cid,
          dettaglio: {
            tipo: "svincolo-giocatore-inattivo",
            stagione,
            contrattoTipo: c.tipo,
            categoriaRosa: categoriaPre,
            giocatoreId:   c.giocatoreId,
            giocatoreNome: c.giocatore.nome,
            fantaTeamId:   c.fantaTeamId,
            fantaTeamNome: c.fantaTeam.nome,
            rimborso,
            sfAggiornata: sf ? {
              sfId: sf.id,
              crediti:    { prima: creditiPrima,    dopo: creditiDopo },
              patrimonio: { prima: patrimonioPrima, dopo: patrimonioDopo },
            } : null,
            rollbackSQL: sf ? sfRollbackSQL(sf.id, { crediti: creditiPrima, patrimonio: patrimonioPrima }) : null,
          },
          adminId: req.user.id,
        });
        // Nota: lo stipendio annuale è rimborsato UNA sola volta (dentro SVINCOLO_RIMBORSO).
      });
      applicati++;

      // ── Notifiche al presidente del fantateam ─────────────────────────────
      const stipendioAnnuo = c.importoOperazione ? Number(c.importoOperazione) : 0;
      const presideneteUserId = c.fantaTeam.user?.id;
      if (presideneteUserId) {
        const nomeGiocatore = c.giocatore.nome;
        const creditiRecuperati = rimborso;
        const righeRimborso = [];
        if (creditiRecuperati > 0) righeRimborso.push(`<strong>${creditiRecuperati} M</strong> quotazione TM`);
        if (stipendioAnnuo > 0) righeRimborso.push(`<strong>${stipendioAnnuo} M</strong> stipendio annuale`);
        const testoRimborso = righeRimborso.length > 0
          ? `Recuperati: ${righeRimborso.join(' + ')}.`
          : 'Nessun rimborso (contratto non Acquisto).';
        const totaleRecuperato = Math.round((creditiRecuperati + stipendioAnnuo) * 100) / 100;

        // Email (rispetta preferenza notifEmail)
        sendNotifEmail(
          presideneteUserId,
          `⚽ Svincolo automatico: ${nomeGiocatore}`,
          `<p>Il giocatore <strong>${nomeGiocatore}</strong> (${c.giocatore.ruolo} - ${c.giocatore.squadra || '—'}) 
           è stato <strong>svincolato automaticamente</strong> perché non è più presente nella rosa 
           di nessuna squadra di Serie A.</p>
           <p>${testoRimborso}</p>
           ${totaleRecuperato > 0 ? `<p>I tuoi crediti disponibili sono stati aggiornati di conseguenza.</p>` : ''}
           <p style="color:#666;font-size:.9em;">Operazione eseguita dall'amministratore. 
           Per contestazioni contatta il commissioner.</p>`
        ).catch(e => console.error('[svincolo] email error:', e.message));

        // Banner (rispetta preferenza notifBanner)
        const msgBanner = totaleRecuperato > 0
          ? `🚪 Svincolato ${nomeGiocatore} — recuperati ${totaleRecuperato} M`
          : `🚪 Svincolato ${nomeGiocatore} (nessun rimborso)`;
        createNotificaBanner(presideneteUserId, msgBanner, '/fanta/movimenti')
          .catch(e => console.error('[svincolo] banner error:', e.message));

        // ── Sostituzione per buco rosa ──
        // Se lo svincolo porta il team sotto il minimo di rosa (25), crea la
        // SostituzioneSvincolato PENDING e notifica il presidente (banner/email
        // secondo le preferenze, tipo svincolo_sostituzione) con link a
        // "La mia Rosa", dove una Tile permette di promuovere un sostituto
        // dello stesso reparto da FuoriRosa o U21.
        try {
          const sostSvc = require('../services/sostituzione-svincolato.service');
          sostSvc.creaSostituzioneSvincolato({
            fantaTeamId: c.fantaTeamId,
            giocatore:   c.giocatore,
            contrattoId: cid,
            eraInRosa,
            userId:      presideneteUserId,
            teamNome:    c.fantaTeam.nome,
            presNome:    presNome,
            adminId:     req.user.id,
          });
        } catch (e) {
          console.error('[svincolo] sostituzione-buco-rosa error:', e.message);
        }
      }

      // ── WhatsApp al gruppo (stesso gruppo delle notifiche di gestione rosa) ──
      // Accumula il messaggio: verra inviato UNA volta per giocatore alla fine
      // (deduplica per giocatori con piu contratti: proprieta + prestito).
      try {
        const { buildSvincoloInattivoWaMessage } = require('../services/svincoli-wa.service');
        const waMsg = buildSvincoloInattivoWaMessage({
          giocatore: c.giocatore,
          fantaTeam: c.fantaTeam,
          rimborso,
          stipendio: stipendioAnnuo,
        });
        const gid = c.giocatoreId;
        const esistente = waByGiocatore.get(gid);
        // Preferisci il messaggio del contratto Acquisto (proprietario, con rimborso)
        if (!esistente || (!esistente.isAcquisto && isAcquisto)) {
          waByGiocatore.set(gid, { isAcquisto, message: waMsg });
        }
      } catch (e) {
        console.error('[svincolo] whatsapp build error:', e.message);
      }
    } catch (err) {
      errori.push(`#${cid}: ${err.message}`);
    }
  }
  }); // fine withMovimentoNotifiche

  // ── WhatsApp: invia un solo messaggio per giocatore (deduplica) ──
  try {
    const { sendSvincoloInattivoWa } = require('../services/svincoli-wa.service');
    for (const { message } of waByGiocatore.values()) {
      sendSvincoloInattivoWa(message);
    }
  } catch (e) {
    console.error('[svincolo] whatsapp flush error:', e.message);
  }

  let url = `/admin/svincoli-inattivi?applied=${applicati}`;
  if (errori.length > 0) url += `&error=${encodeURIComponent("Errori: " + errori.join("; "))}`;
  res.redirect(url);
}

// ── POST /admin/users/:id/save-fields ─────────────────────────────────────────────
async function saveUserFields(req, res) {
  const id = parseInt(req.params.id, 10);
  const email    = (req.body.email    || "").trim().toLowerCase();
  const nickname = cleanNickname(req.body.nickname);
  const fantaTeamId = req.body.fantaTeamId ? parseInt(req.body.fantaTeamId, 10) : null;

  if (!email) {
    return res.redirect("/admin/users?fieldError=" + encodeURIComponent("L'email è obbligatoria."));
  }

  // Verifica unicità email (escluso se stesso)
  const emailConflict = await prisma.user.findFirst({ where: { email, NOT: { id } } });
  if (emailConflict) {
    return res.redirect("/admin/users?fieldError=" + encodeURIComponent("Email già in uso da un altro utente."));
  }

  const user = await prisma.user.findUnique({ where: { id }, include: { fantaTeam: true } });
  if (!user) return res.redirect("/admin/users");

  const vecchioTeamId = user.fantaTeam?.id ?? null;

  // Gestione riassegnazione FantaTeam in transazione
  await prisma.$transaction(async (tx) => {
    if (fantaTeamId !== vecchioTeamId) {
      if (vecchioTeamId) {
        await tx.fantaTeam.update({ where: { id: vecchioTeamId }, data: { userId: null } });
      }
      if (fantaTeamId) {
        const targetTeam = await tx.fantaTeam.findUnique({ where: { id: fantaTeamId } });
        if (targetTeam && targetTeam.userId !== null && targetTeam.userId !== id) {
          throw new Error("FantaTeam gi\u00e0 assegnato a un altro utente.");
        }
        await tx.fantaTeam.update({ where: { id: fantaTeamId }, data: { userId: id } });
      }
    }
    await tx.user.update({
      where: { id },
      data: { email, nickname },
    });
  }).catch((err) => {
    return res.redirect("/admin/users?fieldError=" + encodeURIComponent(err.message));
  });

  await logAction({
    azione: "UPDATE",
    entita: "utente",
    entitaId: id,
    dettaglio: {
      prima: { email: user.email, nickname: user.nickname, fantaTeamId: vecchioTeamId },
      dopo:  { email, nickname, fantaTeamId },
    },
    adminId: req.user.id,
  });

  res.redirect("/admin/users?fieldSaved=1");
}

// ── GET /admin/situazione-finanziaria ────────────────────────────────────────
async function listSituazioneFinanziaria(req, res) {
  const situazioni = await prisma.situazioneFinanziaria.findMany({
    orderBy: [{ nomePresidente: "asc" }],
  });

  res.render("admin/situazione-finanziaria", {
    situazioni,
    currentUser: req.user,
    message: req.query.saved   === "1" ? "Crediti aggiornati."          : null,
    error:   req.query.error   ? decodeURIComponent(req.query.error) : null,
  });
}

// ── POST /admin/situazione-finanziaria/:id/assign ─────────────────────────────
async function assignFantaTeamToSituazione(req, res) {
  const id = parseInt(req.params.id, 10);
  const fantaTeamId = req.body.fantaTeamId ? parseInt(req.body.fantaTeamId, 10) : null;

  const situazione = await prisma.situazioneFinanziaria.findUnique({ where: { id } });
  if (!situazione) {
    return res.redirect("/admin/situazione-finanziaria?error=" + encodeURIComponent("Record non trovato."));
  }

  if (fantaTeamId) {
    const team = await prisma.fantaTeam.findUnique({ where: { id: fantaTeamId } });
    if (!team) {
      return res.redirect("/admin/situazione-finanziaria?error=" + encodeURIComponent("FantaTeam non trovato."));
    }
  }

  await prisma.situazioneFinanziaria.update({
    where: { id },
    data: { fantaTeamId: fantaTeamId },
  });

  await logAction({
    azione: "UPDATE",
    entita: "situazione_finanziaria",
    entitaId: id,
    dettaglio: {
      prima: { fantaTeamId: situazione.fantaTeamId },
      dopo:  { fantaTeamId },
    },
    adminId: req.user.id,
  });

  res.redirect("/admin/situazione-finanziaria?saved=1");
}

// ── POST /admin/giocatori (crea) ──────────────────────────────────────────────
async function createGiocatore(req, res) {
  const { nome, ruolo, ruoloEsteso, squadra, eta, valore, active } = req.body;

  if (!nome || !ruolo) {
    return res.redirect("/fanta/lista-giocatori?gError=missing");
  }
  const RUOLI = ["P", "D", "C", "A"];
  if (!RUOLI.includes(ruolo)) return res.redirect("/fanta/lista-giocatori?gError=invalid");

  const g = await prisma.giocatore.create({
    data: {
      nome: nome.trim(),
      ruolo,
      ruoloEsteso: ruoloEsteso?.trim() || null,
      squadra: squadra?.trim() || null,
      eta: eta ? parseInt(eta) : null,
      valore: valore ? parseFloat(valore) : null,
      active: active === "1",
    },
  });

  await logAction({ azione: "CREATE", entita: "giocatore", entitaId: g.id,
    dettaglio: {
      tipo_operazione: "INSERT",
      stato_precedente: null,
      stato_successivo: { id: g.id, nome: g.nome, ruolo: g.ruolo, ruoloEsteso: g.ruoloEsteso, squadra: g.squadra, eta: g.eta, valore: g.valore ? Number(g.valore) : null, active: g.active },
      dopo: { id: g.id, nome: g.nome, ruolo: g.ruolo, squadra: g.squadra },
    },
    adminId: req.user.id });

  res.redirect("/fanta/lista-giocatori?gSaved=1");
}

// ── POST /admin/giocatori/:id (modifica) ──────────────────────────────────────
async function updateGiocatore(req, res) {
  const id = parseInt(req.params.id, 10);
  const { nome, ruolo, ruoloEsteso, squadra, eta, valore, active, transfermarktId } = req.body;

  const pre = await prisma.giocatore.findUnique({ where: { id } });
  if (!pre) return res.redirect("/fanta/lista-giocatori?gError=notfound");

  const tmId = transfermarktId?.trim() || null;

  const updated = await prisma.giocatore.update({
    where: { id },
    data: {
      nome: nome.trim(),
      ruolo,
      ruoloEsteso: ruoloEsteso?.trim() || null,
      squadra: squadra?.trim() || null,
      eta: eta ? parseInt(eta) : null,
      valore: valore ? parseFloat(valore) : null,
      active: active === "1",
      transfermarktId: tmId,
    },
  });

  await logAction({ azione: "UPDATE", entita: "giocatore", entitaId: id,
    dettaglio: {
      tipo_operazione: "UPDATE",
      stato_precedente: { nome: pre.nome, ruolo: pre.ruolo, ruoloEsteso: pre.ruoloEsteso, squadra: pre.squadra, eta: pre.eta, valore: pre.valore ? Number(pre.valore) : null, active: pre.active },
      stato_successivo: { nome: updated.nome, ruolo: updated.ruolo, ruoloEsteso: updated.ruoloEsteso, squadra: updated.squadra, eta: updated.eta, valore: updated.valore ? Number(updated.valore) : null, active: updated.active },
      prima: { nome: pre.nome, ruolo: pre.ruolo, squadra: pre.squadra, valore: pre.valore ? Number(pre.valore) : null, active: pre.active },
      dopo:  { nome: updated.nome, ruolo: updated.ruolo, squadra: updated.squadra, valore: updated.valore ? Number(updated.valore) : null, active: updated.active },
    },
    adminId: req.user.id });

  res.redirect("/fanta/lista-giocatori?gSaved=1");
}

// ── POST /admin/giocatori/:id/delete ──────────────────────────────────────────
async function deleteGiocatore(req, res) {
  const id = parseInt(req.params.id, 10);
  const g = await prisma.giocatore.findUnique({ where: { id } });
  if (!g) return res.redirect("/fanta/lista-giocatori?gError=notfound");

  // Controlla se ha contratti attivi
  const contratti = await prisma.contratto.count({ where: { giocatoreId: id } });
  if (contratti > 0) {
    return res.redirect(`/fanta/lista-giocatori?gError=hasContratti&nome=${encodeURIComponent(g.nome)}`);
  }

  await prisma.giocatore.delete({ where: { id } });
  await logAction({ azione: "DELETE", entita: "giocatore", entitaId: id,
    dettaglio: {
      tipo_operazione: "DELETE",
      stato_precedente: { id: g.id, nome: g.nome, ruolo: g.ruolo, ruoloEsteso: g.ruoloEsteso, squadra: g.squadra, eta: g.eta, valore: g.valore ? Number(g.valore) : null, active: g.active },
      stato_successivo: null,
      prima: { id: g.id, nome: g.nome, ruolo: g.ruolo, ruoloEsteso: g.ruoloEsteso, squadra: g.squadra, eta: g.eta, valore: g.valore ? Number(g.valore) : null, active: g.active },
    },
    adminId: req.user.id });

  res.redirect("/fanta/lista-giocatori?gDeleted=1");
}

// ── GET /admin/contratti/riepilogo ────────────────────────────────────────────
async function listContrattiRiepilogo(req, res) {
  const contratti = await prisma.contratto.findMany({
    orderBy: { createdAt: "desc" },
    include: { giocatore: true, fantaTeam: true },
  });

  const annoCorrente = new Date().getFullYear();
  let scadenzaVicina = 0;
  let valoreTotal = 0;

  for (const c of contratti) {
    valoreTotal += parseFloat(c.valoreGiocatore || 0);
    if (c.dataFine) {
      const d = new Date(c.dataFine);
      const anno = isNaN(d.getTime())
        ? parseInt((c.dataFine.split("-")[1] || "0"))   // fallback MM-YYYY
        : d.getFullYear();
      if (anno <= annoCorrente) scadenzaVicina++;
    }
  }

  const teams = await prisma.fantaTeam.findMany({ orderBy: { nome: "asc" }, select: { id: true, nome: true } });

  res.render("admin/contratti-riepilogo", {
    contratti,
    teams,
    totaleContratti: contratti.length,
    scadenzaVicina,
    valoreTotal,
    currentUser: req.user,
    editSuccess: req.query.saved     === "1" ? "Contratto aggiornato con successo." :
                 req.query.deleted    === "1" ? "Contratto eliminato."              :
                 req.query.created    === "1" ? "Contratto creato con successo."    :
                 req.query.annullato         ? `Contratto #${req.query.annullato} annullato: saldi ripristinati, contratti precedenti rivalidati.` : null,
    editError:   req.query.error  ? decodeURIComponent(req.query.error)          : null,
    editWarning: req.query.warning ? decodeURIComponent(req.query.warning)       : null,
  });
}

// ── GET /admin/contratti/ghost ──────────────────────────────────────────────
// Riepilogo "contratti ghost": contratti NON validi (valido=false) con scadenza
// (dataFine) ancora NEL FUTURO, su giocatori INATTIVI (active=false), e il cui
// giocatore NON è legato ad un altro presidente (nessun altro contratto con un
// FantaTeam diverso).
async function showContrattiGhost(req, res) {
  const oggi = new Date();

  const candidati = await prisma.contratto.findMany({
    where: {
      valido: false,
      dataFine: { gt: oggi },
      giocatore: { active: false },
    },
    include: {
      giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, eta: true } },
      fantaTeam: { select: { id: true, nome: true, user: { select: { nickname: true, email: true } } } },
    },
    orderBy: [{ dataFine: "asc" }, { giocatore: { nome: "asc" } }],
  });

  // "non esiste un altro contratto che leghi lo stesso giocatore ad un altro presidente":
  // raccogli tutte le coppie (giocatoreId, fantaTeamId) e scarta i candidati il cui
  // giocatore appare con un FantaTeam diverso da quello del contratto ghost.
  const tutte = await prisma.contratto.findMany({ select: { giocatoreId: true, fantaTeamId: true } });
  const teamsPerGiocatore = new Map();
  for (const c of tutte) {
    if (!teamsPerGiocatore.has(c.giocatoreId)) teamsPerGiocatore.set(c.giocatoreId, new Set());
    teamsPerGiocatore.get(c.giocatoreId).add(c.fantaTeamId);
  }

  const contratti = candidati.filter((c) => {
    const teams = teamsPerGiocatore.get(c.giocatore.id) || new Set();
    return ![...teams].some((tid) => tid !== c.fantaTeamId);
  });

  // Statistiche di riepilogo + raggruppamento per FantaTeam (una sezione per presidente)
  const perRuolo = {};
  const sezioni = [];
  const sezioniMap = new Map();
  for (const c of contratti) {
    perRuolo[c.giocatore.ruolo] = (perRuolo[c.giocatore.ruolo] || 0) + 1;
    let sez = sezioniMap.get(c.fantaTeam.id);
    if (!sez) {
      sez = { fantaTeam: c.fantaTeam, contratti: [], count: 0, totaleValore: 0 };
      sezioniMap.set(c.fantaTeam.id, sez);
      sezioni.push(sez);
    }
    sez.contratti.push(c);
    sez.count++;
    sez.totaleValore += parseFloat(c.giocatore.valore || 0);
  }
  sezioni.sort((a, b) => b.count - a.count || a.fantaTeam.nome.localeCompare(b.fantaTeam.nome));
  const riepilogoTeam = sezioni.map((s) => ({ nome: s.fantaTeam.nome, count: s.count }));
  const totaleValore = contratti.reduce((s, c) => s + parseFloat(c.giocatore.valore || 0), 0);

  res.render("admin/contratti-ghost", {
    currentUser: req.user,
    sezioni,
    totale: contratti.length,
    totaleValore,
    riepilogoTeam,
    perRuolo,
  });
}

// ── GET /admin/pannello ───────────────────────────────────────────────────────
async function showPannello(req, res) {
  const users = await prisma.user.findMany({ orderBy: { createdAt: "asc" }, include: { fantaTeam: true } });
  const catalogo = await parametriService.getSerieACatalogo() || SERIE_A_TEAMS;
  const activeTeamNames = await parametriService.getSerieATeamNames();
  const serieATeams = activeTeamNames || catalogo.map(t => t.nome);
  let step2bStatus = null;
  try {
    step2bStatus = await require("../jobs/step2b.job").getStatus();
  } catch (e) {
    console.error("[pannello] step2b status errore:", e && e.message ? e.message : e);
  }
  res.render("admin/pannello", {
    users,
    currentUser: req.user,
    serieATeams,
    step2bStatus,
    message: req.query.saved ? "Profilo aggiornato." : null,
    error: null,
  });
}

// ── POST /admin/users/:id/inline-profile ─────────────────────────────────────
async function inlineEditUser(req, res) {
  const id = parseInt(req.params.id, 10);
  const nick = cleanNickname(req.body.nickname);
  const team = (req.body.teamName  || "").trim().slice(0, 60);
  try {
    const userPre = await prisma.user.findUnique({ where: { id }, select: { nickname: true } });
    const updated = await prisma.user.update({
      where: { id },
      data: { nickname: nick },
      include: { fantaTeam: true },
    });

    // Aggiorna il nome del fantaTeam se esiste
    if (updated.fantaTeam && team) {
      await prisma.fantaTeam.update({
        where: { id: updated.fantaTeam.id },
        data: { nome: team },
      });
    }

    await logAction({ azione: "UPDATE", entita: "utente", entitaId: id,
      dettaglio: {
        prima: { nickname: userPre?.nickname ?? null },
        dopo:  { nickname: nick },
      },
      adminId: req.user.id });
  } catch (err) {
    console.error("inlineEditUser error:", err.message);
  }
  res.redirect("/admin/pannello?saved=1");
}

// ── POST /admin/tools/seed-giocatori (JSON) ───────────────────────────────────


// Giocatori attivi appartenenti all'ultimo scraping
// (active=true AND con almeno una Quotazione nel giorno solare dell'ultima Quotazione globale)
async function findGiocatoriUltimoScraping() {
  const latestQuote = await prisma.quotazione.findFirst({
    orderBy: { createdAt: "desc" },
    select:  { createdAt: true },
  });
  const minDate = latestQuote
    ? new Date(new Date(latestQuote.createdAt).setHours(0, 0, 0, 0))
    : null;

  return prisma.giocatore.findMany({
    where: {
      active: true,
      ...(minDate && { quotazioni: { some: { createdAt: { gte: minDate } } } }),
    },
    orderBy: { nome: "asc" },
    select:  { id: true, nome: true, ruolo: true, squadra: true, valore: true },
  });
}

// ── GET /admin/contratti/nuovo ────────────────────────────────────────────────
async function showNuovoContratto(req, res) {
  const [giocatori, presidenti, contrattiAttivi, ultimeQuotazioniTM] = await Promise.all([
    findGiocatoriUltimoScraping(),
    prisma.user.findMany({
      where:   { isActive: true },
      orderBy: { email: "asc" },
      select:  { id: true, email: true, nickname: true, fantaTeam: { select: { nome: true } } },
    }),
    prisma.contratto.findMany({
      where:   { valido: true, tipo: "Acquisto" },
      orderBy: { createdAt: "desc" },
      select: {
        giocatoreId:     true,
        valoreGiocatore: true,
        fantaTeam: {
          select: {
            nome: true,
            user: { select: { nickname: true, email: true } },
          },
        },
      },
    }),
    prisma.quotazione.findMany({
      where:    { fonte: "transfermarkt" },
      orderBy:  { createdAt: "desc" },
      distinct: ["giocatoreId"],
      select:   { giocatoreId: true, valore: true },
    }),
  ]);

  // Per ogni giocatore: titolare + valore del suo contratto valido più recente
  const titolareMap = {};
  const valoreContrattoMap = {};
  contrattiAttivi.forEach(c => {
    if (c.giocatoreId in titolareMap) return; // ordinato desc: salta i meno recenti
    const presidente = c.fantaTeam?.user;
    titolareMap[c.giocatoreId] = presidente?.nickname || presidente?.email || c.fantaTeam?.nome || "N.A.";
    valoreContrattoMap[c.giocatoreId] = c.valoreGiocatore !== null ? Number(c.valoreGiocatore) : null;
  });

  // Ultima quotazione Transfermarkt per giocatore
  const valoreTMMap = {};
  ultimeQuotazioniTM.forEach(q => {
    if (q.valore !== null && q.valore !== undefined) {
      valoreTMMap[q.giocatoreId] = Number(q.valore);
    }
  });

  const giocatoriAnnotati = giocatori.map(g => ({
    ...g,
    hasContratto:      g.id in titolareMap,
    titolareContratto: titolareMap[g.id] || null,
    valoreContratto:   valoreContrattoMap[g.id] ?? null,
    valoreTM:          valoreTMMap[g.id] ?? (g.valore !== null && g.valore !== undefined ? Number(g.valore) : null),
  }));

  res.render("admin/nuovo-contratto", {
    giocatori: giocatoriAnnotati,
    presidenti,
    currentUser: req.user,
    error: null,
    warning: null,
    parametri: await parametriService.getAll(),
  });
}

// ── POST /admin/contratti/nuovo ───────────────────────────────────────────────
async function saveNuovoContratto(req, res) {
  const {
    tipo, clausola, dataStipula, durataContratto,
    dataFine, giocatoreId, fantaPresidenteId,
    importoOperazione, prezzoAcquisto, provenienza, destinazione,
    sessione,
  } = req.body;

  // Validazione base
  const errors = [];
  if (!tipo)               errors.push("Tipo obbligatorio.");
  if (!dataStipula)        errors.push("Data stipula obbligatoria.");
  if (!durataContratto)    errors.push("Durata obbligatoria.");
  if (!giocatoreId)        errors.push("Giocatore obbligatorio.");
  if (!fantaPresidenteId)  errors.push("Fantapresidente obbligatorio.");

  // Coerenza sessione ↔ mese di stipula: Invernale=01-YYYY, Estiva=07-YYYY.
  // Non si applica al Prestito (campo Sessione non esposto in UI).
  if (tipo !== "Prestito" && dataStipula && /^\d{2}-\d{4}$/.test(dataStipula)) {
    const meseStipula = dataStipula.slice(0, 2);
    const meseAtteso  = sessione === "Invernale" ? "01" : "07";
    if (meseStipula !== meseAtteso) {
      errors.push(`Sessione ${sessione || "Estiva"}: data stipula deve essere ${meseAtteso}-YYYY (ricevuto ${dataStipula}).`);
    }
  }

  const durata = parseInt(durataContratto, 10);
  const params = await parametriService.getAll();
  const durataMin = params.contratto_durata_min || 1;
  const durataMax = params.contratto_durata_max || 3;
  if (durata < durataMin || durata > durataMax) errors.push(`Durata deve essere tra ${durataMin} e ${durataMax}.`);

  // Validazione corrispettivo prestito
  if (tipo === "Prestito") {
    const imp = parseFloat(importoOperazione);
    if (!importoOperazione || isNaN(imp)) {
      errors.push("Il corrispettivo del prestito è obbligatorio.");
    } else {
      const prestiCorrMin = parseFloat(params.prestiti_corrispettivo_min || "0.10");
      const prestiCorrMax = parseFloat(params.prestiti_spesa_max_totale  || "5.00");
      if (imp < prestiCorrMin || imp > prestiCorrMax) {
        errors.push(`Il corrispettivo del prestito deve essere tra ${prestiCorrMin.toFixed(2)} e ${prestiCorrMax.toFixed(2)} M.`);
      }
    }
    if (durata !== 1) {
      errors.push("Il prestito non può durare più di una stagione (durata = 1).");
    }
    // Sul prestito sono ammesse solo Diritto/Obbligo di riscatto.
    const clausoleAmmessePrestito = ["", "DirittoRiscatto", "ObbligoRiscatto"];
    if (clausola && !clausoleAmmessePrestito.includes(clausola)) {
      errors.push("Sul prestito sono ammesse solo le clausole Diritto di riscatto e Obbligo di riscatto.");
    }
  }

  // Validazione prezzo acquisto
  if (tipo === "Acquisto") {
    const prezzo = parseFloat(prezzoAcquisto);
    if (!prezzoAcquisto || isNaN(prezzo) || prezzo <= 0) {
      errors.push("Il prezzo di acquisto è obbligatorio e deve essere positivo.");
    }
  }

  // Validazione finestre di mercato per Acquisto
  if (tipo === "Acquisto" && dataStipula && /^\d{2}-\d{4}$/.test(dataStipula.trim())) {
    const meseStip = parseInt(dataStipula.trim().split("-")[0], 10);

    // Helper: parse GG-MM → mese
    const parseMese = (ggmm) => parseInt((ggmm || "").split("-")[1], 10);

    if (provenienza === "Pubblico") {
      // Pubblico: estiva (lug–set) OR invernale (gen–feb)
      const estIz = parseMese(params.mercato_estivo_inizio || "01-07");
      const estFin = parseMese(params.mercato_estivo_fine || "15-09");
      const invIz = parseMese(params.mercato_invernale_inizio || "01-01");
      const invFin = parseMese(params.mercato_invernale_fine || "15-02");
      const inEstiva = meseStip >= estIz && meseStip <= estFin;
      const inInvernale = meseStip >= invIz && meseStip <= invFin;
      if (!inEstiva && !inInvernale) {
        errors.push(`Mercato pubblico: acquisti consentiti solo nei mesi ${estIz}–${estFin} (estiva) o ${invIz}–${invFin} (invernale).`);
      }
    } else if (provenienza === "Privato") {
      // Privato: da luglio a febbraio (attraversa il capodanno)
      const privIz = parseMese(params.mercato_privato_inizio || "01-07");
      const privFin = parseMese(params.mercato_privato_fine || "15-02");
      // Finestra che attraversa l'anno: valido se mese >= inizio OR mese <= fine
      const inFinestra = privIz > privFin
        ? (meseStip >= privIz || meseStip <= privFin)
        : (meseStip >= privIz && meseStip <= privFin);
      if (!inFinestra) {
        errors.push(`Acquisti tra presidenti: consentiti solo nei mesi ${privIz}–${privFin}.`);
      }
    }
  }

  if (errors.length > 0) {
    const [giocatori, presidenti] = await Promise.all([
      findGiocatoriUltimoScraping(),
      prisma.user.findMany({ where: { isActive: true }, orderBy: { email: "asc" }, select: { id: true, email: true, nickname: true, fantaTeam: { select: { nome: true } } } }),
    ]);
    return res.render("admin/nuovo-contratto", {
      giocatori, presidenti, currentUser: req.user, error: errors.join(" "), warning: null, parametri: params,
    });
  }

  // Valore "alla stipula": sempre l'ultima valutazione Transfermarkt.
  // Priorità: ultima Quotazione fonte='transfermarkt'; fallback su Giocatore.valore.
  const gid = parseInt(giocatoreId, 10);
  const [giocatore, ultimaQuotTM] = await Promise.all([
    prisma.giocatore.findUnique({
      where:  { id: gid },
      select: { valore: true },
    }),
    prisma.quotazione.findFirst({
      where:   { giocatoreId: gid, fonte: "transfermarkt" },
      orderBy: { createdAt: "desc" },
      select:  { valore: true },
    }),
  ]);
  const valoreEffettivo = ultimaQuotTM?.valore ?? giocatore?.valore ?? null;

  // Calcola stipendio server-side per Acquisto (non fidarsi del client).
  // Percentuale guidata dalla sessione scelta dall'utente: Estiva=10%, Invernale=5%.
  let importo = importoOperazione ? parseFloat(importoOperazione) : null;
  let prezzoWarning = null; // warning non bloccante sul prezzo acquisto
  if (tipo === "Acquisto" && valoreEffettivo) {
    const isInvernale = sessione === "Invernale";
    const pct = isInvernale
      ? parseFloat(params.stipendio_percentuale_invernale || "0.05")
      : parseFloat(params.stipendio_percentuale || "0.10");
    importo = Math.round(parseFloat(valoreEffettivo) * pct * 100) / 100;

    // Validazione prezzoAcquisto: formato (max 1 decimale) = errore bloccante.
    // Valore fuori range rispetto alla quotazione TM = solo warning.
    const prezzoRaw = prezzoAcquisto !== undefined && prezzoAcquisto !== null ? String(prezzoAcquisto).trim() : "";
    if (prezzoRaw === "") {
      errors.push("Prezzo acquisto obbligatorio.");
    } else if (!/^\d+(\.\d)?$/.test(prezzoRaw)) {
      errors.push(`Prezzo acquisto: ammessa al massimo 1 cifra decimale (ricevuto ${prezzoRaw}).`);
    } else {
      const prezzo = parseFloat(prezzoRaw);
      const baseV  = parseFloat(valoreEffettivo);
      if (baseV > 0 && prezzo < baseV) {
        prezzoWarning = `âš ï¸ Prezzo acquisto ${prezzo.toFixed(1)} M inferiore alla quotazione TM (${baseV.toFixed(2)} M).`;
      }
    }
  }

  // Validazione post-calcolo (prezzoAcquisto/stipendio): rirenderizza form se errori
  if (errors.length > 0) {
    const [giocatoriR, presidentiR] = await Promise.all([
      findGiocatoriUltimoScraping(),
      prisma.user.findMany({ where: { isActive: true }, orderBy: { email: "asc" }, select: { id: true, email: true, nickname: true, fantaTeam: { select: { nome: true } } } }),
    ]);
    return res.render("admin/nuovo-contratto", {
      giocatori: giocatoriR, presidenti: presidentiR, currentUser: req.user, error: errors.join(" "), warning: null, parametri: params,
    });
  }

  // Ricalcola data fine server-side (non fidarsi solo del client)
  // Stagione parametrizzata: inizio GG-MM, fine GG-MM
  const stagioneInizio = params.stagione_inizio || "01-07"; // GG-MM
  const meseInizioStagione = parseInt(stagioneInizio.split("-")[1], 10) || 7;

  function calcDataFineServer(stipula, durata, prov, tipoContratto) {
    if (!stipula || !/^\d{2}-\d{4}$/.test(stipula)) return null;
    const [mm, yyyy] = stipula.split("-").map(Number);
    if (!mm || !yyyy) return null;

    // Prestito: scade a fine stagione corrente
    if (tipoContratto === "Prestito") {
      return mm >= meseInizioStagione
        ? String(meseInizioStagione).padStart(2, "0") + "-" + (yyyy + 1)
        : String(meseInizioStagione).padStart(2, "0") + "-" + yyyy;
    }

    const fineAnno = mm >= meseInizioStagione ? yyyy + durata : yyyy + durata - 1;
    return "06-" + fineAnno;
  }
  const dataFineCalcolata = calcDataFineServer(dataStipula.trim(), durata, provenienza || null, tipo);

  // Trova il fantaTeam associato al presidente selezionato (acquirente B)
  const fantaTeam = await prisma.fantaTeam.findFirst({
    where:   { userId: parseInt(fantaPresidenteId, 10) },
    include: { user: true },
  });
  if (!fantaTeam) {
    const [giocatoriList, presidentiList] = await Promise.all([
      findGiocatoriUltimoScraping(),
      prisma.user.findMany({ where: { isActive: true }, orderBy: { email: "asc" }, select: { id: true, email: true, nickname: true, fantaTeam: { select: { nome: true } } } }),
    ]);
    return res.render("admin/nuovo-contratto", {
      giocatori: giocatoriList, presidenti: presidentiList, currentUser: req.user,
      error: "Il presidente selezionato non ha un FantaTeam associato.", warning: null, parametri: params,
    });
  }

  // destinazione = nickname (o email) dell'acquirente, derivato server-side.
  // Il form lato admin non espone il campo per Acquisto/Prestito → riempito qui
  // così la colonna non resta NULL e resta consistente con i contratti storici.
  const destinazioneAuto = fantaTeam.user
    ? (fantaTeam.user.nickname || fantaTeam.user.email)
    : null;
  if (!destinazioneAuto) {
    const [giocatoriList2, presidentiList2] = await Promise.all([
      findGiocatoriUltimoScraping(),
      prisma.user.findMany({ where: { isActive: true }, orderBy: { email: "asc" }, select: { id: true, email: true, nickname: true, fantaTeam: { select: { nome: true } } } }),
    ]);
    return res.render("admin/nuovo-contratto", {
      giocatori: giocatoriList2, presidenti: presidentiList2, currentUser: req.user,
      error: "Impossibile determinare la destinazione: il FantaTeam selezionato non ha un user collegato.",
      warning: null, parametri: params,
    });
  }

  const prezzoNum     = tipo === "Acquisto" ? parseFloat(prezzoAcquisto) : null;
  const stipendioBNum = tipo === "Acquisto" && Number.isFinite(importo) ? importo : null;
  const isPrivato     = tipo === "Acquisto" && provenienza && provenienza !== "Pubblico";
  const importoPrestitoNum = tipo === "Prestito" && Number.isFinite(parseFloat(importoOperazione))
    ? parseFloat(importoOperazione)
    : null;

  // Identifica il contratto del venditore A (ultimo Acquisto valido).
  //  - Acquisto privato: serve per addebito/accredito + invalidazione.
  //  - Prestito: serve per identificare il presidente di provenienza (accredito);
  //    NON viene invalidato.
  let contrattoVenditore = null;
  if (isPrivato || tipo === "Prestito") {
    contrattoVenditore = await prisma.contratto.findFirst({
      where: {
        giocatoreId: parseInt(giocatoreId, 10),
        tipo:        "Acquisto",
        valido:      true,
      },
      orderBy: { createdAt: "desc" },
      include: { fantaTeam: { include: { user: true } } },
    });
  }

  // ── Preflight Prestito ────────────────────────────────────────────────────
  // (a) deve esistere un contratto Acquisto valido (prestito solo su giocatori con contratto)
  // (b) il presidente acquirente non può prendere in prestito un proprio giocatore
  // (c) il giocatore non deve essere già oggetto di un altro Prestito valido
  // (d) spesa totale prestiti in essere del buyer + corrispettivo nuovo ≤ prestiti_spesa_max_totale
  if (tipo === "Prestito") {
    if (!contrattoVenditore) {
      errors.push("Il prestito può essere stipulato solo su giocatori con un contratto di Acquisto attivo.");
    } else if (contrattoVenditore.fantaTeamId === fantaTeam.id) {
      errors.push("Non puoi prendere in prestito un giocatore di cui sei già proprietario.");
    }
    const prestitoEsistente = await prisma.contratto.findFirst({
      where:   { giocatoreId: parseInt(giocatoreId, 10), tipo: "Prestito", valido: true },
      include: { fantaTeam: { select: { nome: true } } },
    });
    if (prestitoEsistente) {
      const nomeTeam = prestitoEsistente.fantaTeam?.nome || "(team sconosciuto)";
      errors.push(
        `Il giocatore è già in prestito presso ${nomeTeam} (contratto #${prestitoEsistente.id}). ` +
        `Non è possibile stipulare un secondo prestito finché il precedente è valido.`
      );
    }
    if (importoPrestitoNum === null || importoPrestitoNum <= 0) {
      errors.push("Corrispettivo del prestito mancante o non valido.");
    } else {
      const prestitiBuyerAttivi = await prisma.contratto.findMany({
        where:  { fantaTeamId: fantaTeam.id, tipo: "Prestito", valido: true },
        select: { importoOperazione: true },
      });
      const totaleGiaImpegnato = prestitiBuyerAttivi.reduce(
        (s, c) => s + (c.importoOperazione ? Number(c.importoOperazione) : 0), 0
      );
      const maxSpesaPrestiti = parseFloat(params.prestiti_spesa_max_totale || "5");
      const nuovoTotale = Math.round((totaleGiaImpegnato + importoPrestitoNum) * 100) / 100;
      if (nuovoTotale > maxSpesaPrestiti + 1e-9) {
        errors.push(
          `Spesa massima prestiti superata: già impegnati ${totaleGiaImpegnato.toFixed(2)} M ` +
          `su ${maxSpesaPrestiti.toFixed(2)} M massimi; questo prestito porterebbe il totale a ${nuovoTotale.toFixed(2)} M.`
        );
      }
    }
  }

  // ── Calcolo storno stipendio (rimborso a A) ────────────────────────────────
  // Matrice: A-Estiva→B-Estiva 100%, A-Estiva→B-Invernale 50%, A-Inv→B-Inv 100%, altri 0.
  function sessioneDaMese(mm) {
    if (mm === 1)  return "Invernale";
    if (mm === 7)  return "Estiva";
    return null;
  }
  let stornoStipendio = 0;
  let sessioneA       = null;
  if (contrattoVenditore) {
    const mmA = parseInt((contrattoVenditore.dataStipula || "").slice(0, 2), 10);
    sessioneA = sessioneDaMese(mmA);
    const stipendioA = contrattoVenditore.importoOperazione
      ? Number(contrattoVenditore.importoOperazione) : 0;
    const sessioneB = sessione;
    let pct = 0;
    if (sessioneA === "Estiva"    && sessioneB === "Estiva")     pct = 1.00;
    else if (sessioneA === "Estiva"    && sessioneB === "Invernale")  pct = 0.50;
    else if (sessioneA === "Invernale" && sessioneB === "Invernale")  pct = 1.00;
    stornoStipendio = Math.round(stipendioA * pct * 100) / 100;
  }

  // Determina la stagione corrente dalla data stipula
  const meseInizioStagione2 = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const [mmStip, yyyyStip]  = dataStipula.trim().split("-").map(Number);
  const annoStagioneInizio  = mmStip >= meseInizioStagione2 ? yyyyStip : yyyyStip - 1;
  const stagione            = `${annoStagioneInizio}-${annoStagioneInizio + 1}`;

  // ── Preflight SF: blocca la stipula se mancano le SF della stagione ────────
  // Senza queste righe il contratto verrebbe creato, ma i saldi non verrebbero
  // toccati e il log UPDATE situazione_finanziaria non verrebbe emesso →
  // impossibile fare rollback successivo (annullaContratto fallirebbe).
  let sfBuyerPreflight = null;
  let sfSellerPreflight = null;
  if (tipo === "Acquisto" || tipo === "Prestito") {
    const buyerUser = await prisma.user.findUnique({
      where: { id: parseInt(fantaPresidenteId, 10) },
    });
    if (!buyerUser) {
      errors.push("Presidente acquirente non trovato.");
    } else {
      sfBuyerPreflight = await prisma.situazioneFinanziaria.findFirst({
        where: { nomePresidente: buyerUser.nickname || buyerUser.email },
      });
      if (!sfBuyerPreflight) {
        errors.push(
          `Situazione finanziaria mancante per '${buyerUser.nickname || buyerUser.email}' stagione ${stagione}. ` +
          `Crea la SF della stagione prima di stipulare il contratto.`
        );
      } else if (tipo === "Acquisto" && Number.isFinite(prezzoNum) && prezzoNum > 0) {
        // ── Preflight crediti: offerta + stipendio non può superare i crediti disponibili
        const stipendioCheck = Number.isFinite(stipendioBNum) ? stipendioBNum : 0;
        const totaleDovuto   = Math.round((prezzoNum + stipendioCheck) * 100) / 100;
        const creditiDisp    = parseFloat(sfBuyerPreflight.crediti);
        if (totaleDovuto > creditiDisp + 1e-9) {
          errors.push(
            `Crediti insufficienti per ${buyerUser.nickname || buyerUser.email}: ` +
            `disponibili ${creditiDisp.toFixed(2)} M, richiesti ${totaleDovuto.toFixed(2)} M ` +
            `(offerta ${prezzoNum.toFixed(2)} + stipendio ${stipendioCheck.toFixed(2)} M).`
          );
        }
      }
    }
    const needsSellerSF = (isPrivato || tipo === "Prestito")
                          && contrattoVenditore && contrattoVenditore.fantaTeam?.user;
    if (needsSellerSF) {
      const sellerUser = contrattoVenditore.fantaTeam.user;
      sfSellerPreflight = await prisma.situazioneFinanziaria.findFirst({
        where: { nomePresidente: sellerUser.nickname || sellerUser.email },
      });
      if (!sfSellerPreflight) {
        errors.push(
          `Situazione finanziaria mancante per il ${tipo === "Prestito" ? "presidente di provenienza" : "venditore"} ` +
          `'${sellerUser.nickname || sellerUser.email}' stagione ${stagione}. ` +
          `Stipula impossibile finché la SF non viene creata.`
        );
      }
    }
  }

  if (errors.length > 0) {
    const [giocatoriR2, presidentiR2] = await Promise.all([
      findGiocatoriUltimoScraping(),
      prisma.user.findMany({ where: { isActive: true }, orderBy: { email: "asc" }, select: { id: true, email: true, nickname: true, fantaTeam: { select: { nome: true } } } }),
    ]);
    return res.render("admin/nuovo-contratto", {
      giocatori: giocatoriR2, presidenti: presidentiR2, currentUser: req.user, error: errors.join(" "), warning: null, parametri: params,
    });
  }

  // ── Transazione atomica: chiusura contratti precedenti + creazione nuovo +
  //    movimenti finanziari B (acquirente) e A (venditore privato).
  const nuovoContrattoPayload = await prisma.$transaction(async (tx) => {
    // 1. Chiudi contratti precedenti dello stesso giocatore
    //    Cattura prima gli id per consentire l'annullamento futuro.
    const whereInvalidate = tipo === "Prestito"
      ? { giocatoreId: parseInt(giocatoreId, 10), valido: true, tipo: "Prestito" }
      : { giocatoreId: parseInt(giocatoreId, 10), valido: true };
    const toInvalidate = await tx.contratto.findMany({
      where:  whereInvalidate,
      select: { id: true },
    });
    const contrattiInvalidatiIds = toInvalidate.map(c => c.id);
    if (contrattiInvalidatiIds.length > 0) {
      await tx.contratto.updateMany({
        where: { id: { in: contrattiInvalidatiIds } },
        data:  { valido: false },
      });
    }

    // 2. Crea il nuovo contratto
    const nuovo = await tx.contratto.create({
      data: {
        tipo,
        clausola:          clausola || null,
        dataStipula:       dataStipula.trim(),
        durataContratto:   durata,
        dataFine:          dataFineCalcolata,
        giocatoreId:       parseInt(giocatoreId, 10),
        fantaTeamId:       fantaTeam.id,
        valoreGiocatore:   valoreEffettivo,
        importoOperazione: Number.isFinite(importo) ? importo : null,
        prezzoAcquisto:    Number.isFinite(prezzoNum) ? prezzoNum : null,
        provenienza:       provenienza || null,
        destinazione:      destinazioneAuto,
      },
    });

    // 3. Movimenti finanziari (solo per Acquisto)
    let movimentoBuyer = null;
    let movimentoSeller = null;
    if (tipo === "Acquisto" && Number.isFinite(prezzoNum) && prezzoNum > 0) {
      // 3a. Acquirente B: addebito = prezzo + stipendio nuovo
      const buyerUser = await tx.user.findUnique({
        where: { id: parseInt(fantaPresidenteId, 10) },
      });
      if (!buyerUser) {
        throw new Error(`Presidente acquirente id=${fantaPresidenteId} non trovato in transazione.`);
      }
      {
        const sfBuyer = await tx.situazioneFinanziaria.findFirst({
          where: { nomePresidente: buyerUser.nickname || buyerUser.email },
        });
        if (!sfBuyer) {
          throw new Error(`SF acquirente '${buyerUser.nickname || buyerUser.email}' stagione ${stagione} non trovata in transazione.`);
        }
        {
          const addebito        = prezzoNum + (Number.isFinite(stipendioBNum) ? stipendioBNum : 0);
          const creditiPrima    = parseFloat(sfBuyer.crediti);
          const patrimonioPrima = parseFloat(sfBuyer.patrimonio);
          const stipendiPrima   = parseFloat(sfBuyer.stipendi);
          const nuoviCrediti    = Math.round((creditiPrima    - addebito) * 100) / 100;
          const nuovoPatrimonio = Math.round((patrimonioPrima - addebito) * 100) / 100;
          const nuoviStipendi   = Math.round((stipendiPrima   + (stipendioBNum || 0)) * 100) / 100;
          await tx.situazioneFinanziaria.update({
            where: { id: sfBuyer.id },
            data:  { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio, stipendi: nuoviStipendi },
          });
          movimentoBuyer = {
            sfId:               sfBuyer.id,
            presidente:         sfBuyer.nomePresidente,
            ruolo:              "acquirente",
            prezzo:             prezzoNum,
            stipendio:          stipendioBNum,
            addebitoTotale:     addebito,
            crediti:    { prima: creditiPrima,    dopo: nuoviCrediti },
            patrimonio: { prima: patrimonioPrima, dopo: nuovoPatrimonio },
            stipendi:   { prima: stipendiPrima,   dopo: nuoviStipendi },
          };
        }
      }

      // 3b. Venditore A (solo privato): accredito = prezzo + storno stipendio
      if (isPrivato && contrattoVenditore && contrattoVenditore.fantaTeam?.user) {
        const sellerUser = contrattoVenditore.fantaTeam.user;
        const sfSeller   = await tx.situazioneFinanziaria.findFirst({
          where: { nomePresidente: sellerUser.nickname || sellerUser.email },
        });
        if (!sfSeller) {
          throw new Error(`SF venditore '${sellerUser.nickname || sellerUser.email}' stagione ${stagione} non trovata in transazione.`);
        }
        {
          const accredito       = prezzoNum + stornoStipendio;
          const creditiPrima    = parseFloat(sfSeller.crediti);
          const patrimonioPrima = parseFloat(sfSeller.patrimonio);
          const stipendiPrima   = parseFloat(sfSeller.stipendi);
          const nuoviCrediti    = Math.round((creditiPrima    + accredito) * 100) / 100;
          const nuovoPatrimonio = Math.round((patrimonioPrima + accredito) * 100) / 100;
          // Storno riduce la voce "stipendi" del venditore (rimborso ricevuto)
          const nuoviStipendi   = Math.round((stipendiPrima   - stornoStipendio) * 100) / 100;
          await tx.situazioneFinanziaria.update({
            where: { id: sfSeller.id },
            data:  { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio, stipendi: nuoviStipendi },
          });
          movimentoSeller = {
            sfId:               sfSeller.id,
            presidente:         sfSeller.nomePresidente,
            ruolo:              "venditore",
            prezzo:             prezzoNum,
            stornoStipendio:    stornoStipendio,
            sessioneVenditore:  sessioneA,
            sessioneAcquirente: sessione || null,
            accreditoTotale:    accredito,
            crediti:    { prima: creditiPrima,    dopo: nuoviCrediti },
            patrimonio: { prima: patrimonioPrima, dopo: nuovoPatrimonio },
            stipendi:   { prima: stipendiPrima,   dopo: nuoviStipendi },
          };
        }
      }
    }

    // 4. Movimenti finanziari Prestito: corrispettivo (importoOperazione)
    //    sottratto al buyer e accreditato al presidente di provenienza.
    //    Stipendi NON toccati (lo stipendio del giocatore continua a essere
    //    pagato dal proprietario via il suo contratto Acquisto, che resta valido).
    if (tipo === "Prestito") {
      if (!Number.isFinite(importoPrestitoNum) || importoPrestitoNum <= 0) {
        throw new Error(`Corrispettivo prestito mancante o non valido (ricevuto: ${importoOperazione}).`);
      }

      // 4a. Acquirente B (prende il giocatore in prestito): addebito = corrispettivo
      const buyerUser = await tx.user.findUnique({
        where: { id: parseInt(fantaPresidenteId, 10) },
      });
      if (!buyerUser) {
        throw new Error(`Presidente acquirente id=${fantaPresidenteId} non trovato in transazione.`);
      }
      // Cerca prima per fantaTeamId (più robusto), poi fallback su nomePresidente
      let sfBuyer = await tx.situazioneFinanziaria.findFirst({
        where: { fantaTeamId: fantaTeam.id },
      });
      if (!sfBuyer) {
        sfBuyer = await tx.situazioneFinanziaria.findFirst({
          where: { nomePresidente: buyerUser.nickname || buyerUser.email },
        });
      }
      if (!sfBuyer) {
        throw new Error(`SF acquirente prestito non trovata per fantaTeamId=${fantaTeam.id} o nome='${buyerUser.nickname || buyerUser.email}' stagione=${stagione}.`);
      }
      console.log(`[Prestito] Buyer SF lookup: fantaTeamId=${fantaTeam.id} stagione=${stagione} → trovata SF id=${sfBuyer.id} crediti=${sfBuyer.crediti}`);
      {
        const creditiPrima    = parseFloat(sfBuyer.crediti);
        const patrimonioPrima = parseFloat(sfBuyer.patrimonio);
        const stipendiPrima   = parseFloat(sfBuyer.stipendi);
        const nuoviCrediti    = Math.round((creditiPrima    - importoPrestitoNum) * 100) / 100;
        const nuovoPatrimonio = Math.round((patrimonioPrima - importoPrestitoNum) * 100) / 100;
        await tx.situazioneFinanziaria.update({
          where: { id: sfBuyer.id },
          data:  { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio },
        });
        movimentoBuyer = {
          sfId:           sfBuyer.id,
          presidente:     sfBuyer.nomePresidente,
          ruolo:          "acquirente",
          tipoMovimento:  "prestito",
          corrispettivo:  importoPrestitoNum,
          addebitoTotale: importoPrestitoNum,
          crediti:    { prima: creditiPrima,    dopo: nuoviCrediti },
          patrimonio: { prima: patrimonioPrima, dopo: nuovoPatrimonio },
          stipendi:   { prima: stipendiPrima,   dopo: stipendiPrima },
        };
        console.log(`[Prestito] Buyer SF aggiornata id=${sfBuyer.id} crediti ${creditiPrima} → ${nuoviCrediti}`);
      }

      // 4b. Provenienza A (proprietario originale): accredito = corrispettivo
      if (!contrattoVenditore || !contrattoVenditore.fantaTeam || !contrattoVenditore.fantaTeam.user) {
        throw new Error("Prestito: impossibile identificare il presidente di provenienza (contratto Acquisto del proprietario originale non trovato o senza user collegato).");
      }
      const sellerUser = contrattoVenditore.fantaTeam.user;
      // Cerca prima per fantaTeamId, poi fallback su nomePresidente
      let sfSeller = await tx.situazioneFinanziaria.findFirst({
        where: { fantaTeamId: contrattoVenditore.fantaTeamId },
      });
      if (!sfSeller) {
        sfSeller = await tx.situazioneFinanziaria.findFirst({
          where: { nomePresidente: sellerUser.nickname || sellerUser.email },
        });
      }
      if (!sfSeller) {
        throw new Error(`SF provenienza prestito non trovata per fantaTeamId=${contrattoVenditore.fantaTeamId} o nome='${sellerUser.nickname || sellerUser.email}' stagione=${stagione}.`);
      }
      console.log(`[Prestito] Seller SF lookup: fantaTeamId=${contrattoVenditore.fantaTeamId} stagione=${stagione} → trovata SF id=${sfSeller.id} crediti=${sfSeller.crediti}`);
      {
        const creditiPrima    = parseFloat(sfSeller.crediti);
        const patrimonioPrima = parseFloat(sfSeller.patrimonio);
        const stipendiPrima   = parseFloat(sfSeller.stipendi);
        const nuoviCrediti    = Math.round((creditiPrima    + importoPrestitoNum) * 100) / 100;
        const nuovoPatrimonio = Math.round((patrimonioPrima + importoPrestitoNum) * 100) / 100;
        await tx.situazioneFinanziaria.update({
          where: { id: sfSeller.id },
          data:  { crediti: nuoviCrediti, patrimonio: nuovoPatrimonio },
        });
        movimentoSeller = {
          sfId:            sfSeller.id,
          presidente:      sfSeller.nomePresidente,
          ruolo:           "venditore",
          tipoMovimento:   "prestito",
          corrispettivo:   importoPrestitoNum,
          accreditoTotale: importoPrestitoNum,
          crediti:    { prima: creditiPrima,    dopo: nuoviCrediti },
          patrimonio: { prima: patrimonioPrima, dopo: nuovoPatrimonio },
          stipendi:   { prima: stipendiPrima,   dopo: stipendiPrima },
        };
        console.log(`[Prestito] Seller SF aggiornata id=${sfSeller.id} crediti ${creditiPrima} → ${nuoviCrediti}`);
      }
    }

    // Sincronizza rosa_giocatori con il nuovo contratto
    const gidInt = parseInt(giocatoreId, 10);
    if (isPrivato && contrattoVenditore) {
      await tx.rosaGiocatore.deleteMany({
        where: { fantaTeamId: contrattoVenditore.fantaTeamId, giocatoreId: gidInt },
      });
    }
    await tx.rosaGiocatore.upsert({
      where:  { fantaTeamId_giocatoreId: { fantaTeamId: fantaTeam.id, giocatoreId: gidInt } },
      create: { fantaTeamId: fantaTeam.id, giocatoreId: gidInt, categoria: 'InRosa', stagione },
      update: {},
    });

    return { nuovoContratto: nuovo, movimentoBuyer, movimentoSeller, contrattiInvalidatiIds };
  });

  const { nuovoContratto, movimentoBuyer, movimentoSeller, contrattiInvalidatiIds } = nuovoContrattoPayload;
  await logAction({ azione: "CREATE", entita: "contratto", entitaId: nuovoContratto.id,
    dettaglio: {
      prima: null,
      dopo: {
        tipo,
        giocatoreId:       parseInt(giocatoreId, 10),
        fantaTeamId:       fantaTeam.id,
        dataStipula:       dataStipula.trim(),
        durataContratto:   durata,
        dataFine:          nuovoContratto.dataFine,
        valoreGiocatore:   nuovoContratto.valoreGiocatore ? Number(nuovoContratto.valoreGiocatore) : null,
        importoOperazione: Number.isFinite(importo) ? importo : null,
        prezzoAcquisto:    Number.isFinite(prezzoNum) ? prezzoNum : null,
        provenienza:       provenienza || null,
        sessione:          sessione || null,
        sessioneVenditore: sessioneA,
        stornoStipendio:   stornoStipendio,
        contrattoVenditoreId: contrattoVenditore ? contrattoVenditore.id : null,
        contrattiInvalidatiIds: contrattiInvalidatiIds || [],
      },
    },
    adminId: req.user.id });

  // Log movimenti finanziari (uno per presidente coinvolto)
  if (movimentoBuyer) {
    await logAction({
      azione:    "UPDATE",
      entita:    "situazione_finanziaria",
      entitaId:  movimentoBuyer.sfId,
      dettaglio: {
        contrattoId: nuovoContratto.id,
        giocatoreId: parseInt(giocatoreId, 10),
        movimento:   movimentoBuyer,
        rollbackSQL: sfRollbackSQL(movimentoBuyer.sfId, {
          crediti:    movimentoBuyer.crediti?.prima,
          patrimonio: movimentoBuyer.patrimonio?.prima,
          stipendi:   movimentoBuyer.stipendi?.prima,
        }),
      },
      adminId: req.user.id,
    });
  }
  if (movimentoSeller) {
    await logAction({
      azione:    "UPDATE",
      entita:    "situazione_finanziaria",
      entitaId:  movimentoSeller.sfId,
      dettaglio: {
        contrattoId: nuovoContratto.id,
        giocatoreId: parseInt(giocatoreId, 10),
        movimento:   movimentoSeller,
        rollbackSQL: sfRollbackSQL(movimentoSeller.sfId, {
          crediti:    movimentoSeller.crediti?.prima,
          patrimonio: movimentoSeller.patrimonio?.prima,
          stipendi:   movimentoSeller.stipendi?.prima,
        }),
      },
      adminId: req.user.id,
    });
  }

  res.redirect("/admin/contratti/riepilogo?created=1" + (prezzoWarning ? "&warning=" + encodeURIComponent(prezzoWarning) : ""));
}

// ── POST /admin/contratti/:id/edit ────────────────────────────────────────────
async function saveEditContratto(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.redirect("/admin/contratti/riepilogo");

  const {
    tipo, clausola, importoClausola, scadenzaClausola: scadenzaClausolaRaw, dataStipula, durataContratto,
    dataFine, valoreGiocatore, importoOperazione, provenienza, destinazione,
  } = req.body;

  const errors = [];
  if (!tipo)          errors.push("Tipo obbligatorio.");
  if (!dataStipula)   errors.push("Data stipula obbligatoria.");
  if (!durataContratto) errors.push("Durata obbligatoria.");

  const durata = parseInt(durataContratto, 10);
  const params = await parametriService.getAll();
  const durataMin = params.contratto_durata_min || 1;
  const durataMax = params.contratto_durata_max || 3;
  if (durata < durataMin || durata > durataMax) errors.push(`Durata deve essere tra ${durataMin} e ${durataMax}.`);

  if (errors.length > 0) {
    return res.redirect(`/admin/contratti/riepilogo?edited=${id}&error=${encodeURIComponent(errors.join(" "))}`);
  }

  const valore            = valoreGiocatore  ? parseFloat(valoreGiocatore)  : null;
  const importo           = importoOperazione ? parseFloat(importoOperazione) : null;
  const impClausola       = importoClausola   ? parseFloat(importoClausola)   : null;
  const scadenzaClausolaDate = scadenzaClausolaRaw ? new Date(scadenzaClausolaRaw) : null;

  // Converte MM-YYYY in ISO timestamp (già ISO lo lascia invariato)
  function mmYyyyToIso(val, lastDay = false) {
    if (!val) return null;
    const d = new Date(val);
    if (!isNaN(d.getTime())) return d.toISOString(); // già ISO
    const parts = val.trim().split("-");
    if (parts.length !== 2) return null;
    const mm = parseInt(parts[0], 10);
    const yyyy = parseInt(parts[1], 10);
    if (isNaN(mm) || isNaN(yyyy)) return null;
    if (lastDay) {
      // ultimo giorno del mese, mezzogiorno UTC
      return new Date(Date.UTC(yyyy, mm, 0, 12, 0, 0)).toISOString();
    }
    // primo giorno del mese, mezzogiorno UTC
    return new Date(Date.UTC(yyyy, mm - 1, 1, 12, 0, 0)).toISOString();
  }

  const dataStipulaIso = mmYyyyToIso(dataStipula, false);
  const dataFineIso    = dataFine ? mmYyyyToIso(dataFine, true) : null;

  // Leggi stato prima della modifica
  const contrattoPre = await prisma.contratto.findUnique({
    where: { id },
    select: { tipo: true, clausola: true, importoClausola: true, scadenzaClausola: true, dataStipula: true, durataContratto: true,
              dataFine: true, valoreGiocatore: true, importoOperazione: true, provenienza: true, destinazione: true },
  });

  await prisma.contratto.update({
    where: { id },
    data: {
      tipo,
      clausola:          clausola || null,
      importoClausola:   Number.isFinite(impClausola) ? impClausola : null,
      scadenzaClausola:  scadenzaClausolaDate && !isNaN(scadenzaClausolaDate) ? scadenzaClausolaDate : null,
      dataStipula:       dataStipulaIso,
      durataContratto:   durata,
      dataFine:          dataFineIso,
      valoreGiocatore:   Number.isFinite(valore)  ? valore  : null,
      importoOperazione: Number.isFinite(importo) ? importo : null,
      provenienza:       provenienza || null,
      destinazione:      destinazione || null,
    },
  });
  await logAction({ azione: "UPDATE", entita: "contratto", entitaId: id,
    dettaglio: {
      tipo_operazione: "UPDATE",
      stato_precedente: contrattoPre ? {
        tipo:              contrattoPre.tipo,
        clausola:          contrattoPre.clausola ?? null,
        dataStipula:       contrattoPre.dataStipula,
        durataContratto:   contrattoPre.durataContratto,
        dataFine:          contrattoPre.dataFine ?? null,
        valoreGiocatore:   contrattoPre.valoreGiocatore ? Number(contrattoPre.valoreGiocatore) : null,
        importoOperazione: contrattoPre.importoOperazione ? Number(contrattoPre.importoOperazione) : null,
        provenienza:       contrattoPre.provenienza ?? null,
        destinazione:      contrattoPre.destinazione ?? null,
      } : null,
      stato_successivo: {
        tipo,
        clausola:          clausola || null,
        dataStipula:       dataStipulaIso,
        durataContratto:   durata,
        dataFine:          dataFineIso,
        valoreGiocatore:   Number.isFinite(valore)  ? valore  : null,
        importoOperazione: Number.isFinite(importo) ? importo : null,
        provenienza:       provenienza || null,
        destinazione:      destinazione || null,
      },
      prima: contrattoPre ? {
        tipo:              contrattoPre.tipo,
        clausola:          contrattoPre.clausola ?? null,
        dataStipula:       contrattoPre.dataStipula,
        durataContratto:   contrattoPre.durataContratto,
        dataFine:          contrattoPre.dataFine ?? null,
        valoreGiocatore:   contrattoPre.valoreGiocatore ? Number(contrattoPre.valoreGiocatore) : null,
        importoOperazione: contrattoPre.importoOperazione ? Number(contrattoPre.importoOperazione) : null,
        provenienza:       contrattoPre.provenienza ?? null,
        destinazione:      contrattoPre.destinazione ?? null,
      } : null,
      dopo: {
        tipo,
        clausola:          clausola || null,
        dataStipula:       dataStipulaIso,
        durataContratto:   durata,
        dataFine:          dataFineIso,
        valoreGiocatore:   Number.isFinite(valore)  ? valore  : null,
        importoOperazione: Number.isFinite(importo) ? importo : null,
        provenienza:       provenienza || null,
        destinazione:      destinazione || null,
      },
    },
    adminId: req.user.id });

  res.redirect(`/admin/contratti/riepilogo?edited=${id}&saved=1`);
}

// ── POST /admin/contratti/:id/annulla ────────────────────────────────────────
// Rollback completo della stipula:
//  - rivalida i contratti che la stipula aveva chiuso (valido=false → true)
//  - ripristina saldi crediti/patrimonio/stipendi di acquirente e venditore
//  - elimina il contratto annullato
// Tutto atomico in $transaction. Dati di rollback letti dai log_azioni emessi
// da saveNuovoContratto.
async function annullaContratto(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    return res.redirect("/admin/contratti/riepilogo?error=" + encodeURIComponent("Id non valido."));
  }

  // Flag opzionale (solo Prestito): se "0" → elimina contratto SENZA ripristinare i saldi.
  // Default "1" = rollback completo. Su Acquisto il flag viene ignorato.
  const restituisciCrediti = (req.body && req.body.restituisciCrediti) !== "0";

  try {
    const contratto = await prisma.contratto.findUnique({
      where:   { id },
      include: { giocatore: { select: { id: true, nome: true } } },
    });
    if (!contratto) {
      return res.redirect("/admin/contratti/riepilogo?error=" + encodeURIComponent("Contratto non trovato."));
    }

    // ── Caso speciale: contratto pre-creato di trasferimento differito ────────────────
    // valido=false => nessun movimento SF ancora registrato.
    // Elimina il contratto e rigetta la trattativa senza rollback SF.
    if (!contratto.valido) {
      const trattativaDiff = await prisma.trattativaMercato.findFirst({
        where: { contrattoNuovoId: id, stato: "COMPLETED_DEFERRED" },
      });
      if (trattativaDiff) {
        await prisma.$transaction(async (tx) => {
          await tx.contratto.delete({ where: { id } });
          await tx.trattativaMercato.update({
            where: { id: trattativaDiff.id },
            data:  { stato: "REJECTED", motivoRifiuto: "Annullato dall'admin (contratto differito)", contrattoNuovoId: null },
          });
        });
        await logAction({
          azione:    "DELETE",
          entita:    "contratto",
          entitaId:  id,
          dettaglio: {
            tipo:          "annullamento_differito",
            giocatoreId:   contratto.giocatoreId,
            giocatoreNome: contratto.giocatore?.nome,
            trattativaId:  trattativaDiff.id,
            nota:          "Contratto pre-creato per trasferimento differito — nessun rollback SF necessario.",
          },
          adminId: req.user.id,
        });
        return res.redirect("/admin/contratti/riepilogo?annullato=" + id);
      }
    }

    // 1. Log CREATE → estrae elenco contratti precedentemente invalidati
    const logCreate = await prisma.log.findFirst({
      where:   { entita: "contratto", entitaId: id, azione: "CREATE" },
      orderBy: { createdAt: "desc" },
    });
    let creationDettaglio = null;
    if (logCreate?.dettaglio) {
      try { creationDettaglio = JSON.parse(logCreate.dettaglio); } catch { /* ignore */ }
    }
    const contrattiInvalidatiIds = Array.isArray(creationDettaglio?.dopo?.contrattiInvalidatiIds)
      ? creationDettaglio.dopo.contrattiInvalidatiIds
      : null; // null = campo non presente nel log → log incompleto

    // 2. Log UPDATE situazione_finanziaria associati a questo contrattoId
    const logSF = await prisma.log.findMany({
      where:   { entita: "situazione_finanziaria", azione: "UPDATE" },
      orderBy: { createdAt: "desc" },
    });
    const sfMovements = [];
    for (const l of logSF) {
      if (!l.dettaglio) continue;
      try {
        const d = JSON.parse(l.dettaglio);
        if (d.contrattoId === id && d.movimento?.sfId) {
          sfMovements.push(d.movimento);
        }
      } catch { /* ignore */ }
    }

    // ── 3. PRE-FLIGHT: verifica presenza dati di rollback ──────────────────
    // Acquisto: rollback completo SEMPRE → richiede movimenti SF acquirente
    //   (+ venditore se provenienza ≠ "Pubblico") con snapshot 'prima' completo.
    // Prestito + restituisciCrediti=true: richiede entrambi i movimenti SF.
    // Prestito + restituisciCrediti=false: nessun preflight (solo delete + log).
    function snapshotValido(m, ruolo) {
      if (!m || m.ruolo !== ruolo) return false;
      for (const k of ["crediti", "patrimonio", "stipendi"]) {
        if (!m[k] || typeof m[k].prima !== "number") return false;
      }
      return true;
    }
    const missing = [];
    if (contratto.tipo === "Acquisto") {
      if (!logCreate)            missing.push("log CREATE assente");
      if (contrattiInvalidatiIds === null) {
        missing.push("log CREATE non contiene 'contrattiInvalidatiIds' (contratto stipulato prima dell'introduzione del rollback)");
      }

      const isPrivato = contratto.provenienza && contratto.provenienza !== "Pubblico";

      const movB = sfMovements.find(m => m.ruolo === "acquirente");
      const movA = sfMovements.find(m => m.ruolo === "venditore");

      if (!movB)                          missing.push("movimento SF acquirente assente");
      else if (!snapshotValido(movB, "acquirente")) missing.push("snapshot SF acquirente incompleto (crediti/patrimonio/stipendi 'prima' mancanti)");
      if (isPrivato) {
        if (!movA)                          missing.push("movimento SF venditore assente (provenienza='" + contratto.provenienza + "')");
        else if (!snapshotValido(movA, "venditore"))  missing.push("snapshot SF venditore incompleto");
      }
    } else if (contratto.tipo === "Prestito" && restituisciCrediti) {
      const movB = sfMovements.find(m => m.ruolo === "acquirente");
      const movA = sfMovements.find(m => m.ruolo === "venditore");
      if (!movB)                          missing.push("movimento SF acquirente prestito assente");
      else if (!snapshotValido(movB, "acquirente")) missing.push("snapshot SF acquirente prestito incompleto");
      if (!movA)                          missing.push("movimento SF presidente di provenienza assente");
      else if (!snapshotValido(movA, "venditore"))  missing.push("snapshot SF presidente di provenienza incompleto");
    }

    if (missing.length > 0) {
      const msg = "Annullamento non sicuro — dati di rollback incompleti: " + missing.join("; ") +
                  ". Modifica/elimina manualmente.";
      return res.redirect("/admin/contratti/riepilogo?error=" + encodeURIComponent(msg));
    }

    // contrattiInvalidatiIds ora è array (può essere vuoto)
    const idsToRevalidate = contrattiInvalidatiIds || [];

    // Su Prestito + restituisciCrediti=false saltiamo il ripristino saldi:
    // il contratto viene eliminato ma le finanze restano dove sono.
    const skipSFRestore = contratto.tipo === "Prestito" && !restituisciCrediti;

    // 4. Esecuzione atomica del rollback
    await prisma.$transaction(async (tx) => {
      if (!skipSFRestore) {
        // Ripristina saldi (prima → valore pre-stipula)
        for (const m of sfMovements) {
          await tx.situazioneFinanziaria.update({
            where: { id: m.sfId },
            data: {
              crediti:    m.crediti?.prima    ?? undefined,
              patrimonio: m.patrimonio?.prima ?? undefined,
              stipendi:   m.stipendi?.prima   ?? undefined,
            },
          });
        }
      }
      // Rivalida contratti chiusi dalla stipula
      if (idsToRevalidate.length > 0) {
        await tx.contratto.updateMany({
          where: { id: { in: idsToRevalidate } },
          data:  { valido: true },
        });
      }
      // Elimina il contratto annullato (audit resta in log_azioni)
      await tx.contratto.delete({ where: { id } });

      // Sincronizza rosa_giocatori col rollback
      await tx.rosaGiocatore.deleteMany({
        where: { fantaTeamId: contratto.fantaTeamId, giocatoreId: contratto.giocatoreId },
      });
      if (idsToRevalidate.length > 0) {
        const revalidated = await tx.contratto.findMany({
          where:  { id: { in: idsToRevalidate } },
          select: { fantaTeamId: true, giocatoreId: true, dataStipula: true },
        });
        for (const rc of revalidated) {
          const [mm, yyyy] = (rc.dataStipula || '07-2026').split('-').map(Number);
          const annoInizio = mm >= 7 ? yyyy : yyyy - 1;
          await tx.rosaGiocatore.upsert({
            where:  { fantaTeamId_giocatoreId: { fantaTeamId: rc.fantaTeamId, giocatoreId: rc.giocatoreId } },
            create: { fantaTeamId: rc.fantaTeamId, giocatoreId: rc.giocatoreId, categoria: 'InRosa', stagione: `${annoInizio}-${annoInizio + 1}` },
            update: {},
          });
        }
      }
    });

    await logAction({
      azione:   "DELETE",
      entita:   "contratto",
      entitaId: id,
      dettaglio: {
        tipo:                "annullamento",
        giocatoreId:         contratto.giocatoreId,
        giocatoreNome:       contratto.giocatore?.nome,
        contrattoTipo:       contratto.tipo,
        restituisciCrediti,
        contrattiRivalidati: idsToRevalidate,
        movimentiAnnullati:  skipSFRestore ? 0 : sfMovements.length,
        movimenti:           skipSFRestore ? [] : sfMovements,
      },
      adminId: req.user.id,
    });

    res.redirect("/admin/contratti/riepilogo?annullato=" + id);
  } catch (err) {
    res.redirect("/admin/contratti/riepilogo?error=" + encodeURIComponent("Annullamento fallito: " + err.message));
  }
}

// ── POST /admin/contratti/:id/delete ─────────────────────────────────────────
// ── GET /admin/log ────────────────────────────────────────────────────────────
async function listLog(req, res) {
  const PER_PAGINA = 50;
  const pagina = Math.max(1, parseInt(req.query.pagina, 10) || 1);
  const filtroAzione = req.query.azione || "";
  const filtroEntita = req.query.entita || "";
  const filtroAdmin  = req.query.adminId ? parseInt(req.query.adminId, 10) : null;

  const where = {};
  if (filtroAzione) where.azione  = filtroAzione;
  if (filtroEntita) where.entita  = filtroEntita;
  if (filtroAdmin)  where.adminId = filtroAdmin;

  const [totale, logs, admins] = await Promise.all([
    prisma.log.count({ where }),
    prisma.log.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip:  (pagina - 1) * PER_PAGINA,
      take:  PER_PAGINA,
      include: { admin: { select: { id: true, email: true, nickname: true } } },
    }),
    prisma.user.findMany({
      orderBy: { email: "asc" },
      select:  { id: true, email: true, nickname: true },
    }),
  ]);

  // ── Risolvi ID → nomi per log più leggibili ──────────────────────────────
  const giocatoreIds = new Set();
  const fantaTeamIds = new Set();
  const userIds = new Set();

  for (const l of logs) {
    // Raccogli entitaId in base al tipo di entità
    if (l.entitaId) {
      if (l.entita === "giocatore") giocatoreIds.add(l.entitaId);
      if (l.entita === "utente" || l.entita === "profilo") userIds.add(l.entitaId);
    }

    if (!l.dettaglio) continue;
    let det;
    try { det = JSON.parse(l.dettaglio); } catch { continue; }
    // Cerca nei vari livelli del dettaglio
    const sections = [det, det?.prima, det?.dopo];
    for (const s of sections) {
      if (!s || typeof s !== "object") continue;
      if (s.giocatoreId) giocatoreIds.add(Number(s.giocatoreId));
      if (s.fantaTeamId) fantaTeamIds.add(Number(s.fantaTeamId));
      if (s.userId)      userIds.add(Number(s.userId));
    }
  }

  const [giocatoriMap, teamsMap, usersMap] = await Promise.all([
    giocatoreIds.size > 0
      ? prisma.giocatore.findMany({ where: { id: { in: [...giocatoreIds] } }, select: { id: true, nome: true } })
          .then(rows => Object.fromEntries(rows.map(r => [r.id, r.nome])))
      : Promise.resolve({}),
    fantaTeamIds.size > 0
      ? prisma.fantaTeam.findMany({ where: { id: { in: [...fantaTeamIds] } }, select: { id: true, nome: true } })
          .then(rows => Object.fromEntries(rows.map(r => [r.id, r.nome])))
      : Promise.resolve({}),
    userIds.size > 0
      ? prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, nickname: true, email: true } })
          .then(rows => Object.fromEntries(rows.map(r => [r.id, r.nickname || r.email])))
      : Promise.resolve({}),
  ]);

  const nomiMap = { giocatori: giocatoriMap, teams: teamsMap, users: usersMap };

  const totalePagine = Math.ceil(totale / PER_PAGINA);

  // Ricostruisce query string senza pagina per la paginazione
  const qp = new URLSearchParams();
  if (filtroAzione) qp.set("azione",   filtroAzione);
  if (filtroEntita) qp.set("entita",   filtroEntita);
  if (filtroAdmin)  qp.set("adminId",  filtroAdmin);

  res.render("admin/log", {
    logs,
    admins,
    nomiMap,
    totale,
    paginaCorrente: pagina,
    totalePagine,
    filtroAzione,
    filtroEntita,
    filtroAdmin,
    queryString: qp.toString(),
    currentUser: req.user,
  });
}

// ── GET /admin/parametri ─────────────────────────────────────────────────────
async function listParametri(req, res) {
  const [parametri, catalogo, serieATeamNames, params] = await Promise.all([
    prisma.parametro.findMany({ orderBy: { chiave: "asc" } }),
    parametriService.getSerieACatalogo(),
    parametriService.getSerieATeamNames(),
    parametriService.getAll(),
  ]);
  const resolvedCatalogo = catalogo || SERIE_A_TEAMS;
  const allTeams = resolvedCatalogo.map(t => t.nome);
  const activeTeams = serieATeamNames || allTeams;

  // ── Calendario data ─────────────────────────────────────────────────────
  const stagione = getStagioneCorrente(params);
  const oggi = new Date();
  const dd = oggi.getDate();
  const mm = oggi.getMonth() + 1;

  function isOpen(inizio, fine) {
    const inizioStr = String(inizio || "01-07");
    const fineStr   = String(fine   || "15-09");
    const [gi, mi] = inizioStr.split("-").map(Number);
    const [gf, mf] = fineStr.split("-").map(Number);
    const now = mm * 100 + dd;
    const start = mi * 100 + gi;
    const end   = mf * 100 + gf;
    if (start <= end) return now >= start && now <= end;
    return now >= start || now <= end;
  }

  const stati = {
    mercatoEstivo:    isOpen(params.mercato_estivo_inizio,    params.mercato_estivo_fine),
    mercatoInvernale: isOpen(params.mercato_invernale_inizio, params.mercato_invernale_fine),
    mercatoPrivato:   isOpen(params.mercato_privato_inizio,   params.mercato_privato_fine),
  };

  let premiInizioErogato = null, premiGennaioErogato = null;
  let proposteRinnovoPending = 0, contrattiValidi = 0, ultimaQuotazione = null;

  const calResults = await Promise.allSettled([
    prisma.premioErogato.findFirst({ where: { tipo: "InizioStagione", stagione } }),
    prisma.premioErogato.findFirst({ where: { tipo: "Gennaio",        stagione } }),
    prisma.propostaRinnovo.count({ where: { status: "PENDING", stagione } }),
    prisma.contratto.count({ where: { valido: true } }),
    prisma.quotazione.findFirst({ orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
  ]);
  if (calResults[0].status === "fulfilled") premiInizioErogato      = calResults[0].value;
  if (calResults[1].status === "fulfilled") premiGennaioErogato     = calResults[1].value;
  if (calResults[2].status === "fulfilled") proposteRinnovoPending  = calResults[2].value;
  if (calResults[3].status === "fulfilled") contrattiValidi         = calResults[3].value;
  if (calResults[4].status === "fulfilled") ultimaQuotazione        = calResults[4].value;

  const message = req.query.saved           ? "Parametro aggiornato."
                : req.query.calsaved        ? "Date aggiornate con successo."
                : req.query.teamsSaved      ? "Squadre Serie A aggiornate."
                : req.query.teamAdded       ? "Squadra aggiunta al catalogo."
                : req.query.teamRemoved     ? "Squadra rimossa dal catalogo."
                : req.query.botteghinoSaved ? "Configurazione botteghino salvata."
                : req.query.botteghinoUploaded ? `Calendario botteghino caricato per la stagione ${decodeURIComponent(req.query.botteghinoUploaded)}.`
                : req.query.warefreshed != null ? `Lista gruppi WhatsApp aggiornata (${req.query.warefreshed} gruppi trovati).`
                : null;
  const error = req.query.error   ? decodeURIComponent(req.query.error)
              : req.query.waerror ? decodeURIComponent(req.query.waerror)
              : null;

  const nomAstaGiorno  = Number.isFinite(+params.nomination_asta_giorno)  ? +params.nomination_asta_giorno  : 1;
  const nomOraChiusura = Number.isFinite(+params.nomination_ora_chiusura) ? +params.nomination_ora_chiusura : 23;
  const nomDateOverride = params.nomination_date_override || null;
  const nominationWindowOpen = isNominationWindowOpen(new Date(), nomAstaGiorno, nomOraChiusura, nomDateOverride);

  const whatsappService = require('../services/whatsapp.service');
  const whatsappStatus = whatsappService.getStatus();

  // Se READY, fetch gruppi live senza sovrascrivere la cache; se vuoti usa cache esistente
  let waGroupsList = [];
  if (whatsappStatus.status === 'READY') {
    try {
      const liveGroups = await whatsappService.getGroups();
      if (liveGroups && liveGroups.length > 0) {
        waGroupsList = liveGroups;
      } else {
        // getGroups() vuoto al caricamento (WhatsApp non ha ancora caricato i gruppi):
        // usa la cache salvata in DB senza sovrascriverla
        const cacheRaw = params.whatsapp_groups_cache;
        if (cacheRaw) waGroupsList = JSON.parse(cacheRaw);
      }
    } catch { /* ignora errori di fetch, usa cache */ }
  } else {
    try {
      const cacheRaw = params.whatsapp_groups_cache;
      if (cacheRaw) waGroupsList = JSON.parse(cacheRaw);
    } catch { /* cache malformata, ignora */ }
  }

  // ── Botteghino ──────────────────────────────────────────────────────────────
  let botteghinoRows = [];
  try {
    botteghinoRows = await prisma.botteghinoCalendario.findMany({
      orderBy: [{ data: "asc" }, { competizione: "asc" }],
      select:  { id: true, stagione: true, competizione: true, giornata: true, casa: true, ospite: true, data: true, importo: true, ospiteIncluso: true, accreditato: true, accreditatoAt: true },
    });
  } catch (e) {
    // tabella non ancora creata → sezione vuota, nessun crash
    console.warn("[listParametri] botteghino_calendario non disponibile:", e.message);
  }
  const botteghinoImportoNum = Number(params.botteghino_importo);
  const botteghinoImportoDefault = Number.isFinite(botteghinoImportoNum) && botteghinoImportoNum > 0 ? botteghinoImportoNum : 2;
  const botteghino = {
    stagione:     params.botteghino_stagione || "",
    importo:      botteghinoImportoDefault,
    abilitato:    ["1", "true"].includes(String(params.botteghino_abilitato ?? "1")),
    rows:         botteghinoRows,
    totale:       botteghinoRows.length,
    daAccreditare: botteghinoRows.filter((r) => !r.accreditato).length,
    accreditate:  botteghinoRows.filter((r) => r.accreditato).length,
  };
  // Importo effettivo per riga (importo trofeo se presente, altrimenti default)
  botteghino.importoRiga = (r) => {
    const n = Number(r.importo);
    return Number.isFinite(n) && n > 0 ? n : botteghinoImportoDefault;
  };
  // Prossima data (da oggi in poi) con partite ancora da accreditare
  const oggiKey = new Date().toISOString().slice(0, 10);
  const prossime = botteghinoRows.filter((r) => !r.accreditato && r.data >= oggiKey).map((r) => r.data).sort();
  botteghino.prossimaData = prossime[0] || null;
  // Trofei caricati: nome + importo + numero partite (per il riepilogo)
  const compMap = new Map();
  for (const r of botteghinoRows) {
    if (!compMap.has(r.competizione)) compMap.set(r.competizione, { nome: r.competizione, importo: botteghino.importoRiga(r), partite: 0 });
    compMap.get(r.competizione).partite++;
  }
  botteghino.competizioni = [...compMap.values()];
  botteghino.numCompetizioni = botteghino.competizioni.length;

  // ── Finestra modifica rosa (auto dopo giornata / manuale) per l'admin ──
  let rosaModFinestra = null;
  let rosaModSalvati  = 0;
  try {
    const winSvc = require("../services/modifica-rosa-window.service");
    rosaModFinestra = await winSvc.getFinestra();
    rosaModSalvati  = await winSvc.countSalvati(rosaModFinestra);
  } catch (e) {
    console.warn("[listParametri] finestra modifica rosa non calcolabile:", e.message);
  }

  // ── Cadenza scraping Transfermarkt (in finestra di mercato / fuori finestra) ──
  let syncTmStato = null;
  try {
    const cadenceSvc = require("../services/sync-tm-cadence.service");
    syncTmStato = await cadenceSvc.getStato();
  } catch (e) {
    console.warn("[listParametri] cadenza sync TM non calcolabile:", e.message);
  }

  res.render("admin/parametri", {
    parametri, currentUser: req.user, message, error, allTeams, activeTeams, catalogo: resolvedCatalogo,
    params, stagione, stati,
    premiInizioErogato, premiGennaioErogato,
    proposteRinnovoPending, contrattiValidi,
    ultimaQuotazione: ultimaQuotazione ? ultimaQuotazione.createdAt : null,
    nominationWindowOpen,
    whatsappStatus,
    waGroupsList,
    botteghino,
    rosaModFinestra,
    rosaModSalvati,
    syncTmStato,
  });
}

// ── POST /admin/parametri/serie-a-teams ──────────────────────────────────────
async function saveSerieATeams(req, res) {
  const teams = req.body.teams || [];
  const teamNames = Array.isArray(teams) ? teams : [teams];
  await parametriService.saveSerieATeamNames(teamNames);
  await logAction({ azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { chiave: "serie_a_teams", squadre: teamNames }, adminId: req.user.id });
  res.redirect("/admin/parametri?teamsSaved=1");
}

// ── POST /admin/parametri/serie-a-catalogo/add ───────────────────────────────
async function addSerieATeam(req, res) {
  const nome = (req.body.nome || "").trim();
  const slug = (req.body.slug || "").trim();
  if (!nome || !slug) {
    return res.redirect("/admin/parametri?error=" + encodeURIComponent("Nome e slug sono obbligatori."));
  }
  const catalogo = await parametriService.getSerieACatalogo() || [...SERIE_A_TEAMS];
  if (catalogo.some(t => t.nome.toLowerCase() === nome.toLowerCase())) {
    return res.redirect("/admin/parametri?error=" + encodeURIComponent(`La squadra "${nome}" esiste già nel catalogo.`));
  }
  catalogo.push({ nome, slug });
  catalogo.sort((a, b) => a.nome.localeCompare(b.nome));
  await parametriService.saveSerieACatalogo(catalogo);
  await logAction({ azione: "CREATE", entita: "parametro", entitaId: null,
    dettaglio: { chiave: "serie_a_catalogo", aggiunta: { nome, slug } }, adminId: req.user.id });
  res.redirect("/admin/parametri?teamAdded=1");
}

// ── POST /admin/parametri/serie-a-catalogo/remove ────────────────────────────
async function removeSerieATeam(req, res) {
  const nome = (req.body.nome || "").trim();
  if (!nome) return res.redirect("/admin/parametri");
  const catalogo = await parametriService.getSerieACatalogo() || [...SERIE_A_TEAMS];
  const filtered = catalogo.filter(t => t.nome !== nome);
  await parametriService.saveSerieACatalogo(filtered);
  // Rimuovi anche dalla lista attiva se presente
  const activeNames = await parametriService.getSerieATeamNames();
  if (activeNames && activeNames.includes(nome)) {
    await parametriService.saveSerieATeamNames(activeNames.filter(n => n !== nome));
  }
  await logAction({ azione: "DELETE", entita: "parametro", entitaId: null,
    dettaglio: { chiave: "serie_a_catalogo", rimossa: nome }, adminId: req.user.id });
  res.redirect("/admin/parametri?teamRemoved=1");
}

// ── POST /admin/parametri/:id ────────────────────────────────────────────────
async function saveParametro(req, res) {
  const id = parseInt(req.params.id, 10);
  const { valore } = req.body;
  if (valore === undefined || valore === null) {
    return res.redirect("/admin/parametri");
  }
  await prisma.parametro.update({ where: { id }, data: { valore: valore.trim() } });
  parametriService.invalidateCache();
  await logAction({ azione: "UPDATE", entita: "parametro", entitaId: id,
    dettaglio: { valore: valore.trim() }, adminId: req.user.id });
  res.redirect("/admin/parametri?saved=1");
}

// ── POST /admin/parametri/botteghino/config ──────────────────────────────────
// Salva importo (M) e flag di abilitazione del job botteghino.
async function saveBotteghinoConfig(req, res) {
  const importo = parseFloat(req.body.importo);
  if (!Number.isFinite(importo) || importo <= 0) {
    return res.redirect("/admin/parametri?error=" + encodeURIComponent("Importo botteghino non valido: inserisci un numero in M maggiore di 0 (es. 2)."));
  }
  const abilitato = req.body.abilitato === "1" ? "1" : "0";
  const importoStr = String(importo);

  await prisma.parametro.upsert({
    where:  { chiave: "botteghino_importo" },
    update: { valore: importoStr },
    create: { chiave: "botteghino_importo", valore: importoStr, descrizione: "Crediti (in M) accreditati a ogni team che gioca in casa (botteghino)" },
  });
  await prisma.parametro.upsert({
    where:  { chiave: "botteghino_abilitato" },
    update: { valore: abilitato },
    create: { chiave: "botteghino_abilitato", valore: abilitato, descrizione: "Abilita l'accredito automatico del botteghino (job cron alle 23:00)" },
  });
  parametriService.invalidateCache();

  await logAction({ azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { chiave: "botteghino", importo: importoStr, abilitato }, adminId: req.user.id });

  res.redirect("/admin/parametri?botteghinoSaved=1");
}

// ── POST /admin/parametri/botteghino/upload ──────────────────────────────────
// Carica un nuovo CSV (calendario campionato/coppe) per una stagione.
// Sostituisce il calendario della stagione PRESERVANDO lo stato "accreditato"
// delle partite già pagate (evita doppi accrediti in caso di ricarico).
async function uploadBotteghinoCalendario(req, res) {
  try {
    const stagione = (req.body.stagione || "").trim();
    if (!stagione) {
      return res.redirect("/admin/parametri?error=" + encodeURIComponent("Indica la stagione del calendario (es. 2026-2027)."));
    }
    // Il trofeo/competizione: ogni CSV corrisponde a un trofeo (es. Campionato, Coppa Gianni)
    const competizione = (req.body.competizione || "Campionato").trim();
    if (!competizione) {
      return res.redirect("/admin/parametri?error=" + encodeURIComponent("Indica il nome del trofeo/competizione (es. Campionato, Coppa Gianni)."));
    }
    const importoRaw = parseFloat(req.body.importo);
    if (!Number.isFinite(importoRaw) || importoRaw <= 0) {
      return res.redirect("/admin/parametri?error=" + encodeURIComponent("Indica l'importo in M per questo trofeo (numero > 0)."));
    }
    const importoStr = String(importoRaw);

    // Stesso premio anche alla squadra ospite (entrambe le compagini incassano)
    const ospiteIncluso = req.body.ospiteIncluso === "1";

    if (!req.file || !req.file.buffer) {
      return res.redirect("/admin/parametri?error=" + encodeURIComponent("Nessun file CSV selezionato."));
    }

    const text  = req.file.buffer.toString("utf8");
    const righe = parseCsv(text);
    if (!righe.length) {
      return res.redirect("/admin/parametri?error=" + encodeURIComponent("Nessuna riga valida trovata nel CSV. Controlla intestazione, separatore ';' e date (es. '24 agosto 2026')."));
    }

    // Il form è autorevole per competizione, importo e flag ospite
    // (la colonna competizione del CSV, se c'è, viene ignorata)
    for (const r of righe) {
      r.competizione  = competizione;
      r.importo       = importoStr;
      r.ospiteIncluso = ospiteIncluso;
    }

    // Dedup su chiave [data|casa|competizione] (ultima riga vince)
    const keyOf = (r) => `${r.data}|${r.casa}|${r.competizione}`;
    const uniche = [];
    const viste = new Set();
    for (const r of righe) {
      const k = keyOf(r);
      if (viste.has(k)) continue;
      viste.add(k);
      uniche.push(r);
    }

    await prisma.$transaction(async (tx) => {
      // Merge SOLO sul trofeo caricato: le partite degli altri trofei (es. Campionato)
      // restano intatte. Riconcilia sostituendo le partite di questo trofeo.
      const esistenti = await tx.botteghinoCalendario.findMany({
        where: { stagione, competizione },
        select: { id: true, data: true, casa: true, competizione: true, giornata: true, ospite: true, importo: true, ospiteIncluso: true, accreditato: true },
      });
      const byKey = new Map(esistenti.map((e) => [keyOf(e), e]));

      for (const r of uniche) {
        const k = keyOf(r);
        const esistente = byKey.get(k);
        if (esistente) {
          // Mantiene lo stato accreditato, aggiorna giornata/ospite/importo/ospiteIncluso
          await tx.botteghinoCalendario.update({
            where: { id: esistente.id },
            data:  { giornata: r.giornata, ospite: r.ospite, importo: r.importo, ospiteIncluso: r.ospiteIncluso },
          });
        } else {
          await tx.botteghinoCalendario.create({
            data: {
              stagione, competizione: r.competizione, importo: r.importo,
              giornata: r.giornata, casa: r.casa, ospite: r.ospite, data: r.data,
              ospiteIncluso: r.ospiteIncluso,
            },
          });
        }
      }

      // Elimina le partite di QUESTO trofeo non più presenti nel nuovo CSV
      const newKeys = new Set(uniche.map(keyOf));
      const toDelete = esistenti.filter((e) => !newKeys.has(keyOf(e))).map((e) => e.id);
      if (toDelete.length) {
        await tx.botteghinoCalendario.deleteMany({ where: { id: { in: toDelete } } });
      }
    });

    await prisma.parametro.upsert({
      where:  { chiave: "botteghino_stagione" },
      update: { valore: stagione },
      create: { chiave: "botteghino_stagione", valore: stagione, descrizione: "Stagione del calendario botteghino caricato (es. 2026-2027)" },
    });
    parametriService.invalidateCache();

    await logAction({ azione: "CREATE", entita: "botteghino_calendario", entitaId: null,
      dettaglio: { stagione, competizione, importo: importoStr, ospiteIncluso, righe: uniche.length }, adminId: req.user.id });

    res.redirect("/admin/parametri?botteghinoUploaded=" + encodeURIComponent(`${competizione} · ${stagione}`));
  } catch (err) {
    console.error("[uploadBotteghinoCalendario]", err.message);
    res.redirect("/admin/parametri?error=" + encodeURIComponent("Errore durante l'import del CSV: " + err.message));
  }
}

// ── GET /admin/rosa (redirect al primo team) ─────────────────────────────────
async function listRosa(req, res) {
  // Reindirizza direttamente al primo team disponibile (la pagina showRosa
  // ha già la combobox per cambiare team — nessuno step intermedio necessario).
  const firstTeam = await prisma.fantaTeam.findFirst({
    where: { OR: [{ userId: null }, { user: { isActive: true } }] },
    orderBy: { nome: "asc" },
    select: { id: true },
  });
  if (!firstTeam) return res.redirect("/admin/pannello");
  return res.redirect(`/admin/rosa/${firstTeam.id}`);
}

// ── GET /admin/rosa/:fantaTeamId ──────────────────────────────────────────────
async function showRosa(req, res) {
  const fantaTeamId = parseInt(req.params.fantaTeamId, 10);
  if (isNaN(fantaTeamId)) return res.redirect("/admin/pannello");

  const fantaTeam = await prisma.fantaTeam.findUnique({ where: { id: fantaTeamId } });
  if (!fantaTeam) return res.redirect("/admin/pannello");

  const params = await parametriService.getAll();
  // Determina stagione corrente
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const now = new Date();
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  const stagione = `${annoInizio}-${annoInizio + 1}`;

  // Giocatori con contratto valido per questo team
  const contratti = await prisma.contratto.findMany({
    where: { fantaTeamId, valido: true },
    include: { giocatore: true },
    orderBy: { giocatore: { nome: "asc" } },
  });

  // Rosa assignments
  const rosaRecords = await prisma.rosaGiocatore.findMany({
    where: { fantaTeamId },
  });
  const rosaMap = {};
  rosaRecords.forEach((r) => { rosaMap[r.giocatoreId] = r.categoria; });

  // Componi lista
  const giocatori = contratti.map((c) => ({
    id: c.giocatore.id,
    nome: c.giocatore.nome,
    ruolo: c.giocatore.ruolo,
    squadra: c.giocatore.squadra,
    eta: c.giocatore.eta,
    valore: c.giocatore.valore ? +c.giocatore.valore : null,
    categoria: rosaMap[c.giocatore.id] || "InRosa",
  }));

  const fantaTeams = await prisma.fantaTeam.findMany({
    where: { OR: [{ userId: null }, { user: { isActive: true } }] },
    orderBy: { nome: "asc" },
  });

  res.render("admin/rosa", {
    fantaTeam,
    fantaTeams,
    giocatori,
    stagione,
    params: {
      maxGiocatori: params.rosa_max_giocatori || 30,
      maxFuoriRosa: params.rosa_max_fuorirosa || 5,
      maxU21: params.rosa_max_under21 || 2,
    },
    currentUser: req.user,
    message: req.query.saved === "1" ? "Rosa aggiornata." : null,
    error: req.query.error ? decodeURIComponent(req.query.error) : null,
  });
}

// ── POST /admin/rosa/:fantaTeamId ─────────────────────────────────────────────
async function saveRosa(req, res) {
  const fantaTeamId = parseInt(req.params.fantaTeamId, 10);
  if (isNaN(fantaTeamId)) return res.redirect("/admin/pannello");

  const params = await parametriService.getAll();
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const now = new Date();
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  const stagione = `${annoInizio}-${annoInizio + 1}`;

  // Il form invia categorie[giocatoreId] = "InRosa" | "FuoriRosa" | "U21"
  const categorie = req.body.categorie || {};
  const validCategorie = ["InRosa", "FuoriRosa", "U21"];

  // Carica stato precedente per confronto
  const rosaPrec = await prisma.rosaGiocatore.findMany({
    where: { fantaTeamId },
  });
  const precMap = {};
  rosaPrec.forEach((r) => { precMap[r.giocatoreId] = r.categoria; });

  const movimenti = [];

  for (const [gId, cat] of Object.entries(categorie)) {
    const giocatoreId = parseInt(gId, 10);
    if (isNaN(giocatoreId) || !validCategorie.includes(cat)) continue;

    const catPrecedente = precMap[giocatoreId] || "InRosa";
    if (catPrecedente !== cat) {
      movimenti.push({ giocatoreId, da: catPrecedente, a: cat });
    }

    await prisma.rosaGiocatore.upsert({
      where: { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId } },
      update: { categoria: cat },
      create: { fantaTeamId, giocatoreId, categoria: cat, stagione },
    });
  }

  // Log solo se ci sono movimenti effettivi
  if (movimenti.length > 0) {
    // Recupera nomi giocatori per il dettaglio
    const giocatoriIds = movimenti.map((m) => m.giocatoreId);
    const giocatori = await prisma.giocatore.findMany({
      where: { id: { in: giocatoriIds } },
      select: { id: true, nome: true },
    });
    const nomiMap = {};
    giocatori.forEach((g) => { nomiMap[g.id] = g.nome; });

    const dettaglioMovimenti = movimenti.map((m) => ({
      giocatore: nomiMap[m.giocatoreId] || `#${m.giocatoreId}`,
      da: m.da,
      a: m.a,
    }));

    await logAction({
      azione: "UPDATE",
      entita: "rosa",
      entitaId: fantaTeamId,
      dettaglio: { stagione, movimenti: dettaglioMovimenti },
      adminId: req.user.id,
    });
  }

  res.redirect(`/admin/rosa/${fantaTeamId}?saved=1`);
}

// ── PREMI: inizio stagione + gennaio ──────────────────────────────────────────

const TIPI_PREMIO = {
  "inizio-stagione": { enum: "InizioStagione", label: "Premi inizio stagione", icona: "ðŸ" },
  "gennaio":         { enum: "Gennaio",        label: "Premi di gennaio",      icona: "â„ï¸" },
};

function getStagioneCorrente(params) {
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const now = new Date();
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  return `${annoInizio}-${annoInizio + 1}`;
}

// GET /admin/premi  (pagina unificata con entrambi i tipi)
async function showPremiCombinati(req, res) {
  const params = await parametriService.getAll();
  const stagione = getStagioneCorrente(params);

  const presidenti = await prisma.user.findMany({
    where:   { isActive: true, fantaTeam: { isNot: null } },
    orderBy: [{ nickname: "asc" }, { email: "asc" }],
    select:  { id: true, email: true, nickname: true, fantaTeam: { select: { id: true, nome: true } } },
  });

  const [giaErogatoInizio, giaErogatoGennaio] = await Promise.all([
    prisma.premioErogato.findFirst({ where: { tipo: "InizioStagione", stagione } }),
    prisma.premioErogato.findFirst({ where: { tipo: "Gennaio",        stagione } }),
  ]);

  res.render("admin/premi-combinati", {
    stagione,
    presidenti,
    TIPI_PREMIO,
    giaErogatoInizio,
    giaErogatoGennaio,
    currentUser: req.user,
    activeTab: req.query.tab || "inizio-stagione",
    error:   req.query.error   ? decodeURIComponent(req.query.error) : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// GET /admin/premi/:tipo
async function showPremi(req, res) {
  const tipoKey = req.params.tipo;
  const tipo = TIPI_PREMIO[tipoKey];
  if (!tipo) return res.status(404).send("Tipo premio non valido");

  const params = await parametriService.getAll();
  const stagione = getStagioneCorrente(params);

  const [presidenti, giaErogato] = await Promise.all([
    prisma.user.findMany({
      where:   { isActive: true, fantaTeam: { isNot: null } },
      orderBy: [{ nickname: "asc" }, { email: "asc" }],
      select:  { id: true, email: true, nickname: true, fantaTeam: { select: { id: true, nome: true } } },
    }),
    prisma.premioErogato.findFirst({
      where: { tipo: tipo.enum, stagione },
    }),
  ]);

  res.render("admin/premi", {
    tipoKey,
    tipo,
    stagione,
    presidenti,
    giaErogato,
    currentUser: req.user,
    error:   req.query.error   ? decodeURIComponent(req.query.error) : null,
    success: req.query.success === "1",
  });
}

// POST /admin/premi/:tipo
async function savePremi(req, res) {
  const tipoKey = req.params.tipo;
  const tipo = TIPI_PREMIO[tipoKey];
  if (!tipo) return res.status(404).send("Tipo premio non valido");

  const params = await parametriService.getAll();
  const stagione = getStagioneCorrente(params);

  // Blocco: già erogato per questo tipo + stagione?
  const giaErogato = await prisma.premioErogato.findFirst({
    where: { tipo: tipo.enum, stagione },
  });
  if (giaErogato) {
    return res.redirect(
      `/admin/premi?tab=${tipoKey}&error=` +
      encodeURIComponent(`${tipo.label} già erogati per la stagione ${stagione} il ${new Date(giaErogato.createdAt).toLocaleString("it-IT")}.`)
    );
  }

  // Parse importi: req.body.importi è un object { [userId]: stringaImporto }
  const importiBody = req.body.importi || {};
  const erogazioni = [];
  let totale = 0;
  for (const [userIdStr, valStr] of Object.entries(importiBody)) {
    const userId = parseInt(userIdStr, 10);
    const val = parseFloat(valStr);
    if (!Number.isFinite(userId) || !Number.isFinite(val) || val <= 0) continue;
    const importo = Math.round(val * 100) / 100;
    erogazioni.push({ userId, importo });
    totale = Math.round((totale + importo) * 100) / 100;
  }

  if (erogazioni.length === 0) {
    return res.redirect(
      `/admin/premi?tab=${tipoKey}&error=` +
      encodeURIComponent("Nessun importo valorizzato. Inserisci almeno un valore > 0.")
    );
  }

  // Pre-fetch presidenti con il loro fantaTeam (necessario per trovare la SituazioneFinanziaria)
  const userIds = erogazioni.map(e => e.userId);
  const utenti = await prisma.user.findMany({
    where:  { id: { in: userIds } },
    select: { id: true, nickname: true, email: true, fantaTeam: { select: { id: true, nome: true } } },
  });
  const userMap = new Map(utenti.map(u => [u.id, u]));

  // Verifica: tutti devono avere fantaTeam e SituazioneFinanziaria nella stagione corrente
  const fantaTeamIds = utenti.map(u => u.fantaTeam?.id).filter(Boolean);
  const sfList = await prisma.situazioneFinanziaria.findMany({
    where: { stagione, fantaTeamId: { in: fantaTeamIds } },
  });
  const sfByTeam = new Map(sfList.map(s => [s.fantaTeamId, s]));

  // Pre-check per messaggio d'errore prima di iniziare la transazione
  const mancanti = [];
  for (const e of erogazioni) {
    const u = userMap.get(e.userId);
    if (!u || !u.fantaTeam) {
      mancanti.push(`utente ${e.userId} senza fantaTeam`);
      continue;
    }
    if (!sfByTeam.has(u.fantaTeam.id)) {
      mancanti.push(`${u.nickname || u.email}: situazione finanziaria assente per ${stagione}`);
    }
  }
  if (mancanti.length > 0) {
    return res.redirect(
      `/admin/premi?tab=${tipoKey}&error=` +
      encodeURIComponent(`Impossibile erogare: ${mancanti.join("; ")}`)
    );
  }

  // Transazione atomica: aggiorna SF di tutti i beneficiari + marca premio come erogato
  const movimenti = [];
  await prisma.$transaction(async (tx) => {
    for (const e of erogazioni) {
      const u = userMap.get(e.userId);
      const sf = sfByTeam.get(u.fantaTeam.id);
      const creditiPre   = parseFloat(sf.crediti);
      const patrimonioPre = parseFloat(sf.patrimonio);
      const creditiNuovi = Math.round((creditiPre + e.importo) * 100) / 100;
      const patrimonioNuovo = Math.round((patrimonioPre + e.importo) * 100) / 100;

      await tx.situazioneFinanziaria.update({
        where: { id: sf.id },
        data:  { crediti: creditiNuovi, patrimonio: patrimonioNuovo },
      });

      movimenti.push({
        sfId:       sf.id,
        userId:     e.userId,
        presidente: u.nickname || u.email,
        fantaTeam:  u.fantaTeam.nome,
        importo:    e.importo,
        prima:      { crediti: creditiPre,   patrimonio: patrimonioPre },
        dopo:       { crediti: creditiNuovi, patrimonio: patrimonioNuovo },
      });
    }

    await tx.premioErogato.create({
      data: {
        tipo:     tipo.enum,
        stagione,
        totale,
        numBenef: erogazioni.length,
        adminId:  req.user.id,
      },
    });
  });

  // Log fuori transazione
  await logAction({
    azione: "CREATE",
    entita: "premi_erogati",
    entitaId: null,
    dettaglio: {
      tipo:     tipo.enum,
      stagione,
      totale,
      numBenef: erogazioni.length,
      movimenti,
      rollbackSQL: movimenti.map(m => sfRollbackSQL(m.sfId, m.prima)).filter(Boolean),
    },
    adminId: req.user.id,
  });

  try {
    await snapshotSvc.creaSnapshot({
      stagione,
      trigger: tipo.enum === 'Gennaio' ? 'premi_gennaio' : 'premi_inizio_stagione',
      label:   `Post-${tipo.label.toLowerCase()}`,
      adminId: req.user.id,
    });
  } catch (e) { console.error('[snapshot] Errore premi:', e.message); }

  res.redirect(`/admin/premi?tab=${tipoKey}&success=` + encodeURIComponent(`${tipo.label} erogati con successo.`));
}

// ── POST /admin/parametri/sync-tm-cadenza ────────────────────────────────────
// Cadenza dello scraping Transfermarkt automatico:
//   - in finestra di mercato (estivo/invernale aperti) → ogni N giorni (default 1);
//   - fuori finestra → ogni M giorni (default 4).
// Il cron del job gira ogni giorno alle 03:00 e usa questi intervalli come guard.
async function saveParametroSyncTmCadenza(req, res) {
  const gMercato = parseInt(req.body.sync_tm_giorni_mercato, 10);
  const gFuori   = parseInt(req.body.sync_tm_giorni_fuori,   10);
  const giorniMercato = Number.isFinite(gMercato) && gMercato > 0 ? String(gMercato) : "1";
  const giorniFuori   = Number.isFinite(gFuori)   && gFuori   > 0 ? String(gFuori)   : "4";
  const abilitato     = req.body.sync_tm_auto_enabled === "1" ? "true" : "false";

  const entries = [
    { chiave: "sync_tm_giorni_mercato", valore: giorniMercato,
      descrizione: "Giorni tra due sync Transfermarkt automatici quando è aperta la finestra di mercato (default 1)" },
    { chiave: "sync_tm_giorni_fuori", valore: giorniFuori,
      descrizione: "Giorni tra due sync Transfermarkt automatici fuori dalla finestra di mercato (default 4)" },
    { chiave: "sync_tm_auto_enabled", valore: abilitato,
      descrizione: "Abilita sync Transfermarkt automatico (cron giornaliero 03:00, cadenza da sync_tm_giorni_*) — 'false' o '0' per disabilitare" },
  ];
  for (const e of entries) {
    await prisma.parametro.upsert({
      where:  { chiave: e.chiave },
      update: { valore: e.valore, descrizione: e.descrizione },
      create: { chiave: e.chiave, valore: e.valore, descrizione: e.descrizione },
    });
  }

  parametriService.invalidateCache();
  await logAction({
    azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { sync_tm_giorni_mercato: giorniMercato, sync_tm_giorni_fuori: giorniFuori, sync_tm_auto_enabled: abilitato },
    adminId: req.user.id,
  });
  res.redirect("/admin/parametri?saved=1");
}

// ── POST /admin/parametri/sync-tm-reset-timer ────────────────────────────────
// Azzera il timer di cadenza: il prossimo giro schedulato (03:00) esegue subito.
async function resetSyncTmTimer(req, res) {
  const cadenceSvc = require("../services/sync-tm-cadence.service");
  await cadenceSvc.resetTimer();
  parametriService.invalidateCache();
  await logAction({
    azione: "DELETE", entita: "parametro", entitaId: null,
    dettaglio: { chiave: cadenceSvc.P_LAST_RUN, azione: "reset timer cadenza sync TM" },
    adminId: req.user.id,
  });
  res.redirect("/admin/parametri?saved=1");
}

// ── POST /admin/parametri/rosa-mod-auto ──────────────────────────────────────
// Configurazione della finestra AUTOMATICA di modifica rose: si apre da sola
// dopo la giornata di campionato scelta (default 10ª) per `giorni` giorni.
async function saveParametroRosaModAuto(req, res) {
  const abilitato = req.body.rosa_mod_auto === "1" ? "1" : "0";
  const gRaw = parseInt(req.body.rosa_mod_giornata, 10);
  const dRaw = parseInt(req.body.rosa_mod_giorni,   10);
  const giornata = Number.isFinite(gRaw) && gRaw > 0 ? String(gRaw) : "10";
  const giorni   = Number.isFinite(dRaw) && dRaw > 0 ? String(dRaw) : "7";

  const entries = [
    { chiave: "rosa_mod_auto",      valore: abilitato, descrizione: "Apertura automatica modifica rose dopo la giornata di campionato ('1' attivo / '0' usa le date manuali)" },
    { chiave: "rosa_mod_giornata",  valore: giornata,  descrizione: "Giornata di campionato (Campionato) dopo cui si apre la modifica rose (default 10)" },
    { chiave: "rosa_mod_giorni",    valore: giorni,    descrizione: "Giorni di durata della finestra modifica rose (default 7)" },
  ];
  for (const e of entries) {
    await prisma.parametro.upsert({
      where:  { chiave: e.chiave },
      update: { valore: e.valore, descrizione: e.descrizione },
      create: { chiave: e.chiave, valore: e.valore, descrizione: e.descrizione },
    });
  }
  // Nuova configurazione = nuova finestra = azzera i lock dei team
  await prisma.parametro.deleteMany({ where: { chiave: { startsWith: "rosa_mod_salvata_" } } });

  parametriService.invalidateCache();
  try {
    const winSvc = require("../services/modifica-rosa-window.service");
    winSvc.invalidateCache();
  } catch (_) {}
  await logAction({
    azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { rosa_mod_auto: abilitato, rosa_mod_giornata: giornata, rosa_mod_giorni: giorni },
    adminId: req.user.id,
  });
  res.redirect("/admin/parametri?saved=1");
}

// ── POST /admin/parametri/rosa-mod-date ──────────────────────────────────────
async function saveParametroRoseMod(req, res) {
  const { rosa_mod_inizio, rosa_mod_fine } = req.body;
  const entries = [
    { chiave: "rosa_mod_inizio", valore: rosa_mod_inizio || "", descrizione: "Inizio periodo modifica rose (YYYY-MM-DD) — override manuale" },
    { chiave: "rosa_mod_fine",   valore: rosa_mod_fine   || "", descrizione: "Fine periodo modifica rose (YYYY-MM-DD) — override manuale" },
    // Salvare date manuali = scegliere esplicitamente la modalità manuale
    { chiave: "rosa_mod_auto",   valore: "0", descrizione: "Apertura automatica modifica rose dopo la giornata di campionato ('1' attivo / '0' usa le date manuali)" },
  ];
  for (const e of entries) {
    await prisma.parametro.upsert({
      where:  { chiave: e.chiave },
      update: { valore: e.valore },
      create: { chiave: e.chiave, valore: e.valore, descrizione: e.descrizione },
    });
  }
  // Resetta i lock dei singoli team (nuovo periodo = nuova possibilità di modifica)
  await prisma.parametro.deleteMany({ where: { chiave: { startsWith: "rosa_mod_salvata_" } } });

  parametriService.invalidateCache();
  try {
    const winSvc = require("../services/modifica-rosa-window.service");
    winSvc.invalidateCache();
  } catch (_) {}
  await logAction({
    azione: "UPDATE", entita: "parametro", entitaId: null,
    dettaglio: { rosa_mod_inizio, rosa_mod_fine, rosa_mod_auto: "0" },
    adminId: req.user.id,
  });
  res.redirect("/admin/parametri?saved=1");
}

// ── GET /admin/rose_mod_test ─────────────────────────────────────────────────
async function showRoseModTest(req, res) {
  const params = await parametriService.getAll();
  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const now = new Date();
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  const stagione = `${annoInizio}-${annoInizio + 1}`;

  const teams = await prisma.fantaTeam.findMany({
    where: { OR: [{ userId: null }, { user: { isActive: true } }] },
    orderBy: { nome: "asc" },
    include: { user: { select: { nickname: true, email: true } } },
  });

  const teamIdRaw = req.query.teamId;
  const teamId = teamIdRaw ? parseInt(teamIdRaw, 10) : null;

  let selectedTeam = null;
  let rosa = { portieri: [], difensori: [], centrocampisti: [], attaccanti: [], fuoriRosa: [], u21: [] };

  if (teamId && !isNaN(teamId)) {
    selectedTeam = teams.find(t => t.id === teamId) || null;

    if (selectedTeam) {
      const contratti = await prisma.contratto.findMany({
        where: { fantaTeamId: teamId, valido: true },
        include: { giocatore: true },
        orderBy: { giocatore: { nome: "asc" } },
      });

      const rosaRecords = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId: teamId } });
      const rosaMap = {};
      rosaRecords.forEach(r => { rosaMap[r.giocatoreId] = r.categoria; });

      for (const c of contratti) {
        const g = c.giocatore;
        const item = {
          id: g.id,
          nome: g.nome,
          ruolo: g.ruolo,
          squadra: g.squadra || "",
          eta: g.eta || 0,
          valore: g.valore ? +g.valore : null,
          categoria: rosaMap[g.id] || "InRosa",
        };
        const cat = item.categoria;
        if (cat === "FuoriRosa") {
          rosa.fuoriRosa.push(item);
        } else if (cat === "U21") {
          rosa.u21.push(item);
        } else {
          if (g.ruolo === "P") rosa.portieri.push(item);
          else if (g.ruolo === "D") rosa.difensori.push(item);
          else if (g.ruolo === "C") rosa.centrocampisti.push(item);
          else if (g.ruolo === "A") rosa.attaccanti.push(item);
        }
      }
    }
  }

  res.render("admin/rose_mod_test", {
    currentUser: req.user,
    teams,
    selectedTeam,
    rosa,
    stagione,
    params: {
      maxPortieri: 3,
      maxDifensori: 8,
      maxCentrocampisti: 8,
      maxAttaccanti: 6,
      maxFuoriRosa: parseInt(params.rosa_max_fuorirosa, 10) || 5,
      maxU21: parseInt(params.rosa_max_under21, 10) || 2,
      rosaModInizio: params.rosa_mod_inizio || "",
      rosaModFine: params.rosa_mod_fine || "",
    },
    message: req.query.saved === "1" ? "Rose aggiornate con successo." : null,
    error: req.query.error ? decodeURIComponent(req.query.error) : null,
  });
}

// ── POST /admin/rose_mod_test/save ───────────────────────────────────────────
async function saveRoseModCategorie(req, res) {
  res.setHeader("Content-Type", "application/json");
  try {
    const { fantaTeamId: ftIdRaw, assignments } = req.body;
    const fantaTeamId = parseInt(ftIdRaw, 10);
    if (isNaN(fantaTeamId) || !Array.isArray(assignments)) {
      return res.status(400).json({ ok: false, error: "Dati non validi." });
    }

    const params = await parametriService.getAll();
    const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
    const now = new Date();
    const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
    const stagione = `${annoInizio}-${annoInizio + 1}`;

    const validCategorie = ["InRosa", "FuoriRosa", "U21"];
    const rosaPrec = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId } });
    const precMap = {};
    rosaPrec.forEach(r => { precMap[r.giocatoreId] = r.categoria; });

    const movimenti = [];
    for (const { giocatoreId: gIdRaw, categoria } of assignments) {
      const giocatoreId = parseInt(gIdRaw, 10);
      if (isNaN(giocatoreId) || !validCategorie.includes(categoria)) continue;

      const catPrec = precMap[giocatoreId] || "InRosa";
      if (catPrec !== categoria) movimenti.push({ giocatoreId, da: catPrec, a: categoria });

      await prisma.rosaGiocatore.upsert({
        where:  { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId } },
        update: { categoria },
        create: { fantaTeamId, giocatoreId, categoria, stagione },
      });
    }

    if (movimenti.length > 0) {
      const ids = movimenti.map(m => m.giocatoreId);
      const giocatori = await prisma.giocatore.findMany({ where: { id: { in: ids } }, select: { id: true, nome: true } });
      const nomiMap = {};
      giocatori.forEach(g => { nomiMap[g.id] = g.nome; });
      await logAction({
        azione: "UPDATE", entita: "rosa", entitaId: fantaTeamId,
        dettaglio: { stagione, movimenti: movimenti.map(m => ({ giocatore: nomiMap[m.giocatoreId] || `#${m.giocatoreId}`, da: m.da, a: m.a })) },
        adminId: req.user.id,
      });
    }

    return res.json({ ok: true, movimenti: movimenti.length });
  } catch (err) {
    console.error("[saveRoseModCategorie]", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}

// ── GET /admin/regolamento ────────────────────────────────────────────────────
async function showRegolamentoAdmin(req, res) {
  const row = await prisma.parametro.findUnique({ where: { chiave: 'regolamento_html' } }).catch(() => null);
  const aggiornato = await prisma.parametro.findUnique({ where: { chiave: 'regolamento_aggiornato_il' } }).catch(() => null);
  res.render('admin/regolamento', {
    currentUser:  req.user,
    hasContent:   !!row?.valore,
    aggiornato:   aggiornato?.valore ? new Date(aggiornato.valore).toLocaleString('it-IT') : null,
    message:      req.query.message ? decodeURIComponent(req.query.message) : null,
    error:        req.query.error   ? decodeURIComponent(req.query.error)   : null,
  });
}

// ── POST /admin/regolamento/upload ────────────────────────────────────────────
async function uploadRegolamento(req, res) {
  const redir = (q) => res.redirect('/admin/regolamento?' + q);
  try {
    if (!req.file) return redir('error=' + encodeURIComponent('Nessun file ricevuto.'));

    const mammoth = require('mammoth');
    const result  = await mammoth.convertToHtml({ buffer: req.file.buffer });

    if (result.messages.some(m => m.type === 'error')) {
      console.warn('[regolamento] mammoth warnings:', result.messages.map(m => m.message).join('; '));
    }

    // Post-processing: aggiunge id agli h2, inserisce "Torna all'indice", sanitizza
    let html = result.value;
    let sectionCount = 0;
    html = html.replace(/<h2>([^<]+)<\/h2>/g, (_, title) => {
      const id = title.trim()
        .toLowerCase()
        .replace(/[àáâãä]/g, 'a').replace(/[èéêë]/g, 'e').replace(/[ìíîï]/g, 'i')
        .replace(/[òóôõö]/g, 'o').replace(/[ùúûü]/g, 'u')
        .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      sectionCount++;
      return `<h2 id="${id}">${title}</h2>`;
    });
    // Rimuove attributi on* e tag script per sicurezza
    html = html.replace(/\s+on\w+="[^"]*"/g, '').replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');

    await prisma.parametro.upsert({
      where:  { chiave: 'regolamento_html' },
      update: { valore: html },
      create: { chiave: 'regolamento_html', valore: html, descrizione: 'Contenuto HTML del regolamento (generato da DOCX)' },
    });
    await prisma.parametro.upsert({
      where:  { chiave: 'regolamento_aggiornato_il' },
      update: { valore: new Date().toISOString() },
      create: { chiave: 'regolamento_aggiornato_il', valore: new Date().toISOString(), descrizione: 'Data ultimo upload regolamento' },
    });
    parametriService.invalidateCache();

    await logAction({
      azione: 'UPDATE', entita: 'parametro', entitaId: null,
      dettaglio: { chiave: 'regolamento_html', bytes: req.file.size, originalname: req.file.originalname },
      adminId: req.user.id,
    });

    return redir('message=' + encodeURIComponent(`Regolamento aggiornato (${sectionCount} sezioni rilevate).`));
  } catch (err) {
    console.error('[uploadRegolamento]', err.message);
    return redir('error=' + encodeURIComponent('Errore conversione: ' + err.message));
  }
}
