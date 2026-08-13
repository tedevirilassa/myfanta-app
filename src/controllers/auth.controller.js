// src/controllers/auth.controller.js
const jwt = require("jsonwebtoken");
const authService = require("../services/auth.service");
const { COOKIE_NAME } = require("../middleware/auth.middleware");
const { logAction } = require("../services/log.service");

const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  maxAge: 8 * 60 * 60 * 1000, // 8 ore
};

// GET /auth/login
function showLogin(req, res) {
  if (req.cookies[COOKIE_NAME]) {
    // Già autenticato: tenta redirect alla home; il middleware penserà al resto
    return res.redirect("/");
  }
  res.render("auth/login", { error: null });
}

// POST /auth/login
async function login(req, res) {
  const { email, password, rememberMe } = req.body;
  const persistent = rememberMe === '1';
  const tokenTTL   = persistent ? '15d' : '8h';
  const cookieTTL  = persistent ? 15 * 24 * 60 * 60 * 1000 : 8 * 60 * 60 * 1000;

  try {
    const user = await authService.authenticate(email, password);

    const token = jwt.sign(
      { sub: user.id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: tokenTTL }
    );

    res.cookie(COOKIE_NAME, token, { ...COOKIE_OPTS, maxAge: cookieTTL });

    logAction({
      azione: "LOGIN",
      entita: "utente",
      entitaId: user.id,
      dettaglio: {
        email: user.email,
        ip: req.ip || req.headers["x-forwarded-for"] || null,
        userAgent: req.headers["user-agent"] || null,
      },
      adminId: user.id,
    });

    if (user.mustChangePassword) {
      return res.redirect("/auth/change-password");
    }
    return res.redirect("/");
  } catch (err) {
    // Traccia i tentativi di login falliti (fire-and-forget, no adminId disponibile)
    logAction({
      azione: "LOGIN_FAILED",
      entita: "utente",
      entitaId: null,
      dettaglio: {
        email: email || null,
        ip: req.ip || req.headers["x-forwarded-for"] || null,
        motivo: err.message,
      },
      adminId: null,
    }).catch(() => {});
    return res.render("auth/login", { error: err.message });
  }
}

// GET /auth/change-password
function showChangePassword(req, res) {
  res.render("auth/change-password", { error: null, currentUser: req.user });
}

// POST /auth/change-password
async function changePassword(req, res) {
  const { password, confirmPassword } = req.body;

  if (!password || password.length < 8) {
    return res.render("auth/change-password", {
      error: "La password deve essere di almeno 8 caratteri.",
      currentUser: req.user,
    });
  }
  if (password !== confirmPassword) {
    return res.render("auth/change-password", {
      error: "Le password non coincidono.",
      currentUser: req.user,
    });
  }

  try {
    await authService.changePassword(req.user.id, password);

    // Ri-emetti il token senza mustChangePassword
    const token = jwt.sign(
      { sub: req.user.id, role: req.user.role },
      process.env.JWT_SECRET,
      { expiresIn: "8h" }
    );
    res.cookie(COOKIE_NAME, token, COOKIE_OPTS);

    logAction({ azione: "UPDATE", entita: "password", entitaId: req.user.id, adminId: req.user.id });

    return res.redirect("/");
  } catch (err) {
    return res.render("auth/change-password", {
      error: err.message,
      currentUser: req.user,
    });
  }
}

// POST /auth/logout
function logout(req, res) {
  if (req.user) {
    logAction({
      azione: "LOGOUT",
      entita: "utente",
      entitaId: req.user.id,
      dettaglio: {
        email: req.user.email,
        ip: req.ip || req.headers["x-forwarded-for"] || null,
      },
      adminId: req.user.id,
    });
  }
  res.clearCookie(COOKIE_NAME);
  res.redirect("/auth/login");
}

module.exports = { showLogin, login, showChangePassword, changePassword, logout };
