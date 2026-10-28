// src/controllers/asta-assignment.controller.js
'use strict';

const prisma               = require('../lib/prisma');
const parametriService     = require('../services/parametri.service');
const { logAction, sfRollbackSQL } = require('../services/log.service');
const { computeAssignments } = require('../services/asta-assignment.service');
const snapshotSvc          = require('../services/snapshot-finanze.service');
const mercatoSessioni      = require('../services/mercato-sessioni.service');

// ── Helper: ultima quotazione TM per un giocatore (dalla tabella quotazioni) ─────
// Usato invece di giocatore.valore per evitare che valori manuali o placeholder
// (es. prezzo asta) influenzino il calcolo dello stipendio.
async function ultimaQuotazioneTx(tx, giocatoreId, fallback) {
  const q = await tx.quotazione.findFirst({
    where:   { giocatoreId, fonte: 'transfermarkt' },
    orderBy: { createdAt: 'desc' },
    select:  { valore: true },
  });
  if (q && q.valore != null) return Number(q.valore);
  return fallback != null ? Number(fallback) : 0;
}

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
  return '06-' + fineAnno;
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
        const valoreBase = nom.valoreNomina != null
          ? Number(nom.valoreNomina)
          : (nom.giocatore.valore ? Number(nom.giocatore.valore) : 0);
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

    // Proposte già esistenti per questa asta (→ asta già applicata)
    const proposteTutte = await prisma.propostaContrattoAsta.findMany({
      where:   { auctionDate, status: { not: 'CANCELLED' } },
      include: {
        giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true } },
        fantaTeam: { include: { user: { select: { nickname: true, email: true } } } },
      },
      orderBy: { createdAt: 'asc' },
    }).catch(() => []);
    const proposteAttive = proposteTutte.filter(p => p.status === 'PENDING');
    const giaApplicata   = proposteTutte.length > 0;

    // Simulazione a cascata (rilevante SOLO per aste non ancora applicate).
    // A MERCATO CHIUSO (Art. 20) si paga subito SOLO il cartellino: lo stipendio entra
    // alla decorrenza (calcolato sul valore aggiornato) → nella simulazione del budget
    // lo stipendio va ESCLUSO, altrimenti si scartano acquirenti che possono pagare.
    const sessioneSim = mercatoSessioni.decorrenzaAcquisto(params, auctionDate);
    const stipendioPctSim = sessioneSim.differita ? 0 : stipendioPct;
    const sim = computeAssignments(nominationsWithUser, offertePerGiocatore, sfCrediti, stipendioPctSim);

    // Se l'asta è GIÀ applicata le assegnazioni si leggono dalle proposte REALI.
    // Rilanciare la simulazione sarebbe fuorviante: i crediti sono già stati
    // scalati/impegnati all'applicazione → la cascata produrrebbe falsi
    // "supera budget" e giocatori assegnati mostrati come "non assegnati".
    const realByGid = new Map(proposteTutte.map(p => [p.giocatoreId, p]));

    // Arricchisci risultati per la view
    const risultati = nominationsWithUser.map(nom => {
      const gId   = nom.giocatoreId;
      let asgn, stipendio, cTot;

      if (giaApplicata) {
        const p = realByGid.get(gId);
        if (!p) {
          return {
            nomination: nom,
            giocatore:  nom.giocatore,
            asgn:       null,
            stipendio:  0,
            cTot:       0,
            pool:       offertePerGiocatore.get(gId) || [],
            assegnato:  false,
          };
        }
        asgn = {
          giocatoreId:     gId,
          fantaTeamId:     p.fantaTeamId,
          userId:          p.userId,
          importo:         Number(p.offerta),
          valoreGiocatore: nom.giocatore.valore ? Number(nom.giocatore.valore) : 0,
          presidenteNome:  p.fantaTeam?.user?.nickname || p.fantaTeam?.user?.email || '?',
          teamNome:        p.fantaTeam?.nome || '?',
          giocatoreNome:   nom.giocatore.nome,
          _isReal:         true,
        };
        stipendio = p.stipendio != null ? Number(p.stipendio) : Math.round(asgn.valoreGiocatore * stipendioPct * 100) / 100;
        cTot      = p.costoTotale != null ? Number(p.costoTotale) : Math.round((asgn.importo + stipendio) * 100) / 100;
      } else {
        asgn        = sim.assignments.get(gId);
        const valTM = nom.giocatore.valore ? Number(nom.giocatore.valore) : (asgn?.valoreGiocatore ?? 0);
        stipendio   = asgn ? Math.round(valTM * stipendioPctSim * 100) / 100 : 0;
        cTot        = asgn ? Math.round((asgn.importo + stipendio) * 100) / 100 : 0;
      }

      return {
        nomination: nom,
        giocatore:  nom.giocatore,
        asgn,          // offerta vincente (o null)
        stipendio,
        cTot,
        pool:          offertePerGiocatore.get(gId) || [],
        assegnato:     !!asgn,
      };
    });

    // Log cascata significativo solo per la simulazione (asta non applicata)
    const cascadeLog = giaApplicata ? [] : sim.cascadeLog;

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

    // Per un'asta GIÀ applicata l'addebito è già avvenuto: mostriamo i crediti
    // disponibili PRIMA dell'impegno (così residuo = crediti attuali reali).
    if (giaApplicata) {
      for (const b of budgetMap.values()) {
        b.crediti = Math.round((b.crediti + b.impegno) * 100) / 100;
      }
    }

    // Proposte ancora da creare (ri-applicabili) per il pulsante di conferma
    const daApplicare = giaApplicata
      ? nominationsWithUser.filter(n => !realByGid.has(n.giocatoreId)).length
      : risultati.filter(r => r.assegnato).length;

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
      daApplicare,
      budgetSummary: [...budgetMap.values()],
      giaApplicata,
      proposteAttive,
      sessione: sessioneSim,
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

    // Acquisti a mercato CHIUSO (Art. 20): prezzo subito, contratto + stipendio +
    // inserimento in rosa alla decorrenza (apertura del mercato standard).
    const sessione = mercatoSessioni.decorrenzaAcquisto(params, auctionDate);
    // A mercato chiuso l'unico esborso immediato è il cartellino: la simulazione del
    // budget (che decide i vincitori) deve quindi ignorare lo stipendio.
    const stipendioPctSim = sessione.differita ? 0 : stipendioPct;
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
          importo: nom.valoreNomina != null
            ? Number(nom.valoreNomina)
            : (nom.giocatore.valore ? Number(nom.giocatore.valore) : 0),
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
    const playerValori = {};
    nominationsWithUser.forEach(n => {
      playerRoles[n.giocatoreId] = n.giocatore.ruolo;
      playerValori[n.giocatoreId] = n.giocatore.valore ? Number(n.giocatore.valore) : 0;
    });

    const grouped = {};
    allOfferte.forEach(o => {
      if (!grouped[o.giocatoreId]) grouped[o.giocatoreId] = [];
      grouped[o.giocatoreId].push({
        ...o, importo: Number(o.importo),
        valoreGiocatore: playerValori[o.giocatoreId] ?? 0,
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

    const { assignments } = computeAssignments(nominationsWithUser, offertePerGiocatore, sfCrediti, stipendioPctSim);

    // Scadenza proposte: auctionDate + 7 giorni
    const scadenzaAt = new Date(auctionDate);
    scadenzaAt.setDate(scadenzaAt.getDate() + 7);

    // Controlla idempotenza — proposte già create per questa asta (ignora CANCELLED)
    const existingProposte = await prisma.propostaContrattoAsta.findMany({
      where:  { auctionDate, status: { notIn: ['CANCELLED'] } },
      select: { giocatoreId: true },
    }).catch(() => []);
    const alreadyProposed = new Set(existingProposte.map(p => p.giocatoreId));

    const errors = [];
    let applicati = 0;

    // Acquisti a mercato CHIUSO: log della decorrenza (la sessione è calcolata all'inizio)
    if (sessione.differita) {
      console.log(`[asta] acquisti a mercato chiuso → decorrenza ${sessione.etichetta} (${sessione.finestre.etichetta})`);
    }

    for (const [gId, offer] of assignments) {
      if (alreadyProposed.has(gId)) continue;

      const nom       = nominationsWithUser.find(n => n.giocatoreId === gId);
      const giocatore = nom?.giocatore;
      if (!giocatore) { errors.push(`Giocatore ${gId}: nomination non trovata`); continue; }

      const sf = sfMap.get(offer.fantaTeamId);
      if (!sf) { errors.push(`SF mancante per team ${offer.teamNome}`); continue; }

      const prezzoAcquisto = offer.importo;
      let stipendio, cTot;

      try {
        await prisma.$transaction(async (tx) => {
          // Usa l'ultima quotazione TM dalla tabella quotazioni (fonte più affidabile
          // di giocatore.valore, che potrebbe essere stato impostato manualmente).
          const valTM = await ultimaQuotazioneTx(tx, gId, giocatore.valore);
          // A mercato chiuso lo stipendio NON si calcola ora: si paga solo il cartellino
          // e lo stipendio sarà calcolato all'attivazione sul valore aggiornato.
          stipendio   = sessione.differita ? 0 : Math.round(valTM * stipendioPct * 100) / 100;
          cTot        = Math.round((prezzoAcquisto + stipendio) * 100) / 100;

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
              differitaAl:     sessione.differita ? sessione.decorrenza : null,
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

        // Aggiorna sfMap solo dopo il commit confermato (BUG-F: evita doppia detrazione in caso di rollback)
        const creditiPre2    = Number(sf.crediti);
        const patrimonioPre2 = Number(sf.patrimonio);
        const stipendiPre2   = Number(sf.stipendi);
        sf.crediti    = Math.round((creditiPre2    - cTot)      * 100) / 100;
        sf.patrimonio = Math.round((patrimonioPre2 - cTot)      * 100) / 100;
        sf.stipendi   = Math.round((stipendiPre2   + stipendio) * 100) / 100;
        applicati++;
      } catch (err) {
        errors.push(`${giocatore.nome}: ${err.message}`);
      }
    }

    // Nomination non assegnate → FAILED + availability reset a 'available'
    for (const nom of nominationsWithUser) {
      if (!assignments.has(nom.giocatoreId)) {
        await prisma.$transaction([
          prisma.nomination.updateMany({
            where: { giocatoreId: nom.giocatoreId, auctionDate, status: 'PENDING' },
            data:  { status: 'FAILED' },
          }),
          prisma.giocatore.update({
            where: { id: nom.giocatoreId },
            data:  { availability: 'available' },
          }),
        ]).catch(() => {});
      }
    }

    await logAction({
      azione: 'CREATE', entita: 'asta_assegnazione', entitaId: null,
      dettaglio: { auctionDate: auctionDate.toISOString(), proposteCreate: applicati, errori: errors },
      adminId: req.user.id,
    });

    // Email riepilogo asta → vincitori + chi ha nominato senza aggiudicarsi nulla (fire-and-forget)
    try {
      const { sendNotifEmail } = require('../services/email.service');
      const APP_URL    = process.env.APP_URL || 'https://legamanageriale.it';
      const dataAstaStr = auctionDate.toLocaleDateString('it-IT', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });
      const scadenzaStr = new Date(auctionDate.getTime() + 7 * 24 * 60 * 60 * 1000)
        .toLocaleDateString('it-IT', { weekday: 'long', day: '2-digit', month: 'long' });

      // Mappa userId → giocatori vinti (da proposte PENDING)
      const proposteCreate = await prisma.propostaContrattoAsta.findMany({
        where:   { auctionDate, status: 'PENDING' },
        include: {
          user:      { select: { id: true } },
          giocatore: { select: { nome: true } },
          fantaTeam: { select: { nome: true } },
        },
      });
      const vintiByUser = {};
      for (const p of proposteCreate) {
        if (!vintiByUser[p.userId]) vintiByUser[p.userId] = [];
        vintiByUser[p.userId].push({ nome: p.giocatore.nome, offerta: Number(p.offerta) });
      }

      // Tutti i partecipanti: chi ha nominato (include anche chi non ha vinto nulla)
      const partecipantiIds = [...new Set(nominationsWithUser.map(n => n.user?.id).filter(Boolean))];

      // Tabella riepilogativa completa: una riga per nomination
      // assignments: Map<giocatoreId, offer{teamNome, presidenteNome, importo}>
      const righeTabella = nominationsWithUser.map(n => {
        const win = assignments.get(n.giocatoreId);
        return {
          nome:      n.giocatore.nome,
          ruolo:     n.giocatore.ruolo,
          squadra:   n.giocatore.squadra || '—',
          nomDa:     n.user?.nickname || n.user?.email?.split('@')[0] || '?',
          teamVince: win ? win.teamNome      : null,
          presVince: win ? win.presidenteNome : null,
          importo:   win ? win.importo        : null,
        };
      }).sort((a, b) => {
        const rOrd = { P: 0, D: 1, C: 2, A: 3 };
        return (rOrd[a.ruolo] ?? 9) - (rOrd[b.ruolo] ?? 9) || a.nome.localeCompare(b.nome);
      });

      const colStyle = 'padding:6px 10px;border:1px solid #e5e7eb;font-size:13px;';
      const thStyle  = 'padding:6px 10px;border:1px solid #e5e7eb;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;background:#f0fdf4;color:#374151;';
      const ruoloBg  = { P: '#64748b', D: '#2563eb', C: '#16a34a', A: '#dc2626' };

      const tabellaHtml = `
        <table style="border-collapse:collapse;width:100%;margin-top:12px;">
          <thead>
            <tr>
              <th style="${thStyle}">R</th>
              <th style="${thStyle}">Giocatore</th>
              <th style="${thStyle}">Squadra</th>
              <th style="${thStyle}">Nominato da</th>
              <th style="${thStyle}">Aggiudicato a</th>
              <th style="${thStyle}">Offerta (M)</th>
            </tr>
          </thead>
          <tbody>
            ${righeTabella.map(r => `
            <tr>
              <td style="${colStyle}"><span style="display:inline-block;width:20px;height:20px;line-height:20px;text-align:center;border-radius:50%;background:${ruoloBg[r.ruolo]||'#6b7280'};color:#fff;font-size:10px;font-weight:800;">${r.ruolo}</span></td>
              <td style="${colStyle}"><strong>${r.nome}</strong></td>
              <td style="${colStyle}">${r.squadra}</td>
              <td style="${colStyle}">${r.nomDa}</td>
              <td style="${colStyle}">${r.teamVince ? `<strong style="color:#166534;">${r.teamVince}</strong>` : '<span style="color:#9ca3af;font-style:italic;">non assegnato</span>'}</td>
              <td style="${colStyle};text-align:right;font-variant-numeric:tabular-nums;">${r.importo != null ? r.importo.toFixed(2) : '—'}</td>
            </tr>`).join('')}
          </tbody>
        </table>`;

      for (const uid of partecipantiIds) {
        const vintiUtente = vintiByUser[uid] || [];
        const haVinto = vintiUtente.length > 0;

        const headerPersonale = haVinto
          ? `<p>🏆 Hai aggiudicato <strong>${vintiUtente.length} giocator${vintiUtente.length === 1 ? 'e' : 'i'}</strong>:
             <ul style="margin:6px 0;">${vintiUtente.map(v => `<li><strong>${v.nome}</strong> — ${v.offerta.toFixed(2)} M</li>`).join('')}</ul>
             Hai tempo fino a <strong>${scadenzaStr}</strong> per scegliere durata e posizione in rosa.<br>
             <a href="${APP_URL}/fanta/proposte-asta" style="display:inline-block;margin-top:10px;background:#2d6a4f;color:#fff;padding:9px 18px;border-radius:6px;text-decoration:none;font-weight:700;">Vai alle proposte</a></p>`
          : `<p style="color:#6b7280;">Questa volta non hai aggiudicato nessun giocatore. Buona fortuna alla prossima asta!</p>`;

        sendNotifEmail(
          uid,
          `🏆 Risultati Asta del ${dataAstaStr}`,
          `<h2 style="color:#166534;margin-bottom:4px;">Riepilogo Asta — ${dataAstaStr}</h2>
           ${headerPersonale}
           <h3 style="font-size:14px;color:#374151;margin:20px 0 4px;">Risultati completi</h3>
           ${tabellaHtml}`
        );
      }
    } catch { /* fire-and-forget */ }

    // WhatsApp riepilogo aggiudicazioni
    try {
      const whatsapp = require('../services/whatsapp.service');
      const dataStr  = auctionDate.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
      // Mappa giocatoreId → valore TM da nominationsWithUser
      const valoriTM = new Map(nominationsWithUser.map(n => [n.giocatoreId, n.giocatore.valore ? Number(n.giocatore.valore) : null]));
      const assegnate = nominationsWithUser
        .filter(n => assignments.has(n.giocatoreId))
        .sort((a, b) => {
          const ord = { P: 0, D: 1, C: 2, A: 3 };
          return (ord[a.giocatore.ruolo] ?? 9) - (ord[b.giocatore.ruolo] ?? 9) || a.giocatore.nome.localeCompare(b.giocatore.nome);
        });
      if (assegnate.length > 0) {
        const righe = assegnate.map(n => {
          const win = assignments.get(n.giocatoreId);
          const pagato = win.importo.toFixed(2);
          const tm     = valoriTM.get(n.giocatoreId);
          const tmStr  = tm != null ? ` | TM: ${tm.toFixed(2)} M` : '';
          return `• ${n.giocatore.nome} [${n.giocatore.ruolo}] → ${win.teamNome}  💸 ${pagato} M${tmStr}`;
        });
        const waMsg = `🏆 COLPI D'ASTA — ${dataStr}!\n*${assegnate.length} giocator${assegnate.length === 1 ? 'e' : 'i'}* trov${assegnate.length === 1 ? 'a' : 'ano'} una nuova casa:\n\n${righe.join('\n')}\n\nIl mercato ha parlato! 🎙️`;
        whatsapp.sendToGroup(waMsg, 'aggiudicazioni_asta').catch(() => {});
      }
    } catch { /* fire-and-forget */ }

    // Snapshot automatico post-asta (fire-and-forget)
    try {
      const params   = await parametriService.getAll();
      const stagione = params.stagione_corrente || String(new Date().getFullYear());
      const dataStr  = auctionDate.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
      await snapshotSvc.creaSnapshot({
        stagione,
        trigger: 'fine_asta',
        label:   `Post-asta ${dataStr}`,
        adminId: req.user.id,
      });
    } catch (snapErr) {
      console.error('[snapshot] Errore post-asta:', snapErr.message);
    }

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
        await prisma.$transaction(async (tx) => {
          // 1. Rimborsa SF se esiste — letta dentro la tx per evitare race condition
          const sf = await tx.situazioneFinanziaria.findFirst({
            where: { fantaTeamId: proposta.fantaTeamId },
          });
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