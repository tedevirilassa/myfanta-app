// src/controllers/asta-assignment.controller.js
'use strict';

const prisma               = require('../lib/prisma');
const parametriService     = require('../services/parametri.service');
const { logAction, sfRollbackSQL } = require('../services/log.service');
const { computeAssignments } = require('../services/asta-assignment.service');

// ── Helper: determina lo stipendio percentuale dalla data asta ────────────────
function getStipendioParam(auctionDate, params) {
  const mm = new Date(auctionDate).getMonth() + 1; // 1-12
  const invI = parseInt((params.mercato_invernale_inizio || '01-01').split('-')[1], 10) || 1;
  const invF = parseInt((params.mercato_invernale_fine   || '15-02').split('-')[1], 10) || 2;
  const isInvernale = mm >= invI && mm <= invF;
  return isInvernale
    ? parseFloat(params.stipendio_percentuale_invernale || '0.05')
    : parseFloat(params.stipendio_percentuale           || '0.10');
}

// ── Helper: calcola data fine contratto (stesso algoritmo di saveNuovoContratto) ──
function calcDataFine(auctionDate, durata, params) {
  const d = new Date(auctionDate);
  const mm   = d.getMonth() + 1;
  const yyyy = d.getFullYear();
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
  const fineAnno = mm >= meseInizio ? yyyy + durata : yyyy + durata - 1;
  return String(meseInizio).padStart(2, '0') + '-' + fineAnno;
}

// ── GET /admin/asta/:auctionDate/assegna ─────────────────────────────────────
async function showAssegna(req, res) {
  try {
    const auctionDate = new Date(req.params.auctionDate);
    if (isNaN(auctionDate.getTime())) {
      return res.redirect('/admin/pannello?error=' + encodeURIComponent('Data asta non valida.'));
    }

    const params        = await parametriService.getAll();
    const stipendioPct  = getStipendioParam(auctionDate, params);

    // Nomination per questa asta
    const nominations = await prisma.nomination.findMany({
      where:   { auctionDate, status: { not: 'CANCELLED' } },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } } },
      orderBy: { createdAt: 'asc' },
    });

    if (nominations.length === 0) {
      return res.redirect('/admin/pannello?error=' + encodeURIComponent('Nessuna nomination per questa data.'));
    }

    // Tutte le offerte rivelate per questa asta
    const offerteRaw = await prisma.offertaAsta.findMany({
      where:   { auctionDate, revealed: true },
      include: {
        user:     { select: { id: true, nickname: true, email: true, fantaTeam: { select: { id: true, nome: true } } } },
        giocatore: { select: { nome: true } },
      },
      orderBy: { importo: 'desc' },
    });

    // Aggiungi offerte virtuali (nominanti senza offerta → valore base)
    const allOfferte = [...offerteRaw];
    for (const nom of nominations) {
      const teamId = nom.user?.fantaTeam?.id ?? null; // correggiamo: carica user nomination
    }

    // Ricarica nominations con user incluso
    const nominationsWithUser = await prisma.nomination.findMany({
      where:   { auctionDate, status: { not: 'CANCELLED' } },
      include: {
        giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
        user:      { select: { id: true, nickname: true, email: true, fantaTeam: { select: { id: true, nome: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Offerte virtuali per chi non ha inviato offerta
    const offerteTeamIds = new Set(offerteRaw.map(o => `${o.giocatoreId}_${o.fantaTeamId}`));
    for (const nom of nominationsWithUser) {
      const ftId = nom.user?.fantaTeam?.id;
      if (!ftId) continue;
      const key = `${nom.giocatoreId}_${ftId}`;
      if (!offerteTeamIds.has(key)) {
        const valoreBase = nom.giocatore.valore ? Number(nom.giocatore.valore) : 0;
        allOfferte.push({
          id:          null,
          giocatoreId: nom.giocatoreId,
          fantaTeamId: ftId,
          importo:     valoreBase,
          priorita:    null,
          revealed:    true,
          createdAt:   new Date(0),
          _isVirtual:  true,
          user:        nom.user,
          giocatore:   nom.giocatore,
        });
      }
    }

    // VMR tiebreaker (stesso calcolo di nomination.controller)
    const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
    const bidderFtIds = [...new Set(allOfferte.map(o => o.fantaTeamId).filter(Boolean))];
    const vmrMap = {};
    if (bidderFtIds.length > 0) {
      const squads = await prisma.contratto.findMany({
        where:   { fantaTeamId: { in: bidderFtIds }, valido: true },
        include: { giocatore: { select: { ruolo: true, quotazioni: { orderBy: { createdAt: 'desc' }, take: 1, select: { valore: true } } } } },
      });
      const totals = {};
      squads.forEach(c => {
        const key = `${c.fantaTeamId}_${c.giocatore.ruolo}`;
        totals[key] = (totals[key] || 0) + (c.giocatore.quotazioni[0]?.valore ? Number(c.giocatore.quotazioni[0].valore) : 0);
      });
      bidderFtIds.forEach(ftId => {
        vmrMap[ftId] = {};
        ['P', 'D', 'C', 'A'].forEach(r => {
          vmrMap[ftId][r] = (totals[`${ftId}_${r}`] || 0) / (ROLE_MAX[r] || 1);
        });
      });
    }

    const playerRoles = {};
    nominationsWithUser.forEach(n => { playerRoles[n.giocatoreId] = n.giocatore.ruolo; });

    // Raggruppa e ordina offerte per giocatore
    const grouped = {};
    allOfferte.forEach(o => {
      if (!grouped[o.giocatoreId]) grouped[o.giocatoreId] = [];
      grouped[o.giocatoreId].push({
        ...o,
        importo:       Number(o.importo),
        _vmr:          vmrMap[o.fantaTeamId]?.[playerRoles[o.giocatoreId]] ?? Infinity,
        presidenteNome: o.user?.nickname || o.user?.email || '?',
        teamNome:       o.user?.fantaTeam?.nome || '?',
        giocatoreNome:  o.giocatore?.nome || '?',
      });
    });
    Object.values(grouped).forEach(grp => {
      grp.sort((a, b) => {
        const dImp = b.importo - a.importo;
        if (dImp !== 0) return dImp;
        const dVmr = a._vmr - b._vmr;
        if (Math.abs(dVmr) > 0.0001) return dVmr;
        return new Date(a.createdAt) - new Date(b.createdAt);
      });
    });

    const offertePerGiocatore = new Map(Object.entries(grouped).map(([k, v]) => [parseInt(k), v]));

    // SF crediti per fantaTeamId
    const sfRecords = await prisma.situazioneFinanziaria.findMany({
      where: { fantaTeamId: { in: bidderFtIds } },
    });
    const sfMap     = new Map(sfRecords.map(sf => [sf.fantaTeamId, sf]));
    const sfCrediti = new Map(sfRecords.map(sf => [sf.fantaTeamId, Number(sf.crediti)]));

    // Esegui algoritmo
    const { assignments, cascadeLog } = computeAssignments(
      nominationsWithUser, offertePerGiocatore, sfCrediti, stipendioPct
    );

    // Arricchisci risultati per la view
    const risultati = nominationsWithUser.map(nom => {
      const gId   = nom.giocatoreId;
      const asgn  = assignments.get(gId);
      const stipendio = asgn ? Math.round(asgn.importo * stipendioPct * 100) / 100 : 0;
      const cTot      = asgn ? Math.round(asgn.importo * (1 + stipendioPct) * 100) / 100 : 0;
      const pool      = offertePerGiocatore.get(gId) || [];
      return {
        nomination: nom,
        giocatore:  nom.giocatore,
        asgn,          // offerta vincente (o null)
        stipendio,
        cTot,
        pool,          // tutte le offerte ordinate
        assegnato: !!asgn,
      };
    });

    // Riepilogo budget per presidente
    const budgetMap = new Map(); // fantaTeamId -> { presidenteNome, teamNome, crediti, impegno, wins }
    for (const ris of risultati) {
      if (!ris.asgn) continue;
      const ftId = ris.asgn.fantaTeamId;
      if (!budgetMap.has(ftId)) {
        budgetMap.set(ftId, {
          presidenteNome: ris.asgn.presidenteNome,
          teamNome:       ris.asgn.teamNome,
          crediti:        sfCrediti.get(ftId) ?? 0,
          impegno:        0,
          wins:           [],
        });
      }
      const b = budgetMap.get(ftId);
      b.impegno = Math.round((b.impegno + ris.cTot) * 100) / 100;
      b.wins.push(ris.giocatore.nome);
    }

    // Verifica se l'asta è già stata applicata (proposte pending presenti)
    const proposteAttive = await prisma.propostaContrattoAsta.findMany({
      where:   { auctionDate, status: 'PENDING' },
      include: { giocatore: { select: { id: true, nome: true } }, fantaTeam: { select: { nome: true } } },
      orderBy: { createdAt: 'asc' },
    }).catch(() => []);

    const giaApplicata = proposteAttive.length > 0 ||
      !!(await prisma.propostaContrattoAsta.findFirst({
        where: { auctionDate, status: { not: 'PENDING' } },
      }).catch(() => null));

    const auctionDateISO = encodeURIComponent(auctionDate.toISOString());

    // Presidenti con team per il form offerta manuale
    const presidenti = await prisma.user.findMany({
      where:  { isActive: true, fantaTeam: { isNot: null } },
      select: { id: true, nickname: true, email: true, fantaTeam: { select: { nome: true } } },
      orderBy: { nickname: 'asc' },
    });

    res.render('admin/asta-assegna', {
      currentUser: req.user,
      auctionDate,
      auctionDateISO,
      auctionDateStr: auctionDate.toLocaleDateString('it-IT', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' }),
      stipendioPct,
      risultati,
      cascadeLog,
      budgetSummary: [...budgetMap.values()],
      giaApplicata,
      proposteAttive,
      presidenti,
      nominationsForForm: nominations,
      error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
      message: req.query.message ? decodeURIComponent(req.query.message) : null,
    });
  } catch (err) {
    console.error('showAssegna error:', err.message, err.stack);
    res.redirect('/admin/pannello?error=' + encodeURIComponent('Errore calcolo assegnazioni: ' + err.message));
  }
}

function _formatDataStipula(d) {
  const mm   = String(new Date(d).getMonth() + 1).padStart(2, '0');
  const yyyy = new Date(d).getFullYear();
  return `${mm}-${yyyy}`;
}

// ── POST /admin/asta/:auctionDate/assegna ─────────────────────────────────────
async function applyAssegna(req, res) {
  const auctionDate = new Date(req.params.auctionDate);
  if (isNaN(auctionDate.getTime())) {
    return res.redirect('/admin/pannello?error=' + encodeURIComponent('Data asta non valida.'));
  }

  try {
    const params       = await parametriService.getAll();
    const stipendioPct = getStipendioParam(auctionDate, params);
    const dataStipula  = _formatDataStipula(auctionDate);
    const dataFine     = calcDataFine(auctionDate, 1, params);
    const meseInizio   = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
    const mm2          = new Date(auctionDate).getMonth() + 1;
    const yyyy2        = new Date(auctionDate).getFullYear();
    const annoStagInizio = mm2 >= meseInizio ? yyyy2 : yyyy2 - 1;
    const stagione       = `${annoStagInizio}-${annoStagInizio + 1}`;

    // Ricarica nomination con user
    const nominationsWithUser = await prisma.nomination.findMany({
      where:   { auctionDate, status: { not: 'CANCELLED' } },
      include: {
        giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
        user:      { select: { id: true, nickname: true, email: true, fantaTeam: { select: { id: true, nome: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const offerteRaw = await prisma.offertaAsta.findMany({
      where:   { auctionDate, revealed: true },
      include: {
        user:      { select: { id: true, nickname: true, email: true, fantaTeam: { select: { id: true, nome: true } } } },
        giocatore: { select: { nome: true } },
      },
      orderBy: { importo: 'desc' },
    });

    // Offerte virtuali
    const allOfferte = [...offerteRaw];
    const offerteTeamIds = new Set(offerteRaw.map(o => `${o.giocatoreId}_${o.fantaTeamId}`));
    for (const nom of nominationsWithUser) {
      const ftId = nom.user?.fantaTeam?.id;
      if (!ftId) continue;
      const key = `${nom.giocatoreId}_${ftId}`;
      if (!offerteTeamIds.has(key)) {
        allOfferte.push({
          id: null, giocatoreId: nom.giocatoreId, fantaTeamId: ftId,
          userId: nom.user?.id,                 // ← aggiunto per evitare undefined
          importo: nom.giocatore.valore ? Number(nom.giocatore.valore) : 0,
          priorita: null, revealed: true, createdAt: new Date(0), _isVirtual: true,
          user: nom.user, giocatore: nom.giocatore,
        });
      }
    }

    // VMR
    const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
    const bidderFtIds = [...new Set(allOfferte.map(o => o.fantaTeamId).filter(Boolean))];
    const vmrMap = {};
    if (bidderFtIds.length > 0) {
      const squads = await prisma.contratto.findMany({
        where: { fantaTeamId: { in: bidderFtIds }, valido: true },
        include: { giocatore: { select: { ruolo: true, quotazioni: { orderBy: { createdAt: 'desc' }, take: 1, select: { valore: true } } } } },
      });
      const totals = {};
      squads.forEach(c => {
        const key = `${c.fantaTeamId}_${c.giocatore.ruolo}`;
        totals[key] = (totals[key] || 0) + (c.giocatore.quotazioni[0]?.valore ? Number(c.giocatore.quotazioni[0].valore) : 0);
      });
      bidderFtIds.forEach(ftId => {
        vmrMap[ftId] = {};
        ['P', 'D', 'C', 'A'].forEach(r => { vmrMap[ftId][r] = (totals[`${ftId}_${r}`] || 0) / (ROLE_MAX[r] || 1); });
      });
    }
    const playerRoles = {};
    nominationsWithUser.forEach(n => { playerRoles[n.giocatoreId] = n.giocatore.ruolo; });

    const grouped = {};
    allOfferte.forEach(o => {
      if (!grouped[o.giocatoreId]) grouped[o.giocatoreId] = [];
      grouped[o.giocatoreId].push({
        ...o, importo: Number(o.importo),
        _vmr:          vmrMap[o.fantaTeamId]?.[playerRoles[o.giocatoreId]] ?? Infinity,
        presidenteNome: o.user?.nickname || o.user?.email || '?',
        teamNome:       o.user?.fantaTeam?.nome || '?',
        giocatoreNome:  o.giocatore?.nome || '?',
      });
    });
    Object.values(grouped).forEach(grp => {
      grp.sort((a, b) => {
        const dImp = b.importo - a.importo; if (dImp !== 0) return dImp;
        const dVmr = a._vmr - b._vmr;      if (Math.abs(dVmr) > 0.0001) return dVmr;
        return new Date(a.createdAt) - new Date(b.createdAt);
      });
    });
    const offertePerGiocatore = new Map(Object.entries(grouped).map(([k, v]) => [parseInt(k), v]));

    const sfRecords = await prisma.situazioneFinanziaria.findMany({
      where: { fantaTeamId: { in: bidderFtIds } },
    });
    const sfMap     = new Map(sfRecords.map(sf => [sf.fantaTeamId, sf]));
    const sfCrediti = new Map(sfRecords.map(sf => [sf.fantaTeamId, Number(sf.crediti)]));

    const { assignments } = computeAssignments(nominationsWithUser, offertePerGiocatore, sfCrediti, stipendioPct);

    // Scadenza proposte: auctionDate + 7 giorni
    const scadenzaAt = new Date(auctionDate);
    scadenzaAt.setDate(scadenzaAt.getDate() + 7);

    // Controlla idempotenza — proposte già create per questa asta
    const existingProposte = await prisma.propostaContrattoAsta.findMany({
      where:  { auctionDate },
      select: { giocatoreId: true },
    }).catch(() => []);
    const alreadyProposed = new Set(existingProposte.map(p => p.giocatoreId));

    const errors = [];
    let applicati = 0;

    for (const [gId, offer] of assignments) {
      if (alreadyProposed.has(gId)) continue;

      const nom       = nominationsWithUser.find(n => n.giocatoreId === gId);
      const giocatore = nom?.giocatore;
      if (!giocatore) { errors.push(`Giocatore ${gId}: nomination non trovata`); continue; }

      const sf = sfMap.get(offer.fantaTeamId);
      if (!sf) { errors.push(`SF mancante per team ${offer.teamNome}`); continue; }

      const prezzoAcquisto = offer.importo;
      const stipendio      = Math.round(prezzoAcquisto * stipendioPct * 100) / 100;
      const cTot           = Math.round((prezzoAcquisto + stipendio) * 100) / 100;

      try {
        await prisma.$transaction(async (tx) => {
          // 1. Scala subito la SF (fondi prenotati)
          const creditiPre    = Number(sf.crediti);
          const patrimonioPre = Number(sf.patrimonio);
          const stipendiPre   = Number(sf.stipendi);
          const creditiPost    = Math.round((creditiPre    - cTot)      * 100) / 100;
          const patrimonioPost = Math.round((patrimonioPre - cTot)      * 100) / 100;
          const stipendiPost   = Math.round((stipendiPre   + stipendio) * 100) / 100;

          await tx.situazioneFinanziaria.update({
            where: { id: sf.id },
            data:  { crediti: creditiPost, patrimonio: patrimonioPost, stipendi: stipendiPost },
          });
          // aggiorna sfMap per iterazioni successive
          sf.crediti    = creditiPost;
          sf.patrimonio = patrimonioPost;
          sf.stipendi   = stipendiPost;

          // 2. Crea la proposta contratto
          await tx.propostaContrattoAsta.create({
            data: {
              giocatore:       { connect: { id: gId } },
              user:            { connect: { id: offer.userId } },
              fantaTeam:       { connect: { id: offer.fantaTeamId } },
              auctionDate,
              offerta:         prezzoAcquisto,
              stipendio,
              costoTotale:     cTot,
              durataContratto: 1,           // il presidente può cambiarlo
              categoria:       'FuoriRosa', // default cambiabile
              status:          'PENDING',
              scadenzaAt,
              dataStipula,
            },
          });

          // 3. Nomination → COMPLETED
          await tx.nomination.updateMany({
            where: { giocatoreId: gId, auctionDate },
            data:  { status: 'COMPLETED' },
          });

          // 4. Log
          await tx.log.create({
            data: {
              azione:    'CREATE',
              entita:    'proposta_contratto_asta',
              entitaId:  null,
              dettaglio: JSON.stringify({
                tipo:          'asta-proposta',
                auctionDate:   auctionDate.toISOString(),
                giocatoreId:   gId,
                giocatoreNome: giocatore.nome,
                fantaTeamId:   offer.fantaTeamId,
                prezzoAcquisto,
                stipendio,
                cTot,
                stipendioPct,
                scadenzaAt:    scadenzaAt.toISOString(),
                sfId:          sf.id,
                sfPre:  { crediti: creditiPre,    patrimonio: patrimonioPre, stipendi: stipendiPre },
                sfPost: { crediti: creditiPost,   patrimonio: patrimonioPost, stipendi: stipendiPost },
                rollbackSQL: sfRollbackSQL(sf.id, { crediti: creditiPre, patrimonio: patrimonioPre, stipendi: stipendiPre }),
              }),
              adminId: req.user.id,
            },
          });
        });

        applicati++;
      } catch (err) {
        errors.push(`${giocatore.nome}: ${err.message}`);
      }
    }

    // Nomination non assegnate → FAILED
    for (const nom of nominationsWithUser) {
      if (!assignments.has(nom.giocatoreId)) {
        await prisma.nomination.updateMany({
          where: { giocatoreId: nom.giocatoreId, auctionDate, status: 'PENDING' },
          data:  { status: 'FAILED' },
        }).catch(() => {});
      }
    }

    await logAction({
      azione: 'CREATE', entita: 'asta_assegnazione', entitaId: null,
      dettaglio: { auctionDate: auctionDate.toISOString(), proposteCreate: applicati, errori: errors },
      adminId: req.user.id,
    });

    // Email ai vincitori: invito a completare il contratto (fire-and-forget)
    try {
      const { sendNotifEmail } = require('../services/email.service');
      const proposteCreate = await prisma.propostaContrattoAsta.findMany({
        where:   { auctionDate, status: 'PENDING' },
        include: {
          user:      { select: { id: true } },
          giocatore: { select: { nome: true } },
        },
      });
      // Raggruppa per userId → un'unica email per presidente con lista giocatori
      const byUser = {};
      for (const p of proposteCreate) {
        if (!byUser[p.userId]) byUser[p.userId] = [];
        byUser[p.userId].push(p.giocatore.nome);
      }
      const scadenzaStr = new Date(auctionDate.getTime() + 7 * 24 * 60 * 60 * 1000)
        .toLocaleDateString('it-IT', { weekday: 'long', day: '2-digit', month: 'long' });
      for (const [uid, giocatori] of Object.entries(byUser)) {
        sendNotifEmail(
          parseInt(uid),
          `🏆 Hai aggiudicato ${giocatori.length} giocator${giocatori.length === 1 ? 'e' : 'i'} all'asta!`,
          `<p>Complimenti! Hai vinto le seguenti offerte d'asta:</p>
           <ul>${giocatori.map(n => `<li><strong>${n}</strong></li>`).join('')}</ul>
           <p>Hai tempo fino a <strong>${scadenzaStr}</strong> per scegliere durata del contratto e posizione in rosa.</p>
           <p><a href="/fanta/proposte-asta" style="background:#2d6a4f;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;display:inline-block;font-weight:700;">Vai alle proposte</a></p>`
        );
      }
    } catch { /* fire-and-forget */ }

    const msg = `Proposte create: ${applicati}. I presidenti hanno 7 giorni per scegliere durata e posizione in rosa.` +
      (errors.length > 0 ? ` Errori: ${errors.join('; ')}` : '');
    const qs  = errors.length > 0
      ? '?error=' + encodeURIComponent(msg)
      : '?message=' + encodeURIComponent(msg);

    return res.redirect(`/admin/asta/${req.params.auctionDate}/assegna${qs}`);

  } catch (err) {
    console.error('applyAssegna error:', err.message, err.stack);
    return res.redirect(
      `/admin/asta/${req.params.auctionDate}/assegna?error=` +
      encodeURIComponent('Errore applicazione: ' + err.message)
    );
  }
}

module.exports = { showAssegna, applyAssegna, annullaProposte };

// ── POST /admin/asta/:auctionDate/annulla ─────────────────────────────────────
// Annulla tutte le proposte PENDING per questa asta:
//  - Rimborsa SF (ripristina crediti, patrimonio, stipendi)
//  - Nomination → PENDING (giocatore tornominabile)
//  - Proposta → CANCELLED
async function annullaProposte(req, res) {
  const auctionDate = new Date(req.params.auctionDate);
  if (isNaN(auctionDate.getTime())) {
    return res.redirect('/admin/pannello?error=' + encodeURIComponent('Data asta non valida.'));
  }

  // Opzionale: annullare solo una proposta specifica (body.propostaId)
  const soloId = req.body.propostaId ? parseInt(req.body.propostaId, 10) : null;

  try {
    const whereFilter = {
      auctionDate,
      status: 'PENDING',
      ...(soloId && !isNaN(soloId) ? { id: soloId } : {}),
    };

    const proposte = await prisma.propostaContrattoAsta.findMany({
      where:   whereFilter,
      include: {
        giocatore: { select: { id: true, nome: true } },
        fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
      },
    });

    if (proposte.length === 0) {
      return res.redirect(
        `/admin/asta/${req.params.auctionDate}/assegna?error=` +
        encodeURIComponent('Nessuna proposta PENDING da annullare.')
      );
    }

    const errors = [];
    let annullate = 0;

    for (const proposta of proposte) {
      try {
        // Trova SF del team (per rimborso)
        const sf = await prisma.situazioneFinanziaria.findFirst({
          where: { fantaTeamId: proposta.fantaTeamId },
        });

        await prisma.$transaction(async (tx) => {
          // 1. Rimborsa SF se esiste
          if (sf) {
            const cTot         = Number(proposta.costoTotale);
            const stipendio    = Number(proposta.stipendio);
            const creditiPre    = Number(sf.crediti);
            const patrimonioPre = Number(sf.patrimonio);
            const stipendiPre   = Number(sf.stipendi);
            const creditiPost    = Math.round((creditiPre    + cTot)      * 100) / 100;
            const patrimonioPost = Math.round((patrimonioPre + cTot)      * 100) / 100;
            const stipendiPost   = Math.round((stipendiPre   - stipendio) * 100) / 100;

            await tx.situazioneFinanziaria.update({
              where: { id: sf.id },
              data:  { crediti: creditiPost, patrimonio: patrimonioPost, stipendi: stipendiPost },
            });

            await tx.log.create({
              data: {
                azione:    'UPDATE',
                entita:    'situazione_finanziaria',
                entitaId:  sf.id,
                dettaglio: JSON.stringify({
                  tipo:          'annullo-proposta-asta',
                  propostaId:    proposta.id,
                  giocatoreId:   proposta.giocatoreId,
                  giocatoreNome: proposta.giocatore.nome,
                  fantaTeamId:   proposta.fantaTeamId,
                  rimborso:      cTot,
                  sfPre:  { crediti: creditiPre,    patrimonio: patrimonioPre, stipendi: stipendiPre },
                  sfPost: { crediti: creditiPost,   patrimonio: patrimonioPost, stipendi: stipendiPost },
                  rollbackSQL: sfRollbackSQL(sf.id, { crediti: creditiPre, patrimonio: patrimonioPre, stipendi: stipendiPre }),
                }),
                adminId: req.user.id,
              },
            });
          }

          // 2. Nomination → PENDING (giocatore tornominabile)
          await tx.nomination.updateMany({
            where: { giocatoreId: proposta.giocatoreId, auctionDate, status: 'COMPLETED' },
            data:  { status: 'PENDING' },
          });

          // 3. Proposta → CANCELLED
          await tx.propostaContrattoAsta.update({
            where: { id: proposta.id },
            data:  { status: 'CANCELLED', updatedAt: new Date() },
          });
        });

        annullate++;
      } catch (err) {
        errors.push(`${proposta.giocatore.nome}: ${err.message}`);
      }
    }

    await logAction({
      azione:    'DELETE',
      entita:    'asta_assegnazione',
      entitaId:  null,
      dettaglio: { auctionDate: auctionDate.toISOString(), annullate, errori: errors },
      adminId:   req.user.id,
    });

    const msg = `${annullate} propost${annullate === 1 ? 'a annullata' : 'e annullate'} — crediti rimborsati ai presidenti.` +
      (errors.length > 0 ? ` Errori: ${errors.join('; ')}` : '');
    const qs  = errors.length > 0
      ? '?error='   + encodeURIComponent(msg)
      : '?message=' + encodeURIComponent(msg);

    return res.redirect(`/admin/asta/${req.params.auctionDate}/assegna${qs}`);
  } catch (err) {
    console.error('annullaProposte error:', err.message);
    return res.redirect(
      `/admin/asta/${req.params.auctionDate}/assegna?error=` +
      encodeURIComponent('Errore annullamento: ' + err.message)
    );
  }
}

// ── POST /admin/asta/:auctionDate/offerta-manuale ─────────────────────────────
// Inserisce o aggiorna manualmente un'offerta per un presidente
// (usato quando il presidente non ha accesso internet e comunica l'offerta
// per altre vie). L'offerta viene salvata come già rivelata (revealed=true).
async function inserisciOffertaManuale(req, res) {
  const auctionDate = new Date(req.params.auctionDate);
  const { userId, giocatoreId, importo, priorita } = req.body;

  // Redirect: torna alla pagina nominations (non alla pagina assegnazione)
  // così l'admin può continuare ad inserire offerte e cliccare "Assegna"
  // solo quando ha finito.
  const redirect = (err, msg) => res.redirect(
    `/fanta/nominations?${err ? 'error=' + encodeURIComponent(err) : 'message=' + encodeURIComponent(msg)}`
  );

  if (isNaN(auctionDate.getTime())) return redirect('Data asta non valida.');
  const uId = parseInt(userId, 10);
  const gId = parseInt(giocatoreId, 10);
  const imp = parseFloat(importo);
  if (isNaN(uId) || isNaN(gId) || isNaN(imp) || imp < 0)
    return redirect('Dati non validi: verifica presidente, giocatore e importo.');

  try {
    // Recupera fantaTeam del presidente
    const user = await prisma.user.findUnique({
      where: { id: uId },
      include: { fantaTeam: { select: { id: true, nome: true } } },
    });
    if (!user?.fantaTeam) return redirect(`Nessun FantaTeam per l'utente ${uId}.`);

    // Controlla che il giocatore sia nominato per questa asta
    const nomination = await prisma.nomination.findFirst({
      where: { giocatoreId: gId, auctionDate, status: { not: 'CANCELLED' } },
      include: { giocatore: { select: { nome: true } } },
    });
    if (!nomination) return redirect('Giocatore non nominato per questa asta.');

    const priNum = priorita !== undefined && priorita !== '' ? parseInt(priorita, 10) : null;

    // Upsert: se esiste già un'offerta di questo utente per questo giocatore → aggiorna
    const existing = await prisma.offertaAsta.findFirst({
      where: { userId: uId, giocatoreId: gId, auctionDate },
    });

    if (existing) {
      await prisma.offertaAsta.update({
        where: { id: existing.id },
        data:  { importo: imp, revealed: true, priorita: isNaN(priNum) ? null : priNum },
      });
    } else {
      await prisma.offertaAsta.create({
        data: {
          giocatoreId:      gId,
          userId:           uId,
          fantaTeamId:      user.fantaTeam.id,
          importo:          imp,
          encryptedPayload: 'ADMIN_MANUALE',
          revealed:         true,
          priorita:         isNaN(priNum) ? null : priNum,
          auctionDate,
        },
      });
    }

    await logAction({
      azione:    existing ? 'UPDATE' : 'CREATE',
      entita:    'offerta_asta',
      entitaId:  null,
      adminId:   req.user.id,
      dettaglio: {
        tipo:          'offerta-manuale-admin',
        auctionDate:   auctionDate.toISOString(),
        giocatoreId:   gId,
        giocatoreNome: nomination.giocatore.nome,
        userId:        uId,
        fantaTeamId:   user.fantaTeam.id,
        importo:       imp,
        priorita:      isNaN(priNum) ? null : priNum,
        modifica:      !!existing,
      },
    });

    const azione = existing ? 'Offerta aggiornata' : 'Offerta inserita';
    return redirect(null, `${azione}: ${nomination.giocatore.nome} — ${user.fantaTeam.nome} → ${imp.toFixed(2)} M`);
  } catch (err) {
    console.error('inserisciOffertaManuale error:', err.message);
    return redirect('Errore: ' + err.message);
  }
}

module.exports = { showAssegna, applyAssegna, annullaProposte, inserisciOffertaManuale };