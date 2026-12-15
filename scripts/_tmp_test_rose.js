// Test read-only: sezione "Giocatori In Rosa a <data>" nella pagina Rose (visibile a tutti)
require('dotenv').config();
const ejs = require('ejs');
const fs = require('fs');
const prisma = require('../src/lib/prisma');
const fantaCtrl = require('../src/controllers/fanta.controller');

(async () => {
  const giulio = await prisma.user.findUnique({ where: { id: 6 }, select: { id: true, nickname: true, email: true, role: true, fantaTeam: { select: { id: true, nome: true } } } });
  let cap = null;
  const req = { user: giulio, params: {}, query: {}, path: '/fanta/rose', originalUrl: '/fanta/rose', headers: {}, protocol: 'http', get: () => 'localhost:3000' };
  const res = { render: (v, l) => { cap = { v, l }; }, redirect: (u) => console.log('REDIRECT', u), status() { return this; }, json() {}, send() {} };
  await fantaCtrl.showRose(req, res);
  const L = cap.l || {};
  console.log(`view=${cap.v} · squadre=${L.roseData?.length} · decorrenzaLabel=${L.decorrenzaLabel}`);
  (L.roseData || []).filter(t => t.inArrivo && t.inArrivo.length > 0)
    .forEach(t => console.log(`  ${t.nome} (${t.presidente}) → ${t.inArrivo.map(a => `${a.giocatore.nome} [${a.giocatore.ruolo}] ${a.offerta} M ${a.categoria} dal ${a.decorrenzaStr}`).join(' | ')}`));
  try {
    const html = ejs.render(fs.readFileSync('src/views/fanta/rose.ejs', 'utf8'), L, { filename: 'src/views/fanta/rose.ejs' });
    console.log(`render OK (${html.length} char) · "Giocatori In Rosa a 01/01/2027": ${html.includes('Giocatori In Rosa a 01/01/2027')} · "🔒 in arrivo": ${html.includes('🔒 in arrivo')} · Drobnic: ${html.includes('Drobnic')} · Robinson: ${html.includes('Robinson')}`);
  } catch (e) { console.log('ERRORE RENDER:', e.message); }
  await prisma.$disconnect();
  process.exit(0);
})().catch(e => { console.error('ERRORE:', e.message); process.exit(1); });
