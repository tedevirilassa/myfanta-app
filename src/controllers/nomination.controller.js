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
// Aggiunge un giocatore al CARRELLO privato del presidente (visibile solo a lui).
// NON è ancora una nomination: lo diventa solo quando clicca "Invia Nomination".
// Finché resta nel carrello non si tocca `giocatori.availability` e nessun altro
// presidente lo vede (né in pagina nomination né accanto al nome in Lista giocatori).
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
  const auctionKey  = auctionDate.toISOString().split('T')[0];
  const cartSvc     = require('../services/nomination-cart.service');

  // Se il presidente ha già inviato il riepilogo nomination per questa asta → bloccato
  const lockKey   = `nom_inviata_${userId}_${auctionKey}`;
  const lockParam = await prisma.parametro.findUnique({ where: { chiave: lockKey } }).catch(() => null);
  if (lockParam?.valore === '1') {
    return res.status(409).json({
      error:   'NOMINATIONS_LOCKED',
      message: 'Hai già inviato il riepilogo nomination per questa asta. Non è più possibile aggiungere giocatori al carrello.',
    });
  }

  try {
    // 1. Leggi il giocatore
    const player = await prisma.giocatore.findUnique({
      where:  { id: gId },
      select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, availability: true, active: true },
    });
    if (!player) return res.status(404).json({ error: 'NOT_FOUND', message: 'Giocatore non trovato.' });
    if (!player.active) {
      if (await cartSvc.isInCart(userId, auctionKey, gId)) await cartSvc.removeFromCart(userId, auctionKey, gId);
      return res.status(409).json({ error: 'PLAYER_NOT_ACTIVE', message: 'Questo giocatore non è attivo.' });
    }
    if (player.availability !== 'available') {
      // Già nominato (inviato) da qualcuno: se era rimasto nel carrello lo togliamo subito.
      if (await cartSvc.isInCart(userId, auctionKey, gId)) await cartSvc.removeFromCart(userId, auctionKey, gId);
      return res.status(409).json({ error: 'PLAYER_ALREADY_NOMINATED', message: 'Questo giocatore è già stato nominato da un altro presidente.' });
    }

    // 2. Nessun contratto attivo (non già di proprietà di un team)
    const activeContratto = await prisma.contratto.findFirst({ where: { giocatoreId: gId, valido: true }, select: { id: true } });
    if (activeContratto) {
      if (await cartSvc.isInCart(userId, auctionKey, gId)) await cartSvc.removeFromCart(userId, auctionKey, gId);
      return res.status(409).json({ error: 'PLAYER_ALREADY_CONTRACTED', message: 'Questo giocatore è già sotto contratto con un fanta-team e non può essere nominato.' });
    }

    // 3. Prelazione attiva: se appartiene a un altro presidente non si può nemmeno
    //    aggiungere al carrello. Il titolare può aggiungerlo; la prelazione verrà
    //    esercitata al momento dell'invio.
    const { getPrelazioneAttiva } = require('../services/riscatto-rientro.service');
    const prelazione = await getPrelazioneAttiva(gId);
    if (prelazione) {
      if (prelazione.userId !== userId) {
        return res.status(409).json({
          error: 'PRELAZIONE_ATTIVA',
          message: prelazione.scadenzaAt
            ? `Questo giocatore è in prelazione esclusiva fino al ${new Date(prelazione.scadenzaAt).toLocaleDateString('it-IT')}. Solo il presidente titolare può nominarlo.`
            : 'Questo giocatore ha una prelazione esclusiva attiva da un altro presidente.',
        });
      }
    }

    // 4. Limite per asta sul CARRELLO (maxPerAsta; ≥3 se il team ha < 15 giocatori)
    const numGiocatori = await prisma.contratto.findMany({
      where:  { fantaTeamId: fantaTeam.id, valido: true },
      select: { giocatoreId: true },
      distinct: ['giocatoreId'],
    }).then(r => r.length);
    const effectiveMax = numGiocatori < 15 ? Math.max(maxPerAsta, 3) : maxPerAsta;

    const cartIds = await cartSvc.getCartIds(userId, auctionKey);
    // In condizioni normali le nomination PENDING esistono solo dopo l'invio
    // (e a quel punto il lock blocca nuovi inserimenti). Sommiamo comunque
    // eventuali PENDING residue (es. dati di transizione) al conteggio.
    const pendentiGiaInviate = await prisma.nomination.count({
      where: { userId, auctionDate, status: 'PENDING' },
    });
    if (cartIds.length + pendentiGiaInviate >= effectiveMax) {
      return res.status(409).json({ error: 'MAX_NOMINATIONS_REACHED', message: `Hai già raggiunto il limite di ${effectiveMax} nomination per questa asta (giocatori nel carrello).` });
    }

    // 5. Budget check: il valore del giocatore deve rientrare nei crediti disponibili
    const sf = await prisma.situazioneFinanziaria.findFirst({
      where:   { fantaTeamId: fantaTeam.id },
      orderBy: { updatedAt: 'desc' },
    });
    if (!sf) return res.status(400).json({ error: 'NO_SF', message: 'Situazione finanziaria non disponibile.' });
    const crediti = Number(sf.crediti);
    const valore  = player.valore !== null ? Number(player.valore) : 0;
    if (valore > crediti) {
      return res.status(409).json({ error: 'INSUFFICIENT_CREDITS', message: 'Crediti insufficienti per nominare questo giocatore.' });
    }

    // 6. Aggiungi al carrello privato
    const resAdd = await cartSvc.addToCart(userId, auctionKey, gId);

    return res.status(201).json({
      ok:       true,
      giocatore: { id: player.id, nome: player.nome, ruolo: player.ruolo, squadra: player.squadra, valore: player.valore },
      already:  !resAdd.added,
      count:    resAdd.ids.length,
    });
  } catch (err) {
    console.error('[nomination] createNomination (carrello) error:', err.message);
    return res.status(500).json({ error: 'ERROR', message: 'Errore durante l\'aggiunta al carrello.' });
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

    // Working list del presidente per la prossima asta (sidebar):
    // - durante la finestra, se NON ha ancora inviato → il suo carrello PRIVATO;
    // - altrimenti → le nomination realmente inviate (PENDING).
    const nextKey = nextMonday.toISOString().split('T')[0];
    const _isMinePend = (n) => {
      const k = (n.auctionDate instanceof Date ? n.auctionDate : new Date(n.auctionDate))
        .toISOString().split('T')[0];
      return k === nextKey && n.userId === req.user.id && n.status === 'PENDING';
    };
    const _toView = (n) => ({ id: n.giocatoreId, giocatore: { nome: n.giocatore.nome, ruolo: n.giocatore.ruolo } });
    let mieNominations = [];
    if (req.user.fantaTeam && windowOpen) {
      const lockKey = `nom_inviata_${req.user.id}_${nextKey}`;
      const lockRow = await prisma.parametro.findUnique({ where: { chiave: lockKey }, select: { valore: true } }).catch(() => null);
      if (lockRow?.valore === '1') {
        mieNominations = nominations.filter(_isMinePend).map(_toView);
      } else {
        const cartSvc = require('../services/nomination-cart.service');
        mieNominations = await cartSvc.getCartDetails(req.user.id, nextKey);
      }
    } else {
      mieNominations = nominations.filter(_isMinePend).map(_toView);
    }

    // Flag: la lista per questa asta è già stata inviata (nomination reali)
    const nominationsInviate = req.user.fantaTeam && nextKey
      ? !!(await prisma.parametro.findUnique({ where: { chiave: `nom_inviata_${req.user.id}_${nextKey}` }, select: { valore: true } }).catch(() => null))?.valore
      : false;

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
      // Asta di riferimento: la più recente con nomination ANCORA APERTE (PENDING) e
      // data già passata. Serve perché un'asta senza NESSUNA offerta non ha righe in
      // offerte_asta: prendendo solo l'ultima offerta la pagina resterebbe ferma
      // all'asta precedente, senza mostrare all'admin il bottone "Assegna giocatori"
      // (i giocatori rimarrebbero bloccati con availability='nominated').
      const nomAperte = await prisma.nomination.findFirst({
        where:   { status: 'PENDING', auctionDate: { lte: new Date() } },
        orderBy: { auctionDate: 'desc' },
        select:  { auctionDate: true },
      });
      const lastOffer = await prisma.offertaAsta.findFirst({
        orderBy: { auctionDate: 'desc' },
        select:  { auctionDate: true },
      });

      revealAuctionDate = nomAperte?.auctionDate || lastOffer?.auctionDate || null;

      if (revealAuctionDate) {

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
            // Valore base BLOCCATO alla nomination (non la quotazione di oggi)
            const valoreBase = nom.valoreNomina != null
              ? Number(nom.valoreNomina)
              : (nom.giocatore.valore ? Number(nom.giocatore.valore) : 0);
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
        for (const proposta of proposteAstaPending) {
          const titolariRuolo = rosaInRosa.filter(r => r.giocatore?.ruolo === proposta.giocatore.ruolo);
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
      nominationsInviate,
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
      nominationsInviate:    false,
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

// ── DELETE /api/nominations/:giocatoreId  (presidente rimuove dal proprio carrello) ──
// Toglie un giocatore dal CARRELLO privato (prima dell'invio). Non tocca
// nomination né availability: finché non si clicca "Invia Nomination" non è
// stata creata alcuna nomination reale.
async function ritiraNomination(req, res) {
  const gId = parseInt(req.params.id, 10); // è il giocatoreId (elemento del carrello)
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;

  if (isNaN(gId)) {
    return res.status(400).json({ error: 'INVALID_INPUT', message: 'ID non valido.' });
  }
  if (!fantaTeam) {
    return res.status(403).json({ error: 'NO_TEAM', message: 'Nessun fanta-team associato.' });
  }

  const { astaGiorno, dateOverride } = await parametriService.getCalendarioNomination();
  const auctionDate = getNextAstaDay(new Date(), astaGiorno, dateOverride);
  const auctionKey  = auctionDate.toISOString().split('T')[0];
  const lockKey = `nom_inviata_${userId}_${auctionKey}`;

  try {
    // Se la lista è già stata inviata → bloccato
    const lockParam = await prisma.parametro.findUnique({ where: { chiave: lockKey } }).catch(() => null);
    if (lockParam?.valore === '1') {
      return res.status(409).json({
        error:   'NOMINATIONS_LOCKED',
        message: 'Hai già inviato la lista definitiva. Non puoi più modificare le nomination per questa asta.',
      });
    }

    const cartSvc  = require('../services/nomination-cart.service');
    const resRm    = await cartSvc.removeFromCart(userId, auctionKey, gId);
    return res.json({ ok: true, removed: resRm.removed, count: resRm.ids.length });
  } catch (err) {
    return res.status(500).json({ error: 'ERROR', message: err.message });
  }
}

// ── POST /api/nominations/invia ───────────────────────────────────────────────
// Il presidente converte il proprio CARRELLO privato in nomination reali (PENDING),
// visibili a tutti. Prima di questo click non esiste alcuna nomination: il primo
// che clicca "Invia Nomination" su un giocatore se lo aggiudica come nominator.
//
// Tutto-o-niente: se ANCHE UN SOLO giocatore del carrello non è più disponibile
// (già nominato da chi ha inviato prima, sotto contratto, in prelazione altrui,
// budget insufficiente, inattivo), l'invio viene BLOCCATO: non viene creata
// nessuna nomination, non viene impostato il lock, e i giocatori "occupati"
// vengono rimossi automaticamente dal carrello con un messaggio. Il presidente
// può scegliere un rimpiazzo e ricliccare "Invia Nomination".
async function inviaRiepilogoNominations(req, res) {
  const userId    = req.user.id;
  const fantaTeam = req.user.fantaTeam;
  if (!fantaTeam) return res.status(403).json({ error: 'NO_TEAM', message: 'Nessun team associato.' });

  const { astaGiorno, dateOverride: _do } = await parametriService.getCalendarioNomination();
  const auctionDate = getNextAstaDay(new Date(), astaGiorno, _do);
  const auctionKey  = auctionDate.toISOString().split('T')[0];
  const cartSvc     = require('../services/nomination-cart.service');

  const cartIds = await cartSvc.getCartIds(userId, auctionKey);
  if (!cartIds.length) {
    return res.status(400).json({ error: 'NO_NOMINATIONS', message: 'Nessuna nomination da inviare: il tuo carrello è vuoto.' });
  }

  const lockKey = `nom_inviata_${userId}_${auctionKey}`;
  const lockPre = await prisma.parametro.findUnique({ where: { chiave: lockKey } }).catch(() => null);
  if (lockPre?.valore === '1') {
    return res.status(409).json({ error: 'ALREADY_SENT', message: 'Riepilogo già inviato per questa asta.' });
  }

  const MOTIVI = {
    PLAYER_ALREADY_NOMINATED:  'già nominato da un altro presidente',
    PLAYER_ALREADY_CONTRACTED: 'già sotto contratto con un fanta-team',
    PLAYER_NOT_ACTIVE:         'non più attivo',
    PRELAZIONE_ATTIVA:         'in prelazione esclusiva di un altro presidente',
    INSUFFICIENT_CREDITS:      'non coperto dai tuoi crediti',
    NOT_FOUND:                 'non più presente',
    NO_SF:                     'situazione finanziaria non disponibile',
  };
  const { getPrelazioneAttiva, esercitaPrelazione } = require('../services/riscatto-rientro.service');

  let createdNominationIds = [];
  try {
    await prisma.$transaction(async (tx) => {
      const sorted = [...cartIds].sort((a, b) => a - b);
      const conflicts = [];
      const toCreate  = [];
      const toExercise = [];

      for (const gId of sorted) {
        // Lock della riga giocatore (SELECT FOR UPDATE) → protegge dal doppio invio
        const players = await tx.$queryRaw`
          SELECT id, availability, valore, active FROM giocatori WHERE id = ${gId} FOR UPDATE
        `;
        const p = players[0];
        if (!p) { conflicts.push({ giocatoreId: gId, motivo: 'NOT_FOUND' }); continue; }
        if (!p.active) { conflicts.push({ giocatoreId: gId, motivo: 'PLAYER_NOT_ACTIVE' }); continue; }
        if (p.availability !== 'available') { conflicts.push({ giocatoreId: gId, motivo: 'PLAYER_ALREADY_NOMINATED' }); continue; }

        const attivoContratto = await tx.contratto.findFirst({ where: { giocatoreId: gId, valido: true }, select: { id: true } });
        if (attivoContratto) { conflicts.push({ giocatoreId: gId, motivo: 'PLAYER_ALREADY_CONTRACTED' }); continue; }

        const prelazione = await getPrelazioneAttiva(gId, tx);
        if (prelazione) {
          if (prelazione.userId !== userId) { conflicts.push({ giocatoreId: gId, motivo: 'PRELAZIONE_ATTIVA' }); continue; }
          toExercise.push(prelazione.id); // esercitata solo se l'invio va a buon fine
        }

        const sf = await tx.situazioneFinanziaria.findFirst({
          where:   { fantaTeamId: fantaTeam.id },
          orderBy: { updatedAt: 'desc' },
          select:  { crediti: true },
        });
        if (!sf) { conflicts.push({ giocatoreId: gId, motivo: 'NO_SF' }); continue; }
        if (Number(p.valore || 0) > Number(sf.crediti)) { conflicts.push({ giocatoreId: gId, motivo: 'INSUFFICIENT_CREDITS' }); continue; }

        toCreate.push(gId);
      }

      // Blocca TUTTO se c'è anche un solo conflitto (nessuna nomination creata)
      if (conflicts.length > 0) {
        throw Object.assign(new Error('CONFLICT'), { code: 'CONFLICT', conflicts });
      }

      // Lock dentro la tx (protegge da TOCTOU su invii concorrenti)
      const lockRows = await tx.$queryRaw`
        SELECT valore FROM parametri WHERE chiave = ${lockKey} FOR UPDATE
      `;
      if (lockRows[0]?.valore === '1') {
        throw Object.assign(new Error('ALREADY_SENT'), { status: 409, code: 'ALREADY_SENT' });
      }

      // Valore TM di OGNI giocatore letto dal DB (mai dal client): sarà il prezzo
      // base bloccato della nomination.
      const _valoriDb = new Map(
        (await tx.giocatore.findMany({ where: { id: { in: toCreate } }, select: { id: true, valore: true } }))
          .map(g => [g.id, g.valore]),
      );

      for (const gId of toCreate) {
        const nom = await tx.nomination.create({
          data: {
            giocatoreId: gId, userId, auctionDate, status: 'PENDING',
            // Il prezzo base resta quello di ADESSO: lo scraping successivo non lo cambia
            valoreNomina: _valoriDb.get(gId) ?? null,
          },
          select: { id: true },
        });
        createdNominationIds.push(nom.id);
      }
      for (const gId of toCreate) {
        await tx.giocatore.update({ where: { id: gId }, data: { availability: 'nominated' } });
      }
      for (const prelId of toExercise) {
        await esercitaPrelazione(prelId, tx);
      }
      // Blocca ulteriori modifiche per questa asta
      await tx.parametro.create({
        data: { chiave: lockKey, valore: '1', descrizione: `Nomination inviate utente ${userId} asta ${auctionKey}` },
      });
      // Il carrello ora è "sparato": svuotalo
      await tx.parametro.deleteMany({ where: { chiave: cartSvc.cartKey(userId, auctionKey) } });
    }, { timeout: 20000 });
  } catch (err) {
    if (err.code === 'CONFLICT') {
      const conflictIds = err.conflicts.map(c => c.giocatoreId);
      // Rimuove automaticamente dal carrello i giocatori non più disponibili
      const remaining = cartIds.filter(id => !conflictIds.includes(id));
      await cartSvc.setCartIds(userId, auctionKey, remaining);

      let names = [];
      if (conflictIds.length) {
        const players = await prisma.giocatore.findMany({ where: { id: { in: conflictIds } }, select: { id: true, nome: true } });
        const byId = new Map(err.conflicts.map(c => [c.giocatoreId, c]));
        names = players.map(p => `${p.nome} (${MOTIVI[byId.get(p.id)?.motivo] || 'non disponibile'})`);
      }
      const message = names.length
        ? `Alcuni giocatori del tuo carrello non sono più disponibili e sono stati rimossi: ${names.join('; ')}. Puoi nominarne un altro e ricliccare "Invia Nomination".`
        : 'Alcuni giocatori del tuo carrello non sono più disponibili e sono stati rimossi.';

      return res.status(409).json({
        ok: false,
        error: 'CONFLICT',
        conflicts: err.conflicts.map(c => ({ giocatoreId: c.giocatoreId, motivo: c.motivo, motivoTesto: MOTIVI[c.motivo] || 'non disponibile' })),
        message,
      });
    }
    if (err.code === 'ALREADY_SENT') {
      return res.status(409).json({ error: 'ALREADY_SENT', message: 'Riepilogo già inviato per questa asta.' });
    }
    console.error('[inviaRiepilogoNominations] error:', err.message);
    return res.status(500).json({ error: 'ERROR', message: err.message });
  }

  parametriService.invalidateCache();

  // Audit + notifica (solo a invio completo riuscito)
  try {
    const created = await prisma.nomination.findMany({
      where:  { id: { in: createdNominationIds } },
      include: { giocatore: { select: { nome: true, ruolo: true } } },
    });

    await logAction({
      azione: 'CREATE', entita: 'nomination', entitaId: null,
      adminId: userId,
      dettaglio: {
        tipo: 'invio-lista-nomination',
        fantaTeam:   fantaTeam.nome,
        fantaTeamId: fantaTeam.id,
        auctionDate,
        giocatori: created.map(n => ({ giocatoreId: n.giocatoreId, nome: n.giocatore.nome, ruolo: n.giocatore.ruolo })),
      },
    });

    const { flushNominationNotif } = require('../services/nomination-notifier.service');
    const nomTag = req.user.nickname || req.user.email.split('@')[0];
    await flushNominationNotif({
      nominatorUserId: userId,
      nominatorTag:    nomTag,
      teamNome:        fantaTeam.nome,
      auctionDate,
      nominations:     created.map(n => ({ nome: n.giocatore.nome, ruolo: n.giocatore.ruolo })),
    });
  } catch (err) {
    console.error('[inviaRiepilogoNominations] post-invio error:', err.message);
  }

  return res.json({ ok: true, count: createdNominationIds.length });
}

module.exports = { createNomination, showMieNominations, annullaNomination, ritiraNomination, inviaRiepilogoNominations };
