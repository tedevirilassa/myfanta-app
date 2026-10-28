// src/controllers/mercato.controller.js
// Trattative di mercato P2P tra fanta-presidenti.
// Flusso: invio offerta → accetta/rifiuta → finalizza trasferimento (transazione ACID).

const prisma = require("../lib/prisma");
const { logAction, logMutation, sfRollbackSQL } = require("../services/log.service");
const { sendEmailToUser, sendNotifEmail, sendNotifEmailToMany } = require("../services/email.service");
const parametriService = require("../services/parametri.service");
const { modificaCreditiTeam, CAUSALI } = require("../services/finanze.service");
const { withMovimentoNotifiche } = require("../services/notifiche-movimento.service");
const { createNotificaBanner } = require("../services/notifiche.service");
const { calcolaPenaleTaglio, calcolaStipendio, isDecorrenzaEstiva } = require("../utils/contractUtils");
const rosaSlots       = require("../services/rosa-slots.service");
const scambioService  = require("../services/scambio.service");

// ── Costanti rimosse: i valori sono ora in tabella Parametro ─────────────────────
// mercato_p2p_delta            (default 0.40)
// mercato_p2p_scadenza_giorni  (default 7)
// contratto_durata_min / max   (default 1 / 3)

// ── Helper: stagione corrente ─────────────────────────────────────────────────
function stagioneCorrente() {
  const oggi = new Date();
  const anno = oggi.getMonth() >= 6 ? oggi.getFullYear() : oggi.getFullYear() - 1;
  return `${anno}-${anno + 1}`;
}

// ── Helper: verifica se dataDecorrenza (MM-YYYY) rientra in una finestra di mercato privato
function isDataDecorrenzaValida(dataDecorrenza, params) {
  const [mm, yyyy] = dataDecorrenza.split("-").map(Number);
  if (!mm || !yyyy || mm < 1 || mm > 12) return { valida: false, errore: "Formato dataDecorrenza non valido (atteso MM-YYYY)." };

  // Finestre: mercato_privato_inizio / mercato_privato_fine (formato GG-MM)
  const parseMese = (ggmm) => parseInt((ggmm || "").split("-")[1], 10);
  const privIz  = parseMese(params.mercato_privato_inizio || "01-07");
  const privFin = parseMese(params.mercato_privato_fine   || "15-02");

  // Finestra che attraversa il capodanno (es. luglio → febbraio): valido se mese >= inizio OR mese <= fine
  let inFinestra;
  if (privIz > privFin) {
    inFinestra = (mm >= privIz || mm <= privFin);
  } else {
    inFinestra = (mm >= privIz && mm <= privFin);
  }

  if (!inFinestra) {
    return { valida: false, errore: `La data di decorrenza (mese ${mm}) non rientra nella finestra di mercato privato (mesi ${privIz}–${privFin}).` };
  }
  return { valida: true };
}

// ── Helper: mese decorrenza → periodo (luglio-dicembre = estivo, gen-giugno = invernale)
// `isDecorrenzaEstiva` e `calcolaStipendio` vivono in utils/contractUtils.js (fonte unica)

// ── Helper: controlla se dataDecorrenza corrisponde al mese corrente ──────────
function isDecorrenzaImmediata(dataDecorrenza) {
  const [mm, yyyy] = dataDecorrenza.split("-").map(Number);
  const oggi = new Date();
  return oggi.getFullYear() === yyyy && (oggi.getMonth() + 1) === mm;
}

// ── Etichette categorie rosa (messaggi di errore) ─────────────────────────────
const CAT_LABEL_P2P = { InRosa: "In Rosa", FuoriRosa: "Fuori Rosa", U21: "U21" };

/**
 * Rosa al limite massimo: valida la dichiarazione del giocatore da tagliare che
 * accompagna l'offerta P2P. L'admin deve approvare il taglio prima che il
 * venditore possa rispondere (guard in rispondiOfferta).
 *
 * Con taglio IMMEDIATO lo slot si libera subito e deve essere esattamente quello
 * che serve al nuovo acquisto → il giocatore da tagliare deve occupare la stessa
 * categoria di destinazione (e lo stesso ruolo se la destinazione è In Rosa).
 * Con taglio differito (FINE_STAGIONE / NON_RINNOVO) lo slot si libera a fine
 * stagione insieme all'attivazione del trasferimento differito: nessun vincolo.
 *
 * Popola req._taglio* e ritorna null se valida, altrimenti { error, rosaColma }.
 */
async function _validaTaglioDichiarato({ req, myTeam, catDest, ruoloNuovo, totalePlayers, maxTotale, decorrenzaImmediata = false }) {
  const taglioContrattoId = req.body.taglioContrattoId ? parseInt(req.body.taglioContrattoId, 10) : null;
  if (!taglioContrattoId || isNaN(taglioContrattoId)) {
    return {
      error: `Rosa al completo (${totalePlayers}/${maxTotale} slot). Dichiara il taglio di un giocatore per procedere con l'offerta.`,
      rosaColma: true,
    };
  }

  const _tipiValidi = ['IMMEDIATO', 'FINE_STAGIONE', 'NON_RINNOVO'];
  const taglioTipo  = _tipiValidi.includes(req.body.taglioTipo) ? req.body.taglioTipo : 'IMMEDIATO';

  // Un'offerta con decorrenza immediata richiede un taglio che liberi lo slot
  // subito: il taglio al 30/06 o il non-rinnovo lo liberano solo a fine stagione.
  if (decorrenzaImmediata && taglioTipo !== 'IMMEDIATO') {
    return {
      error: "Con un'offerta a decorrenza immediata serve un taglio immediato: il taglio al 30 giugno / il non-rinnovo libera lo slot solo a fine stagione.",
      rosaColma: true,
    };
  }

  // Valida il contratto dichiarato (ownership + validità)
  const _cTaglio = await prisma.contratto.findFirst({
    where:   { id: taglioContrattoId, fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
    include: { giocatore: { select: { id: true, ruolo: true, nome: true } } },
  });
  if (!_cTaglio) {
    return { error: 'Contratto dichiarato non trovato o non valido.', rosaColma: true };
  }

  // NON_RINNOVO: il contratto deve scadere questa stagione e non deve avere un rinnovo pendente
  if (taglioTipo === 'NON_RINNOVO') {
    const _endYearNR = (new Date().getMonth() >= 6 ? new Date().getFullYear() : new Date().getFullYear() - 1) + 1;
    if (_cTaglio.dataFine !== `06-${_endYearNR}`) {
      return {
        error: `Il non-rinnovo è applicabile solo a contratti in scadenza il 30 giugno ${_endYearNR}.`,
        rosaColma: true,
      };
    }
    const _rinnovoEsistente = await prisma.propostaRinnovo.findUnique({
      where: { contrattoId: taglioContrattoId },
    });
    if (_rinnovoEsistente && _rinnovoEsistente.status === 'PENDING') {
      return {
        error: `Hai già una proposta di rinnovo attiva per ${_cTaglio.giocatore?.nome || 'questo giocatore'}. Rimuovila prima di dichiarare il non-rinnovo.`,
        rosaColma: true,
      };
    }
  }

  req._taglioContrattoId = taglioContrattoId;
  req._taglioGiocatoreId = _cTaglio.giocatoreId;
  req._taglioTipo        = taglioTipo;
  req._taglioCategoria   = null;
  req._taglioStessoRuolo = false;

  if (taglioTipo === 'IMMEDIATO') {
    const _rosaTagliato = await prisma.rosaGiocatore.findUnique({
      where:  { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: _cTaglio.giocatoreId } },
      select: { categoria: true },
    });
    req._taglioCategoria = _rosaTagliato?.categoria || null;

    if (req._taglioCategoria !== catDest) {
      const _catLab = CAT_LABEL_P2P[catDest] || catDest;
      return {
        error: `Per mettere il nuovo acquisto in ${_catLab} devi tagliare un giocatore che occupa ${_catLab}: gli slot ${_catLab} sono pieni, quindi lo slot liberato dal taglio deve essere della stessa categoria.`,
        rosaColma: true,
      };
    }

    // Se la destinazione è In Rosa e il tagliato è dello stesso ruolo, lo slot
    // ruolo si libera esattamente e non serve spostare nessun titolare.
    req._taglioStessoRuolo = catDest === 'InRosa' && !!ruoloNuovo && req._taglioCategoria === 'InRosa' && _cTaglio.giocatore?.ruolo === ruoloNuovo;
  }

  return null;
}

// ── Helper: trova SF per un fantaTeam (più recente) ──────────────────────────
async function findSF(tx, fantaTeamId) {
  return tx.situazioneFinanziaria.findFirst({
    where: { fantaTeamId },
    orderBy: { updatedAt: "desc" },
  }) ?? tx.situazioneFinanziaria.findFirst({
    where: { fantaTeam: { id: fantaTeamId } },
    orderBy: { updatedAt: "desc" },
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /mercato/invia-offerta
// ═══════════════════════════════════════════════════════════════════════════════
async function showInviaOfferta(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) {
    return res.render("mercato/invia-offerta", {
      currentUser: req.user,
      altriTeam: [], giocatoriTeamSelezionato: [], preselTeamId: null,
      mieRosaPerTaglio: [],
      error: "Non hai un FantaTeam assegnato.",
    });
  }

  const teamIdSel = req.query.teamId ? parseInt(req.query.teamId, 10) : null;

  const altriTeam = await prisma.fantaTeam.findMany({
    where: { id: { not: myTeam.id } },
    orderBy: { nome: "asc" },
    include: { user: { select: { nickname: true, email: true } } },
  });

  let giocatoriTeamSelezionato = [];
  if (teamIdSel) {
    // Contratti Acquisto validi del team selezionato con ultima quotazione
    const contratti = await prisma.contratto.findMany({
      where: { fantaTeamId: teamIdSel, tipo: "Acquisto", valido: true },
      include: {
        giocatore: {
          include: {
            quotazioni: { orderBy: { createdAt: "desc" }, take: 1 },
          },
        },
      },
      orderBy: { giocatore: { nome: "asc" } },
    });
    giocatoriTeamSelezionato = contratti.map(c => ({
      giocatoreId:  c.giocatoreId,
      nome:         c.giocatore.nome,
      ruolo:        c.giocatore.ruolo,
      squadra:      c.giocatore.squadra,
      valore:       c.giocatore.quotazioni[0]?.valore ? Number(c.giocatore.quotazioni[0].valore) : null,
      contrattoId:  c.id,
    }));
  }

  const _params = await parametriService.getAll();
  const minPct   = parseFloat(_params.contratto_prezzo_min_pct || "0.60");
  const maxPct   = parseFloat(_params.contratto_prezzo_max_pct || "1.40");

  // Giocatori propri (Acquisto valido) per la combobox taglio (rosa piena 32/32)
  const myContratti = await prisma.contratto.findMany({
    where:   { fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
    include: { giocatore: { select: { nome: true, ruolo: true } } },
    orderBy: { giocatore: { nome: 'asc' } },
  });
  // Categoria di rosa di ogni giocatore (InRosa/FuoriRosa/U21): serve al presidente
  // per dichiarare un taglio che liberi lo slot della categoria giusta.
  const _miaRosaCat = await prisma.rosaGiocatore.findMany({
    where:  { fantaTeamId: myTeam.id },
    select: { giocatoreId: true, categoria: true },
  });
  const _catByGiocatore = new Map(_miaRosaCat.map(r => [r.giocatoreId, r.categoria]));
  const mieRosaPerTaglio = myContratti.map(c => {
    const { penale } = calcolaPenaleTaglio(c);
    return {
      contrattoId: c.id,
      giocatoreId: c.giocatoreId,
      nome:        c.giocatore.nome,
      ruolo:       c.giocatore.ruolo,
      categoria:   _catByGiocatore.get(c.giocatoreId) || null,
      penale,
    };
  });

  // Contratti in scadenza a fine stagione (per opzione non-rinnovo su trasferimenti differiti)
  const _endYear = (new Date().getMonth() >= 6 ? new Date().getFullYear() : new Date().getFullYear() - 1) + 1;
  const _fineStag = `06-${_endYear}`;
  const mieRosaPerNonRinnovo = myContratti
    .filter(c => c.dataFine === _fineStag)
    .map(c => ({ contrattoId: c.id, nome: c.giocatore.nome, ruolo: c.giocatore.ruolo }));

  // Mia rosa InRosa (per il selettore "sposta in FuoriRosa / U21" — Caso 1)
  const miaRosaInRosaRaw = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId: myTeam.id, categoria: 'InRosa' },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true } } },
  });
  const miaRosaInRosa = miaRosaInRosaRaw.map(r => ({
    giocatoreId: r.giocatoreId,
    nome:        r.giocatore.nome,
    ruolo:       r.giocatore.ruolo,
    eta:         r.giocatore.eta,
  }));

  // Cedibili di tutti gli altri team (per la sezione in cima alla pagina)
  const cedibiliRaw = await prisma.rosaGiocatore.findMany({
    where: { cedibile: true, fantaTeamId: { not: myTeam.id } },
    include: {
      giocatore: { include: { quotazioni: { orderBy: { createdAt: 'desc' }, take: 1 } } },
      fantaTeam: { include: { user: { select: { nickname: true, email: true } } } },
    },
    orderBy: { fantaTeam: { nome: 'asc' } },
  });
  const cedibili = cedibiliRaw.map(r => ({
    teamId:      r.fantaTeamId,
    teamNome:    r.fantaTeam.nome,
    presidente:  r.fantaTeam.user?.nickname || r.fantaTeam.user?.email?.split('@')[0] || '—',
    giocatoreId: r.giocatoreId,
    nome:        r.giocatore.nome,
    ruolo:       r.giocatore.ruolo,
    squadra:     r.giocatore.squadra,
    valore:      r.giocatore.quotazioni[0]?.valore ? Number(r.giocatore.quotazioni[0].valore) : null,
  }));

  res.render("mercato/invia-offerta", {
    currentUser: req.user,
    altriTeam,
    giocatoriTeamSelezionato,
    preselTeamId: teamIdSel,
    minPct,
    maxPct,
    params: _params,
    mieRosaPerTaglio,
    mieRosaPerNonRinnovo,
    miaRosaInRosa,
    cedibili,
    error: req.query.error ? decodeURIComponent(req.query.error) : null,
    success: req.query.success === "1",
    categoriaAssegnata: req.query.categoriaAssegnata ? decodeURIComponent(req.query.categoriaAssegnata) : null,
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /mercato/inbox
// ═══════════════════════════════════════════════════════════════════════════════
async function showInbox(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) {
    return res.render("mercato/inbox", {
      currentUser: req.user,
      ricevute: [], inviate: [],
      error: "Non hai un FantaTeam assegnato.",
    });
  }

  const include = {
    giocatore:          { select: { id: true, nome: true, ruolo: true, squadra: true } },
    fantaTeamMittente:  { select: { id: true, nome: true, user: { select: { nickname: true } } } },
    fantaTeamRicevente: { select: { id: true, nome: true, user: { select: { nickname: true } } } },
  };

  // Scadenze degli scambi: aggiorna gli stati prima di leggere le liste
  await scambioService.scadiScambiScaduti();

  const [ricevute, inviate, cedibiliRaw, clausoleRicompra, scambi, contrattiMiei] = await Promise.all([
    prisma.trattativaMercato.findMany({
      where:   { fantaTeamRiceventeId: myTeam.id },
      include,
      orderBy: { createdAt: "desc" },
    }),
    prisma.trattativaMercato.findMany({
      where:   { fantaTeamMittenteId: myTeam.id },
      include,
      orderBy: { createdAt: "desc" },
    }),
    prisma.rosaGiocatore.findMany({
      where: { cedibile: true, fantaTeamId: { not: myTeam.id } },
      include: {
        giocatore: { include: { quotazioni: { orderBy: { createdAt: 'desc' }, take: 1 } } },
        fantaTeam: { include: { user: { select: { nickname: true, email: true } } } },
      },
      orderBy: { fantaTeam: { nome: 'asc' } },
    }),
    // Clausole di ricompra esercitabili da questo team
    prisma.contratto.findMany({
      where: {
        clausola:  { in: ['DirittoRicompra', 'ObbligoRicompra'] },
        valido:    true,
        provenienza: myTeam.nome,
      },
      include: { giocatore: true, fantaTeam: true },
      orderBy: { scadenzaClausola: 'asc' },
    }),
    _listaScambi(myTeam.id),
    prisma.contratto.findMany({
      where:   { fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true } } },
      orderBy: { giocatore: { nome: 'asc' } },
    }),
  ]);

  // Rosa propria completa (serve al form di assestamento degli scambi)
  const rosaMiaScambi = await prisma.rosaGiocatore.findMany({
    where:  { fantaTeamId: myTeam.id },
    select: { giocatoreId: true, categoria: true },
  });
  const catMiaScambi = new Map(rosaMiaScambi.map(r => [r.giocatoreId, r.categoria]));
  const mieiGiocatori = contrattiMiei.map(c => ({
    giocatoreId: c.giocatoreId,
    nome:        c.giocatore.nome,
    ruolo:       c.giocatore.ruolo,
    eta:         c.giocatore.eta,
    categoria:   catMiaScambi.get(c.giocatoreId) || null,
  }));

  const cedibili = cedibiliRaw.map(r => ({
    teamId:      r.fantaTeamId,
    teamNome:    r.fantaTeam.nome,
    presidente:  r.fantaTeam.user?.nickname || r.fantaTeam.user?.email?.split('@')[0] || '—',
    giocatoreId: r.giocatoreId,
    nome:        r.giocatore.nome,
    ruolo:       r.giocatore.ruolo,
    squadra:     r.giocatore.squadra,
    valore:      r.giocatore.quotazioni[0]?.valore ? Number(r.giocatore.quotazioni[0].valore) : null,
  }));

  // Fuori rosa del venditore — per la promozione in rosa contestuale alla cessione (Caso 1)
  const mieFuoriRosaRaw = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId: myTeam.id, categoria: "FuoriRosa" },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true } } },
    orderBy: { giocatore: { nome: "asc" } },
  });
  const mieFuoriRosa = mieFuoriRosaRaw.map(r => ({
    giocatoreId: r.giocatoreId,
    nome:        r.giocatore.nome,
    ruolo:       r.giocatore.ruolo,
  }));

  res.render("mercato/inbox", {
    currentUser: req.user,
    ricevute,
    inviate,
    cedibili,
    clausoleRicompra,
    mieFuoriRosa,
    scambi,
    mieiGiocatori,
    myTeamId: myTeam.id,
    trattativaId: req.query.trattativaId ? parseInt(req.query.trattativaId, 10) : null,
    error:   req.query.error   ? decodeURIComponent(req.query.error) : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// SCAMBIO P2P — permuta tra due presidenti (due cessioni atomiche)
// Usato quando entrambe le rose sono piene: lo slot liberato da una cessione è
// quello occupato dall'altra. Le mosse di assestamento (promozioni/retrocessioni)
// sono dichiarate dai presidenti e validate sullo stato finale della rosa.
// ═══════════════════════════════════════════════════════════════════════════════

// Le mosse arrivano come JSON: [{ giocatoreId, aCategoria }]
function _parseMovimenti(body) {
  const raw = body?.movimenti;
  if (!raw) return [];
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map(m => ({ giocatoreId: parseInt(m?.giocatoreId, 10), aCategoria: String(m?.aCategoria || '').trim() }))
    .filter(m => Number.isFinite(m.giocatoreId) && m.giocatoreId > 0 && rosaSlots.CATEGORIE.includes(m.aCategoria));
}

// Un giocatore è già impegnato in un'altra operazione?
async function _giocatoreImpegnato(giocatoreId, escludiScambioId = null) {
  const [trattativa, latoScambio] = await Promise.all([
    prisma.trattativaMercato.findFirst({
      where:  { giocatoreId, stato: { in: ['PENDING', 'COMPLETED_DEFERRED'] } },
      select: { id: true, stato: true },
    }),
    prisma.scambioLato.findFirst({
      where: {
        giocatoreId,
        scambio: { stato: 'PENDING', ...(escludiScambioId ? { id: { not: escludiScambioId } } : {}) },
      },
      select: { id: true },
    }),
  ]);
  if (trattativa) return `è già coinvolto in una trattativa (${trattativa.stato}).`;
  if (latoScambio) return 'è già coinvolto in uno scambio in attesa di risposta.';
  return null;
}

// Carica gli scambi di un team, arricchiti con nomi di giocatori e squadre
async function _listaScambi(teamId, { soloAperti = false } = {}) {
  const where = { OR: [{ proponenteId: teamId }, { controparteId: teamId }] };
  if (soloAperti) where.stato = 'PENDING';

  const rows = await prisma.scambio.findMany({
    where,
    include: { lati: true, movimenti: true },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });
  if (!rows.length) return [];

  const giocatoreIds = [...new Set(rows.flatMap(r => [
    ...r.lati.map(l => l.giocatoreId),
    ...r.movimenti.map(m => m.giocatoreId),
  ]))];
  const teamIds = [...new Set(rows.flatMap(r => [r.proponenteId, r.controparteId]))];

  const [giocatori, teams] = await Promise.all([
    prisma.giocatore.findMany({
      where:  { id: { in: giocatoreIds } },
      select: { id: true, nome: true, ruolo: true, eta: true, squadra: true },
    }),
    prisma.fantaTeam.findMany({
      where:  { id: { in: teamIds } },
      select: { id: true, nome: true, user: { select: { nickname: true } } },
    }),
  ]);
  const gById = new Map(giocatori.map(g => [g.id, g]));
  const tById = new Map(teams.map(t => [t.id, t]));

  return rows.map(s => ({
    ...s,
    proponente:  tById.get(s.proponenteId) || null,
    controparte: tById.get(s.controparteId) || null,
    lati: s.lati.map(l => ({
      ...l,
      importoOfferta:    l.importoOfferta == null ? null : Number(l.importoOfferta),
      valoreRiferimento: Number(l.valoreRiferimento),
      giocatore:         gById.get(l.giocatoreId) || null,
      daTeam:            tById.get(l.daTeamId) || null,
      aTeam:             tById.get(l.aTeamId) || null,
    })),
    movimenti: s.movimenti.map(m => ({ ...m, giocatore: gById.get(m.giocatoreId) || null })),
  }));
}

// ── GET /mercato/scambio ─────────────────────────────────────────────────────
async function showScambio(req, res) {
  const myTeam = req.user.fantaTeam;
  const params = await parametriService.getAll();
  const vuoto = {
    currentUser: req.user,
    altriTeam: [], mieiGiocatori: [], avversari: [], preselTeamId: null,
    scambiAperti: [], params, caps: rosaSlots.getCaps(params),
    myTeamId: myTeam ? myTeam.id : null,
    minPct: parseFloat(params.contratto_prezzo_min_pct || '0.60'),
    maxPct: parseFloat(params.contratto_prezzo_max_pct || '1.40'),
    durataMin: parseInt(params.contratto_durata_min || '1', 10),
    durataMax: parseInt(params.contratto_durata_max || '3', 10),
  };
  if (!myTeam) {
    return res.status(403).render('mercato/scambio', { ...vuoto, error: 'Non hai un FantaTeam assegnato.' });
  }

  await scambioService.scadiScambiScaduti();

  const teamIdSel = req.query.teamId ? parseInt(req.query.teamId, 10) : null;

  const [altriTeam, contrattiMiei, rosaMia, scambiAperti] = await Promise.all([
    prisma.fantaTeam.findMany({
      where:   { id: { not: myTeam.id } },
      orderBy: { nome: 'asc' },
      include: { user: { select: { nickname: true } } },
    }),
    prisma.contratto.findMany({
      where:   { fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
      include: { giocatore: { include: { quotazioni: { orderBy: { createdAt: 'desc' }, take: 1 } } } },
      orderBy: { giocatore: { nome: 'asc' } },
    }),
    prisma.rosaGiocatore.findMany({
      where:  { fantaTeamId: myTeam.id },
      select: { giocatoreId: true, categoria: true },
    }),
    _listaScambi(myTeam.id, { soloAperti: true }),
  ]);

  const catMia = new Map(rosaMia.map(r => [r.giocatoreId, r.categoria]));
  const mieiGiocatori = contrattiMiei.map(c => ({
    giocatoreId: c.giocatoreId,
    nome:        c.giocatore.nome,
    ruolo:       c.giocatore.ruolo,
    eta:         c.giocatore.eta,
    squadra:     c.giocatore.squadra,
    categoria:   catMia.get(c.giocatoreId) || null,
    valore:      c.giocatore.quotazioni[0]?.valore ? Number(c.giocatore.quotazioni[0].valore) : null,
    contrattoId: c.id,
  }));

  let avversari = [];
  if (teamIdSel) {
    const [contrattiAvv, rosaAvv] = await Promise.all([
      prisma.contratto.findMany({
        where:   { fantaTeamId: teamIdSel, tipo: 'Acquisto', valido: true },
        include: { giocatore: { include: { quotazioni: { orderBy: { createdAt: 'desc' }, take: 1 } } } },
        orderBy: { giocatore: { nome: 'asc' } },
      }),
      prisma.rosaGiocatore.findMany({
        where:  { fantaTeamId: teamIdSel },
        select: { giocatoreId: true, categoria: true },
      }),
    ]);
    const catAvv = new Map(rosaAvv.map(r => [r.giocatoreId, r.categoria]));
    avversari = contrattiAvv.map(c => ({
      giocatoreId: c.giocatoreId,
      nome:        c.giocatore.nome,
      ruolo:       c.giocatore.ruolo,
      eta:         c.giocatore.eta,
      squadra:     c.giocatore.squadra,
      categoria:   catAvv.get(c.giocatoreId) || null,
      valore:      c.giocatore.quotazioni[0]?.valore ? Number(c.giocatore.quotazioni[0].valore) : null,
    }));
  }

  res.render('mercato/scambio', {
    ...vuoto,
    altriTeam,
    mieiGiocatori,
    avversari,
    preselTeamId: teamIdSel,
    scambiAperti,
    error:   req.query.error   ? decodeURIComponent(req.query.error) : null,
    success: req.query.success ? decodeURIComponent(req.query.success) : null,
  });
}

// ── POST /mercato/scambio — proposta del proponente ──────────────────────────
async function creaScambio(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ error: 'Nessun FantaTeam associato al tuo account.' });

  const controparteId       = parseInt(req.body.fantaTeamControparteId, 10);
  const giocatoreCedutoId   = parseInt(req.body.giocatoreCedutoId, 10);
  const giocatoreRicevutoId = parseInt(req.body.giocatoreRicevutoId, 10);
  const importoOfferta      = parseFloat(req.body.importoOfferta);
  const anniContratto       = parseInt(req.body.anniContratto, 10);
  const categoriaProposta   = (req.body.categoriaProposta || '').trim();
  const nota                = (req.body.nota || '').trim() || null;
  const movimenti           = _parseMovimenti(req.body);

  if (!controparteId || !giocatoreCedutoId || !giocatoreRicevutoId) {
    return res.status(400).json({ error: 'Seleziona squadra, giocatore da cedere e giocatore da ricevere.' });
  }
  if (controparteId === myTeam.id) {
    return res.status(400).json({ error: 'Non puoi fare uno scambio con te stesso.' });
  }
  if (giocatoreCedutoId === giocatoreRicevutoId) {
    return res.status(400).json({ error: 'I due giocatori devono essere diversi.' });
  }
  if (!rosaSlots.CATEGORIE.includes(categoriaProposta)) {
    return res.status(400).json({ error: 'Indica in quale categoria della tua rosa vuoi mettere il giocatore che ricevi.' });
  }
  if (isNaN(importoOfferta) || isNaN(anniContratto)) {
    return res.status(400).json({ error: 'Prezzo e durata del contratto sono obbligatori.' });
  }

  const [contrattoMio, contrattoSuo] = await Promise.all([
    prisma.contratto.findFirst({
      where:  { giocatoreId: giocatoreCedutoId, fantaTeamId: myTeam.id, tipo: 'Acquisto', valido: true },
      select: { id: true },
    }),
    prisma.contratto.findFirst({
      where:  { giocatoreId: giocatoreRicevutoId, fantaTeamId: controparteId, tipo: 'Acquisto', valido: true },
      select: { id: true },
    }),
  ]);
  if (!contrattoMio) return res.status(400).json({ error: 'Il giocatore che vuoi cedere non è nella tua rosa.' });
  if (!contrattoSuo) return res.status(400).json({ error: 'Il giocatore che vuoi ricevere non è nella rosa del team selezionato.' });

  for (const gid of [giocatoreCedutoId, giocatoreRicevutoId]) {
    const blocco = await _giocatoreImpegnato(gid);
    if (blocco) return res.status(400).json({ error: `Il giocatore #${gid} ${blocco}` });
  }

  const [ultimaCeduto, ultimaRicevuto] = await Promise.all([
    prisma.quotazione.findFirst({ where: { giocatoreId: giocatoreCedutoId },   orderBy: { createdAt: 'desc' } }),
    prisma.quotazione.findFirst({ where: { giocatoreId: giocatoreRicevutoId }, orderBy: { createdAt: 'desc' } }),
  ]);
  if (!ultimaCeduto?.valore || !ultimaRicevuto?.valore) {
    return res.status(400).json({ error: 'Nessuna quotazione disponibile per uno dei due giocatori.' });
  }

  const params = await parametriService.getAll();
  const scadenzaGiorni = parseInt(params.mercato_p2p_scadenza_giorni || '7', 10);
  const rosaMia = await prisma.rosaGiocatore.findMany({
    where:  { fantaTeamId: myTeam.id },
    select: { giocatoreId: true, categoria: true },
  });
  const catMia = new Map(rosaMia.map(r => [r.giocatoreId, r.categoria]));

  let scambioId;
  try {
    scambioId = await prisma.$transaction(async (tx) => {
      const creato = await tx.scambio.create({
        data: {
          proponenteId:  myTeam.id,
          controparteId,
          nota,
          scadenzaAt:    new Date(Date.now() + scadenzaGiorni * 24 * 60 * 60 * 1000),
          lati: {
            create: [
              // lato 1: il proponente cede — prezzo e termini li fisserà la controparte
              {
                daTeamId:          myTeam.id,
                aTeamId:           controparteId,
                giocatoreId:       giocatoreCedutoId,
                valoreRiferimento: Number(ultimaCeduto.valore),
              },
              // lato 2: il proponente riceve — prezzo e termini proposti da lui
              {
                daTeamId:          controparteId,
                aTeamId:           myTeam.id,
                giocatoreId:       giocatoreRicevutoId,
                valoreRiferimento: Number(ultimaRicevuto.valore),
                importoOfferta,
                anniContratto,
                categoriaProposta,
              },
            ],
          },
        },
      });

      for (const m of movimenti) {
        await tx.scambioMovimento.create({
          data: {
            scambioId:   creato.id,
            fantaTeamId: myTeam.id,
            giocatoreId: m.giocatoreId,
            daCategoria: catMia.get(m.giocatoreId) || 'InRosa',
            aCategoria:  m.aCategoria,
          },
        });
      }

      const dati  = await scambioService.caricaDati(tx, creato.id);
      const esito = scambioService.validaScambio(dati, params, { completo: false });
      if (esito.errori.length) {
        const err = new Error(esito.errori.join(' '));
        err.validation = esito.errori;
        throw err;
      }
      return creato.id;
    });
  } catch (err) {
    if (err.validation) return res.status(400).json({ error: err.validation[0], errori: err.validation });
    console.error('[scambio] creazione error:', err);
    return res.status(500).json({ error: 'Errore interno durante la creazione dello scambio: ' + err.message });
  }

  // Notifica alla controparte (email + banner)
  const controparte = await prisma.fantaTeam.findUnique({
    where:  { id: controparteId },
    select: { nome: true, user: { select: { id: true } } },
  });
  const nomi = await prisma.giocatore.findMany({
    where:  { id: { in: [giocatoreCedutoId, giocatoreRicevutoId] } },
    select: { id: true, nome: true },
  });
  const nomeCeduto   = nomi.find(g => g.id === giocatoreCedutoId)?.nome || `#${giocatoreCedutoId}`;
  const nomeRicevuto = nomi.find(g => g.id === giocatoreRicevutoId)?.nome || `#${giocatoreRicevutoId}`;
  if (controparte?.user?.id) {
    const baseUrl = process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
    sendNotifEmail(
      controparte.user.id,
      `🔄 Proposta di scambio da ${myTeam.nome}`,
      `<p><strong>${myTeam.nome}</strong> ti propone uno scambio:</p>
       <ul>
         <li>ricevi <strong>${nomeCeduto}</strong></li>
         <li>cedi <strong>${nomeRicevuto}</strong></li>
       </ul>
       ${nota ? `<p>Nota: ${nota}</p>` : ''}
       <p><a href="${baseUrl}/mercato/inbox">Rispondi dall'inbox del mercato</a></p>`,
      'scambio_proposto'
    ).catch(() => {});
    createNotificaBanner(
      controparte.user.id,
      `🔄 ${myTeam.nome} ti propone uno scambio: ricevi ${nomeCeduto}, cedi ${nomeRicevuto}.`,
      '/mercato/inbox'
    ).catch(() => {});
  }

  await logAction({
    azione:    'CREATE',
    entita:    'scambio',
    entitaId:  scambioId,
    dettaglio: { proponente: myTeam.nome, controparte: controparte?.nome || null, giocatoreCedutoId, giocatoreRicevutoId, importoOfferta, anniContratto, categoriaProposta, movimenti },
    adminId:   req.user.id,
  });

  return res.json({ ok: true, scambioId });
}

// ── Esecuzione atomica: due trasferimenti + mosse di assestamento ────────────
async function _eseguiScambioTx(tx, dati, params, userId) {
  const { scambio, lati } = dati;
  const eseguiti = [];

  for (const lato of lati) {
    if (!lato.importoOfferta || !lato.anniContratto || !lato.categoriaProposta) {
      throw new Error(`Lato incompleto per ${lato.giocatore?.nome || '#' + lato.giocatoreId}: prezzo, durata e categoria sono obbligatori.`);
    }
    // Oggetto con la stessa forma di una trattativa: _eseguiTransferimentoTx
    // lavora su questo senza aver bisogno di una riga in trattative_mercato.
    const trattativa = {
      giocatoreId:          lato.giocatoreId,
      giocatore:            { id: lato.giocatore.id, nome: lato.giocatore.nome },
      importoOfferta:       lato.importoOfferta,
      valoreRiferimento:    lato.valoreRiferimento,
      dataDecorrenza:       null,
      tipoContratto:        'Acquisto',
      clausola:             null,
      importoClausola:      null,
      scadenzaClausola:     null,
      fantaTeamMittenteId:  lato.aTeamId,
      fantaTeamRiceventeId: lato.daTeamId,
      fantaTeamMittente:    { nome: dati.teams[lato.aTeamId]?.nome, user: dati.teams[lato.aTeamId]?.user },
      fantaTeamRicevente:   { nome: dati.teams[lato.daTeamId]?.nome, user: dati.teams[lato.daTeamId]?.user },
    };
    const res = await _eseguiTransferimentoTx(
      tx, trattativa, lato.anniContratto, lato.categoriaProposta, userId, params,
      { skipCreditiCheck: true }   // la capienza è già stata validata sul netto dei due lati
    );
    eseguiti.push({ lato, res });
  }

  // Mosse di assestamento (promozioni/retrocessioni dichiarate dai presidenti)
  for (const m of dati.movimenti) {
    await tx.rosaGiocatore.update({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: m.fantaTeamId, giocatoreId: m.giocatoreId } },
      data:  { categoria: m.aCategoria },
    });
  }

  // Storico: una riga trattative_mercato COMPLETED per ciascuna cessione
  for (const { lato, res } of eseguiti) {
    await tx.trattativaMercato.create({
      data: {
        giocatoreId:           lato.giocatoreId,
        fantaTeamMittenteId:   lato.aTeamId,
        fantaTeamRiceventeId:  lato.daTeamId,
        importoOfferta:        lato.importoOfferta,
        valoreRiferimento:     lato.valoreRiferimento,
        dataDecorrenza:        null,
        tipoContratto:         'Acquisto',
        anniContrattoProposti: lato.anniContratto,
        categoriaProposta:     lato.categoriaProposta,
        stato:                 'COMPLETED',
        contrattoNuovoId:      res.nuovoContratto?.id ?? null,
      },
    });
    await tx.scambioLato.update({
      where: { id: lato.id },
      data:  { contrattoNuovoId: res.nuovoContratto?.id ?? null },
    });
  }

  await tx.scambio.update({ where: { id: scambio.id }, data: { stato: 'COMPLETED' } });

  return eseguiti;
}

// ── PATCH /mercato/scambio/:id/risposta ─────────────────────────────────────
async function rispondiScambio(req, res) {
  const id     = parseInt(req.params.id, 10);
  const azione = (req.body.azione || '').toUpperCase();
  const myTeam = req.user.fantaTeam;

  if (!['ACCEPT', 'REJECT'].includes(azione)) {
    return res.status(400).json({ error: 'azione deve essere ACCEPT o REJECT.' });
  }
  if (!myTeam) return res.status(403).json({ error: 'Nessun FantaTeam associato al tuo account.' });

  const scambio = await prisma.scambio.findUnique({
    where:   { id },
    include: { lati: true, movimenti: true },
  });
  if (!scambio) return res.status(404).json({ error: 'Scambio non trovato.' });
  if (scambio.controparteId !== myTeam.id) {
    return res.status(403).json({ error: 'Non sei autorizzato a rispondere a questo scambio.' });
  }
  if (scambio.stato !== 'PENDING') {
    return res.status(400).json({ error: `Lo scambio è già in stato ${scambio.stato}.` });
  }
  if (scambio.scadenzaAt && scambio.scadenzaAt < new Date()) {
    await prisma.scambio.update({ where: { id }, data: { stato: 'EXPIRED' } });
    return res.status(400).json({ error: 'La proposta di scambio è scaduta.' });
  }

  const proponente = await prisma.fantaTeam.findUnique({
    where:  { id: scambio.proponenteId },
    select: { nome: true, user: { select: { id: true } } },
  });

  // ── RIFIUTO ────────────────────────────────────────────────────────────────
  if (azione === 'REJECT') {
    const motivo = (req.body.motivoRifiuto || '').trim() || null;
    await prisma.scambio.update({ where: { id }, data: { stato: 'REJECTED', motivoRifiuto: motivo } });
    if (proponente?.user?.id) {
      sendNotifEmail(
        proponente.user.id,
        '❌ Scambio rifiutato',
        `<p><strong>${myTeam.nome}</strong> ha rifiutato la tua proposta di scambio.${motivo ? `</p><p>Motivo: ${motivo}` : ''}</p>`,
        'scambio_risposta'
      ).catch(() => {});
    }
    await logAction({
      azione:    'UPDATE',
      entita:    'scambio',
      entitaId:  id,
      dettaglio: { nuovoStato: 'REJECTED', motivoRifiuto: motivo },
      adminId:   req.user.id,
    });
    return res.json({ ok: true, stato: 'REJECTED' });
  }

  // ── ACCETTAZIONE: termini del lato della controparte ───────────────────────
  const mioLato = scambio.lati.find(l => l.aTeamId === myTeam.id);
  if (!mioLato) return res.status(400).json({ error: 'Lato dello scambio non trovato.' });

  const importoOfferta    = parseFloat(req.body.importoOfferta);
  const anniContratto     = parseInt(req.body.anniContratto, 10);
  const categoriaProposta = (req.body.categoriaProposta || '').trim();
  const movimenti         = _parseMovimenti(req.body);

  if (isNaN(importoOfferta) || isNaN(anniContratto) || !rosaSlots.CATEGORIE.includes(categoriaProposta)) {
    return res.status(400).json({ error: 'Indica prezzo, durata e categoria del giocatore che ricevi.' });
  }

  const params = await parametriService.getAll();
  let esito;

  try {
    esito = await prisma.$transaction(async (tx) => {
      await tx.scambioLato.update({
        where: { id: mioLato.id },
        data:  { importoOfferta, anniContratto, categoriaProposta },
      });

      for (const m of movimenti) {
        const riga = await tx.rosaGiocatore.findUnique({
          where:  { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: m.giocatoreId } },
          select: { categoria: true },
        });
        await tx.scambioMovimento.create({
          data: {
            scambioId:   id,
            fantaTeamId: myTeam.id,
            giocatoreId: m.giocatoreId,
            daCategoria: riga?.categoria || 'InRosa',
            aCategoria:  m.aCategoria,
          },
        });
      }

      const dati  = await scambioService.caricaDati(tx, id);
      const check = scambioService.validaScambio(dati, params, { completo: true });
      if (check.errori.length) {
        const err = new Error(check.errori[0]);
        err.validation = check.errori;
        throw err;
      }

      const eseguiti = await _eseguiScambioTx(tx, dati, params, req.user.id);
      return { check, dati, eseguiti };
    });
  } catch (err) {
    if (err.validation) return res.status(400).json({ error: err.validation[0], errori: err.validation });
    console.error('[scambio] esecuzione error:', err);
    return res.status(500).json({ error: 'Errore interno durante lo scambio: ' + err.message });
  }

  // ── Effetti collaterali (fuori transazione) ─────────────────────────────────
  const { dati, eseguiti } = esito;
  const nomiLati = dati.lati.map(l => ({
    nome:        l.giocatore?.nome || `#${l.giocatoreId}`,
    da:          dati.teams[l.daTeamId]?.nome || `#${l.daTeamId}`,
    a:           dati.teams[l.aTeamId]?.nome || `#${l.aTeamId}`,
    importo:     Number(l.importoOfferta || 0),
    categoria:   l.categoriaProposta,
  }));
  const descrizione = nomiLati
    .map(l => `${l.da} cede *${l.nome}* a ${l.a} per ${l.importo.toFixed(2)} M (${rosaSlots.etichettaCategoria(l.categoria)})`)
    .join(' · ');
  const mosseDescr = dati.movimenti.map(m => {
    const nome = m.giocatore?.nome || `#${m.giocatoreId}`;
    return `${dati.teams[m.fantaTeamId]?.nome || 'team'}: ${nome} ${rosaSlots.etichettaCategoria(m.daCategoria)} → ${rosaSlots.etichettaCategoria(m.aCategoria)}`;
  });

  await logAction({
    azione:    'UPDATE',
    entita:    'scambio',
    entitaId:  id,
    dettaglio: {
      tipo:             'esecuzione_scambio',
      nuovoStato:       'COMPLETED',
      lati:             nomiLati,
      movimenti:        dati.movimenti.map(m => ({ fantaTeamId: m.fantaTeamId, giocatoreId: m.giocatoreId, da: m.daCategoria, a: m.aCategoria })),
      movimentiFinanziari: eseguiti.map(({ lato, res }) => ({
        giocatoreId: lato.giocatoreId,
        buyer:  res.movimentoBuyer,
        seller: res.movimentoSeller,
        stipendioNuovo: res.stipendioNuovo,
        rimborsoSeller: res.rimborsoSeller,
      })),
      rollbackSQL: eseguiti.flatMap(({ res }) => [
        res.movimentoBuyer  ? sfRollbackSQL(res.movimentoBuyer.sfId,  { crediti: res.movimentoBuyer.crediti.prima,  patrimonio: res.movimentoBuyer.patrimonio.prima,  stipendi: res.movimentoBuyer.stipendi.prima })  : null,
        res.movimentoSeller ? sfRollbackSQL(res.movimentoSeller.sfId, { crediti: res.movimentoSeller.crediti.prima, patrimonio: res.movimentoSeller.patrimonio.prima, stipendi: res.movimentoSeller.stipendi.prima }) : null,
      ]).filter(Boolean),
    },
    adminId: req.user.id,
  });

  const baseUrl = process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
  for (const uid of [proponente?.user?.id, req.user.id].filter(Boolean)) {
    sendNotifEmail(
      uid,
      '🔄 Scambio completato',
      `<p>Lo scambio è stato registrato:</p><p>${descrizione}</p>
       ${mosseDescr.length ? `<p>Assestamento rosa: ${mosseDescr.join(' · ')}</p>` : ''}
       <p><a href="${baseUrl}/mercato/inbox">Vai al mercato</a></p>`,
      'scambio_completato'
    ).catch(() => {});
    createNotificaBanner(uid, `🔄 Scambio completato: ${nomiLati.map(l => l.nome).join(' ↔ ')}.`, '/mercato/inbox').catch(() => {});
  }

  require('../services/whatsapp.service')
    .sendToGroup(
      `🔄 *SCAMBIO UFFICIALE!*\n${descrizione}` +
      (mosseDescr.length ? `\n\n🔁 Assestamento rosa:\n${mosseDescr.map(x => '• ' + x).join('\n')}` : ''),
      'acquisto_p2p'
    )
    .catch(() => {});

  return res.json({ ok: true, stato: 'COMPLETED' });
}

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/mercato/offerta  — crea nuova offerta
// ═══════════════════════════════════════════════════════════════════════════════
async function creaOfferta(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ error: "Nessun FantaTeam associato al tuo account." });

  const fantaTeamRiceventeId = parseInt(req.body.fantaTeamRiceventeId, 10);
  const giocatoreId          = parseInt(req.body.giocatoreId, 10);
  const importoOfferta       = parseFloat(req.body.importoOfferta);
  const dataDecorrenza       = (req.body.dataDecorrenza || "").trim(); // MM-YYYY
  const tipoContratto        = (req.body.tipoContratto  || "Acquisto").trim();
  const clausola             = (req.body.clausola       || "").trim()  || null;
  const importoClausola      = req.body.importoClausola != null && req.body.importoClausola !== "" ? parseFloat(req.body.importoClausola) : null;
  const scadenzaClausolaRaw  = (req.body.scadenzaClausola || "").trim();
  const scadenzaClausola     = scadenzaClausolaRaw ? new Date(scadenzaClausolaRaw) : null;
  const anniContrattoProposti = parseInt(req.body.anniContrattoProposti, 10);
  let categoriaProposta       = (req.body.categoriaProposta || "").trim();

  if (!fantaTeamRiceventeId || !giocatoreId || isNaN(importoOfferta) || importoOfferta <= 0) {
    return res.status(400).json({ error: "Parametri mancanti o non validi." });
  }
  if (!dataDecorrenza || !/^\d{2}-\d{4}$/.test(dataDecorrenza)) {
    return res.status(400).json({ error: "dataDecorrenza obbligatoria (formato MM-YYYY)." });
  }
  if (fantaTeamRiceventeId === myTeam.id) {
    return res.status(400).json({ error: "Non puoi fare un'offerta a te stesso." });
  }

  // Validazione dataDecorrenza rispetto alle finestre di mercato privato
  const _params = await parametriService.getAll();
  const { valida, errore } = isDataDecorrenzaValida(dataDecorrenza, _params);
  if (!valida) {
    return res.status(400).json({ error: errore });
  }

  // Validazione anni contratto e categoria proposta
  const durataMin = parseInt(_params.contratto_durata_min || "1", 10);
  const durataMax = parseInt(_params.contratto_durata_max || "3", 10);
  const CATEGORIE_VALIDE_PROPOSTA = ["InRosa", "FuoriRosa", "U21"];
  if (isNaN(anniContrattoProposti) || anniContrattoProposti < durataMin || anniContrattoProposti > durataMax) {
    return res.status(400).json({ error: `anniContrattoProposti deve essere tra ${durataMin} e ${durataMax}.` });
  }
  if (!CATEGORIE_VALIDE_PROPOSTA.includes(categoriaProposta)) {
    return res.status(400).json({ error: `categoriaProposta deve essere uno di: ${CATEGORIE_VALIDE_PROPOSTA.join(", ")}.` });
  }

  // Verifica che il giocatore appartenga effettivamente al team ricevente
  const contratto = await prisma.contratto.findFirst({
    where: { giocatoreId, fantaTeamId: fantaTeamRiceventeId, tipo: "Acquisto", valido: true },
  });
  if (!contratto) {
    return res.status(400).json({ error: "Il giocatore non risulta in rosa nel team selezionato." });
  }

  // Regola: si possono dare in prestito SOLO giocatori in FuoriRosa
  if (tipoContratto === "Prestito") {
    const rosaPrestito = await prisma.rosaGiocatore.findUnique({
      where:   { fantaTeamId_giocatoreId: { fantaTeamId: fantaTeamRiceventeId, giocatoreId } },
      select:  { categoria: true },
    });
    if (!rosaPrestito || rosaPrestito.categoria !== "FuoriRosa") {
      return res.status(400).json({
        error: "Si possono dare in prestito solo giocatori in FuoriRosa (regolamento Art. 20).",
      });
    }
  }

  // Ultima quotazione
  const ultimaQuot = await prisma.quotazione.findFirst({
    where:   { giocatoreId },
    orderBy: { createdAt: "desc" },
  });
  if (!ultimaQuot?.valore) {
    return res.status(400).json({ error: "Nessuna quotazione disponibile per questo giocatore. Impossibile validare l'offerta." });
  }
  const valoreRif = Number(ultimaQuot.valore);
  const minPct     = parseFloat(_params.contratto_prezzo_min_pct || "0.60");
  const maxPct     = parseFloat(_params.contratto_prezzo_max_pct || "1.40");
  const minOfferta = Math.round(valoreRif * minPct * 100) / 100;
  const maxOfferta = Math.round(valoreRif * maxPct * 100) / 100;

  if (importoOfferta < minOfferta || importoOfferta > maxOfferta) {
    return res.status(400).json({
      error: `L'offerta deve essere tra ${minOfferta.toFixed(2)} M e ${maxOfferta.toFixed(2)} M (${Math.round(minPct*100)}%–${Math.round(maxPct*100)}% del valore di mercato ${valoreRif.toFixed(2)} M).`,
      minOfferta, maxOfferta, valoreRif,
    });
  }

  // Verifica slot rosa acquirente per la categoria proposta
  const [rosaAcquirente, targetGiocatore] = await Promise.all([
    prisma.rosaGiocatore.findMany({
      where:  { fantaTeamId: myTeam.id },
      select: { categoria: true, giocatore: { select: { ruolo: true } } },
    }),
    prisma.giocatore.findUnique({
      where:  { id: giocatoreId },
      select: { ruolo: true, eta: true },
    }),
  ]);
  const maxInRosa    = parseInt(_params.rosa_max_giocatori || "25", 10);
  const maxFuoriRosa = parseInt(_params.rosa_max_fuorirosa || "5",  10);
  const maxU21       = parseInt(_params.rosa_max_under21   || "2",  10);
  const maxTotale    = maxInRosa + maxFuoriRosa + maxU21;

  const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
  const ROLE_LABEL = { P: 'Portieri', D: 'Difensori', C: 'Centrocampisti', A: 'Attaccanti' };

  const inRosaCount    = rosaAcquirente.filter(r => r.categoria === "InRosa").length;
  const fuoriRosaCount = rosaAcquirente.filter(r => r.categoria === "FuoriRosa").length;
  const u21Count       = rosaAcquirente.filter(r => r.categoria === "U21").length;
  const eta            = targetGiocatore?.eta;

  // Rosa al limite massimo: ogni acquisto richiede la dichiarazione di un taglio
  const totalePlayers = inRosaCount + fuoriRosaCount + u21Count;
  const totalFull     = totalePlayers >= maxTotale;

  if (categoriaProposta === "InRosa") {
    const ruolo       = targetGiocatore?.ruolo;
    const maxPerRuolo = ROLE_MAX[ruolo];
    const countRuolo  = maxPerRuolo !== undefined
      ? rosaAcquirente.filter(r => r.categoria === "InRosa" && r.giocatore?.ruolo === ruolo).length
      : 0;
    const roleFull    = maxPerRuolo !== undefined && countRuolo >= maxPerRuolo;

    if (totalFull) {
      const errTaglio = await _validaTaglioDichiarato({
        req, myTeam, catDest: "InRosa", ruoloNuovo: ruolo, totalePlayers, maxTotale,
        decorrenzaImmediata: isDecorrenzaImmediata(dataDecorrenza),
      });
      if (errTaglio) return res.status(400).json(errTaglio);
    }

    // Se il taglio dichiarato libera già lo slot ruolo (stesso ruolo, In Rosa)
    // non serve spostare nessun titolare.
    if (roleFull && !req._taglioStessoRuolo) {
      const spostamentoFuoriRosaId = req.body.spostamentoFuoriRosaId
        ? parseInt(req.body.spostamentoFuoriRosaId, 10) : null;
      const spostamentoU21Id       = req.body.spostamentoU21Id
        ? parseInt(req.body.spostamentoU21Id, 10) : null;

      if (spostamentoFuoriRosaId) {
        // Presidente dichiara quale InRosa spostare in FuoriRosa per liberare lo slot
        if (fuoriRosaCount >= maxFuoriRosa) {
          return res.status(400).json({ error: "FuoriRosa al completo: impossibile spostare un giocatore per fare spazio." });
        }
        // Verifica ownership + categoria InRosa + stesso ruolo via DB
        const rosaCheck = await prisma.rosaGiocatore.findUnique({
          where:   { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: spostamentoFuoriRosaId } },
          include: { giocatore: { select: { ruolo: true } } },
        });
        if (!rosaCheck || rosaCheck.categoria !== "InRosa") {
          return res.status(400).json({ error: "Giocatore da spostare non trovato o non in Rosa." });
        }
        if (rosaCheck.giocatore.ruolo !== targetGiocatore?.ruolo) {
          return res.status(400).json({ error: "Il giocatore da spostare deve avere lo stesso ruolo del nuovo acquisto." });
        }
        req._spostamentoFuoriRosaId = spostamentoFuoriRosaId;
        // categoriaProposta rimane InRosa
      } else if (spostamentoU21Id) {
        // Presidente dichiara quale InRosa (≤ 21 anni) spostare in U21 per liberare lo slot
        if (u21Count >= maxU21) {
          return res.status(400).json({ error: "Slot U21 al completo: impossibile spostare un giocatore per fare spazio." });
        }
        const rosaCheck = await prisma.rosaGiocatore.findUnique({
          where:   { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: spostamentoU21Id } },
          include: { giocatore: { select: { ruolo: true, eta: true } } },
        });
        if (!rosaCheck || rosaCheck.categoria !== "InRosa") {
          return res.status(400).json({ error: "Giocatore da spostare non trovato o non in Rosa." });
        }
        if (rosaCheck.giocatore.ruolo !== targetGiocatore?.ruolo) {
          return res.status(400).json({ error: "Il giocatore da spostare deve avere lo stesso ruolo del nuovo acquisto." });
        }
        if (rosaCheck.giocatore.eta == null || rosaCheck.giocatore.eta > 21) {
          return res.status(400).json({ error: "Per spostare un giocatore in U21 deve avere al massimo 21 anni." });
        }
        req._spostamentoU21Id = spostamentoU21Id;
        // categoriaProposta rimane InRosa
      } else {
        // Nessuno spostamento dichiarato: fallback automatico FuoriRosa → U21 → errore con hint
        if (fuoriRosaCount < maxFuoriRosa) {
          categoriaProposta = "FuoriRosa";
        } else if (u21Count < maxU21 && eta != null && eta <= 21) {
          categoriaProposta = "U21";
        } else {
          return res.status(400).json({
            error: totalFull
              ? `Slot ${ROLE_LABEL[ruolo] || ''} In Rosa esauriti e nessuno slot Fuori Rosa/U21 libero: dichiara il taglio di un giocatore In Rosa dello stesso ruolo (${ROLE_LABEL[ruolo] || ruolo}) del nuovo acquisto, così si libera esattamente lo slot che serve.`
              : `Slot ${ROLE_LABEL[ruolo] || ''} InRosa esauriti. Sposta un giocatore dello stesso ruolo in FuoriRosa o in U21 (se ≤ 21 anni) per liberare lo slot.`,
            roleFull: true,
            ruolo,
            u21Libero: u21Count < maxU21,
          });
        }
      }
    }
  } else if (categoriaProposta === "FuoriRosa") {
    if (totalFull) {
      const errTaglio = await _validaTaglioDichiarato({
        req, myTeam, catDest: "FuoriRosa", ruoloNuovo: null, totalePlayers, maxTotale,
        decorrenzaImmediata: isDecorrenzaImmediata(dataDecorrenza),
      });
      if (errTaglio) return res.status(400).json(errTaglio);
    } else if (fuoriRosaCount >= maxFuoriRosa) {
      return res.status(400).json({ error: `Slot FuoriRosa esauriti: ${fuoriRosaCount}/${maxFuoriRosa}.` });
    }
  } else if (categoriaProposta === "U21") {
    if (totalFull) {
      const errTaglio = await _validaTaglioDichiarato({
        req, myTeam, catDest: "U21", ruoloNuovo: null, totalePlayers, maxTotale,
        decorrenzaImmediata: isDecorrenzaImmediata(dataDecorrenza),
      });
      if (errTaglio) return res.status(400).json(errTaglio);
    } else if (u21Count >= maxU21) {
      return res.status(400).json({ error: `Slot U21 esauriti: ${u21Count}/${maxU21}.` });
    }
    if (eta == null || eta > 21) {
      return res.status(400).json({ error: `Il giocatore non è eleggibile per lo slot U21 (età: ${eta ?? '—'}).` });
    }
  }

  // Verifica offerta già in corso sullo stesso giocatore (dal lato acquirente)
  const esistente = await prisma.trattativaMercato.findFirst({
    where: { giocatoreId, fantaTeamMittenteId: myTeam.id, stato: "PENDING" },
  });
  if (esistente) {
    return res.status(400).json({ error: "Hai già un'offerta pendente per questo giocatore." });
  }

  // Verifica che il venditore non abbia già ceduto il giocatore in una trattativa differita o pendente
  const venditaAttiva = await prisma.trattativaMercato.findFirst({
    where: {
      giocatoreId,
      fantaTeamRiceventeId,
      stato: { in: ["PENDING", "COMPLETED_DEFERRED"] },
    },
  });
  if (venditaAttiva) {
    return res.status(400).json({
      error: "Il giocatore è già coinvolto in una trattativa attiva o in un trasferimento differito da parte del venditore.",
    });
  }

  // Scadenza: N giorni da parametro
  const scadenzaGiorni = parseInt(_params.mercato_p2p_scadenza_giorni || "7", 10);
  const scadenzaAt = new Date(Date.now() + scadenzaGiorni * 24 * 60 * 60 * 1000);

  // Converte "MM-YYYY" in Date (primo giorno del mese UTC) per il campo DateTime di Prisma
  const [_ddM, _ddY] = dataDecorrenza.split("-").map(Number);
  const dataDecorrenzaDate = new Date(Date.UTC(_ddY, _ddM - 1, 1));

  const trattativa = await prisma.trattativaMercato.create({
    data: {
      giocatoreId,
      fantaTeamMittenteId:  myTeam.id,
      fantaTeamRiceventeId,
      importoOfferta,
      valoreRiferimento:    valoreRif,
      dataDecorrenza:       dataDecorrenzaDate,
      tipoContratto,
      clausola:             clausola || null,
      importoClausola:      importoClausola ?? null,
      scadenzaClausola:     scadenzaClausola ?? null,
      anniContrattoProposti,
      categoriaProposta,
      scadenzaAt,
      taglioContrattoId:      req._taglioContrattoId      || null,
      spostamentoFuoriRosaId: req._spostamentoFuoriRosaId || null,
      spostamentoU21Id:       req._spostamentoU21Id       || null,
    },
    include: {
      giocatore:         { select: { nome: true } },
      fantaTeamMittente: { select: { nome: true } },
    },
  });

  // Se dichiarato un taglio, crea la RichiestaTaglio in stato PENDING (richiede approvazione admin)
  if (req._taglioContrattoId) {
    const _taglioGiocatore = await prisma.giocatore.findUnique({
      where:  { id: req._taglioGiocatoreId },
      select: { nome: true },
    }).catch(() => null);

    await prisma.richiestaTaglio.create({
      data: {
        contrattoId:  req._taglioContrattoId,
        fantaTeamId:  myTeam.id,
        giocatoreId:  req._taglioGiocatoreId,
        stato:        'PENDING',
        trattativaId: trattativa.id,
        tipo:         req._taglioTipo || 'IMMEDIATO',
      },
    }).catch(() => {});

    // Notifica agli admin: email + banner
    const _linkTagli = `${process.env.FRONTEND_BASE_URL || `http://localhost:${process.env.PORT || 3000}`}/admin/richieste-taglio`;
    const _nomeTaglio = _taglioGiocatore?.nome || `#${req._taglioGiocatoreId}`;
    const _tipoLabelMap = { IMMEDIATO: 'taglio immediato', FINE_STAGIONE: 'taglio a fine stagione (30/06)', NON_RINNOVO: 'non-rinnovo vincolante' };
    const _tipoDescr = _tipoLabelMap[req._taglioTipo] || 'taglio';
    const _admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
    for (const adm of _admins) {
      sendNotifEmail(
        adm.id,
        `[FantaLega] ✂ Richiesta ${_tipoDescr} collegata a offerta — ${myTeam.nome}`,
        `<p><strong>${myTeam.nome}</strong> ha inviato un'offerta per <strong>${trattativa.giocatore.nome}</strong> e ha dichiarato un <strong>${_tipoDescr}</strong> per <strong>${_nomeTaglio}</strong> per liberare lo slot.</p>
         <p>La richiesta richiede la tua approvazione prima che il venditore possa rispondere.</p>
         <p><a href="${_linkTagli}">Vai alle richieste di taglio</a></p>`,
        'taglio_mercato_admin'
      ).catch(() => {});
      createNotificaBanner(
        adm.id,
        `✂ ${myTeam.nome}: ${_tipoDescr} di ${_nomeTaglio} per offerta su ${trattativa.giocatore.nome}. Approva per sbloccare il venditore.`,
        '/admin/richieste-taglio'
      ).catch(() => {});
    }
  }

  // Notifica email al presidente ricevente (rispetta preferenza notifEmail)
  const teamRicevente = await prisma.fantaTeam.findUnique({
    where:  { id: fantaTeamRiceventeId },
    select: { user: { select: { id: true, nickname: true } } },
  });
  if (teamRicevente?.user?.id) {
    const linkTrattativa = `${process.env.FRONTEND_BASE_URL || `http://${process.env.HOST || 'localhost'}:${process.env.PORT || 3000}`}/mercato/inbox?trattativaId=${trattativa.id}`;
    sendNotifEmail(
      teamRicevente.user.id,
      `[FantaLega] 💸 Nuova proposta di mercato ricevuta!`,
      `<p>Il FantaTeam <strong>${trattativa.fantaTeamMittente.nome}</strong> ha appena inviato una proposta ufficiale per l'acquisto di <strong>${trattativa.giocatore.nome}</strong>.</p>
<ul>
    <li><strong>Offerta sul piatto:</strong> ${importoOfferta.toFixed(2)} crediti</li>
    <li><strong>Tipo Contratto:</strong> ${tipoContratto}</li>
    ${clausola ? `<li><strong>Clausola:</strong> ${{ DirittoRicompra: 'Diritto di Ricompra', ObbligoRicompra: 'Obbligo di Ricompra', DirittoRiscatto: 'Diritto di Riscatto', ObbligoRiscatto: 'Obbligo di Riscatto' }[clausola] || clausola}${importoClausola != null ? ` — <strong>${importoClausola.toFixed(2)} M</strong>` : ''}${scadenzaClausola ? ` — scade il <strong>${scadenzaClausola.toLocaleDateString('it-IT')}</strong>` : ''}</li>` : ''}
    <li><strong>Data Decorrenza:</strong> ${dataDecorrenza}</li>
    <li><strong>Durata contratto proposta:</strong> ${anniContrattoProposti} anni</li>
    <li><strong>Categoria in rosa proposta:</strong> ${categoriaProposta}</li>
</ul>
<p>L'acquirente offre al giocatore un contratto di <strong>${anniContrattoProposti} anni</strong> come giocatore <strong>${categoriaProposta}</strong>.</p>
<p>Per visualizzare i dettagli completi, accettare o rifiutare la proposta, clicca sul pulsante sottostante:</p>
<div style="text-align: center; margin: 20px 0;">
    <a href="${linkTrattativa}" style="background-color: #28a745; color: white; padding: 12px 20px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">Visualizza e Rispondi all'Offerta</a>
</div>
<p style="font-size: 11px; color: #666;">Se il pulsante non funziona, copia e incolla questo link nel tuo browser: ${linkTrattativa}</p>`,
      'mercato_offerta_ricevuta'
    );
  }

  await logAction({
    azione:    "CREATE",
    entita:    "trattativa_mercato",
    entitaId:  trattativa.id,
    dettaglio: {
      giocatoreId,
      fantaTeamMittenteId:  myTeam.id,
      fantaTeamRiceventeId,
      importoOfferta,
      valoreRiferimento:    valoreRif,
      dataDecorrenza,
      tipoContratto,
      clausola:             clausola || null,
      importoClausola:      importoClausola ?? null,
      anniContrattoProposti,
      categoriaProposta,
    },
    adminId: req.user.id,
  });

  const _msgsOfferta = [
    `🤫 NOTIZIA BOMBA! Una proposta di mercato è appena atterrata sul tavolo... qualcuno vuole comprare qualcuno! Chi sarà? 👀🔥`,
    `📨 OFFERTA IN ARRIVO! Qualcuno ha appena mosso le acque del mercato... una proposta ufficiale è sul tavolo! 🔎`,
    `👀 SI MUOVE QUALCOSA! Un presidente ha appena recapitato una busta... dentro c'è un'offerta di mercato! 💼`,
    `🕵️ INDISCREZIONE DI MERCATO! Fonti vicine alla lega parlano di una trattativa in corso. I diretti interessati sono al corrente. Restate sintonizzati! 📡`,
    `💣 BOMBA! Il mercato non dorme mai: una nuova offerta è appena entrata in gioco. Qualcuno sta per perdere (o guadagnare) un pezzo della propria rosa! 😏`,
    `🔔 DING DING! Suona la campana del mercato! Una proposta formale è stata recapitata. Il destinatario ha 48 ore per rispondere... ⏱️`,
    `🤐 Non possiamo dirvi chi, non possiamo dirvi quanto... ma una proposta di mercato è appena partita. Bocche cucite! 🤫`,
  ];
  require('../services/whatsapp.service')
    .sendToGroup(_msgsOfferta[Math.floor(Math.random() * _msgsOfferta.length)], 'offerta_mercato')
    .catch(() => {});

  return res.status(201).json({ ok: true, trattativaId: trattativa.id, categoriaAssegnata: categoriaProposta });
}

// ═══════════════════════════════════════════════════════════════════════════════
// HELPER PRIVATO: esegue il trasferimento (usato da rispondiOfferta e finalizzaTransferimento)
// ═══════════════════════════════════════════════════════════════════════════════

// ── WhatsApp (gruppo di DEFAULT): posizioni di rosa cambiate in un acquisto P2P ─
const P2P_WA_CAT_LABEL = { InRosa: '✅ In rosa', FuoriRosa: '🚫 Fuori rosa', U21: '👶 U21' };

/**
 * Solo per trasferimenti P2P IMMEDIATI in cui l'acquirente mette subito il
 * giocatore InRosa (categoria === "InRosa"). Annuncia sul gruppo WhatsApp di
 * default (whatsapp_group_id) chi ha cambiato posizione in rosa: il nuovo
 * acquisto e, se c'è stato, lo spostamento di un InRosa dello stesso ruolo in
 * FuoriRosa/U21 per fargli posto. Fire-and-forget: non blocca e non lancia errori.
 */
async function _inviaWaPosizioniRosaP2P(trattativa) {
  const whatsapp = require('../services/whatsapp.service');

  const buyerTeam = await prisma.fantaTeam.findUnique({
    where:   { id: trattativa.fantaTeamMittenteId },
    include: { user: { select: { nickname: true, email: true } } },
  });
  if (!buyerTeam) return;

  const ids = [trattativa.giocatoreId];
  if (trattativa.spostamentoFuoriRosaId) ids.push(trattativa.spostamentoFuoriRosaId);
  if (trattativa.spostamentoU21Id)       ids.push(trattativa.spostamentoU21Id);

  const giocatori = await prisma.giocatore.findMany({
    where:  { id: { in: ids } },
    select: { id: true, nome: true, ruolo: true, squadra: true },
  });
  const mappa = new Map(giocatori.map((g) => [g.id, g]));
  const nuovo  = mappa.get(trattativa.giocatoreId);
  if (!nuovo) return;

  const teamNome   = buyerTeam.nome || `Team #${trattativa.fantaTeamMittenteId}`;
  const presidente = buyerTeam.user?.nickname || buyerTeam.user?.email || '';
  const venditore  = trattativa.fantaTeamRicevente?.nome || '';

  // Raggruppa per destinazione i giocatori che hanno cambiato posizione
  const perCat = { InRosa: [], FuoriRosa: [], U21: [] };
  perCat.InRosa.push(nuovo);
  if (trattativa.spostamentoFuoriRosaId) { const s = mappa.get(trattativa.spostamentoFuoriRosaId); if (s) perCat.FuoriRosa.push(s); }
  if (trattativa.spostamentoU21Id)       { const s = mappa.get(trattativa.spostamentoU21Id);       if (s) perCat.U21.push(s); }

  const righe = [];
  for (const cat of ['InRosa', 'FuoriRosa', 'U21']) {
    if (!perCat[cat].length) continue;
    const dettagli = perCat[cat].map((g) => `*${g.nome}* (${g.ruolo})`).join(', ');
    righe.push(`• ${P2P_WA_CAT_LABEL[cat]}: ${dettagli}`);
  }
  if (!righe.length) return;

  const msg = [
    `🛒 *${teamNome}* acquista *${nuovo.nome}* (${nuovo.ruolo}${nuovo.squadra ? `, ${nuovo.squadra}` : ''}) dal mercato privato${venditore ? ` (da *${venditore}*)` : ''}.`,
    `🔀 Posizioni di rosa aggiornate${presidente ? ` da *${presidente}*` : ''}:`,
    ...righe,
  ].join('\n');

  whatsapp.sendToGroup(msg).catch((err) => {
    console.error('[mercato] WA posizioni rosa p2p error:', err?.message);
  });
}

async function _eseguiTransferimentoTx(tx, trattativa, anniContratto, categoria, userId, params, opts = {}) {
  const id             = trattativa.id;
  const importo        = Number(trattativa.importoOfferta);
  const stagione       = stagioneCorrente();
  const dataDecorrenza = trattativa.dataDecorrenza;
  const immediato      = !dataDecorrenza || isDecorrenzaImmediata(dataDecorrenza);

  const oggi        = new Date();
  // dataStipula: se immediato usa la data odierna come oggetto Date, altrimenti usa dataDecorrenza (MM-YYYY, convertita da fromMMYYYY)
  const dataStipula = immediato
    ? new Date(Date.UTC(oggi.getUTCFullYear(), oggi.getUTCMonth(), oggi.getUTCDate(), 12, 0, 0))
    : dataDecorrenza;

  // dataFine: sempre un Date object per evitare che Prisma riceva una plain date string non valida
  // La sessione invernale (gen-feb) consuma il 1° anno nella stagione corrente → -1 sull'anno
  const estivoTx = isDecorrenzaEstiva(dataDecorrenza);
  let dataFine;
  if (immediato) {
    const fineYear = estivoTx ? oggi.getUTCFullYear() + anniContratto : oggi.getUTCFullYear() + anniContratto - 1;
    dataFine = new Date(Date.UTC(fineYear, 5, 30, 12, 0, 0));
  } else {
    const [, yyyy] = dataDecorrenza.split("-").map(Number);
    const fineYear = estivoTx ? yyyy + anniContratto : yyyy + anniContratto - 1;
    dataFine = new Date(Date.UTC(fineYear, 5, 30, 12, 0, 0));
  }

  let movimentoBuyer  = null;
  let movimentoSeller = null;
  let nuovoContratto  = null;
  let stipendioNuovo  = 0;
  let rimborsoSeller  = 0;

  // Corpo dell'operazione: usa il client transazionale `tx` ricevuto dal chiamante
  {
    if (immediato) {
      // ── 0. Calcolo stipendi pro-rata ─────────────────────────────────────────
      const vecchioContratto = await tx.contratto.findFirst({
        where:   { giocatoreId: trattativa.giocatoreId, fantaTeamId: trattativa.fantaTeamRiceventeId, tipo: "Acquisto", valido: true },
        orderBy: { createdAt: "desc" },
      });
      const stipendioVecchio = vecchioContratto
        ? Math.round(Number(vecchioContratto.importoOperazione || 0) * 100) / 100
        : 0;

      const ultimaQuotTx = await tx.quotazione.findFirst({
        where:   { giocatoreId: trattativa.giocatoreId },
        orderBy: { createdAt: "desc" },
      });
      const quotVal = ultimaQuotTx?.valore ? Number(ultimaQuotTx.valore) : Number(trattativa.valoreRiferimento);

      const estivo       = isDecorrenzaEstiva(dataDecorrenza);
      const stipendioPct = estivo
        ? parseFloat(params.stipendio_percentuale           || "0.10")
        : parseFloat(params.stipendio_percentuale_invernale || "0.05");
      stipendioNuovo     = calcolaStipendio(quotVal, stipendioPct);
      rimborsoSeller     = estivo
        ? stipendioVecchio
        : Math.round(stipendioVecchio * 0.5 * 100) / 100;

      // ── A. SF acquirente ──────────────────────────────────────────────────────
      const sfBuyer = await tx.situazioneFinanziaria.findFirst({
        where:   { fantaTeamId: trattativa.fantaTeamMittenteId },
        orderBy: { updatedAt: "desc" },
      });
      if (!sfBuyer) throw new Error(`Situazione finanziaria non trovata per l'acquirente (teamId=${trattativa.fantaTeamMittenteId}).`);

      const creditiBuyer = Number(sfBuyer.crediti);
      const totaleDovuto = Math.round((importo + stipendioNuovo) * 100) / 100;
      if (!opts.skipCreditiCheck && creditiBuyer < totaleDovuto) {
        throw new Error(`Crediti insufficienti: hai ${creditiBuyer.toFixed(2)} M, serve ${totaleDovuto.toFixed(2)} M (cartellino ${importo.toFixed(2)} + stipendio ${stipendioNuovo.toFixed(2)}).`);
      }

      const movBuyerRes = await modificaCreditiTeam(tx, {
        sfId:            sfBuyer.id,
        fantaTeamId:     trattativa.fantaTeamMittenteId,
        deltaCrediti:    -totaleDovuto,
        deltaStipendi:   +stipendioNuovo,
        deltaPatrimonio: -totaleDovuto, // (crediti - totale) + valoreRose invariato al momento; il patrimonio viene ricomputato altrove
        causale:         CAUSALI.TRASFERIMENTO_P2P_ACQUISTO,
        contesto: {
          trattativaId:    id,
          giocatoreId:     trattativa.giocatoreId,
          giocatoreNome:   trattativa.giocatore.nome,
          contropartiteTeam: trattativa.fantaTeamRicevente.nome,
          ruolo:           "acquirente",
          importoCartellino: importo,
          stipendioIniziale: stipendioNuovo,
          totale:          totaleDovuto,
          dataDecorrenza:  dataDecorrenza || null,
          stagione,
        },
        adminId:      userId,
        checkCapienza: false, // già validato sopra con messaggio custom
      });
      movimentoBuyer = {
        sfId:       sfBuyer.id,
        ruolo:      "acquirente",
        presidente: trattativa.fantaTeamMittente.user?.nickname,
        crediti:    { prima: movBuyerRes.pre.crediti,    dopo: movBuyerRes.post.crediti },
        patrimonio: { prima: movBuyerRes.pre.patrimonio, dopo: movBuyerRes.post.patrimonio },
        stipendi:   { prima: movBuyerRes.pre.stipendi,   dopo: movBuyerRes.post.stipendi },
        movimentoId: movBuyerRes.movimento.id,
      };

      // ── B. SF venditore ───────────────────────────────────────────────────────
      const sfSeller = await tx.situazioneFinanziaria.findFirst({
        where:   { fantaTeamId: trattativa.fantaTeamRiceventeId },
        orderBy: { updatedAt: "desc" },
      });
      if (!sfSeller) throw new Error(`Situazione finanziaria non trovata per il venditore (teamId=${trattativa.fantaTeamRiceventeId}).`);

      const deltaCreditiSeller    = Math.round((importo + rimborsoSeller) * 100) / 100;
      const deltaStipendiSeller   = -rimborsoSeller;
      const deltaPatrimonioSeller = importo; // solo cartellino (rimborso stipendio non incide sul patrimonio)

      const movSellerRes = await modificaCreditiTeam(tx, {
        sfId:            sfSeller.id,
        fantaTeamId:     trattativa.fantaTeamRiceventeId,
        deltaCrediti:    deltaCreditiSeller,
        deltaStipendi:   deltaStipendiSeller,
        deltaPatrimonio: deltaPatrimonioSeller,
        causale:         CAUSALI.TRASFERIMENTO_P2P_VENDITA,
        contesto: {
          trattativaId:      id,
          giocatoreId:       trattativa.giocatoreId,
          giocatoreNome:     trattativa.giocatore.nome,
          contropartiteTeam: trattativa.fantaTeamMittente.nome,
          ruolo:             "venditore",
          importoCartellino: importo,
          rimborsoStipendio: rimborsoSeller,
          totale:            deltaCreditiSeller,
          dataDecorrenza:    dataDecorrenza || null,
          stagione,
        },
        adminId:       userId,
        checkCapienza: false,
      });
      movimentoSeller = {
        sfId:       sfSeller.id,
        ruolo:      "venditore",
        presidente: trattativa.fantaTeamRicevente.user?.nickname,
        crediti:    { prima: movSellerRes.pre.crediti,    dopo: movSellerRes.post.crediti },
        patrimonio: { prima: movSellerRes.pre.patrimonio, dopo: movSellerRes.post.patrimonio },
        stipendi:   { prima: movSellerRes.pre.stipendi,   dopo: movSellerRes.post.stipendi },
        movimentoId: movSellerRes.movimento.id,
      };

      // ── C. Invalida contratto attuale ─────────────────────────────────────────
      await tx.contratto.updateMany({
        where: {
          giocatoreId: trattativa.giocatoreId,
          fantaTeamId: trattativa.fantaTeamRiceventeId,
          tipo:        "Acquisto",
          valido:      true,
        },
        data: {
          valido:       false,
          destinazione: trattativa.fantaTeamMittente.nome,
        },
      });

      // ── D. Nuovo contratto ────────────────────────────────────────────────────
      nuovoContratto = await tx.contratto.create({
        data: {
          tipo:              trattativa.tipoContratto || "Acquisto",
          clausola:          trattativa.clausola || null,
          importoClausola:   trattativa.importoClausola ?? null,
          scadenzaClausola:  trattativa.scadenzaClausola ?? null,
          dataStipula,
          durataContratto:   anniContratto,
          dataFine,
          giocatoreId:       trattativa.giocatoreId,
          fantaTeamId:       trattativa.fantaTeamMittenteId,
          valoreGiocatore:   trattativa.valoreRiferimento,
          prezzoAcquisto:    importo,
          importoOperazione: stipendioNuovo,
          provenienza:       trattativa.fantaTeamRicevente.nome,
          destinazione:      trattativa.fantaTeamMittente.nome,
          valido:            true,
        },
      });

      // ── E. Rosa: rimuovi dal venditore, aggiungi all'acquirente ───────────────
      await tx.rosaGiocatore.deleteMany({
        where: { fantaTeamId: trattativa.fantaTeamRiceventeId, giocatoreId: trattativa.giocatoreId },
      });
      await tx.rosaGiocatore.upsert({
        where: {
          fantaTeamId_giocatoreId: {
            fantaTeamId: trattativa.fantaTeamMittenteId,
            giocatoreId: trattativa.giocatoreId,
          },
        },
        create: { fantaTeamId: trattativa.fantaTeamMittenteId, giocatoreId: trattativa.giocatoreId, categoria, stagione: stagioneCorrente() },
        update: { categoria },
      });

      // ── E2. Caso 1: sposta il giocatore dichiarato da InRosa a FuoriRosa o U21 ─
      if (categoria === "InRosa") {
        if (trattativa.spostamentoFuoriRosaId) {
          await tx.rosaGiocatore.update({
            where: { fantaTeamId_giocatoreId: { fantaTeamId: trattativa.fantaTeamMittenteId, giocatoreId: trattativa.spostamentoFuoriRosaId } },
            data:  { categoria: "FuoriRosa" },
          });
        } else if (trattativa.spostamentoU21Id) {
          await tx.rosaGiocatore.update({
            where: { fantaTeamId_giocatoreId: { fantaTeamId: trattativa.fantaTeamMittenteId, giocatoreId: trattativa.spostamentoU21Id } },
            data:  { categoria: "U21" },
          });
        }
      }

      // ── E3. Caso 1 (cessione): promuovi il fuori rosa del venditore in rosa ──
      if (trattativa.promozioneFuoriRosaId) {
        await tx.rosaGiocatore.update({
          where: { fantaTeamId_giocatoreId: { fantaTeamId: trattativa.fantaTeamRiceventeId, giocatoreId: trattativa.promozioneFuoriRosaId } },
          data:  { categoria: "InRosa" },
        });
      }

      // ── F. Marca COMPLETED ────────────────────────────────────────────────────
      if (id) {
        await tx.trattativaMercato.update({
          where: { id },
          data:  { stato: "COMPLETED", contrattoNuovoId: nuovoContratto.id },
        });
      }

    } else {
      // ── DECORRENZA FUTURA ─────────────────────────────────────────────────────
      const ultimaQuotDef    = await tx.quotazione.findFirst({
        where:   { giocatoreId: trattativa.giocatoreId },
        orderBy: { createdAt: "desc" },
      });
      const quotValDef        = ultimaQuotDef?.valore ? Number(ultimaQuotDef.valore) : Number(trattativa.valoreRiferimento);
      const estivoDef         = isDecorrenzaEstiva(dataDecorrenza);
      const stipendioPctDef   = estivoDef
        ? parseFloat(params.stipendio_percentuale           || "0.10")
        : parseFloat(params.stipendio_percentuale_invernale || "0.05");
      const stipendioNuovoDef = calcolaStipendio(quotValDef, stipendioPctDef);

      nuovoContratto = await tx.contratto.create({
        data: {
          tipo:              trattativa.tipoContratto || "Acquisto",
          clausola:          trattativa.clausola || null,
          importoClausola:   trattativa.importoClausola ?? null,
          scadenzaClausola:  trattativa.scadenzaClausola ?? null,
          dataStipula,
          durataContratto:   anniContratto,
          dataFine,
          giocatoreId:       trattativa.giocatoreId,
          fantaTeamId:       trattativa.fantaTeamMittenteId,
          valoreGiocatore:   trattativa.valoreRiferimento,
          prezzoAcquisto:    importo,
          importoOperazione: stipendioNuovoDef,
          provenienza:       trattativa.fantaTeamRicevente.nome,
          destinazione:      trattativa.fantaTeamMittente.nome,
          valido:            false,
        },
      });

      if (id) {
        await tx.trattativaMercato.update({
          where: { id },
          data:  { stato: "COMPLETED_DEFERRED", contrattoNuovoId: nuovoContratto.id },
        });
      }
    }
  }

  return {
    immediato,
    id,
    importo,
    dataDecorrenza,
    dataStipula,
    dataFine,
    movimentoBuyer,
    movimentoSeller,
    nuovoContratto,
    stipendioNuovo,
    rimborsoSeller,
  };
}

/**
 * Wrapper: esegue il trasferimento in una transazione dedicata e poi produce
 * log, email e messaggi WhatsApp.
 * Per operazioni composte (es. scambio P2P: due trasferimenti atomici) usare
 * `_eseguiTransferimentoTx` direttamente dentro la transazione esterna.
 */
async function _eseguiTransferimento(trattativa, anniContratto, categoria, userId, params) {
  const res = await prisma.$transaction((tx) =>
    _eseguiTransferimentoTx(tx, trattativa, anniContratto, categoria, userId, params)
  );
  const {
    immediato, id, importo, dataDecorrenza, dataFine,
    movimentoBuyer, movimentoSeller, nuovoContratto, stipendioNuovo, rimborsoSeller,
  } = res;

  // ── Log fuori transazione ─────────────────────────────────────────────────────
  const tipoOperazione = immediato ? "immediata" : "differita";
  await logAction({
    azione:    "CREATE",
    entita:    "trattativa_mercato",
    entitaId:  id,
    dettaglio: {
      tipo:             "finalizzazione",
      tipo_operazione:  tipoOperazione,
      decorrenza:       dataDecorrenza || null,
      giocatoreId:      trattativa.giocatoreId,
      giocatoreNome:    trattativa.giocatore.nome,
      importo,
      anniContratto,
      categoria,
      dataFine,
      contrattoNuovoId: nuovoContratto?.id,
      ...(immediato && {
        movimenti: [movimentoBuyer, movimentoSeller],
        stipendioNuovo,
        rimborsoSeller,
        rollbackSQL: [
          sfRollbackSQL(movimentoBuyer.sfId,  { crediti: movimentoBuyer.crediti.prima,  patrimonio: movimentoBuyer.patrimonio.prima,  stipendi: movimentoBuyer.stipendi.prima }),
          sfRollbackSQL(movimentoSeller.sfId, { crediti: movimentoSeller.crediti.prima, patrimonio: movimentoSeller.patrimonio.prima, stipendi: movimentoSeller.stipendi.prima }),
        ].filter(Boolean),
      }),
    },
    adminId: userId,
  });

  // ── Email notifiche ───────────────────────────────────────────────────────────
  const nomGiocatore = trattativa.giocatore.nome;
  if (immediato) {
    if (trattativa.fantaTeamRicevente.user?.id) {
      sendNotifEmail(
        trattativa.fantaTeamRicevente.user.id,
        `✅ Trasferimento completato: ${nomGiocatore}`,
        `<p>Il trasferimento di <strong>${nomGiocatore}</strong> al team
         <strong>${trattativa.fantaTeamMittente.nome}</strong> per
         <strong>${importo.toFixed(2)} M</strong> è stato completato.</p>
         <p>I crediti sono stati accreditati sulla tua situazione finanziaria.</p>`,
        'mercato_completato'
      );
    }
  } else {
    const destinatari = [trattativa.fantaTeamRicevente.user?.id, trattativa.fantaTeamMittente.user?.id].filter(Boolean);
    for (const uid of destinatari) {
      sendNotifEmail(
        uid,
        `📅 Trasferimento differito confermato: ${nomGiocatore}`,
        `<p>Il trasferimento di <strong>${nomGiocatore}</strong> dal team
         <strong>${trattativa.fantaTeamRicevente.nome}</strong> al team
         <strong>${trattativa.fantaTeamMittente.nome}</strong> per
         <strong>${importo.toFixed(2)} M</strong> è stato registrato con
         decorrenza <strong>${dataDecorrenza}</strong>.</p>
         <p>Il giocatore resterà nella rosa attuale e i crediti non saranno movimentati fino al raggiungimento della data di decorrenza.</p>`,
        'mercato_completato'
      );
    }
  }

  const _venditore  = trattativa.fantaTeamRicevente.nome;
  const _acquirente = trattativa.fantaTeamMittente.nome;
  const _importoStr = importo.toFixed(2);
  const _msgsImmediati = [
    `🚨 UFFICIALE! *${nomGiocatore}* lascia *${_venditore}* e veste la maglia di *${_acquirente}* per ${_importoStr} M! 🔥`,
    `💥 BOMBA DI MERCATO! *${nomGiocatore}* è un nuovo giocatore di *${_acquirente}*! *${_venditore}* incassa ${_importoStr} M. Colpo fatto! 💰`,
    `✍️ FIRMATO! *${nomGiocatore}* ha messo la firma con *${_acquirente}*. *${_venditore}* saluta e ringrazia per ${_importoStr} M. 🖊️`,
    `🤝 AFFARE CHIUSO! *${_acquirente}* mette le mani su *${nomGiocatore}*: ${_importoStr} M e giocatore preso! *${_venditore}* sorride. 💸`,
    `📰 BREAKING NEWS — *${nomGiocatore}* dice addio a *${_venditore}* e abbraccia *${_acquirente}* per ${_importoStr} M! 🤩`,
    `🔔 UFFICIALE: *${nomGiocatore}* si trasferisce da *${_venditore}* a *${_acquirente}* per ${_importoStr} M. Benvenuto! 👋`,
    `🚀 COLPO DI MERCATO! *${_acquirente}* vola su *${nomGiocatore}* e lo strappa a *${_venditore}* per ${_importoStr} M! 💨`,
  ];
  const _msgsSchedati = [
    `📅 AFFARE FATTO (con effetto futuro)! *${nomGiocatore}* → *${_acquirente}* per ${_importoStr} M, decorrenza ${dataDecorrenza}. Segnate il calendario! 🗓️`,
    `🗓️ OPERAZIONE PROGRAMMATA! *${nomGiocatore}* lascia *${_venditore}* e approda a *${_acquirente}* per ${_importoStr} M a partire da ${dataDecorrenza}. ⏳`,
    `📋 ACCORDO RAGGIUNTO! *${nomGiocatore}* da *${_venditore}* a *${_acquirente}* per ${_importoStr} M con decorrenza ${dataDecorrenza}. Il tempo farà il resto! ⌚`,
  ];
  const _clausolaLabel = { DirittoRicompra: 'Diritto di Ricompra', ObbligoRicompra: 'Obbligo di Ricompra', DirittoRiscatto: 'Diritto di Riscatto', ObbligoRiscatto: 'Obbligo di Riscatto' };
  const _clausolaSuffix = trattativa.clausola
    ? `\n📌 Con clausola di *${_clausolaLabel[trattativa.clausola] || trattativa.clausola}*${trattativa.importoClausola != null ? ` a *${Number(trattativa.importoClausola).toFixed(2)} M*` : ''}.`
    : '';
  const _pool  = immediato ? _msgsImmediati : _msgsSchedati;
  const _msgWa = _pool[Math.floor(Math.random() * _pool.length)] + _clausolaSuffix;
  require('../services/whatsapp.service').sendToGroup(_msgWa, 'acquisto_p2p').catch(() => {});

  // WhatsApp al gruppo di default: solo trasferimenti IMMEDIATI con giocatore
  // messo subito InRosa (con eventuale spostamento di un InRosa in FuoriRosa/U21)
  if (immediato && categoria === "InRosa") {
    _inviaWaPosizioniRosaP2P(trattativa).catch((err) => {
      console.error('[mercato] WA posizioni rosa p2p error:', err?.message);
    });
  }

  return { contrattoNuovoId: nuovoContratto?.id, differito: !immediato };
}

// ═══════════════════════════════════════════════════════════════════════════════
// PATCH /api/mercato/offerta/:id/risposta  — accetta o rifiuta
// Con anni/categoria presenti: esecuzione immediata al momento dell'accettazione.
// Senza (legacy): transita in ACCEPTED per finalizzazione manuale.
// ═══════════════════════════════════════════════════════════════════════════════
async function rispondiOfferta(req, res) {
  const id            = parseInt(req.params.id, 10);
  const azione        = (req.body.azione || "").toUpperCase(); // "ACCEPT" | "REJECT"
  const motivoRifiuto = (req.body.motivoRifiuto || "").trim() || null;

  if (!["ACCEPT", "REJECT"].includes(azione)) {
    return res.status(400).json({ error: "azione deve essere ACCEPT o REJECT." });
  }

  const myTeam = req.user.fantaTeam;
  const trattativa = await prisma.trattativaMercato.findUnique({
    where:   { id },
    include: {
      giocatore:          { select: { id: true, nome: true, ruolo: true } },
      fantaTeamMittente:  { include: { user: { select: { id: true, nickname: true, email: true } } } },
      fantaTeamRicevente: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
  });

  if (!trattativa) return res.status(404).json({ error: "Trattativa non trovata." });
  if (trattativa.fantaTeamRiceventeId !== myTeam?.id) {
    return res.status(403).json({ error: "Non sei autorizzato a rispondere a questa offerta." });
  }
  if (trattativa.stato !== "PENDING") {
    return res.status(400).json({ error: `La trattativa è già in stato ${trattativa.stato}.` });
  }

  // ── ACCETTAZIONE: verifica che il venditore non abbia già ceduto il giocatore altrove ─
  if (azione === "ACCEPT") {
    // Guard: taglio collegato ancora in attesa di approvazione admin
    const taglioBloccante = await prisma.richiestaTaglio.findFirst({
      where: { trattativaId: id, stato: 'PENDING' },
    });
    if (taglioBloccante) {
      return res.status(400).json({
        error: "L'acquirente ha una richiesta di taglio in attesa di approvazione admin. Non è possibile accettare l'offerta fino all'approvazione.",
        taglioBloccante: true,
      });
    }

    const altreVenditeAttive = await prisma.trattativaMercato.findFirst({
      where: {
        id:                  { not: id },
        giocatoreId:         trattativa.giocatoreId,
        fantaTeamRiceventeId: trattativa.fantaTeamRiceventeId,
        stato:               { in: ["PENDING", "COMPLETED_DEFERRED"] },
      },
    });
    if (altreVenditeAttive) {
      return res.status(400).json({
        error: "Impossibile accettare: il giocatore è già coinvolto in un'altra trattativa attiva o in un trasferimento differito.",
      });
    }

    // ── Caso 1 (cessione): promozione contestuale di un fuori rosa in rosa ────
    // Il venditore può dichiarare quale suo fuori rosa (stesso ruolo) prenderà il
    // posto del giocatore ceduto. Solo per Acquisto (niente promozione sui prestiti).
    const promozioneRaw = req.body.promozioneFuoriRosaId
      ? parseInt(req.body.promozioneFuoriRosaId, 10) : null;
    if (promozioneRaw && trattativa.tipoContratto === "Acquisto") {
      const promRosa = await prisma.rosaGiocatore.findUnique({
        where:   { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId: promozioneRaw } },
        include: { giocatore: { select: { ruolo: true } } },
      });
      if (!promRosa || promRosa.categoria !== "FuoriRosa") {
        return res.status(400).json({ error: "Il giocatore da promuovere deve essere in FuoriRosa." });
      }
      if (promRosa.giocatore.ruolo !== trattativa.giocatore.ruolo) {
        return res.status(400).json({ error: "Il giocatore da promuovere deve avere lo stesso ruolo del giocatore ceduto." });
      }
      await prisma.trattativaMercato.update({
        where: { id },
        data:  { promozioneFuoriRosaId: promozioneRaw },
      });
    }
  }

  // ── RIFIUTO ──────────────────────────────────────────────────────────────────
  if (azione === "REJECT") {
    await prisma.trattativaMercato.update({
      where: { id },
      data:  { stato: "REJECTED", motivoRifiuto },
    });
    // Annulla il taglio collegato (PENDING o CONDIZIONALE)
    await prisma.richiestaTaglio.updateMany({
      where: { trattativaId: id, stato: { in: ['PENDING', 'CONDIZIONALE'] } },
      data:  { stato: 'REJECTED', nota: 'Offerta rifiutata' },
    });
    if (trattativa.fantaTeamMittente.user?.id) {
      sendNotifEmail(
        trattativa.fantaTeamMittente.user.id,
        `Offerta rifiutata ❌ per ${trattativa.giocatore.nome}`,
        `<p>La tua offerta di <strong>${Number(trattativa.importoOfferta).toFixed(2)} M</strong>
         per <strong>${trattativa.giocatore.nome}</strong> è stata <strong>rifiutata ❌</strong>.</p>
         ${motivoRifiuto ? `<p>Motivazione: ${motivoRifiuto}</p>` : ""}`,
        'mercato_risposta'
      );
    }
    await logAction({
      azione:    "UPDATE",
      entita:    "trattativa_mercato",
      entitaId:  id,
      dettaglio: { nuovoStato: "REJECTED", motivoRifiuto },
      adminId:   req.user.id,
    });
    const _motivoWa = (motivoRifiuto && motivoRifiuto.trim()) ? motivoRifiuto.trim() : 'senza motivi apparenti';
    require('../services/whatsapp.service')
      .sendToGroup(`💔 Un'offerta di mercato è stata *rifiutata* — ${_motivoWa} 🚪`, 'offerta_mercato')
      .catch(() => {});
    return res.json({ ok: true, stato: "REJECTED" });
  }

  // ── ACCETTAZIONE CON ESECUZIONE IMMEDIATA ─────────────────────────────────────
  const anniContratto = trattativa.anniContrattoProposti;
  const categoria     = trattativa.categoriaProposta;

  // Fallback legacy: senza anni/categoria, transita solo in ACCEPTED (flusso manuale)
  if (!anniContratto || !categoria) {
    await prisma.trattativaMercato.update({
      where: { id },
      data:  { stato: "ACCEPTED" },
    });
    // Promuovi taglio condizionale a PENDING
    const scadenza = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await prisma.richiestaTaglio.updateMany({
      where: { trattativaId: id, stato: 'CONDIZIONALE' },
      data:  { stato: 'PENDING', esuberoScadenzaAt: scadenza },
    });
    if (trattativa.fantaTeamMittente.user?.id) {
      sendNotifEmail(
        trattativa.fantaTeamMittente.user.id,
        `Offerta accettata ✅ per ${trattativa.giocatore.nome}`,
        `<p>La tua offerta di <strong>${Number(trattativa.importoOfferta).toFixed(2)} M</strong>
         per <strong>${trattativa.giocatore.nome}</strong> è stata <strong>accettata ✅</strong>.</p>
         <p>Puoi ora procedere alla <a href="/mercato/inbox">finalizzazione del trasferimento</a>.</p>`,
        'mercato_risposta'
      );
    }
    await logAction({
      azione:    "UPDATE",
      entita:    "trattativa_mercato",
      entitaId:  id,
      dettaglio: { nuovoStato: "ACCEPTED" },
      adminId:   req.user.id,
    });
    return res.json({ ok: true, stato: "ACCEPTED" });
  }

  // Esegui il trasferimento immediatamente
  const params = await parametriService.getAll();
  try {
    const result = await _eseguiTransferimento(trattativa, anniContratto, categoria, req.user.id, params);
    // Promuovi il taglio condizionale a PENDING (ora che il trasferimento è avvenuto)
    const scadenza = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await prisma.richiestaTaglio.updateMany({
      where: { trattativaId: id, stato: 'CONDIZIONALE' },
      data:  { stato: 'PENDING', esuberoScadenzaAt: scadenza },
    });
    return res.json({ ok: true, stato: result.differito ? "COMPLETED_DEFERRED" : "COMPLETED", ...result });
  } catch (err) {
    await logAction({
      azione:    "ERROR",
      entita:    "trattativa_mercato",
      entitaId:  id,
      dettaglio: {
        fase:           "accettazione",
        errore:         err.message,
        giocatoreId:    trattativa.giocatoreId,
        giocatoreNome:  trattativa.giocatore.nome,
        mittente:       trattativa.fantaTeamMittente.nome,
        ricevente:      trattativa.fantaTeamRicevente.nome,
        importoOfferta: Number(trattativa.importoOfferta),
        dataDecorrenza: trattativa.dataDecorrenza,
      },
      adminId: req.user.id,
    }).catch(() => {});
    return res.status(400).json({ error: err.message });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// POST /api/mercato/offerta/:id/finalizza  — fallback per ACCEPTED legacy
// ═══════════════════════════════════════════════════════════════════════════════
async function finalizzaTransferimento(req, res) {
  const id              = parseInt(req.params.id, 10);
  const anniContratto   = parseInt(req.body.anniContratto, 10);
  const categoria       = req.body.categoria;
  const CATEGORIE_VALIDE = ["InRosa", "FuoriRosa", "U21"];

  const params    = await parametriService.getAll();
  const durataMin = parseInt(params.contratto_durata_min || "1", 10);
  const durataMax = parseInt(params.contratto_durata_max || "3", 10);

  if (isNaN(anniContratto) || anniContratto < durataMin || anniContratto > durataMax) {
    return res.status(400).json({ error: `anniContratto deve essere tra ${durataMin} e ${durataMax}.` });
  }
  if (!CATEGORIE_VALIDE.includes(categoria)) {
    return res.status(400).json({ error: `categoria deve essere uno di: ${CATEGORIE_VALIDE.join(", ")}.` });
  }

  const myTeam = req.user.fantaTeam;
  const trattativa = await prisma.trattativaMercato.findUnique({
    where:   { id },
    include: {
      giocatore:          { select: { id: true, nome: true, ruolo: true } },
      fantaTeamMittente:  { include: { user: { select: { id: true, nickname: true, email: true } } } },
      fantaTeamRicevente: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
  });

  if (!trattativa) return res.status(404).json({ error: "Trattativa non trovata." });
  if (trattativa.fantaTeamMittenteId !== myTeam?.id) {
    return res.status(403).json({ error: "Solo l'acquirente può finalizzare il trasferimento." });
  }
  if (trattativa.stato !== "ACCEPTED") {
    return res.status(400).json({ error: `La trattativa deve essere in stato ACCEPTED (attuale: ${trattativa.stato}).` });
  }

  try {
    const result = await _eseguiTransferimento(trattativa, anniContratto, categoria, req.user.id, params);
    return res.json({ ok: true, ...result });
  } catch (err) {
    await logAction({
      azione:    "ERROR",
      entita:    "trattativa_mercato",
      entitaId:  id,
      dettaglio: {
        fase:           "finalizzazione",
        errore:         err.message,
        giocatoreId:    trattativa.giocatoreId,
        giocatoreNome:  trattativa.giocatore.nome,
        mittente:       trattativa.fantaTeamMittente.nome,
        ricevente:      trattativa.fantaTeamRicevente.nome,
        importoOfferta: Number(trattativa.importoOfferta),
        dataDecorrenza: trattativa.dataDecorrenza,
      },
      adminId: req.user.id,
    }).catch(() => {});
    return res.status(400).json({ error: err.message });
  }
}


// ═══════════════════════════════════════════════════════════════════════════════
// JOB: attivaTrattativeDifferite
// Chiamato dall'admin panel o da un cron. Trova tutte le trattative
// COMPLETED_DEFERRED la cui dataDecorrenza corrisponde al mese corrente (o è
// passata), ed esegue il trasferimento effettivo (crediti + rosa).
// ═══════════════════════════════════════════════════════════════════════════════
async function attivaTrattativeDifferite() {
  const oggi    = new Date();
  const mmOggi  = oggi.getMonth() + 1;
  const yyyyOggi = oggi.getFullYear();
  const stagione = stagioneCorrente();

  // ID admin di sistema per i log del job automatico
  const sysAdmin = await prisma.user.findFirst({ where: { role: "ADMIN" }, select: { id: true } });
  const SYS_ADMIN_ID = sysAdmin?.id ?? 1;

  const pendenti = await prisma.trattativaMercato.findMany({
    where: { stato: "COMPLETED_DEFERRED" },
    include: {
      giocatore:          { select: { id: true, nome: true } },
      fantaTeamMittente:  { include: { user: { select: { id: true, nickname: true } } } },
      fantaTeamRicevente: { include: { user: { select: { id: true, nickname: true } } } },
    },
  });

  const params     = await parametriService.getAll();
  const risultati  = { attivati: 0, errori: [] };

  for (const t of pendenti) {
    const [mm, yyyy] = (t.dataDecorrenza || "").split("-").map(Number);
    if (!mm || !yyyy) continue;

    // Attiva solo se mese/anno corrente >= decorrenza
    const decDate  = new Date(yyyy, mm - 1, 1);
    const oggiDate = new Date(yyyyOggi, mmOggi - 1, 1);
    if (oggiDate < decDate) continue; // non ancora raggiunta

    const importo = Number(t.importoOfferta);
    let movBuyerAct  = null;
    let movSellerAct = null;
    let stipendioNuovoAct = 0;

    try {
      await prisma.$transaction(async (tx) => {
        // ── 0. Calcolo stipendi pro-rata al momento dell'attivazione ──────────
        const vecchioContrattoAct = await tx.contratto.findFirst({
          where:   { giocatoreId: t.giocatoreId, fantaTeamId: t.fantaTeamRiceventeId, tipo: "Acquisto", valido: true },
          orderBy: { createdAt: "desc" },
        });
        const stipendioVecchioAct = vecchioContrattoAct
          ? Math.round(Number(vecchioContrattoAct.importoOperazione || 0) * 100) / 100
          : 0;

        const ultimaQuotAct = await tx.quotazione.findFirst({
          where:   { giocatoreId: t.giocatoreId },
          orderBy: { createdAt: "desc" },
        });
        const quotValAct = ultimaQuotAct?.valore ? Number(ultimaQuotAct.valore) : Number(t.valoreRiferimento);

        const estivoAct      = isDecorrenzaEstiva(t.dataDecorrenza);
        const stipendioPct   = estivoAct
          ? parseFloat(params.stipendio_percentuale           || "0.10")
          : parseFloat(params.stipendio_percentuale_invernale || "0.05");
        stipendioNuovoAct    = calcolaStipendio(quotValAct, stipendioPct);
        const rimborsoSellerAct = estivoAct
          ? stipendioVecchioAct
          : Math.round(stipendioVecchioAct * 0.5 * 100) / 100;

        // ── A. Crediti acquirente (cartellino + stipendio) ─────────────────────
        const sfBuyer = await tx.situazioneFinanziaria.findFirst({
          where: { fantaTeamId: t.fantaTeamMittenteId },
          orderBy: { updatedAt: "desc" },
        });
        if (!sfBuyer) throw new Error(`SF non trovata per acquirente teamId=${t.fantaTeamMittenteId}`);
        const creditiBuyer = Number(sfBuyer.crediti);
        const totaleDovuto = Math.round((importo + stipendioNuovoAct) * 100) / 100;
        if (creditiBuyer < totaleDovuto) throw new Error(`Crediti insufficienti per attivazione differita (teamId=${t.fantaTeamMittenteId}): ${creditiBuyer.toFixed(2)} < ${totaleDovuto.toFixed(2)}`);

        const creditiBuyerNuovi  = Math.round((creditiBuyer - totaleDovuto) * 100) / 100;
        const patrimBuyerNuovi   = Math.round((Number(sfBuyer.patrimonio)   - totaleDovuto) * 100) / 100;
        const stipendiBuyerNuovi = Math.round((Number(sfBuyer.stipendi)     + stipendioNuovoAct) * 100) / 100;
        await tx.situazioneFinanziaria.update({
          where: { id: sfBuyer.id },
          data:  { crediti: creditiBuyerNuovi, patrimonio: patrimBuyerNuovi, stipendi: stipendiBuyerNuovi },
        });
        movBuyerAct = {
          sfId:       sfBuyer.id,
          ruolo:      "acquirente",
          crediti:    { prima: creditiBuyer,               dopo: creditiBuyerNuovi },
          patrimonio: { prima: Number(sfBuyer.patrimonio), dopo: patrimBuyerNuovi },
          stipendi:   { prima: Number(sfBuyer.stipendi),   dopo: stipendiBuyerNuovi },
        };

        // ── B. Crediti venditore (cartellino + rimborso stipendio) ─────────────
        const sfSeller = await tx.situazioneFinanziaria.findFirst({
          where: { fantaTeamId: t.fantaTeamRiceventeId },
          orderBy: { updatedAt: "desc" },
        });
        if (!sfSeller) throw new Error(`SF non trovata per venditore teamId=${t.fantaTeamRiceventeId}`);

        const creditiSellerNuovi  = Math.round((Number(sfSeller.crediti)    + importo + rimborsoSellerAct) * 100) / 100;
        const patrimSellerNuovi   = Math.round((Number(sfSeller.patrimonio) + importo) * 100) / 100;
        const stipendiSellerNuovi = Math.round((Number(sfSeller.stipendi)   - rimborsoSellerAct) * 100) / 100;
        await tx.situazioneFinanziaria.update({
          where: { id: sfSeller.id },
          data:  { crediti: creditiSellerNuovi, patrimonio: patrimSellerNuovi, stipendi: stipendiSellerNuovi },
        });
        movSellerAct = {
          sfId:       sfSeller.id,
          ruolo:      "venditore",
          crediti:    { prima: Number(sfSeller.crediti),    dopo: creditiSellerNuovi },
          patrimonio: { prima: Number(sfSeller.patrimonio), dopo: patrimSellerNuovi },
          stipendi:   { prima: Number(sfSeller.stipendi),   dopo: stipendiSellerNuovi },
        };

        // ── C. Invalida contratto attuale giocatore ────────────────────────────
        await tx.contratto.updateMany({
          where: {
            giocatoreId: t.giocatoreId,
            fantaTeamId: t.fantaTeamRiceventeId,
            tipo:        "Acquisto",
            valido:      true,
          },
          data: {
            valido:       false,
            destinazione: t.fantaTeamMittente.nome,
          },
        });

        // ── D. Attiva il contratto pre-creato e aggiorna importoOperazione ─────
        if (t.contrattoNuovoId) {
          await tx.contratto.update({
            where: { id: t.contrattoNuovoId },
            data:  { valido: true, importoOperazione: stipendioNuovoAct },
          });
        }

        // ── E. Rosa: rimuovi dal venditore, aggiungi all'acquirente ────────────
        await tx.rosaGiocatore.deleteMany({
          where: {
            fantaTeamId: t.fantaTeamRiceventeId,
            giocatoreId: t.giocatoreId,
          },
        });
        await tx.rosaGiocatore.create({
          data: {
            fantaTeamId: t.fantaTeamMittenteId,
            giocatoreId: t.giocatoreId,
            categoria:   t.categoriaProposta || "InRosa",
            stagione,
          },
        });

        // ── E2. Spostamento dichiarato (InRosa → FuoriRosa o U21) ──────────────
        if ((t.categoriaProposta || "InRosa") === "InRosa") {
          if (t.spostamentoFuoriRosaId) {
            await tx.rosaGiocatore.update({
              where: { fantaTeamId_giocatoreId: { fantaTeamId: t.fantaTeamMittenteId, giocatoreId: t.spostamentoFuoriRosaId } },
              data:  { categoria: "FuoriRosa" },
            });
          } else if (t.spostamentoU21Id) {
            await tx.rosaGiocatore.update({
              where: { fantaTeamId_giocatoreId: { fantaTeamId: t.fantaTeamMittenteId, giocatoreId: t.spostamentoU21Id } },
              data:  { categoria: "U21" },
            });
          }
        }

        // ── E3. Caso 1 (cessione): promuovi il fuori rosa del venditore in rosa ─
        if (t.promozioneFuoriRosaId) {
          await tx.rosaGiocatore.update({
            where: { fantaTeamId_giocatoreId: { fantaTeamId: t.fantaTeamRiceventeId, giocatoreId: t.promozioneFuoriRosaId } },
            data:  { categoria: "InRosa" },
          });
        }

        // ── F. Marca COMPLETED ─────────────────────────────────────────────────
        await tx.trattativaMercato.update({
          where: { id: t.id },
          data:  { stato: "COMPLETED" },
        });
      });

      await logAction({
        azione:    "UPDATE",
        entita:    "trattativa_mercato",
        entitaId:  t.id,
        dettaglio: {
          tipo_operazione: "attivazione_differita",
          decorrenza:      t.dataDecorrenza,
          giocatoreNome:   t.giocatore.nome,
          importo,
          stipendioNuovo:  stipendioNuovoAct,
          movimenti:       [movBuyerAct, movSellerAct].filter(Boolean),
          rollbackSQL: [
            sfRollbackSQL(movBuyerAct?.sfId,  movBuyerAct  ? { crediti: movBuyerAct.crediti.prima,  patrimonio: movBuyerAct.patrimonio.prima,  stipendi: movBuyerAct.stipendi.prima }  : null),
            sfRollbackSQL(movSellerAct?.sfId, movSellerAct ? { crediti: movSellerAct.crediti.prima, patrimonio: movSellerAct.patrimonio.prima, stipendi: movSellerAct.stipendi.prima } : null),
          ].filter(Boolean),
        },
        adminId: SYS_ADMIN_ID,
      });

      risultati.attivati++;

      // Email a entrambe le parti: trasferimento differito attivato
      try {
        const { sendNotifEmail } = require('../services/email.service');
        const nomG = t.giocatore.nome;
        const nomBuyer  = t.fantaTeamMittente.nome;
        const nomSeller = t.fantaTeamRicevente.nome;
        if (t.fantaTeamMittente.user?.id) {
          sendNotifEmail(
            t.fantaTeamMittente.user.id,
            `🔄 Trasferimento differito attivato: ${nomG}`,
            `<p><strong>${nomG}</strong> è ora nella tua rosa (${nomBuyer}).</p>
             <p>Il trasferimento differito da <strong>${nomSeller}</strong> per <strong>${importo.toFixed(2)} M</strong>
             è stato attivato automaticamente alla decorrenza <strong>${t.dataDecorrenza}</strong>.</p>`
          );
        }
        if (t.fantaTeamRicevente.user?.id) {
          sendNotifEmail(
            t.fantaTeamRicevente.user.id,
            `🔄 Trasferimento differito attivato: ${nomG}`,
            `<p><strong>${nomG}</strong> ha lasciato la tua rosa (${nomSeller}) e si è trasferito a <strong>${nomBuyer}</strong>.</p>
             <p>Crediti accreditati per il trasferimento differito con decorrenza <strong>${t.dataDecorrenza}</strong>.</p>`
          );
        }
      } catch { /* fire-and-forget */ }
    } catch (err) {
      risultati.errori.push({ trattativaId: t.id, giocatore: t.giocatore.nome, errore: err.message });
    }
  }

  return risultati;
}

// ═══════════════════════════════════════════════════════════════════════════════
// GET /admin/mercato/differiti  — lista trattative COMPLETED_DEFERRED (solo admin)
// ═══════════════════════════════════════════════════════════════════════════════
async function showAdminDifferiti(req, res) {
  try {
    const differiti = await prisma.trattativaMercato.findMany({
      where:   { stato: "COMPLETED_DEFERRED" },
      orderBy: { createdAt: "asc" },
      include: {
        giocatore:          { select: { id: true, nome: true, ruolo: true, squadra: true } },
        fantaTeamMittente:  { include: { user: { select: { nickname: true } } } },
        fantaTeamRicevente: { include: { user: { select: { nickname: true } } } },
      },
    });

    // Carica i contratti pre-creati (valido:false) per ciascuna trattativa
    const contrattoIds = differiti.map(t => t.contrattoNuovoId).filter(Boolean);
    const contratti = contrattoIds.length
      ? await prisma.contratto.findMany({ where: { id: { in: contrattoIds } } })
      : [];
    const contrattoMap = Object.fromEntries(contratti.map(c => [c.id, c]));
    differiti.forEach(t => { t.contratto = t.contrattoNuovoId ? (contrattoMap[t.contrattoNuovoId] || null) : null; });

    const params = await parametriService.getAll();
    const durataMin = parseInt(params.contratto_durata_min || "1", 10);
    const durataMax = parseInt(params.contratto_durata_max || "3", 10);

    res.render("admin/mercato-differiti", {
      currentUser: req.user,
      differiti,
      durataMin,
      durataMax,
      error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
      success: req.query.success ? decodeURIComponent(req.query.success) : null,
    });
  } catch (err) {
    console.error("showAdminDifferiti error:", err.message);
    res.render("admin/mercato-differiti", {
      currentUser: req.user,
      differiti: [],
      durataMin: 1, durataMax: 3,
      error: "Errore nel caricamento: " + err.message,
      success: null,
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// POST /admin/mercato/differiti/:id/modifica  — modifica trattativa differita
// Campi modificabili: importoOfferta, dataDecorrenza (MM-YYYY), anniContrattoProposti,
//                     categoriaProposta, e ricalcola stipendio sul contratto pre-creato
// ═══════════════════════════════════════════════════════════════════════════════
async function adminModificaDifferito(req, res) {
  const id                  = parseInt(req.params.id, 10);
  const importoOfferta      = parseFloat(req.body.importoOfferta);
  const dataDecorrenza      = (req.body.dataDecorrenza || "").trim();
  const anniContrattoProposti = parseInt(req.body.anniContrattoProposti, 10);
  const categoriaProposta   = (req.body.categoriaProposta || "").trim();
  const CATEGORIE_VALIDE    = ["InRosa", "FuoriRosa", "U21"];

  const redir = (err) => res.redirect(`/admin/mercato/differiti?error=${encodeURIComponent(err)}`);

  if (isNaN(importoOfferta) || importoOfferta <= 0) return redir("importoOfferta non valido.");
  if (!dataDecorrenza || !/^\d{2}-\d{4}$/.test(dataDecorrenza)) return redir("dataDecorrenza deve essere MM-YYYY.");
  if (isNaN(anniContrattoProposti) || anniContrattoProposti < 1) return redir("anniContrattoProposti non valido.");
  if (!CATEGORIE_VALIDE.includes(categoriaProposta)) return redir("categoriaProposta non valida.");

  try {
    const trattativa = await prisma.trattativaMercato.findUnique({ where: { id } });
    if (!trattativa) return redir("Trattativa non trovata.");
    if (trattativa.stato !== "COMPLETED_DEFERRED") return redir("La trattativa non è in stato COMPLETED_DEFERRED.");

    // Carica stato precedente del contratto pre-creato (per rollback)
    const contrattoPre = trattativa.contrattoNuovoId
      ? await prisma.contratto.findUnique({ where: { id: trattativa.contrattoNuovoId } })
      : null;

    const params = await parametriService.getAll();

    // Ricalcola stipendio in base alla nuova dataDecorrenza
    const estivo        = isDecorrenzaEstiva(dataDecorrenza);
    const stipendioPct  = estivo
      ? parseFloat(params.stipendio_percentuale           || "0.10")
      : parseFloat(params.stipendio_percentuale_invernale || "0.05");
    const ultimaQuot = await prisma.quotazione.findFirst({
      where:   { giocatoreId: trattativa.giocatoreId },
      orderBy: { createdAt: "desc" },
    });
    const quotVal     = ultimaQuot?.valore ? Number(ultimaQuot.valore) : Number(trattativa.valoreRiferimento);
    const stipendioNuovo = calcolaStipendio(quotVal, stipendioPct);

    // Ricalcola dataStipula e dataFine sul contratto pre-creato (Date objects)
    const [mm, yyyy] = dataDecorrenza.split("-").map(Number);
    const dataStipula  = new Date(Date.UTC(yyyy, mm - 1, 1, 12, 0, 0));
    const estivoMod    = isDecorrenzaEstiva(dataDecorrenza);
    const fineYearMod  = estivoMod ? yyyy + anniContrattoProposti : yyyy + anniContrattoProposti - 1;
    const dataFine     = new Date(Date.UTC(fineYearMod, 5, 30, 12, 0, 0));

    await prisma.$transaction(async (tx) => {
      await tx.trattativaMercato.update({
        where: { id },
        data: {
          importoOfferta,
          dataDecorrenza,
          anniContrattoProposti,
          categoriaProposta,
        },
      });
      // Aggiorna anche il contratto pre-creato (valido:false)
      if (trattativa.contrattoNuovoId) {
        await tx.contratto.update({
          where: { id: trattativa.contrattoNuovoId },
          data: {
            prezzoAcquisto:    importoOfferta,
            importoOperazione: stipendioNuovo,
            durataContratto:   anniContrattoProposti,
            dataStipula,
            dataFine,
          },
        });
      }
    });

    // stato_precedente FLAT (solo campi della trattativa) = compatibile con rollbackLog
    // I dati del contratto vanno in un campo extra non usato dal rollback automatico
    const statoPrecedente = {
      importoOfferta:       Number(trattativa.importoOfferta),
      dataDecorrenza:       trattativa.dataDecorrenza,
      anniContrattoProposti: trattativa.anniContrattoProposti,
      categoriaProposta:    trattativa.categoriaProposta,
      _contratto_pre: contrattoPre ? {
        id:                contrattoPre.id,
        prezzoAcquisto:    contrattoPre.prezzoAcquisto ? Number(contrattoPre.prezzoAcquisto) : null,
        importoOperazione: contrattoPre.importoOperazione ? Number(contrattoPre.importoOperazione) : null,
        durataContratto:   contrattoPre.durataContratto,
        dataStipula:       contrattoPre.dataStipula,
        dataFine:          contrattoPre.dataFine,
      } : null,
    };
    const statoSuccessivo = {
      importoOfferta,
      dataDecorrenza,
      anniContrattoProposti,
      categoriaProposta,
    };

    await logMutation({
      tipo_operazione: "UPDATE",
      entita:          "trattativa_mercato",
      entitaId:        id,
      stato_precedente: statoPrecedente,
      stato_successivo: statoSuccessivo,
      adminId:         req.user.id,
    });

    res.redirect(`/admin/mercato/differiti?success=${encodeURIComponent("Trattativa aggiornata con successo.")}`);
  } catch (err) {
    console.error("adminModificaDifferito error:", err.message);
    redir("Errore durante la modifica: " + err.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// POST /admin/mercato/differiti/:id/annulla  — annulla trattativa differita
// Elimina il contratto pre-creato (valido:false) e imposta stato = REJECTED
// ═══════════════════════════════════════════════════════════════════════════════
async function adminAnnullaDifferito(req, res) {
  const id    = parseInt(req.params.id, 10);
  const motivo = (req.body.motivo || "Annullato dall'admin").trim();

  const redir = (err) => res.redirect(`/admin/mercato/differiti?error=${encodeURIComponent(err)}`);

  try {
    const trattativa = await prisma.trattativaMercato.findUnique({ where: { id } });
    if (!trattativa) return redir("Trattativa non trovata.");
    if (trattativa.stato !== "COMPLETED_DEFERRED") return redir("La trattativa non è in stato COMPLETED_DEFERRED.");

    // Carica stato precedente (trattativa + contratto pre-creato) per rollback
    const contrattoPre = trattativa.contrattoNuovoId
      ? await prisma.contratto.findUnique({ where: { id: trattativa.contrattoNuovoId } })
      : null;

    await prisma.$transaction(async (tx) => {
      // Elimina il contratto pre-creato (valido:false)
      if (trattativa.contrattoNuovoId) {
        await tx.contratto.delete({ where: { id: trattativa.contrattoNuovoId } });
      }
      await tx.trattativaMercato.update({
        where: { id },
        data:  { stato: "REJECTED", motivoRifiuto: motivo, contrattoNuovoId: null },
      });
    });

    await logMutation({
      tipo_operazione: "UPDATE",
      entita:          "trattativa_mercato",
      entitaId:        id,
      stato_precedente: {
        stato:                trattativa.stato,
        motivoRifiuto:        trattativa.motivoRifiuto,
        contrattoNuovoId:     trattativa.contrattoNuovoId,
        importoOfferta:       Number(trattativa.importoOfferta),
        dataDecorrenza:       trattativa.dataDecorrenza,
        anniContrattoProposti: trattativa.anniContrattoProposti,
        categoriaProposta:    trattativa.categoriaProposta,
        _contratto_pre: contrattoPre ? {
          id:                contrattoPre.id,
          prezzoAcquisto:    contrattoPre.prezzoAcquisto ? Number(contrattoPre.prezzoAcquisto) : null,
          importoOperazione: contrattoPre.importoOperazione ? Number(contrattoPre.importoOperazione) : null,
          durataContratto:   contrattoPre.durataContratto,
          dataStipula:       contrattoPre.dataStipula,
          dataFine:          contrattoPre.dataFine,
        } : null,
        _non_rollbackable: "annullo_admin: il contratto pre-creato è stato eliminato, il rollback automatico non è supportato. Ripristinare manualmente.",
      },
      stato_successivo: {
        stato: "REJECTED", motivoRifiuto: motivo, contrattoNuovoId: null,
      },
      adminId: req.user.id,
    });

    res.redirect(`/admin/mercato/differiti?success=${encodeURIComponent("Trattativa annullata.")}`);
  } catch (err) {
    console.error("adminAnnullaDifferito error:", err.message);
    redir("Errore durante l'annullamento: " + err.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// RICOMPRA: logica interna + endpoint
// ═══════════════════════════════════════════════════════════════════════════════

async function _eseguiRicompra(contrattoId, { anniContratto, categoriaProposta }, adminId) {
  const anni = parseInt(anniContratto, 10);
  if (!anni || anni < 1) throw new Error("Durata contratto non valida.");
  if (!categoriaProposta) throw new Error("Categoria in rosa obbligatoria.");

  // ── Preflight ──────────────────────────────────────────────────────────────
  const contratto = await prisma.contratto.findUnique({
    where: { id: contrattoId },
    include: {
      giocatore: { include: { quotazioni: { orderBy: { createdAt: 'desc' }, take: 1 } } },
      fantaTeam: { include: { user: { select: { id: true, nickname: true } } } },
    },
  });
  if (!contratto) throw new Error("Contratto non trovato.");
  if (!['DirittoRicompra', 'ObbligoRicompra'].includes(contratto.clausola))
    throw new Error("Il contratto non ha una clausola di ricompra.");
  if (!contratto.valido) throw new Error("Il contratto non è valido.");

  const oggi = new Date();
  if (contratto.clausola === 'DirittoRicompra' && contratto.scadenzaClausola && contratto.scadenzaClausola < oggi)
    throw new Error(`La clausola è scaduta il ${contratto.scadenzaClausola.toLocaleDateString('it-IT')}.`);

  // Team B = acquirente attuale (fantaTeam del contratto)
  const teamB = contratto.fantaTeam;
  const importo = contratto.importoClausola ? Number(contratto.importoClausola) : 0;

  // Team A = venditore originale (provenienza)
  if (!contratto.provenienza) throw new Error("Il contratto non ha provenienza (venditore originale) registrata.");
  const teamA = await prisma.fantaTeam.findFirst({
    where: { nome: contratto.provenienza },
    include: { user: { select: { id: true, nickname: true } } },
  });
  if (!teamA) throw new Error(`Team di provenienza "${contratto.provenienza}" non trovato.`);

  // Verifica crediti Team A
  const sfA = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: teamA.id } });
  const sfB = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: teamB.id } });
  if (!sfA) throw new Error("Situazione finanziaria del team acquirente non trovata.");
  if (!sfB) throw new Error("Situazione finanziaria del team cedente non trovata.");
  if (importo > 0 && Number(sfA.crediti) < importo)
    throw new Error(`Crediti insufficienti: ${Number(sfA.crediti).toFixed(2)} disponibili, ${importo.toFixed(2)} necessari.`);

  // Calcola stipendio nuovo contratto
  const params = await parametriService.getAll();
  const quotVal = contratto.giocatore.quotazioni[0]?.valore
    ? Number(contratto.giocatore.quotazioni[0].valore)
    : Number(contratto.valoreGiocatore || 0);
  const stipendioPct = parseFloat(params.stipendio_percentuale || "0.10");
  const stipendioNuovo = calcolaStipendio(quotVal, stipendioPct);

  const nomGiocatore = contratto.giocatore.nome;

  // ── Transazione ───────────────────────────────────────────────────────────
  const { nuovoContratto, vecchioContrattoId } = await prisma.$transaction(async (tx) => {
    // 1. Invalida contratto Team B
    await tx.contratto.update({
      where: { id: contrattoId },
      data: { valido: false, destinazione: teamA.nome },
    });

    // 2. Nuovo contratto Team A
    const dataStipula = new Date();
    const dataFine    = new Date(Date.UTC(dataStipula.getUTCFullYear() + anni, dataStipula.getUTCMonth(), 1));
    const nuovo = await tx.contratto.create({
      data: {
        tipo:              'Acquisto',
        clausola:          null,
        importoClausola:   null,
        scadenzaClausola:  null,
        dataStipula,
        durataContratto:   anni,
        dataFine,
        giocatoreId:       contratto.giocatoreId,
        fantaTeamId:       teamA.id,
        valoreGiocatore:   quotVal || null,
        prezzoAcquisto:    importo || null,
        importoOperazione: stipendioNuovo,
        provenienza:       teamB.nome,
        destinazione:      teamA.nome,
        valido:            true,
      },
    });

    // 3. RosaGiocatore: rimuovi da Team B, aggiungi a Team A
    await tx.rosaGiocatore.deleteMany({
      where: { fantaTeamId: teamB.id, giocatoreId: contratto.giocatoreId },
    });
    await tx.rosaGiocatore.upsert({
      where: { fantaTeamId_giocatoreId: { fantaTeamId: teamA.id, giocatoreId: contratto.giocatoreId } },
      create: { fantaTeamId: teamA.id, giocatoreId: contratto.giocatoreId, categoria: categoriaProposta, cedibile: false },
      update: { categoria: categoriaProposta, cedibile: false },
    });

    // 4. Movimenti finanziari
    if (importo > 0) {
      await modificaCreditiTeam(tx, {
        sfId:           sfA.id,
        fantaTeamId:    teamA.id,
        deltaCrediti:   -importo,
        deltaStipendi:  +stipendioNuovo,
        causale:        CAUSALI.RICOMPRA_CLAUSOLA_ACQUISTO,
        contesto:       { contrattoId: nuovo.id, giocatoreNome: nomGiocatore, importoClausola: importo },
        adminId,
        checkCapienza:  true,
      });
      await modificaCreditiTeam(tx, {
        sfId:           sfB.id,
        fantaTeamId:    teamB.id,
        deltaCrediti:   +importo,
        deltaStipendi:  -Number(contratto.importoOperazione || 0),
        causale:        CAUSALI.RICOMPRA_CLAUSOLA_VENDITA,
        contesto:       { contrattoId: contrattoId, giocatoreNome: nomGiocatore, importoClausola: importo },
        adminId,
        checkCapienza:  false,
      });
    }

    return { nuovoContratto: nuovo, vecchioContrattoId: contrattoId };
  });

  // ── Post-transazione ──────────────────────────────────────────────────────
  await logAction({
    azione:    "CREATE",
    entita:    "contratto",
    entitaId:  nuovoContratto.id,
    dettaglio: { tipo_operazione: "RICOMPRA_CLAUSOLA", contrattiInvalidatiIds: [vecchioContrattoId], giocatoreNome: nomGiocatore, importoClausola: importo, teamA: teamA.nome, teamB: teamB.nome },
    adminId,
  });

  const msgBanner = `⚡ Clausola di ricompra esercitata: *${nomGiocatore}* — ${importo.toFixed(2)} M`;
  if (teamA.user?.id) createNotificaBanner(teamA.user.id, msgBanner, '/fanta/movimenti').catch(() => {});
  if (teamB.user?.id) createNotificaBanner(teamB.user.id, `⚡ ${nomGiocatore} è stato riacquistato da ${teamA.nome} — incassi ${importo.toFixed(2)} M.`, '/fanta/movimenti').catch(() => {});

  require('../services/whatsapp.service')
    .sendToGroup(`⚡ CLAUSOLA ESERCITATA! *${nomGiocatore}* torna in *${teamA.nome}* — *${teamB.nome}* incassa *${importo.toFixed(2)} M*! 🔄`, 'acquisto_p2p')
    .catch(() => {});

  return nuovoContratto;
}

// POST /mercato/clausola/:id/ricompra
async function esercitaClausolaRicompra(req, res) {
  try {
    const contrattoId = parseInt(req.params.id, 10);
    if (isNaN(contrattoId)) return res.status(400).json({ error: "ID contratto non valido." });

    const myTeam = req.user.fantaTeam;
    const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'POWER_USER';

    // Verifica autorizzazione: solo il team di provenienza (venditore originale) o admin
    if (!isAdmin) {
      if (!myTeam) return res.status(403).json({ error: "Nessun FantaTeam associato." });
      const contratto = await prisma.contratto.findUnique({ where: { id: contrattoId }, select: { provenienza: true } });
      if (!contratto) return res.status(404).json({ error: "Contratto non trovato." });
      if (contratto.provenienza !== myTeam.nome)
        return res.status(403).json({ error: "Non sei autorizzato a esercitare questa clausola." });
    }

    const { anniContratto, categoriaProposta } = req.body;
    await _eseguiRicompra(contrattoId, { anniContratto, categoriaProposta }, req.user.id);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[esercitaClausolaRicompra]', err.message);
    return res.status(400).json({ error: err.message });
  }
}

module.exports = { showInviaOfferta, showInbox, creaOfferta, rispondiOfferta, finalizzaTransferimento, attivaTrattativeDifferite, showAdminDifferiti, adminModificaDifferito, adminAnnullaDifferito, esercitaClausolaRicompra, _eseguiRicompra, showScambio, creaScambio, rispondiScambio, _listaScambi, _eseguiScambioTx };
