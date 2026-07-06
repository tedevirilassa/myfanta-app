// src/controllers/snapshot-finanze.controller.js
// Gestione snapshot della situazione finanziaria (admin).

const snapshotSvc = require("../services/snapshot-finanze.service");

// ── GET /admin/snapshots-finanziari ────────────────────────────────────────────
async function listSnapshots(req, res) {
  try {
    const { stagione } = req.query;
    const snapshots = await snapshotSvc.listSnapshots(stagione || null);
    const stagioneCorrente = _stagioneDefault();

    res.render("admin/snapshots-finanziari", {
      snapshots,
      stagioneCorrente,
      stagioneFiltro: stagione || "",
      message: req.query.msg || null,
      error: req.query.err || null,
    });
  } catch (err) {
    console.error("[snapshots-finanziari] listSnapshots error:", err);
    res.render("admin/snapshots-finanziari", {
      snapshots: [],
      stagioneCorrente: _stagioneDefault(),
      stagioneFiltro: "",
      message: null,
      error: "Errore nel caricamento degli snapshot: " + err.message,
    });
  }
}

// ── POST /admin/snapshots-finanziari ──────────────────────────────────────────
async function creaSnapshot(req, res) {
  try {
    const { stagione, trigger, label, note } = req.body;
    if (!stagione || !trigger) {
      return res.redirect("/admin/snapshots-finanziari?err=" + encodeURIComponent("Stagione e trigger sono obbligatori"));
    }

    const snap = await snapshotSvc.creaSnapshot({
      stagione: stagione.trim(),
      trigger:  trigger.trim(),
      label:    label?.trim() || null,
      note:     note?.trim()  || null,
      adminId:  req.user?.id  || null,
    });

    const msg = `Snapshot creato (${snap.righe.length} team, trigger: ${snap.trigger})`;
    res.redirect("/admin/snapshots-finanziari?msg=" + encodeURIComponent(msg));
  } catch (err) {
    console.error("[snapshots-finanziari] creaSnapshot error:", err);
    res.redirect("/admin/snapshots-finanziari?err=" + encodeURIComponent("Errore: " + err.message));
  }
}

// ── POST /admin/snapshots-finanziari/:id/delete ──────────────────────────────
async function deleteSnapshot(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) throw new Error("ID non valido");
    await snapshotSvc.deleteSnapshot(id);
    res.redirect("/admin/snapshots-finanziari?msg=" + encodeURIComponent("Snapshot eliminato"));
  } catch (err) {
    console.error("[snapshots-finanziari] deleteSnapshot error:", err);
    res.redirect("/admin/snapshots-finanziari?err=" + encodeURIComponent("Errore: " + err.message));
  }
}

// ── GET /admin/snapshots-finanziari/:id ───────────────────────────────────────
async function getSnapshot(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) throw new Error("ID non valido");
    const snapshot = await snapshotSvc.getSnapshot(id);
    if (!snapshot) return res.status(404).send("Snapshot non trovato");
    res.render("admin/snapshot-dettaglio", { snapshot });
  } catch (err) {
    console.error("[snapshots-finanziari] getSnapshot error:", err);
    res.status(500).send("Errore: " + err.message);
  }
}

// ── GET /admin/snapshots-finanziari/api/list ──────────────────────────────────
// API JSON per dashboard / chart (nessuna autenticazione extra: già protetta da requireAdmin)
async function apiList(req, res) {
  try {
    const { stagione } = req.query;
    const snapshots = await snapshotSvc.listSnapshots(stagione || null);
    // Restituisce header + righe già ordinate per patrimonio
    res.json({ ok: true, snapshots });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}

// ── Helper ────────────────────────────────────────────────────────────────────
function _stagioneDefault() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1; // 1-based
  // stagione calcistica: da luglio in poi → anno/anno+1 (es. "2026/27")
  if (month >= 7) return `${year}/${String(year + 1).slice(2)}`;
  return `${year - 1}/${String(year).slice(2)}`;
}

module.exports = { listSnapshots, creaSnapshot, deleteSnapshot, getSnapshot, apiList };
