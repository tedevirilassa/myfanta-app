// src/controllers/proposte-riscatto.controller.js
'use strict';

const prisma              = require('../lib/prisma');
const parametriService    = require('../services/parametri.service');
const { logAction }       = require('../services/log.service');
const { modificaCreditiTeam, CAUSALI } = require('../services/finanze.service');
const { withMovimentoNotifiche }       = require('../services/notifiche-movimento.service');
const { sendNotifEmailToMany }         = require('../services/email.service');
const { createNotificaBanner }         = require('../services/notifiche.service');

function _stagione() {
  const d = new Date();
  const y = d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1;
  return `${y}-${y + 1}`;
}

function calcDataFine(dataStipula, durata, params) {
  const [mm, yyyy] = dataStipula.split('-').map(Number);
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
  const fineAnno = mm >= meseInizio ? yyyy + durata : yyyy + durata - 1;
  return String(meseInizio).padStart(2, '0') + '-' + fineAnno;
}

// ── Auto-expire proposte scadute ──────────────────────────────────────────────
async function processExpiredProposte(adminUserId = 1) {
  const now     = new Date();
  const scadute = await prisma.propostaRiscatto.findMany({
    where:   { status: 'PENDING', scadenzaAt: { lte: now } },
    include: {
      giocatore: { select: { nome: true } },
      fantaTeam: { select: { nome: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  for (const proposta of scadute) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.propostaRiscatto.update({
          where: { id: proposta.id },
          data:  { status: 'EXPIRED', updatedAt: now },
        });
        await tx.prelazione.update({
          where: { id: proposta.prelazioneId },
          data:  { stato: 'DECADUTA' },
        });
        await tx.log.create({
          data: {
            azione:    'UPDATE',
            entita:    'proposta_riscatto',
            entitaId:  proposta.id,
            dettaglio: JSON.stringify({
              tipo:           'riscatto-auto-scaduto',
              giocatoreNome:  proposta.giocatore.nome,
              fantaTeamNome:  proposta.fantaTeam.nome,
            }),
            adminId: adminUserId,
          },
        });
      });
      console.log(`[proposte-riscatto] SCADUTO: riscatto di ${proposta.giocatore.nome} per ${proposta.fantaTeam.nome}`);
    } catch (err) {
      console.error(`[proposte-riscatto] Errore auto-expire proposta ${proposta.id}:`, err.message);
    }
  }
}

// ── GET /fanta/proposte-riscatto ──────────────────────────────────────────────
async function showProposte(req, res) {
  try {
    await processExpiredProposte(req.user.id);

    const userId = req.user.id;
    const params = await parametriService.getAll();
    const durataMin = parseInt(params.contratto_durata_min || '1', 10);
    const durataMax = parseInt(params.contratto_durata_max || '3', 10);

    const proposte = await prisma.propostaRiscatto.findMany({
      where:   { userId },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, eta: true } } },
      orderBy: [{ status: 'asc' }, { scadenzaAt: 'asc' }],
    });

    let rosaInfo = null;
    if (proposte.some(p => p.status === 'PENDING') && req.user.fantaTeam) {
      const ftId       = req.user.fantaTeam.id;
      const rosaRecords = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId: ftId } });
      const inRosa     = rosaRecords.filter(r => r.categoria === 'InRosa').length;
      const fuoriRosa  = rosaRecords.filter(r => r.categoria === 'FuoriRosa').length;
      const u21        = rosaRecords.filter(r => r.categoria === 'U21').length;
      rosaInfo = {
        totale:       inRosa,
        maxTotale:    parseInt(params.rosa_max_giocatori || '25', 10),
        inRosa,
        fuoriRosa,
        maxFuoriRosa: parseInt(params.rosa_max_fuorirosa || '5', 10),
        u21,
        maxU21:       parseInt(params.rosa_max_under21   || '2', 10),
      };
    }

    res.render('fanta/proposte-riscatto', {
      currentUser: req.user,
      proposte,
      rosaInfo,
      durataMin,
      durataMax,
      error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
      message: req.query.message ? decodeURIComponent(req.query.message) : null,
    });
  } catch (err) {
    console.error('showProposte riscatto error:', err.message);
    res.redirect('/fanta/rose?error=' + encodeURIComponent('Errore caricamento proposte riscatto: ' + err.message));
  }
}

// ── POST /fanta/proposte-riscatto/:id/conferma ────────────────────────────────
async function confermaProposta(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent('ID non valido.'));

  try {
    await processExpiredProposte(req.user.id);

    const params       = await parametriService.getAll();
    const durataMin    = parseInt(params.contratto_durata_min || '1', 10);
    const durataMax    = parseInt(params.contratto_durata_max || '3', 10);
    const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa   || '5', 10);
    const maxU21       = parseInt(params.rosa_max_under21     || '2', 10);
    const maxTotale    = parseInt(params.rosa_max_giocatori   || '25', 10);

    const proposta = await prisma.propostaRiscatto.findUnique({
      where:   { id },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, valore: true, eta: true } } },
    });

    if (!proposta)                       return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent('Proposta non trovata.'));
    if (proposta.userId !== req.user.id) return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent('Non autorizzato.'));
    if (proposta.status !== 'PENDING')   return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent('Proposta non più modificabile.'));

    const durata    = parseInt(req.body.durataContratto, 10);
    const categoria = req.body.categoria;

    if (isNaN(durata) || durata < durataMin || durata > durataMax) {
      return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent(`Durata non valida (${durataMin}-${durataMax} anni).`));
    }
    const categorieLecite = ['InRosa', 'FuoriRosa', 'U21'];
    if (!categorieLecite.includes(categoria)) {
      return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent('Posizione rosa non valida.'));
    }

    const { fantaTeamId, giocatoreId } = proposta;

    // Verifica capienza rosa
    const rosaRecords = await prisma.rosaGiocatore.findMany({
      where:   { fantaTeamId },
      include: { giocatore: { select: { ruolo: true } } },
    });
    const inRosa    = rosaRecords.filter(r => r.categoria === 'InRosa').length;
    const fuoriRosa = rosaRecords.filter(r => r.categoria === 'FuoriRosa').length;
    const u21       = rosaRecords.filter(r => r.categoria === 'U21').length;

    if (inRosa >= maxTotale) {
      return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent(`Rosa piena (${inRosa}/${maxTotale}). Impossibile confermare.`));
    }
    if (categoria === 'FuoriRosa' && fuoriRosa >= maxFuoriRosa) {
      return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent(`Slot Fuori Rosa pieni (${fuoriRosa}/${maxFuoriRosa}).`));
    }
    if (categoria === 'U21' && u21 >= maxU21) {
      return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent(`Slot U21 pieni (${u21}/${maxU21}).`));
    }

    const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
    const ROLE_LABEL = { P: 'Portieri', D: 'Difensori', C: 'Centrocampisti', A: 'Attaccanti' };

    if (categoria === 'InRosa') {
      const ruolo       = proposta.giocatore.ruolo;
      const maxPerRuolo = ROLE_MAX[ruolo];
      if (maxPerRuolo !== undefined) {
        const countRuolo = rosaRecords.filter(r => r.categoria === 'InRosa' && r.giocatore?.ruolo === ruolo).length;
        if (countRuolo >= maxPerRuolo) {
          return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent(
            `Slot ${ROLE_LABEL[ruolo] || ruolo} esauriti (${countRuolo}/${maxPerRuolo}).`
          ));
        }
      }
    }

    if (categoria === 'U21') {
      const eta = proposta.giocatore.eta;
      if (eta == null || eta > 21) {
        return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent(
          `Il giocatore non è eleggibile per lo slot U21 (età: ${eta ?? '—'}).`
        ));
      }
    }

    const valoreG      = proposta.giocatore.valore ? Number(proposta.giocatore.valore) : null;
    const costoTotale  = Number(proposta.costoTotale);
    const stipendio    = Number(proposta.stipendio);
    const destinazione = req.user.nickname || req.user.email;
    const dataFine     = calcDataFine(proposta.dataStipula, durata, params);

    await withMovimentoNotifiche(async () => {
      await prisma.$transaction(async (tx) => {
        // 1. Invalida contratti precedenti
        await tx.contratto.updateMany({
          where: { giocatoreId, valido: true },
          data:  { valido: false },
        });

        // 2. Crea contratto
        const contratto = await tx.contratto.create({
          data: {
            tipo:              'Acquisto',
            dataStipula:       proposta.dataStipula,
            durataContratto:   durata,
            dataFine,
            giocatoreId,
            fantaTeamId,
            valoreGiocatore:   valoreG,
            importoOperazione: stipendio,
            prezzoAcquisto:    Number(proposta.prezzoRiscatto),
            provenienza:       'Riscatto',
            destinazione,
            valido:            true,
          },
        });

        // 3. RosaGiocatore
        await tx.rosaGiocatore.upsert({
          where:  { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId } },
          update: { categoria },
          create: { fantaTeamId, giocatoreId, categoria, stagione: _stagione() },
        });

        // 4. Aggiorna proposta → ACCEPTED
        await tx.propostaRiscatto.update({
          where: { id },
          data:  { status: 'ACCEPTED', durataContratto: durata, categoria, contrattoId: contratto.id, updatedAt: new Date() },
        });

        // 5. Prelazione → ESERCITATA
        await tx.prelazione.update({
          where: { id: proposta.prelazioneId },
          data:  { stato: 'ESERCITATA' },
        });

        // 6. Movimenti finanziari: crediti -= costoTotale, stipendi += stipendio
        await modificaCreditiTeam(tx, {
          fantaTeamId,
          deltaCrediti:  -costoTotale,
          deltaStipendi: +stipendio,
          causale:        CAUSALI.RISCATTO_PRELAZIONE,
          contesto: {
            contrattoId:   contratto.id,
            giocatoreNome: proposta.giocatore.nome,
            prezzoRiscatto: Number(proposta.prezzoRiscatto),
            stipendio,
            durata,
            categoria,
          },
          adminId:      req.user.id,
          checkCapienza: true,
        });

        // 7. Log
        await tx.log.create({
          data: {
            azione:    'CREATE',
            entita:    'contratto',
            entitaId:  contratto.id,
            dettaglio: JSON.stringify({
              tipo:            'riscatto-conferma-presidente',
              propostaId:      id,
              giocatoreId,
              giocatoreNome:   proposta.giocatore.nome,
              fantaTeamId,
              durataContratto: durata,
              categoria,
              dataFine,
              costoTotale,
            }),
            adminId: req.user.id,
          },
        });
      });
    });

    // Notifica a tutti gli altri presidenti attivi (fire-and-forget)
    try {
      const nomeGiocatore = proposta.giocatore.nome;
      const ruolo         = proposta.giocatore.ruolo || '';
      const squadra       = proposta.giocatore.squadra || '';
      const nomeTeam      = req.user.fantaTeam?.nome || req.user.nickname || 'Un presidente';

      const altriUtenti = await prisma.user.findMany({
        where: { isActive: true, id: { not: req.user.id }, fantaTeam: { isNot: null } },
        select: { id: true },
      });
      const altriIds = altriUtenti.map(u => u.id);

      const bannerMsg = `🔄 ${nomeTeam} ha riscattato ${nomeGiocatore} (${ruolo}) dalla Serie A`;
      for (const uid of altriIds) {
        createNotificaBanner(uid, bannerMsg, '/fanta/giocatori').catch(() => {});
      }

      const emailHtml = `
        <p>
          Il team <strong>${nomeTeam}</strong> ha esercitato il diritto di prelazione e
          riscattato <strong>${nomeGiocatore}</strong>
          ${squadra ? `(${ruolo} — ${squadra})` : `(${ruolo})`} dalla Serie A.
        </p>
        <p>Il giocatore è ora di proprietà di ${nomeTeam} e non è più disponibile per le nomination.</p>
      `;
      sendNotifEmailToMany(altriIds, `🔄 Riscatto: ${nomeGiocatore} → ${nomeTeam}`, emailHtml);
    } catch (notifErr) {
      console.error('[proposte-riscatto] Errore notifica altri presidenti:', notifErr.message);
    }

    return res.redirect('/fanta/proposte-riscatto?message=' + encodeURIComponent(
      `${proposta.giocatore.nome} riscattato con successo — ${durata} ann${durata === 1 ? 'o' : 'i'}, posizione: ${categoria}.`
    ));
  } catch (err) {
    console.error('confermaProposta riscatto error:', err.message);
    return res.redirect('/fanta/proposte-riscatto?error=' + encodeURIComponent('Errore: ' + err.message));
  }
}

module.exports = { showProposte, confermaProposta, processExpiredProposte };
