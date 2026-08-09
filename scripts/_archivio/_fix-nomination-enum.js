require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: false });
async function run() {
  await pool.query("ALTER TYPE \"NominationStatus\" ADD VALUE IF NOT EXISTS 'CANCELLED'");
  const r = await pool.query("SELECT enumlabel FROM pg_enum e JOIN pg_type t ON e.enumtypid=t.oid WHERE t.typname='NominationStatus'");
  console.log('NominationStatus values:', r.rows.map(x => x.enumlabel));
  await pool.end();
}
run().catch(e => { console.error('ERR:', e.message); process.exit(1); });
