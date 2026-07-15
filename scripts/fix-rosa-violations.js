/**
 * fix-rosa-violations.js
 * Scansiona tutte le rose e corregge le violazioni di limite per ruolo.
 * Per ogni eccesso:
 *   - Se ci sono slot FuoriRosa liberi: sposta un giocatore a caso in FuoriRosa
 *   - Altrimenti: invia email di warning al presidente e a tutti gli ADMIN
 */
require('dotenv').config();

const { PrismaClient } = require('@prisma/client');
const { PrismaPg }     = require('@prisma/adapter-pg');
const { sendEmailToUser, sendEmailTo } = require('../src/services/email.service');

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const ROLE_LABEL = { P: 'Portieri', D: 'Difensori', C: 'Centrocampisti', A: 'Attaccanti' };

async function main() {
  // Parametri di configurazione
  const paramRows  = await prisma.parametro.findMany();
  const params     = Object.fromEntries(paramRows.map(r => [r.chiave, r.valore]));

  const ROLE_MAX = {
    P: parseInt(params.rosa_min_portieri        || '3',  10),
    D: parseInt(params.rosa_min_difensori       || '8',  10),
    C: parseInt(params.rosa_min_centrocampisti  || '8',  10),
    A: parseInt(params.rosa_min_attaccanti      || '6',  10),
  };
  const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa || '5', 10);

  // Primo admin per adminId nei log
  const sysAdmin = await prisma.user.findFirst({
    where:   { role: 'ADMIN' },
    orderBy: { id: 'asc' },
    select:  { id: true, email: true, nickname: true },
  });
  if (!sysAdmin) throw new Error('Nessun utente ADMIN trovato nel DB.');

  // Tutti gli admin per le email di warning
  const admins = await prisma.user.findMany({
    where:  { role: 'ADMIN' },
    select: { id: true, email: true, nickname: true },
  });

  // Tutti i team con la rosa e il presidente
  const teams = await prisma.fantaTeam.findMany({
    include: {
      user:          { select: { id: true, email: true, nickname: true } },
      rosaGiocatori: {
        include: { giocatore: { select: { id: true, nome: true, ruolo: true } } },
      },
    },
  });

  let totalFix = 0;
  let totalWarn = 0;

  for (const team of teams) {
    const inRosa    = team.rosaGiocatori.filter(r => r.categoria === 'InRosa');
    const fuoriRosa = team.rosaGiocatori.filter(r => r.categoria === 'FuoriRosa');

    for (const [ruolo, max] of Object.entries(ROLE_MAX)) {
      // Pool di giocatori di questo ruolo in InRosa (array mutabile per evitare ripescaggi)
      const pool = inRosa.filter(r => r.giocatore.ruolo === ruolo);
      if (pool.length <= max) continue;

      const eccesso = pool.length - max;
      console.log(`\n[${team.nome}] Violazione ${ROLE_LABEL[ruolo]}: ${pool.length}/${max} (+${eccesso})`);

      for (let i = 0; i < eccesso; i++) {
        // Giocatore casuale tra quelli in eccesso
        const idx    = Math.floor(Math.random() * pool.length);
        const record = pool.splice(idx, 1)[0];

        if (fuoriRosa.length < maxFuoriRosa) {
          // ── Sposta in FuoriRosa ──────────────────────────────────────
          await prisma.rosaGiocatore.update({
            where: {
              fantaTeamId_giocatoreId: { fantaTeamId: team.id, giocatoreId: record.giocatoreId },
            },
            data: { categoria: 'FuoriRosa' },
          });
          fuoriRosa.push(record); // aggiorna conteggio locale

          await prisma.log.create({
            data: {
              azione:    'UPDATE',
              entita:    'rosaGiocatore',
              entitaId:  record.id,
              adminId:   sysAdmin.id,
              dettaglio: JSON.stringify({
                tipo:       'fix-rosa-violation',
                fantaTeam:  team.nome,
                giocatore:  record.giocatore.nome,
                ruolo,
                from:       'InRosa',
                to:         'FuoriRosa',
                motivo:     `Eccesso ${ROLE_LABEL[ruolo]}: era ${pool.length + 1}/${max}`,
              }),
            },
          });

          console.log(`  ✅ Spostato in FuoriRosa: ${record.giocatore.nome}`);
          totalFix++;

        } else {
          // ── Nessuno slot FuoriRosa — invio email di warning ──────────
          console.log(`  ⚠️  FuoriRosa piena (${fuoriRosa.length}/${maxFuoriRosa}) — invio email di warning`);

          const subject = `⚠️ Rosa non valida — ${team.nome}: ${ROLE_LABEL[ruolo]} in eccesso`;
          const html = `
            <p>La rosa del team <strong>${team.nome}</strong> ha più ${ROLE_LABEL[ruolo].toLowerCase()} del consentito in rosa:</p>
            <ul>
              <li>Giocatori: <strong>${pool.length + 1}/${max}</strong> ${ROLE_LABEL[ruolo].toLowerCase()} (eccesso: +${pool.length + 1 - max})</li>
              <li>Candidato da spostare: <strong>${record.giocatore.nome}</strong></li>
            </ul>
            <p>Gli slot Fuori Rosa sono esauriti (<strong>${fuoriRosa.length}/${maxFuoriRosa}</strong>).</p>
            <p>È necessario un intervento manuale dalla sezione <a href="/admin/rosa/${team.id}">gestione rosa</a>.</p>
          `;

          // Email al presidente
          if (team.user?.id) {
            await sendEmailToUser(team.user.id, subject, html);
          }

          // Email a tutti gli admin
          for (const admin of admins) {
            await sendEmailTo(admin.email, subject, html, admin.nickname);
          }

          totalWarn++;
        }
      }
    }
  }

  console.log(`\n── Completato ──`);
  console.log(`Spostamenti FuoriRosa: ${totalFix}`);
  console.log(`Warning email inviati: ${totalWarn}`);
}

main()
  .catch(e => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
