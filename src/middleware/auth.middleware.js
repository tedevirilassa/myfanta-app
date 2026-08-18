// src/middleware/auth.middleware.js
const jwt = require("jsonwebtoken");
const prisma = require("../lib/prisma");
const { runWithContext } = require("../services/log.service");
const { getNotifiche } = require("../services/notifiche.service");
const parametriService = require("../services/parametri.service");

const COOKIE_NAME = "myfanta_token";

/**
 * Verifica il JWT nel cookie e popola req.user.
 * Redirige a /auth/login se il token manca o non è valido.
 * Redirige a /auth/change-password se mustChangePassword è true.
 *
 * Supporto impersonificazione: se il JWT contiene la claim `impersonator`
 * (id dell'admin originale), carica come req.user l'utente target (`sub`),
 * popola req.impersonatorId/req.impersonator e attiva l'AsyncLocalStorage
 * context per log.service. Tutti i logAction successivi nella request
 * annoteranno automaticamente `impersonatedBy`.
 */
async function requireAuth(req, res, next) {
  const token = req.cookies[COOKIE_NAME];
  if (!token) {
    return res.redirect("/auth/login");
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);

    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      include: { fantaTeam: true },
    });

    if (!user || !user.isActive) {
      res.clearCookie(COOKIE_NAME);
      return res.redirect("/auth/login");
    }

    req.user = user;

    // ── Impersonificazione ────────────────────────────────────────────────
    if (payload.impersonator && payload.impersonator !== user.id) {
      const impersonator = await prisma.user.findUnique({
        where: { id: payload.impersonator },
        select: { id: true, email: true, nickname: true, role: true, isActive: true },
      });
      if (impersonator && impersonator.isActive && impersonator.role === "ADMIN") {
        req.impersonatorId = impersonator.id;
        req.impersonator = impersonator;
        // Esegui next() in ALS context → logAction auto-tagga
        return runWithContext(
          { impersonatorId: impersonator.id, impersonator },
          () => proceedAfterAuth(req, res, next, user)
        );
      }
      // Impersonator non valido → ignora claim, sessione resta come utente target
    }

    return proceedAfterAuth(req, res, next, user);
  } catch {
    res.clearCookie(COOKIE_NAME);
    return res.redirect("/auth/login");
  }
}

async function proceedAfterAuth(req, res, next, user) {
  // Espone impersonator a tutte le view (banner globale nel nav)
  res.locals.impersonator = req.impersonator || null;

  // Forza il cambio password al primo accesso (NON applicato in impersonificazione:
  // l'admin non deve forzare il reset password dell'utente target)
  if (
    !req.impersonatorId &&
    user.mustChangePassword &&
    !req.originalUrl.includes("/auth/change-password") &&
    !req.originalUrl.includes("/auth/logout")
  ) {
    return res.redirect("/auth/change-password");
  }

  // Notifiche aggregate (mercato, rinnovi, nominations, asta, finestre)
  try {
    const notifiche = await getNotifiche(user);
    res.locals.notifCount = notifiche.count;
    res.locals.notifItems = notifiche.items;
  } catch {
    res.locals.notifCount = 0;
    res.locals.notifItems = [];
  }

  // Periodo modifica rosa + lock per presidenti (sidebar)
  try {
    const params = await parametriService.getAll();
    const inizio = params.rosa_mod_inizio || "";
    const fine   = params.rosa_mod_fine   || "";
    let attivo = false;
    if (inizio && fine) {
      const now    = new Date();
      const dtFine = new Date(fine);
      dtFine.setHours(23, 59, 59, 999);
      attivo = now >= new Date(inizio) && now <= dtFine;
    }
    res.locals.rosaModPeriodoAttivo = attivo;
    const teamId = user.fantaTeam?.id;
    // Nota: Number(...) perché getAll() converte "1" in numero 1 (=== "1" non matcherebbe mai)
    res.locals.rosaModBloccata = attivo && !!teamId && Number(params[`rosa_mod_salvata_${teamId}`]) === 1;
  } catch {
    res.locals.rosaModPeriodoAttivo = false;
    res.locals.rosaModBloccata      = false;
  }

  next();
}

/**
 * Da usare dopo requireAuth: verifica che l'utente sia ADMIN.
 * Durante impersonificazione il check si basa sul ruolo dell'utente target
 * (req.user), quindi le route admin sono inaccessibili — coerente con il
 * principio "esegui task per conto suo". L'admin deve uscire dall'impersonifi-
 * cazione (POST /admin/stop-impersonate) per riguadagnare accesso admin.
 */
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "ADMIN") {
    return res.status(403).render("error", {
      message: "Accesso non autorizzato.",
      currentUser: req.user || null,
    });
  }
  next();
}

module.exports = { requireAuth, requireAdmin, COOKIE_NAME };
