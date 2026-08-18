// scripts/_tmp_correzione_scadenza.js
// Email di CORREZIONE esplicita: la scadenza offerte è OGGI martedì alle 23:00
// (non mercoledì). Termine offerte = SEMPRE 24h dopo il termine nomination.
// Uso: node scripts/_tmp_correzione_scadenza.js
'use strict';

require('dotenv').config();

const prisma = require('../src/lib/prisma');
const { sendNotifEmailToMany } = require('../src/services/email.service');

(async () => {
  const tutti = await prisma.user.findMany({
    where:  { isActive: true, fantaTeam: { isNot: null } },
    select: { id: true },
  });
  const ids = tutti.map(u => u.id);

  const subject = '⏰ CORREZIONE: scadenza offerte OGGI martedì alle 23:00 (non mercoledì)';

  const htmlContent = `
    <p>Ciao,</p>
    <p>
      nelle email precedenti è stata indicata per errore la scadenza delle offerte
      a <strong>mercoledì alle 23:00</strong>.
    </p>
    <p style="background:#dcfce7;border-left:4px solid #16a34a;padding:14px 16px;border-radius:6px;font-size:1rem;margin:20px 0;">
      ✅ Il termine <strong>corretto</strong> per inviare le offerte dell'asta in corso è
      <strong>OGGI, martedì 18/08, alle ore 23:00</strong>.
    </p>
    <p>
      Il termine delle offerte è <strong>sempre 24 ore dopo</strong> la chiusura delle
      nomination (le nomination di questa asta si sono chiuse lunedì alle 23:00).
    </p>
    <p style="color:#92400e;font-size:.85rem;">
      ⚠️ Se non hai ancora inviato le tue offerte, fallo entro le 23:00 di oggi.
    </p>
    <p>
      <a href="https://legamanageriale.it/fanta/nominations"
         style="display:inline-block;padding:11px 24px;background:#1a3a2a;color:#fff;
                border-radius:8px;text-decoration:none;font-weight:700;">
        🎯 Vai alle Nomination &amp; Offerte
      </a>
    </p>
  `;

  await sendNotifEmailToMany(ids, subject, htmlContent);
  console.log('[correzione] Email inviata a', ids.length, 'presidenti — scadenza corretta: martedì 18/08 alle 23:00');
  process.exit(0);
})().catch(err => {
  console.error('[correzione] Errore:', err);
  process.exit(1);
});
