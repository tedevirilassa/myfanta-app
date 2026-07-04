'use strict';

// src/lib/logger.js
// Logger minimalista: scrive su logs/app-YYYY-MM-DD.log e (opzionalmente) su console.
// Uso: const logger = require('./logger'); logger.info('msg'); logger.error('msg', err);

const fs   = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '../../logs');

function getLogFile() {
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  return path.join(LOG_DIR, `app-${date}.log`);
}

function ensureDir() {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
}

function formatLine(level, args) {
  const ts  = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Rome' }).replace(' ', 'T');
  const msg = args.map(a => {
    if (a instanceof Error) return `${a.message}\n${a.stack}`;
    if (typeof a === 'object' && a !== null) {
      try { return JSON.stringify(a); } catch { return String(a); }
    }
    return String(a);
  }).join(' ');
  return `[${ts}] [${level}] ${msg}\n`;
}

function write(level, args) {
  ensureDir();
  const line = formatLine(level, args);
  try {
    fs.appendFileSync(getLogFile(), line);
  } catch { /* ignore write errors */ }
}

const logger = {
  info:  (...args) => write('INFO',  args),
  warn:  (...args) => write('WARN',  args),
  error: (...args) => write('ERROR', args),
  debug: (...args) => write('DEBUG', args),
};

// Intercetta console.log / console.error / console.warn globalmente
// in modo che tutto il codice esistente scriva sul file senza modifiche.
const _origLog   = console.log.bind(console);
const _origWarn  = console.warn.bind(console);
const _origError = console.error.bind(console);

console.log   = (...args) => { write('INFO',  args); };
console.warn  = (...args) => { write('WARN',  args); };
console.error = (...args) => { write('ERROR', args); };

// Mantieni un metodo per loggare SOLO su console (utile per startup message)
logger.stdout = (...args) => _origLog(...args);

module.exports = logger;
