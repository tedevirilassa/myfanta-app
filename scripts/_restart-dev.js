'use strict';
// scripts/_restart-dev.js
// Killa il processo node sulla porta configurata e riavvia nodemon.
// Uso: npm run restart:dev

const { execSync, spawn } = require('child_process');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });

const PORT = process.env.PORT || 3000;

// ── Kill processo sulla porta ─────────────────────────────────────────────────
console.log(`[restart] Cerco processo sulla porta ${PORT}…`);
try {
  // Trova il PID in ascolto sulla porta e lo termina
  const result = execSync(
    `netstat -ano | findstr :${PORT} | findstr LISTENING`,
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
  );
  const lines = result.trim().split('\n');
  const pids = new Set();
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    const pid = parts[parts.length - 1];
    if (pid && /^\d+$/.test(pid) && pid !== '0') pids.add(pid);
  }
  if (pids.size > 0) {
    for (const pid of pids) {
      try {
        execSync(`taskkill /PID ${pid} /F`, { stdio: 'pipe' });
        console.log(`[restart] Terminato PID ${pid}`);
      } catch { /* già terminato */ }
    }
  } else {
    console.log('[restart] Nessun processo trovato sulla porta.');
  }
} catch {
  console.log('[restart] Nessun processo in ascolto sulla porta.');
}

// Breve pausa per liberare la porta
setTimeout(() => {
  console.log('[restart] Avvio nodemon…');
  const child = spawn(
    'npx', ['nodemon', 'src/server.js'],
    { stdio: 'inherit', shell: true, cwd: path.join(__dirname, '..') }
  );
  child.on('exit', (code) => process.exit(code ?? 0));
}, 800);
