// src/controllers/nomination.controller.js
'use strict';

const prisma = require('../lib/prisma');
const { logAction } = require('../services/log.service');
const {
  getNextAstaDay, getNextMonday,
  isNominationWindowOpen, isOfferWindowOpen, getAuctionDayForOffers,
  getOffersDeadline, getNominationDeadline,
} = require('../utils/nomination');
const parametriService = require('../services/parametri.service');

// ── POST /api/nominations ─────────────────────────────────────────────────────
async function createNomination(req, res) {
  const { giocatoreId } = req.body;
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;

  if (!giocatoreId || isNaN(parseInt(giocatoreId, 10))) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'giocatoreId non valido.' });
  }

  const { astaGiorno, oraChiusura, maxPerAsta, dateOverride } = await parametriService.getCalendarioNomination();

  if (!isNominationWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride)) {
    return res.status(409).json({
      error:   'WINDOW_CLOSED',
      message: 'Le nomination sono chiuse. Riapriranno alla fine della fase offerte in corso.',
    });
  }

  if (!fantaTeam) {
    return res.status(403).json({
      error:   'NO_TEAM',
      message: 'Nessun fanta-team associato al tuo account.',
    });
  }

  const gId         = parseInt(giocatoreId, 10);
  const auctionDate = getNextAstaDay(new Date(), astaGiorno, dateOverride);

  // Check se l'utente ha già inviato il riepilogo nomination per questa asta
  const lockKey   = `nom_inviata_${userId}_${auctionDate.toISOString().split('T')[0]}`;
  const lockParam = await prisma.parametro.findUnique({ where: { chiave: lockKey } }).catch(() => null);
  if (lockParam?.valore === '1') {
    return res.status(409).json({
      error:   'NOMINATIONS_LOCKED',
      message: 'Hai già inviato il riepilogo nomination per questa asta. Non è possibile aggiungere ulteriori nomination.',
    });
  }

  try {
    let nomination;

    await prisma.$transaction(async (tx) => {
      // 1. Lock player row with SELECT FOR UPDATE to prevent concurrent nominations
      const players = await tx.$queryRaw`
        SELECT id, availability, valore, active FROM giocatori WHERE id = ${gId} FOR UPDATE
      `;
      const player = players[0];

      if (!player) {
        throw Object.assign(new Error('Giocatore non trovato.'), { status: 404, code: 'NOT_FOUND' });
      }
      if (!player.active) {
        throw Object.assign(new Error('PLAYER_NOT_ACTIVE'), { status: 409, code: 'PLAYER_NOT_ACTIVE' });
      }
      if (player.availability !== 'available') {
        throw Object.assign(new Error('PLAYER_ALREADY_NOMINATED'), { status: 409, code: 'PLAYER_ALREADY_NOMINATED' });
      }

      // 1b. Check lock nomination inviata dentro la tx (SELECT FOR UPDATE — protegge da TOCTOU)
      const lockRows = await tx.$queryRaw`
        SELECT valore FROM parametri WHERE chiave = ${lockKey} FOR UPDATE
      `;
      if (lockRows[0]?.valore === '1') {
        throw Object.assign(new Error('NOMINATIONS_LOCKED'), { status: 409, code: 'NOMINATIONS_LOCKED' });
      }

      // 2. Check player has no active fanta contract (not already owned by a team)
      const activeContratto = await tx.contratto.findFirst({
        where: { giocatoreId: gId, valido: true },
      });
      if (activeContratto) {
        throw Object.assign(new Error('PLAYER_ALREADY_CONTRACTED'), { status: 409, code: 'PLAYER_ALREADY_CONTRACTED' });
      }

      // 2b. Check prelazione: se il giocatore ha una prelazione PENDING attiva,
      //     solo il presidente titolare può nominarlo.
      const { getPrelazioneAttiva, esercitaPrelazione } = require('../services/riscatto-rientro.service');
      const prelazione = await getPrelazioneAttiva(gId, tx);
      if (prelazione) {
        if (prelazione.userId !== userId) {
          throw Object.assign(
            new Error('PRELAZIONE_ATTIVA'),
            { status: 409, code: 'PRELAZIONE_ATTIVA', prelazioneScadenza: prelazione.scadenzaAt }
          );
        }
        // Il titolare sta esercitando la prelazione: la marca come ESERCITATA (dentro la tx)
        await esercitaPrelazione(prelazione.id, tx);
      }

      // 3. Check user's nomination count for this auction (max, only PENDING)
      // Se il team ha meno di 15 giocatori, il limite è almeno 3
      const numGiocatori = await tx.contratto.findMany({
        where:  { fantaTeamId: fantaTeam.id, valido: true },
        select: { giocatoreId: true },
        distinct: ['giocatoreId'],
      }).then(r => r.length);
      const effectiveMax = numGiocatori < 15 ? Math.max(maxPerAsta, 3) : maxPerAsta;

      const existingCount = await tx.nomination.count({
        where: { userId, auctionDate, status: 'PENDING' },
      });
      if (existingCount >= effectiveMax) {
        throw Object.assign(new Error('MAX_NOMINATIONS_REACHED'), { status: 409, code: 'MAX_NOMINATIONS_REACHED' });
      }

      // 4. Budget check: valore_giocatore must not exceed user's available credits
      const sf = await tx.situazioneFinanziaria.findFirst({
        where:   { fantaTeamId: fantaTeam.id },
        orderBy: { updatedAt: 'desc' },
      });
      if (!sf) {
        throw Object.assign(new Error('Situazione finanziaria non trovata.'), { status: 400, code: 'NO_SF' });
      }
      const crediti = Number(sf.crediti);
      const valore  = player.valore !== null ? Number(player.valore) : 0;
      if (valore > crediti) {
        throw Object.assign(new Error('INSUFFICIENT_CREDITS'), { status: 409, code: 'INSUFFICIENT_CREDITS' });
      }

      // 5. Create nomination record
      nomination = await tx.nomination.create({
        data: { giocatoreId: gId, userId, auctionDate, status: 'PENDING' },
        include: { giocatore: { select: { nome: true, ruolo: true } } },
      });

      // 6. Set player availability to 'nominated' (irrevocable within this auction)
      await tx.giocatore.update({
        where: { id: gId },
        data:  { availability: 'nominated' },
      });
    }, { timeout: 10000 });

    await logAction({
      azione:    'CREATE',
      entita:    'nomination',
      entitaId:  nomination.id,
      adminId:   userId,
      dettaglio: {
        giocatore:     nomination.giocatore.nome,
        giocatoreId:   gId,
        fantaTeam:     fantaTeam.nome,
        fantaTeamId:   fantaTeam.id,
        auctionDate:   auctionDate,
      },
    });

    return res.status(201).json({ ok: true, nomination });

  } catch (err) {
    const code   = err.code || err.message;
    const status = err.status || 500;
    const MESSAGES = {
      PLAYER_ALREADY_NOMINATED:   'Questo giocatore è già stato nominato da un altro presidente.',
      PLAYER_ALREADY_CONTRACTED:  'Questo giocatore è già sotto contratto con un fanta-team e non può essere nominato.',
      MAX_NOMINATIONS_REACHED:  `Hai già raggiunto il limite di ${maxPerAsta} nomination per questa asta.`,
      INSUFFICIENT_CREDITS:     'Crediti insufficienti per nominare questo giocatore.',
      PLAYER_NOT_ACTIVE:        'Questo giocatore non è attivo.',
      NOT_FOUND:                'Giocatore non trovato.',
      NO_SF:                    'Situazione finanziaria non disponibile.',
      PRELAZIONE_ATTIVA:        err.prelazioneScadenza
        ? `Questo giocatore è in prelazione esclusiva fino al ${new Date(err.prelazioneScadenza).toLocaleDateString('it-IT')}. Solo il presidente titolare può nominarlo.`
        : 'Questo giocatore ha una prelazione esclusiva attiva da un altro presidente.',
    };
    return res.status(status).json({
      error:   code,
      message: MESSAGES[code] || err.message,
    });
  }
}

// ── GET /fanta/nominations ────────────────────────────────────────────────────
async function showMieNominations(req, res) {
  try {
    // All nominations (public view), most recent first — exclude cancelled
    const nominations = await prisma.nomination.findMany({
      where: { status: { not: 'CANCELLED' } },
      include: {
        giocatore: { select: { nome: true, ruolo: true, squadra: true, valore: true } },
        user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
      },
      orderBy: [{ auctionDate: 'desc' }, { createdAt: 'asc' }],
    });
    const { astaGiorno, oraChiusura, maxPerAsta, dateOverride } = await parametriService.getCalendarioNomination();
    const nextMonday  = getNextAstaDay(new Date(), astaGiorno, dateOverride);
    const windowOpen  = isNominationWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride);
    const isOfferOpen = isOfferWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride);

    // Deadline server-side (REGOLA FISSA: offerte = 24h dopo la chiusura nomination)
    const nominationDeadline = getNominationDeadline(nextMonday, oraChiusura);
    let offersDeadline = null;
    if (isOfferOpen) {
      offersDeadline = getOffersDeadline(getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura, dateOverride), oraChiusura);
    }

    // Current user's nominations for the next auction (for sidebar) — only PENDING
    const nextKey = nextMonday.toISOString().split('T')[0];
    const mieNominations = nominations.filter(n => {
      const k = (n.auctionDate instanceof Date ? n.auctionDate : new Date(n.auctionDate))
        .toISOString().split('T')[0];
      return k === nextKey && n.userId === req.user.id && n.status === 'PENDING';
    });

    // Calcola il limite nomination effettivo per l'utente corrente
    // (se ha < 15 giocatori in rosa, può fare fino a 3 nomination)
    let maxNominationsPerAsta = maxPerAsta;
    if (req.user.fantaTeam) {
      const numGiocatori = await prisma.contratto.findMany({
        where:  { fantaTeamId: req.user.fantaTeam.id, valido: true },
        select: { giocatoreId: true },
        distinct: ['giocatoreId'],
      }).then(r => r.length);
      if (numGiocatori < 15) maxNominationsPerAsta = Math.max(maxPerAsta, 3);
    }

    // Offer-phase data (only loaded when offer window is open)
    let nominationsForOffers = [];
    let offerte              = [];
    let auctionForOffers     = null;

    let myCrediti    = null;
    let stipendioPct = 0.10; // default 10%

    if (isOfferOpen) {
      auctionForOffers     = getAuctionDayForOffers(new Date(), astaGiorno, oraChiusura, dateOverride);
      const [nomFetch, offFetch, paramsFetch] = await Promise.all([
        prisma.nomination.findMany({
          where:   { auctionDate: auctionForOffers, status: { not: 'CANCELLED' } },
          include: {
            giocatore: { select: { nome: true, ruolo: true, squadra: true, valore: true } },
            user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
          },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.offertaAsta.findMany({
          where:   { auctionDate: auctionForOffers },
          include: { user: { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } } },
          orderBy: { importo: 'desc' },
        }),
        parametriService.getAll(),
      ]);
      nominationsForOffers = nomFetch;
      offerte              = offFetch;
      stipendioPct = parseFloat(paramsFetch.stipendio_percentuale || '0.10');

      // Crediti disponibili dell'utente corrente (per validazione offerte)
      if (req.user.fantaTeam) {
        const sf = await prisma.situazioneFinanziaria.findFirst({
          where:   { fantaTeamId: req.user.fantaTeam.id },
          orderBy: { updatedAt: 'desc' },
          select:  { crediti: true },
        });
        if (sf) myCrediti = Number(sf.crediti);
      }
    }

    // Reveal-phase data (loaded when offer window is closed AND offers exist)
    let isRevealPhase      = false;
    let revealAuctionDate  = null;
    let myUnrevealedOffers = [];
    let offerteRivelate    = [];
    let nominationsForReveal = [];
    let allOfferteReveal   = [];

    if (!isOfferOpen) {
      const lastOffer = await prisma.offertaAsta.findFirst({
        orderBy: { auctionDate: 'desc' },
        select:  { auctionDate: true },
      });
      if (lastOffer) {
        revealAuctionDate = lastOffer.auctionDate;

        myUnrevealedOffers = await prisma.offertaAsta.findMany({
          where:   { userId: req.user.id, auctionDate: revealAuctionDate, revealed: false },
          include: { giocatore: { select: { nome: true } } },
        });
        isRevealPhase = myUnrevealedOffers.length > 0;

        offerteRivelate = await prisma.offertaAsta.findMany({
          where:   { auctionDate: revealAuctionDate, revealed: true },
          include: {
            user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
            giocatore: { select: { nome: true, ruolo: true, squadra: true } },
          },
          orderBy: { importo: 'desc' },
        });

        nominationsForReveal = await prisma.nomination.findMany({
          where:   { auctionDate: revealAuctionDate, status: { not: 'CANCELLED' } },
          include: {
            giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
            user:      { select: { id: true, nickname: true, email: true, fantaTeam: { select: { id: true, nome: true } } } },
          },
        });

        allOfferteReveal = await prisma.offertaAsta.findMany({
          where:  { auctionDate: revealAuctionDate },
          select: {
            giocatoreId: true,
            fantaTeamId: true,
            revealed:    true,
            user: { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
          },
        });

        // ── Offerte virtuali: nominator senza offerta → valore base ──────────
        // Per ogni nomination, se il presidente nominante non ha offerta → offerta virtuale al valore base
        nominationsForReveal.forEach(nom => {
          const teamId = nom.user?.fantaTeam?.id;
          if (!teamId) return;
          const hasOffer = allOfferteReveal.some(o => o.giocatoreId === nom.giocatore.id && o.fantaTeamId === teamId);
          if (!hasOffer) {
            const valoreBase = nom.giocatore.valore ? Number(nom.giocatore.valore) : 0;
            // Aggiungi a offerteRivelate (trattata come rivelata)
            offerteRivelate.push({
              id:          null,
              giocatoreId: nom.giocatore.id,
              fantaTeamId: teamId,
              importo:     valoreBase,
              revealed:    true,
              createdAt:   new Date(0), // in fondo in caso di tiebreaker
              _isVirtual:  true,
              user:        nom.user,
              giocatore:   nom.giocatore,
            });
            // Aggiungi anche ad allOfferteReveal così il contatore è corretto
            allOfferteReveal.push({
              giocatoreId: nom.giocatore.id,
              fantaTeamId: teamId,
              revealed:    true,
              _isVirtual:  true,
              user:        nom.user,
            });
          }
        });

        // ── Calcolo VMR per tiebreaker ───────────────────────────────────────
        const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };
        const bidderTeamIds = [...new Set(offerteRivelate.map(o => o.fantaTeamId).filter(Boolean))];
        const vmrMap = {}; // { [fantaTeamId]: { P, D, C, A } }

        if (bidderTeamIds.length > 0) {
          const squads = await prisma.contratto.findMany({
            where:   { fantaTeamId: { in: bidderTeamIds }, valido: true },
            include: {
              giocatore: {
                select: {
                  ruolo:      true,
                  quotazioni: { orderBy: { createdAt: 'desc' }, take: 1, select: { valore: true } },
                },
              },
            },
          });

          const totals = {}; // { "teamId_ruolo": sum }
          squads.forEach(rg => {
            const key = `${rg.fantaTeamId}_${rg.giocatore.ruolo}`;
            if (!totals[key]) totals[key] = 0;
            const v = rg.giocatore.quotazioni[0]?.valore ? Number(rg.giocatore.quotazioni[0].valore) : 0;
            totals[key] += v;
          });

          bidderTeamIds.forEach(teamId => {
            vmrMap[teamId] = {};
            ['P', 'D', 'C', 'A'].forEach(ruolo => {
              vmrMap[teamId][ruolo] = (totals[`${teamId}_${ruolo}`] || 0) / (ROLE_MAX[ruolo] || 1);
            });
          });
        }

        // Ruolo per giocatore nominato
        const playerRoles = {};
        nominationsForReveal.forEach(n => { playerRoles[n.giocatore.id] = n.giocatore.ruolo; });

        // Attacca VMR ad ogni offerta e ri-ordina per giocatore:
        // 1) importo desc  2) VMR asc (più basso vince)  3) createdAt asc
        offerteRivelate = offerteRivelate.map(o => ({
          ...o,
          _vmr: vmrMap[o.fantaTeamId]?.[playerRoles[o.giocatoreId]] ?? Infinity,
        }));
        // Raggruppa per giocatore, ordina ogni gruppo, poi riunisce
        const _grouped = {};
        offerteRivelate.forEach(o => {
          if (!_grouped[o.giocatoreId]) _grouped[o.giocatoreId] = [];
          _grouped[o.giocatoreId].push(o);
        });
        Object.values(_grouped).forEach(grp => {
          grp.sort((a, b) => {
            const dImp = Number(b.importo) - Number(a.importo);
            if (dImp !== 0) return dImp;
            const dVmr = a._vmr - b._vmr;
            if (Math.abs(dVmr) > 0.0001) return dVmr;
            return new Date(a.createdAt) - new Date(b.createdAt);
          });
        });
        offerteRivelate = Object.values(_grouped).flat();

        // ── Controlla se l'asta è già stata assegnata ──────────────────────
        // Tutte le nomination non-cancellate → status COMPLETED o ACCEPTED
      }
    }

    // astaCompleted: true dopo che l'admin ha cliccato "Assegna giocatori"
    // (nessuna nomination per l'ultima asta è ancora PENDING)
    const astaCompleted = revealAuctionDate != null
      && nominationsForReveal.length > 0
      && nominationsForReveal.every(n => n.status !== 'PENDING');

    // ── Proposte contratto asta PENDING per l'utente corrente ────────────────
    let proposteAstaPending = [];
    let rosaInfoPerProposta = null;
    let durataMin = 1, durataMax = 3;

    if (req.user.fantaTeam) {
      const params = await parametriService.getAll();
      durataMin = parseInt(params.contratto_durata_min || '1', 10);
      durataMax = parseInt(params.contratto_durata_max || '3', 10);

      try {
        const { processExpiredProposte } = require('../controllers/proposte-asta.controller');
        await processExpiredProposte(req.user.id);
      } catch { /* non blocca */ }

      proposteAstaPending = await prisma.propostaContrattoAsta.findMany({
        where:   { userId: req.user.id, status: 'PENDING' },
        include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, eta: true } } },
        orderBy: { scadenzaAt: 'asc' },
      }).catch(() => []);

      if (proposteAstaPending.length > 0) {
        const ftId = req.user.fantaTeam.id;
        const rosaRec = await prisma.rosaGiocatore.findMany({
          where: { fantaTeamId: ftId },
          include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true } } },
        });
        const maxInRosa    = parseInt(params.rosa_max_giocatori || '25', 10);
        const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa || '5', 10);
        const maxU21       = parseInt(params.rosa_max_under21   || '2', 10);
        const fuoriRosa    = rosaRec.filter(r => r.categoria === 'FuoriRosa').length;
        const u21          = rosaRec.filter(r => r.categoria === 'U21').length;
        const inRosa       = rosaRec.filter(r => r.categoria === 'InRosa').length;
        rosaInfoPerProposta = {
          totale:      inRosa + fuoriRosa + u21,
          maxTotale:   maxInRosa + maxFuoriRosa + maxU21,
          fuoriRosa,
          maxFuoriRosa,
          u21,
          maxU21,
        };
        const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };
        const rosaInRosa = rosaRec.filter(r => r.categoria === 'InRosa');
        console.log(`[DEBUG nominations] ftId=${ftId} rosaRec=${rosaRec.length} inRosa=${rosaInRosa.length} categorie=${JSON.stringify([...new Set(rosaRec.map(r=>r.categoria))])}`);
        for (const proposta of proposteAstaPending) {
          const titolariRuolo = rosaInRosa.filter(r => r.giocatore?.ruolo === proposta.giocatore.ruolo);
          console.log(`[DEBUG nominations] proposta=${proposta.giocatore.nome} ruolo=${proposta.giocatore.ruolo} titolari=${titolariRuolo.length} max=${ROLE_MAX[proposta.giocatore.ruolo]}`);
          proposta.ruoloPieno = ROLE_MAX[proposta.giocatore.ruolo] !== undefined && titolariRuolo.length >= ROLE_MAX[proposta.giocatore.ruolo];
          proposta.spostamentiFuoriRosa = proposta.ruoloPieno ? titolariRuolo.map(r => r.giocatore) : [];
          proposta.spostamentiU21 = proposta.spostamentiFuoriRosa.filter(g => g.eta != null && g.eta <= 21);
        }
      }
    }

    // Presidenti con team (per form offerta manuale admin)
    const presidentiConTeam = req.user.role === 'ADMIN'
      ? await prisma.user.findMany({
          where:  { isActive: true, fantaTeam: { isNot: null } },
          select: { id: true, nickname: true, email: true },
          orderBy: { nickname: 'asc' },
        })
      : [];

    res.render('fanta/nominations', {
      currentUser: req.user,
      isImpersonating: !!req.impersonator,
      nominations,
      nextMonday,
      windowOpen,
      astaGiorno,
      oraChiusura,
      nominationDeadline,
      offersDeadline,
      mieNominations,
      maxNominationsPerAsta,
      isOfferOpen,
      nominationsForOffers,
      offerte,
      auctionForOffers,
      myCrediti,
      stipendioPct,
      isRevealPhase,
      revealAuctionDate,
      myUnrevealedOffers,
      offerteRivelate,
      nominationsForReveal,
      allOfferteReveal,
      astaCompleted,
      proposteAstaPending,
      rosaInfoPerProposta,
      durataMin,
      durataMax,
      presidentiConTeam,
      error: req.query.error ? decodeURIComponent(req.query.error) : null,
      message: req.query.message ? decodeURIComponent(req.query.message) : null,
    });
  } catch (err) {
    const _cal = await parametriService.getCalendarioNomination().catch(() => ({ astaGiorno: 1, oraChiusura: 23, maxPerAsta: 2, dateOverride: null }));
    res.render('fanta/nominations', {
      currentUser:          req.user,
      isImpersonating:      !!req.impersonator,
      nominations:          [],
      nextMonday:           getNextAstaDay(new Date(), _cal.astaGiorno, _cal.dateOverride),
      windowOpen:           false,
      astaGiorno:           _cal.astaGiorno,
      oraChiusura:          _cal.oraChiusura,
      mieNominations:       [],
      maxNominationsPerAsta: _cal.maxPerAsta,
      isOfferOpen:          false,
      nominationsForOffers: [],
      offerte:              [],
      auctionForOffers:     null,
      myCrediti:            null,
      stipendioPct:         0.10,
      isRevealPhase:        false,
      revealAuctionDate:    null,
      myUnrevealedOffers:   [],
      offerteRivelate:      [],
      nominationsForReveal: [],
      allOfferteReveal:     [],
      astaCompleted:        false,
      proposteAstaPending:  [],
      rosaInfoPerProposta:  null,
      durataMin:            1,
      durataMax:            3,
      presidentiConTeam:    [],
      error:               err.message,
    });
  }
}

// ── POST /api/nominations/:id/annulla  (ADMIN only) ──────────────────────────
async function annullaNomination(req, res) {
  if (req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Solo gli amministratori possono annullare nomination.' });
  }

  const nomId = parseInt(req.params.id, 10);
  if (isNaN(nomId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'ID nomination non valido.' });
  }

  let nomination = null; // dichiarata fuori per renderla accessibile dopo la tx

  try {
    await prisma.$transaction(async (tx) => {
      nomination = await tx.nomination.findUnique({ where: { id: nomId } });
      if (!nomination) {
        throw Object.assign(new Error('Nomination non trovata.'), { status: 404, code: 'NOT_FOUND' });
      }
      if (nomination.status === 'CANCELLED') {
        throw Object.assign(new Error('Nomination già annullata.'), { status: 409, code: 'ALREADY_CANCELLED' });
      }

      // Set nomination to CANCELLED
      await tx.nomination.update({
        where: { id: nomId },
        data:  { status: 'CANCELLED' },
      });

      // Reset player availability so they can be nominated again
      await tx.giocatore.update({
        where: { id: nomination.giocatoreId },
        data:  { availability: 'available' },
      });

      // Cascade: elimina tutte le offerte asta per questo giocatore in questa asta
      await tx.offertaAsta.deleteMany({
        where: { giocatoreId: nomination.giocatoreId, auctionDate: nomination.auctionDate },
      });
    }, { timeout: 10000 });

    await logAction({
      azione:    'DELETE',
      entita:    'nomination',
      entitaId:  nomId,
      adminId:   req.user.id,
      dettaglio: { motivo: 'annullata da admin', giocatoreId: nomination.giocatoreId, auctionDate: nomination.auctionDate },
    });

    return res.json({ ok: true });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({ error: err.code || 'ERROR', message: err.message });
  }
}

// ── DELETE /api/nominations/:id  (presidente ritira la propria nomination) ───
// Permette al presidente di cancellare una propria nomination PENDING durante
// la finestra di nomination aperta. Ripristina la disponibilità del giocatore.
async function ritiraNomination(req, res) {
  const nomId = parseInt(req.params.id, 10);
  const userId = req.user.id;

  if (isNaN(nomId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'ID non valido.' });
  }

  let nomination = null;
  try {
    await prisma.$transaction(async (tx) => {
      nomination = await tx.nomination.findUnique({ where: { id: nomId } });
      if (!nomination) throw Object.assign(new Error('Nomination non trovata.'), { status: 404 });
      if (nomination.userId !== userId) throw Object.assign(new Error('Non puoi ritirare nomination di altri presidenti.'), { status: 403 });
      if (nomination.status !== 'PENDING') throw Object.assign(new Error('Nomination non modificabile.'), { status: 409 });

      // Controlla il lock usando l'auctionDate della nomination stessa (non getNextAstaDay,
      // che cambierebbe dopo il lunedì sera puntando già all'asta successiva).
      const nomAuctionDate = nomination.auctionDate instanceof Date
        ? nomination.auctionDate
        : new Date(nomination.auctionDate);
      const lockKey = `nom_inviata_${userId}_${nomAuctionDate.toISOString().split('T')[0]}`;
      const lockRows = await tx.$queryRaw`
        SELECT valore FROM parametri WHERE chiave = ${lockKey} FOR UPDATE
      `;
      if (lockRows[0]?.valore === '1') {
        throw Object.assign(new Error('Hai già inviato la lista definitiva. Non puoi più modificare le nomination per questa asta.'), { status: 409, code: 'NOMINATIONS_LOCKED' });
      }

      await tx.nomination.update({ where: { id: nomId }, data: { status: 'CANCELLED' } });
      await tx.giocatore.update({ where: { id: nomination.giocatoreId }, data: { availability: 'available' } });
    }, { timeout: 10000 });

    await logAction({
      azione: 'DELETE', entita: 'nomination', entitaId: nomId,
      adminId: userId,
      dettaglio: { motivo: 'ritirata dal presidente', giocatoreId: nomination.giocatoreId, auctionDate: nomination.auctionDate },
    });

    return res.json({ ok: true });
  } catch (err) {
    return res.status(err.status || 500).json({ error: 'ERROR', message: err.message });
  }
}

// ── POST /api/nominations/invia ───────────────────────────────────────────────
// Il presidente conferma la lista definitiva: invia subito la notifica
// agli altri presidenti (bypassa il debounce del notifier).
async function inviaRiepilogoNominations(req, res) {
  const userId = req.user.id;
  const fantaTeam = req.user.fantaTeam;
  if (!fantaTeam) return res.status(403).json({ error: 'NO_TEAM', message: 'Nessun team associato.' });

  const { astaGiorno, dateOverride: _do } = await parametriService.getCalendarioNomination();
  const auctionDate = getNextAstaDay(new Date(), astaGiorno, _do);

  const mieNoms = await prisma.nomination.findMany({
    where: { userId, auctionDate, status: 'PENDING' },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
  });

  if (!mieNoms.length) {
    return res.status(400).json({ error: 'NO_NOMINATIONS', message: 'Nessuna nomination da inviare.' });
  }

  // Crea il lock PRIMA di inviare l'email: se due richieste arrivano
  // simultaneamente, la seconda ottiene un errore P2002 (unique) e non invia.
  const lockKey = `nom_inviata_${userId}_${auctionDate.toISOString().split('T')[0]}`;
  try {
    await prisma.parametro.create({
      data: { chiave: lockKey, valore: '1', descrizione: `Nomination inviate utente ${userId} asta ${auctionDate.toISOString().split('T')[0]}` },
    });
  } catch (e) {
    if (e.code === 'P2002') {
      return res.status(409).json({ error: 'ALREADY_SENT', message: 'Riepilogo già inviato per questa asta.' });
    }
    return res.status(500).json({ error: 'ERROR', message: e.message });
  }
  parametriService.invalidateCache();

  try {
    const { flushNominationNotif } = require('../services/nomination-notifier.service');
    const nomTag = req.user.nickname || req.user.email.split('@')[0];
    await flushNominationNotif({
      nominatorUserId: userId,
      nominatorTag:    nomTag,
      teamNome:        fantaTeam.nome,
      auctionDate,
      nominations:     mieNoms.map(n => ({ nome: n.giocatore.nome, ruolo: n.giocatore.ruolo })),
    });
  } catch { /* non blocca */ }

  return res.json({ ok: true, count: mieNoms.length });
}

module.exports = { createNomination, showMieNominations, annullaNomination, ritiraNomination, inviaRiepilogoNominations };
