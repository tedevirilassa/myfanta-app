
// src/app.js
require("dotenv").config();

const express = require("express");
const path = require("path");
const morgan = require("morgan");
const cookieParser = require("cookie-parser");

// Routes
const healthRoutes     = require("./routes/health");
const authRoutes       = require("./routes/auth");
const adminRoutes      = require("./routes/admin");
const fantaRoutes      = require("./routes/fanta");
const profileRoutes    = require("./routes/profile");
const mercatoRoutes    = require("./routes/mercato");
const nominationRoutes  = require("./routes/nomination");
const offertaAstaRoutes = require("./routes/offerta-asta");
const notificheRoutes   = require("./routes/notifiche");

// Controllers
const fantaCtrl = require("./controllers/fanta.controller");

// Middleware
const { requireAuth } = require("./middleware/auth.middleware");

// Error middleware
const { notFoundHandler, errorHandler } = require("./middleware/error");

const app = express();

/**
 * 1) Trust proxy (utile se in futuro metti reverse proxy; innocuo in LAN)
 *    Se non ti serve, puoi commentare.
 */
app.set("trust proxy", 1);

/**
 * 2) View engine – EJS
 */
app.set("views", path.join(__dirname, "views"));
app.set("view engine", "ejs");
app.set("view cache", false);

// Helper globale per le view: mostra solo mese e anno (es. 07-2026)
app.locals.fmtData = (val) => {
  if (!val) return '—';
  const d = new Date(val);
  if (isNaN(d.getTime())) return '—';
  return String(d.getMonth() + 1).padStart(2, '0') + '-' + d.getFullYear();
};

/**
 * 3) Logging HTTP (solo in dev)
 */
if (process.env.NODE_ENV !== "production") {
  app.use(morgan("dev"));
}

/**
 * 4) Body parsing
 */
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

/**
 * 5) Cookie parsing (utile per auth/session)
 */
app.use(cookieParser());

/**
 * 6) Static files
 */
app.use("/public", express.static(path.join(__dirname, "public")));

/**
 * 7) Routes
 */
app.get("/", requireAuth, fantaCtrl.showDashboard);

app.use("/auth", authRoutes);
app.use("/admin", adminRoutes);
app.use("/fanta", fantaRoutes);
app.use("/profilo", profileRoutes);
app.use("/mercato", mercatoRoutes);
app.use("/api/nominations",  nominationRoutes);
app.use("/api/offerte-asta", offertaAstaRoutes);
app.use("/notifiche",       notificheRoutes);
app.use("/health", healthRoutes);

/**
 * 8) 404 handler
 */
app.use(notFoundHandler);

/**
 * 9) Error handler centralizzato
 */
app.use(errorHandler);

module.exports = app;

