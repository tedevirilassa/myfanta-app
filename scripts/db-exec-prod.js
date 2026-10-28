/**
 * scripts/db-exec-prod.js
 *
 * Esegue un file .sql sul database di PRODUZIONE aprendo un tunnel SSH verso
 * il server (stessa tecnica di backup-db.js / sync-to-prod.js).
 *
 * Serve perché in locale (cartella di produzione) DATABASE_URL punta a
 * localhost:5432, che esiste solo SUL server: da qui si passa dal tunnel.
 *
 * Uso:
 *   node scripts/db-exec-prod.js prisma/migrations/20261028150000_scambio_p2p/migration.sql ^
 *        --migration-name 20261028150000_scambio_p2p
 *
 *   node scripts/db-exec-prod.js <file.sql> --dry-run     → esegue e fa ROLLBACK
 *   node scripts/db-exec-prod.js <file.sql> --force       → riapplica anche se già registrata
 *
 * Con --migration-name:
 *   - calcola lo sha256 del file (stesso checksum usato da Prisma),
 *   - esegue lo SQL e registra la migration in `_prisma_migrations`
 *     con `applied_steps_count = 0` (equivalente a `prisma migrate resolve --applied`).
 *
 * Variabili .env:
 *   DATABASE_URL_PROD (opzionale; se assente si usa DATABASE_URL)
 *   PROD_SSH_HOST / PROD_SSH_PORT / PROD_SSH_USER / PROD_SSH_PASSWORD
 */
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const fs     = require('fs');
const path   = require('path');
const net    = require('net');
const crypto = require('crypto');
const { Client } = require('ssh2');
const { Pool }   = require('pg');

const TUNNEL_PORT    = 5456;  // 5454 = sync-to-prod, 5455 = backup-db
const REMOTE_DB_HOST = process.env.PROD_DB_REMOTE_HOST || 'localhost';
const REMOTE_DB_PORT = 5432;

const SSH_HOST = process.env.PROD_SSH_HOST || 'fantaserver';
const SSH_PORT = parseInt(process.env.PROD_SSH_PORT || '22', 10);
const SSH_USER = process.env.PROD_SSH_USER || 'fantauser';
const SSH_PASS = process.env.PROD_SSH_PASSWORD;

// ─── Argomenti ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const dryRun        = args.includes('--dry-run');
const force         = args.includes('--force');
const migNameIdx    = args.indexOf('--migration-name');
const migrationName = migNameIdx >= 0 ? args[migNameIdx + 1] : null;

if (!file) {
  console.error('Uso: node scripts/db-exec-prod.js <file.sql> [--migration-name <nome>] [--dry-run] [--force]');
  process.exit(1);
}
if (!SSH_PASS) { console.error('PROD_SSH_PASSWORD mancante in .env'); process.exit(1); }

const sqlPath = path.resolve(file);
if (!fs.existsSync(sqlPath)) { console.error('File SQL non trovato: ' + sqlPath); process.exit(1); }

const sqlBytes  = fs.readFileSync(sqlPath);
const sql       = sqlBytes.toString('utf8');
const checksum  = crypto.createHash('sha256').update(sqlBytes).digest('hex');

const dbUrl = process.env.DATABASE_URL_PROD || process.env.DATABASE_URL;
if (!dbUrl) { console.error('DATABASE_URL / DATABASE_URL_PROD mancante in .env'); process.exit(1); }

function tunnelUrl() {
  const u = new URL(dbUrl);
  u.hostname = '127.0.0.1';
  u.port     = String(TUNNEL_PORT);
  return u.toString();
}

function startTunnel() {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const server = net.createServer((socket) => {
      conn.forwardOut('127.0.0.1', 0, REMOTE_DB_HOST, REMOTE_DB_PORT, (err, channel) => {
        if (err) { socket.destroy(); return; }
        socket.pipe(channel).pipe(socket);
        socket.on('error',  () => channel.destroy());
        channel.on('error', () => socket.destroy());
        channel.on('close', () => socket.destroy());
        socket.on('close', () => channel.destroy());
      });
    });
    server.on('error', reject);
    conn.on('ready', () => server.listen(TUNNEL_PORT, '127.0.0.1', () => resolve({ conn, server })));
    conn.on('error', (e) => { server.close(); reject(e); });
    conn.connect({ host: SSH_HOST, port: SSH_PORT, username: SSH_USER, password: SSH_PASS, readyTimeout: 20000 });
  });
}

(async () => {
  const parsed = new URL(dbUrl);
  console.log(`[db-exec] file: ${path.relative(process.cwd(), sqlPath)}`);
  console.log(`[db-exec] target: ${parsed.pathname.replace('/', '')} su ${SSH_HOST} (user ${SSH_USER})`);
  if (migrationName) console.log(`[db-exec] migration: ${migrationName} (sha256 ${checksum.slice(0, 12)}…)`);
  if (dryRun) console.log('[db-exec] DRY-RUN: le modifiche verranno annullate con ROLLBACK');

  const tunnel = await startTunnel();
  const pool   = new Pool({ connectionString: tunnelUrl(), ssl: false });

  try {
    // ── Stato attuale ────────────────────────────────────────────────────────
    const hasMigrationsTable = (await pool.query(
      `select 1 from information_schema.tables where table_schema='public' and table_name='_prisma_migrations'`
    )).rowCount > 0;

    if (migrationName && hasMigrationsTable) {
      const gia = await pool.query(
        `select applied_steps_count, finished_at from _prisma_migrations where migration_name = $1`,
        [migrationName]
      );
      if (gia.rowCount > 0 && !force) {
        console.log(`[db-exec] migration già registrata (${migrationName}) — nulla da fare. Usa --force per riapplicare.`);
        await pool.end(); tunnel.server.close(); tunnel.conn.end();
        process.exit(0);
      }
    }

    // ── Esecuzione in transazione ────────────────────────────────────────────
    const client = await pool.connect();
    let esito = 'OK';
    try {
      await client.query('BEGIN');
      await client.query(sql);

      if (migrationName && hasMigrationsTable) {
        await client.query('DELETE FROM _prisma_migrations WHERE migration_name = $1', [migrationName]);
        await client.query(
          `INSERT INTO _prisma_migrations
             (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
           VALUES ($1, $2, now(), $3, NULL, NULL, now(), 0)`,
          [crypto.randomUUID(), checksum, migrationName]
        );
      }

      if (dryRun) {
        await client.query('ROLLBACK');
        esito = 'DRY-RUN (rollback)';
      } else {
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    console.log(`[db-exec] ${esito}`);

    // ── Verifica ─────────────────────────────────────────────────────────────
    const tabelle = await pool.query(`
      select table_name from information_schema.tables
      where table_schema='public'
        and table_name in ('scambi','scambio_lati','scambio_movimenti')
      order by table_name`);
    if (tabelle.rowCount) console.log('[db-exec] tabelle scambio presenti: ' + tabelle.rows.map(r => r.table_name).join(', '));

    if (migrationName && hasMigrationsTable) {
      const rec = await pool.query(
        `select migration_name, applied_steps_count, finished_at from _prisma_migrations where migration_name = $1`,
        [migrationName]
      );
      console.log('[db-exec] riga _prisma_migrations: ' + (rec.rowCount ? JSON.stringify(rec.rows[0]) : 'assente'));
    }
  } finally {
    await pool.end().catch(() => {});
    tunnel.server.close();
    tunnel.conn.end();
  }
})().catch((err) => {
  console.error('[db-exec] ERRORE:', err.message);
  process.exit(1);
});
