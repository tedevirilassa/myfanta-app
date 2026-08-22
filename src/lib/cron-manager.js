// src/lib/cron-manager.js
// Registro centralizzato dei job cron.
// Ogni job registra ID, etichetta, descrizione e espressione di default.
// Le espressioni custom sono storicizzate in `parametri` (chiave: cron_expr_{id}).
// Supporta reschedule live senza restart.
'use strict';

const cron   = require('node-cron');
const prisma = require('./prisma');

const PARAM_PREFIX = 'cron_expr_';

// { id -> { label, desc, defaultExpr, expr, task, runFn } }
const _registry = {};

// Espressioni custom lette da DB al boot
let _customExprs = {};
let _initialized = false;

// Job attualmente in esecuzione manuale nello stesso processo (guard anti-doppio)
const _runningJobs = new Set();

/**
 * Da chiamare UNA volta, prima di qualsiasi schedule().
 * Legge tutte le chiavi cron_expr_* dalla tabella parametri.
 */
async function init() {
  const rows = await prisma.parametro.findMany({
    where: { chiave: { startsWith: PARAM_PREFIX } },
  });
  for (const r of rows) {
    const id = r.chiave.slice(PARAM_PREFIX.length);
    _customExprs[id] = r.valore;
  }
  _initialized = true;
}

/**
 * Registra e avvia un job cron.
 * Da chiamare DOPO init().
 */
function schedule(id, defaultExpr, label, desc, runFn) {
  if (!_initialized) {
    console.warn(`[cron-manager] init() non chiamato prima di schedule('${id}') — uso default expr`);
  }
  const expr = (_customExprs[id] && cron.validate(_customExprs[id]))
    ? _customExprs[id]
    : defaultExpr;

  const task = cron.schedule(expr, runFn, { timezone: 'Europe/Rome' });
  _registry[id] = { label, desc, defaultExpr, expr, task, runFn };
}

/**
 * Ritorna snapshot del registro per la UI admin.
 */
function getAll() {
  return Object.entries(_registry).map(([id, info]) => ({
    id,
    label:       info.label,
    desc:        info.desc,
    defaultExpr: info.defaultExpr,
    expr:        info.expr,
    isCustom:    info.expr !== info.defaultExpr,
  }));
}

/**
 * Salva una nuova espressione su DB e ricarica il task live.
 * Lancia eccezione se l'espressione non è valida o il job è sconosciuto.
 */
async function setExpr(id, newExpr) {
  if (!_registry[id]) throw new Error(`Job sconosciuto: ${id}`);
  if (!cron.validate(newExpr)) throw new Error(`Espressione cron non valida: "${newExpr}"`);

  const info = _registry[id];

  // Persisti su DB
  await prisma.parametro.upsert({
    where:  { chiave: PARAM_PREFIX + id },
    create: {
      chiave:      PARAM_PREFIX + id,
      valore:      newExpr,
      descrizione: `Override espressione cron: ${info.label}`,
    },
    update: { valore: newExpr },
  });

  // Riavvia il task live
  info.task.stop();
  const newTask = cron.schedule(newExpr, info.runFn, { timezone: 'Europe/Rome' });
  info.task = newTask;
  info.expr = newExpr;
  _customExprs[id] = newExpr;
}

/**
 * Ripristina l'espressione di default (rimuove l'override da DB).
 */
async function resetExpr(id) {
  if (!_registry[id]) throw new Error(`Job sconosciuto: ${id}`);

  const info = _registry[id];

  await prisma.parametro.deleteMany({ where: { chiave: PARAM_PREFIX + id } });

  info.task.stop();
  const newTask = cron.schedule(info.defaultExpr, info.runFn, { timezone: 'Europe/Rome' });
  info.task = newTask;
  info.expr = info.defaultExpr;
  delete _customExprs[id];
}

/**
 * Esegue manualmente un job registrato (pulsante "Avvia ora" da admin).
 * Lancia la stessa runFn usata dal cron, senza dipendere dalla cadenza.
 * Guard anti-concorrenza: se il job è già in esecuzione nello stesso processo
 * ritorna { skipped: true, reason } senza eseguirlo di nuovo.
 * Eventuali errori della runFn vengono propagati al chiamante (controller).
 */
async function runNow(id, opts = {}) {
  if (!_registry[id]) throw new Error(`Job sconosciuto: ${id}`);
  if (_runningJobs.has(id)) {
    return { skipped: true, reason: 'job già in esecuzione in questo processo' };
  }

  _runningJobs.add(id);
  try {
    const info = _registry[id];
    const res = await info.runFn(opts);
    return res === undefined ? { ok: true } : res;
  } finally {
    _runningJobs.delete(id);
  }
}

module.exports = { init, schedule, getAll, setExpr, resetExpr, runNow };
