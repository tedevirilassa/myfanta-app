// src/controllers/fanta.controller.js
const prisma  = require("../lib/prisma");
const parametriService = require("../services/parametri.service");
const { getRemainingContractYears, calcolaPenaleTaglio } = require("../utils/contractUtils");
const { getNextAstaDay, isNominationWindowOpen } = require("../utils/nomination");
const snapshotSvc = require("../services/snapshot-finanze.service");
const { sendEmailTo } = require("../services/email.service");
const scrapingStats = require("../services/scraping-stats.service");
const mercatoSessioni = require("../services/mercato-sessioni.service");
const { calcDataFine } = require("../services/acquisti-differiti.service");

async function showClassifica(req, res) {
  try {
    const params = await parametriService.getAll();
    const rawRecords = await prisma.situazioneFinanziaria.findMany({
      orderBy: { patrimonio: "desc" },
      include: {
        fantaTeam: {
          include: {
            contratti: {
              where: { valido: true },
              // select esplicito: esclude dataStipula/dataFine per evitare il bug
              // Prisma result.$extends + adapter-pg su include annidato (column "not available")
              select: {
                id: true,
                tipo: true,
                importoOperazione: true,
                giocatore: { select: { id: true, valore: true, eta: true } },
              },
            },
          },
        },
      },
    });

    // Calcola statistiche dinamicamente dai contratti validi per ogni record SF
    const classifica = rawRecords.map((p) => {
      const contratti = p.fantaTeam?.contratti ?? [];

      // Deduplicazione: un giocatore con più contratti validi conta una volta
      const seen = new Set();
      let valoreRose = 0, stipendi = 0, montePrestiti = 0;
      let etaSomma = 0, etaCount = 0;

      for (const c of contratti) {
        if (seen.has(c.giocatore.id)) continue;
        seen.add(c.giocatore.id);

        if (c.tipo === "Acquisto") {
          valoreRose += c.giocatore.valore ? +c.giocatore.valore : 0;
          stipendi   += c.importoOperazione ? +c.importoOperazione : 0;
        } else if (c.tipo === "Prestito") {
          montePrestiti += c.importoOperazione ? +c.importoOperazione : 0;
        }

        if (c.giocatore.eta != null) {
          etaSomma += c.giocatore.eta;
          etaCount++;
        }
      }

      const giocatoriTesserati = seen.size;
      const etaMedia = etaCount > 0 ? Math.round((etaSomma / etaCount) * 100) / 100 : 0;
      const crediti  = +p.crediti;
      valoreRose     = Math.round(valoreRose * 100) / 100;
      stipendi       = Math.round(stipendi * 100) / 100;
      montePrestiti  = Math.round(montePrestiti * 100) / 100;
      const patrimonio = Math.round((valoreRose + crediti) * 100) / 100;

      return {
        ...p,
        valoreRose,
        crediti,
        patrimonio,
        giocatoriTesserati,
        etaMedia,
        stipendi,
        montePrestiti,
        ultimoPlusMinus: +p.ultimoPlusMinus,
      };
    });

    // ── Trattative differite (COMPLETED_DEFERRED): delta crediti per team ─────
    // Per ogni team: somma degli importi che saranno addebitati (mittente) o
    // accreditati (ricevente) quando la trattativa diverrà effettiva.
    const trattativeDiff = await prisma.trattativaMercato.findMany({
      where: { stato: "COMPLETED_DEFERRED" },
      select: { fantaTeamMittenteId: true, fantaTeamRiceventeId: true, importoOfferta: true },
    });
    // deltaCrediti: { [fantaTeamId]: numero (negativo = pagherà, positivo = incasserà) }
    const deltaCrediti = {};
    for (const t of trattativeDiff) {
      const imp = Number(t.importoOfferta);
      deltaCrediti[t.fantaTeamMittenteId]  = Math.round(((deltaCrediti[t.fantaTeamMittenteId]  ?? 0) - imp) * 100) / 100;
      deltaCrediti[t.fantaTeamRiceventeId] = Math.round(((deltaCrediti[t.fantaTeamRiceventeId] ?? 0) + imp) * 100) / 100;
    }
    // Inietta deltaCreditiDeferred in ogni riga della classifica
    for (const row of classifica) {
      row.deltaCreditiDeferred = row.fantaTeam ? (deltaCrediti[row.fantaTeam.id] ?? 0) : 0;
    }

    // Riordina per patrimonio ricalcolato
    classifica.sort((a, b) => b.patrimonio - a.patrimonio);

    // Lista team per combobox admin
    const teamsPerCombobox = classifica
      .filter((p) => p.fantaTeam?.id)
      .map((p) => ({ id: p.fantaTeam.id, nome: p.fantaTeam.nome, nomePresidente: p.nomePresidente }))
      .sort((a, b) => a.nome.localeCompare(b.nome));

    // ── Admin: dettaglio rosa per team ──────────────────────────────────────
    let teamDetail = null;
    if (req.user && req.user.role === "ADMIN" && req.query.teamDetail) {
      const tid = parseInt(req.query.teamDetail, 10);
      if (Number.isFinite(tid)) {
        const teamInfo = await prisma.fantaTeam.findUnique({
          where: { id: tid }, include: { user: true },
        });
        const contratti = await prisma.contratto.findMany({
          where: { fantaTeamId: tid, valido: true, tipo: "Acquisto" },
          include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, active: true, eta: true } } },
          orderBy: [{ giocatore: { ruolo: "asc" } }, { giocatore: { nome: "asc" } }],
        });
        const seen = new Set();
        const giocatoriDett = [];
        let totale = 0;
        for (const c of contratti) {
          if (seen.has(c.giocatore.id)) continue;
          seen.add(c.giocatore.id);
          const val = c.giocatore.valore ? Number(c.giocatore.valore) : 0;
          totale += val;
          giocatoriDett.push({
            id:        c.giocatore.id,
            nome:      c.giocatore.nome,
            ruolo:     c.giocatore.ruolo,
            squadra:   c.giocatore.squadra,
            eta:       c.giocatore.eta,
            valore:    val,
            stipendio: c.importoOperazione ? Number(c.importoOperazione) : 0,
            active:    c.giocatore.active,
            contrattoId: c.id,
          });
        }
        giocatoriDett.sort((a, b) => a.nome.localeCompare(b.nome, "it", { sensitivity: "base" }));
        teamDetail = {
          team: teamInfo,
          giocatori: giocatoriDett,
          totaleValore: Math.round(totale * 100) / 100,
        };
      }
    }

    // ── Riepilogo movimenti per presidente ──────────────────────────────────
    // Finestra temporale: da `mercato_privato_inizio` a `stagione_fine` della
    // stagione corrente (GG-MM da parametri).
    // Filtri applicati:
    //  - Contratti: dataStipula (stringa MM-YYYY, parsata come mese-anno)
    //  - MovimentoFinanziario: createdAt
    //  - Log premi_erogati: createdAt
    //
    // Aggregati per fantaTeamId:
    //  - acquisti   = sum(prezzoAcquisto)  di Contratto tipo=Acquisto valido
    //  - cessioni   = sum(prezzoAcquisto)  di Contratto tipo=Acquisto (qualsiasi
    //                 valido) i cui provenienza mappa a un altro team; attribuita
    //                 al team venditore
    //  - prestitiIn = sum(importoOperazione) di Contratto tipo=Prestito con
    //                 fantaTeamId=<team> (costo del prestito ricevuto)
    //  - prestitiOut= sum(importoOperazione) di Contratto tipo=Prestito la cui
    //                 provenienza mappa a <team> (ricavo del prestito ceduto)
    //  - premi     = sum di dettaglio.movimenti[].premio da Log entita=premi_erogati
    //  - stipendi  = |sum(importo<0)| di MovimentoFinanziario PAGAMENTO_STIPENDIO_*
    //                (al netto degli STORNO_STIPENDIO_*)

    // Calcola finestra temporale della stagione corrente
    const parseGGMM = (ggmm) => {
      const [gg, mm] = String(ggmm || '').split('-').map(n => parseInt(n, 10));
      return Number.isFinite(gg) && Number.isFinite(mm) ? { gg, mm } : null;
    };
    const meseInizioStag = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
    const nowD = new Date();
    const annoInizioStag = (nowD.getMonth() + 1) >= meseInizioStag
      ? nowD.getFullYear()
      : nowD.getFullYear() - 1;
    const buildDate = (ggmm, endOfDay = false) => {
      const p = parseGGMM(ggmm);
      if (!p) return null;
      const year = p.mm >= meseInizioStag ? annoInizioStag : annoInizioStag + 1;
      return endOfDay
        ? new Date(year, p.mm - 1, p.gg, 23, 59, 59, 999)
        : new Date(year, p.mm - 1, p.gg, 0, 0, 0, 0);
    };
    const rangeInizio = buildDate(params.mercato_privato_inizio || '01-07', false);
    const rangeFine   = buildDate(params.stagione_fine          || '15-06', true);

    // Filtro contratti per dataStipula (stringa MM-YYYY → mese/anno).
    const inRangeStipula = (dataStipulaStr) => {
      if (!dataStipulaStr || !rangeInizio || !rangeFine) return false;
      const m = /^(\d{2})-(\d{4})$/.exec(String(dataStipulaStr));
      if (!m) return false;
      const dt = new Date(parseInt(m[2], 10), parseInt(m[1], 10) - 1, 1, 12, 0, 0);
      return dt >= rangeInizio && dt <= rangeFine;
    };

    const teamIds = classifica.filter(r => r.fantaTeam?.id).map(r => r.fantaTeam.id);

    // Contratti nel range — un solo fetch, poi partizionati in JS
    const contrattiFinestra = teamIds.length ? await prisma.contratto.findMany({
      where: { fantaTeamId: { in: teamIds } },
      select: { id: true, giocatoreId: true, fantaTeamId: true, tipo: true, valido: true, provenienza: true, prezzoAcquisto: true, importoOperazione: true, dataStipula: true },
    }) : [];
    const contrattiInRange = contrattiFinestra.filter(c => inRangeStipula(c.dataStipula));

    // Rinnovi = contratti la cui cronologia sul giocatore mostra che il team
    // immediatamente precedente (per dataStipula, poi id) è lo STESSO team.
    // Nessun campo di provenienza usato: solo fantaTeamId + storia contratti.
    const giocatoriInRange = [...new Set(contrattiInRange.map(c => c.giocatoreId))];
    const storiaContratti = giocatoriInRange.length ? await prisma.contratto.findMany({
      where: { giocatoreId: { in: giocatoriInRange } },
      select: { id: true, giocatoreId: true, fantaTeamId: true, dataStipula: true },
    }) : [];
    const stipulaOrder = (s) => {
      const m = /^(\d{2})-(\d{4})$/.exec(String(s || ''));
      if (!m) return -Infinity;
      return parseInt(m[2], 10) * 12 + parseInt(m[1], 10);
    };
    const perGiocatore = new Map();
    for (const c of storiaContratti) {
      if (!perGiocatore.has(c.giocatoreId)) perGiocatore.set(c.giocatoreId, []);
      perGiocatore.get(c.giocatoreId).push(c);
    }
    const rinnoviIds = new Set();
    for (const [, arr] of perGiocatore) {
      arr.sort((a, b) => stipulaOrder(a.dataStipula) - stipulaOrder(b.dataStipula) || a.id - b.id);
      for (let i = 1; i < arr.length; i++) {
        if (arr[i].fantaTeamId === arr[i - 1].fantaTeamId) rinnoviIds.add(arr[i].id);
      }
    }

    // Acquisti (validi, tipo=Acquisto) → sum prezzoAcquisto per team.
    // I rinnovi (rilevati per cronologia contratti stesso team) sono esclusi.
    const acquistiByTeam = new Map();
    for (const c of contrattiInRange) {
      if (c.tipo !== 'Acquisto' || !c.valido) continue;
      if (rinnoviIds.has(c.id)) continue;
      acquistiByTeam.set(c.fantaTeamId, (acquistiByTeam.get(c.fantaTeamId) || 0) + Number(c.prezzoAcquisto || 0));
    }

    // Mappa provenienza → teamId
    const teamsForMap = await prisma.fantaTeam.findMany({
      where: { id: { in: teamIds } },
      include: { user: { select: { nickname: true, email: true } } },
    });
    const provKeyToTeamId = new Map();
    for (const t of teamsForMap) {
      const keys = [t.nome, t.user?.nickname, t.user?.email].filter(Boolean);
      for (const k of keys) provKeyToTeamId.set(k, t.id);
    }

    // Cessioni: contratti Acquisto (anche invalidi ma con dataStipula in range)
    // con provenienza mappata → attribuisci al team venditore.
    const cessioniByTeam = new Map();
    for (const c of contrattiInRange) {
      if (c.tipo !== 'Acquisto' || !c.provenienza) continue;
      const sellerId = provKeyToTeamId.get(c.provenienza);
      if (!sellerId) continue;
      cessioniByTeam.set(sellerId, (cessioniByTeam.get(sellerId) || 0) + Number(c.prezzoAcquisto || 0));
    }

    // Prestiti IN/OUT nel range
    const prestitiInByTeam  = new Map();
    const prestitiOutByTeam = new Map();
    for (const c of contrattiInRange) {
      if (c.tipo !== 'Prestito') continue;
      const imp = Number(c.importoOperazione || 0);
      prestitiInByTeam.set(c.fantaTeamId, (prestitiInByTeam.get(c.fantaTeamId) || 0) + imp);
      const lenderId = provKeyToTeamId.get(c.provenienza);
      if (lenderId) prestitiOutByTeam.set(lenderId, (prestitiOutByTeam.get(lenderId) || 0) + imp);
    }

    const movAgg = teamIds.length ? await prisma.movimentoFinanziario.groupBy({
      by: ['fantaTeamId', 'causale'],
      where: {
        fantaTeamId: { in: teamIds },
        ...(rangeInizio && rangeFine ? { createdAt: { gte: rangeInizio, lte: rangeFine } } : {}),
      },
      _sum: { importo: true },
    }) : [];

    // Premi classifica: Log entita='premi_erogati' con createdAt nel range.
    const sfIdToTeamId = new Map();
    if (teamIds.length) {
      const sfAll = await prisma.situazioneFinanziaria.findMany({
        where: { fantaTeamId: { in: teamIds } },
        select: { id: true, fantaTeamId: true },
      });
      for (const s of sfAll) sfIdToTeamId.set(s.id, s.fantaTeamId);
    }
    const premiLogs = teamIds.length ? await prisma.log.findMany({
      where: {
        entita: 'premi_erogati', azione: 'CREATE', rollbacked: false,
        ...(rangeInizio && rangeFine ? { createdAt: { gte: rangeInizio, lte: rangeFine } } : {}),
      },
      select: { dettaglio: true },
    }) : [];
    const premiByTeam = new Map();
    for (const l of premiLogs) {
      if (!l.dettaglio) continue;
      let d; try { d = JSON.parse(l.dettaglio); } catch { continue; }
      const mov = Array.isArray(d.movimenti) ? d.movimenti : [];
      for (const m of mov) {
        const tid = sfIdToTeamId.get(m.sfId);
        if (!tid) continue;
        premiByTeam.set(tid, (premiByTeam.get(tid) || 0) + Number(m.premio || 0));
      }
    }

    const STIP_CAUSALI     = ['PAGAMENTO_STIPENDIO_RINNOVO','PAGAMENTO_STIPENDIO_P2P','PAGAMENTO_STIPENDIO_PLURIENNALE'];
    const STIP_STORNO      = ['STORNO_STIPENDIO_P2P','STORNO_STIPENDIO_INATTIVO'];

    const riepilogoMovimenti = classifica.filter(r => r.fantaTeam?.id).map(r => {
      const tid = r.fantaTeam.id;
      const acquisti = Number(acquistiByTeam.get(tid) || 0);
      const cessioni = Number(cessioniByTeam.get(tid) || 0);
      const prestitiIn  = Number(prestitiInByTeam.get(tid)  || 0);
      const prestitiOut = Number(prestitiOutByTeam.get(tid) || 0);

      let premi = Number(premiByTeam.get(tid) || 0);
      let stipendi = 0, storni = 0;
      for (const m of movAgg) {
        if (m.fantaTeamId !== tid) continue;
        const val = Number(m._sum.importo || 0);
        if (m.causale === 'PREMIO_CLASSIFICA')       premi    += Math.max(0, val);
        else if (STIP_CAUSALI.includes(m.causale))   stipendi += Math.max(0, -val);
        else if (STIP_STORNO.includes(m.causale))    storni   += Math.max(0, val);
      }
      const stipendiNetti = Math.max(0, stipendi - storni);

      return {
        fantaTeamId:    tid,
        team:           r.fantaTeam.nome,
        nomePresidente: r.nomePresidente,
        acquisti:       Math.round(acquisti    * 100) / 100,
        cessioni:       Math.round(cessioni    * 100) / 100,
        prestitiIn:     Math.round(prestitiIn  * 100) / 100,
        prestitiOut:    Math.round(prestitiOut * 100) / 100,
        premi:          Math.round(premi       * 100) / 100,
        stipendi:       Math.round(stipendiNetti * 100) / 100,
      };
    }).sort((a, b) => b.acquisti - a.acquisti);

    res.render("fanta/classifica", {
      classifica,
      currentUser: req.user,
      teamsPerCombobox,
      teamDetail,
      riepilogoMovimenti,
      riepilogoRange: {
        inizio: rangeInizio,
        fine:   rangeFine,
        inizioLabel: params.mercato_privato_inizio || '01-07',
        fineLabel:   params.stagione_fine || '15-06',
        stagione:    `${annoInizioStag}-${annoInizioStag + 1}`,
      },
      salaryCapPct: parseFloat(params.rinnovi_salary_cap_pct || "0.25"),
      error: null,
    });
  } catch (err) {
    console.error("showClassifica error:", err.message);
    res.render("fanta/classifica", {
      classifica: [],
      currentUser: req.user,
      teamsPerCombobox: [],
      teamDetail: null,
      riepilogoMovimenti: [],
      riepilogoRange: null,
      salaryCapPct: 0.25,
      error: "Errore nel caricamento dei dati: " + err.message,
    });
  }
}

async function showListaGiocatori(req, res) {
  try {
    const isAdmin = req.user?.role === 'ADMIN';
    const dataFiltro = isAdmin ? (req.query.dataQuotazione || null) : null;

    const giocatori = await prisma.giocatore.findMany({
      orderBy: [{ ruolo: "asc" }, { nome: "asc" }],
      include: {
        contratti: {
          where: { valido: true },
          select: {
            id: true,
            fantaTeamId: true,
            fantaTeam: { select: { nome: true } },
          },
        },
      },
    });

    // Nomination data for this user
    const { astaGiorno, oraChiusura, maxPerAsta, dateOverride } = await parametriService.getCalendarioNomination();
    const nextMonday = getNextAstaDay(new Date(), astaGiorno, dateOverride);
    const windowOpen = isNominationWindowOpen(new Date(), astaGiorno, oraChiusura, dateOverride);
    const nextKey = nextMonday ? nextMonday.toISOString().split('T')[0] : null;

    // Calcola limite nomination effettivo (< 15 giocatori → almeno 3)
    let maxNominationsPerAsta = maxPerAsta;
    if (req.user.fantaTeam) {
      const numG = await prisma.contratto.findMany({
        where:    { fantaTeamId: req.user.fantaTeam.id, valido: true },
        select:   { giocatoreId: true },
        distinct: ['giocatoreId'],
      }).then(r => r.length);
      if (numG < 15) maxNominationsPerAsta = Math.max(maxPerAsta, 3);
    }

    // Verifica lato server se l'utente ha già inviato il riepilogo nomination per questa asta
    const lockKey = req.user.id && nextKey ? `nom_inviata_${req.user.id}_${nextKey}` : null;
    const nominationsInviate = lockKey
      ? !!(await prisma.parametro.findUnique({ where: { chiave: lockKey }, select: { valore: true } }).catch(() => null))?.valore
      : false;

    // "Le mie nomination": durante la finestra, PRIMA dell'invio, è il carrello
    // PRIVATO (giocatori scelti ma non ancora nominati, visibili solo a lui).
    // Dopo l'invio (o a finestra chiusa) mostra le nomination realmente inviate.
    let mieNominations = [];
    if (req.user.fantaTeam && nextKey) {
      if (windowOpen && !nominationsInviate) {
        const cartSvc = require('../services/nomination-cart.service');
        mieNominations = await cartSvc.getCartDetails(req.user.id, nextKey);
      } else {
        const nomRows = await prisma.nomination.findMany({
          where:   { userId: req.user.id, auctionDate: nextMonday, status: 'PENDING' },
          include: { giocatore: { select: { nome: true, ruolo: true } } },
          orderBy: { createdAt: "asc" },
        });
        mieNominations = nomRows.map(n => ({ id: n.giocatoreId, giocatore: { nome: n.giocatore.nome, ruolo: n.giocatore.ruolo } }));
      }
    }

    // User's credits for budget check feedback
    const sf = req.user.fantaTeam
      ? await prisma.situazioneFinanziaria.findFirst({
          where: { fantaTeamId: req.user.fantaTeam.id },
          orderBy: { updatedAt: "desc" },
        })
      : null;
    const userCrediti = sf ? Number(sf.crediti) : 0;

    // Date distinte disponibili nella tabella quotazioni
    const rawDates = await prisma.$queryRaw`
      SELECT DISTINCT DATE("createdAt" AT TIME ZONE 'Europe/Rome')::text AS data
      FROM quotazioni
      ORDER BY data DESC
    `;
    const dateDisponibili = rawDates.map(r => String(r.data).split("T")[0]);

    // Se è selezionata una data specifica, carica i valori storici di quel giorno
    let valoriStorici = null;
    if (dataFiltro) {
      const qstorico = await prisma.$queryRaw`
        SELECT DISTINCT ON ("giocatoreId") "giocatoreId", valore
        FROM quotazioni
        WHERE DATE("createdAt") = ${dataFiltro}::date
        ORDER BY "giocatoreId", "createdAt" DESC
      `;
      valoriStorici = {};
      qstorico.forEach(q => {
        valoriStorici[q.giocatoreId] = q.valore !== null ? Number(q.valore) : null;
      });
    }

    const ruoliEstesi = [...new Set(giocatori.map(g => g.ruoloEsteso).filter(Boolean))].sort();

    // Usa solo le squadre attive dai parametri (Serie A configurate)
    const activeTeamNames = await parametriService.getSerieATeamNames();
    let squadre;
    if (activeTeamNames) {
      const activeSet = new Set(activeTeamNames.map(n => n.toLowerCase()));
      squadre = [...new Set(giocatori.map(g => g.squadra).filter(s => s && activeSet.has(s.toLowerCase())))].sort();
    } else {
      squadre = [...new Set(giocatori.map(g => g.squadra).filter(Boolean))].sort();
    }

    // Prelazioni attive (PENDING non scadute): finché esiste una prelazione il
    // giocatore NON è nominabile dagli altri presidenti (solo il titolare può
    // nominarlo, esercitando così il diritto). Esposta alla view per disabilitare
    // il tasto Nomina di chi non è il titolare.
    // NB: il modello Prelazione non ha relazioni a FantaTeam/User (solo scalar id),
    // quindi titolare/team si risolvono con query separate.
    const prelazioniByGiocatore = {};
    {
      const oraAtt = new Date();
      const prelAttive = await prisma.prelazione.findMany({
        where: { stato: 'PENDING', scadenzaAt: { gte: oraAtt } },
        select: { giocatoreId: true, userId: true, fantaTeamId: true, scadenzaAt: true },
      });
      const userIds = [...new Set(prelAttive.map((p) => p.userId))];
      const holderMap = new Map();
      if (userIds.length > 0) {
        const holders = await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, nickname: true, fantaTeam: { select: { nome: true } } },
        });
        for (const h of holders) holderMap.set(h.id, h);
      }
      for (const p of prelAttive) {
        const holder = holderMap.get(p.userId);
        prelazioniByGiocatore[p.giocatoreId] = {
          userId:      p.userId,
          nickname:    holder?.nickname || null,
          teamNome:    holder?.fantaTeam?.nome || null,
          scadenzaAt:  p.scadenzaAt,
          scadenzaStr: p.scadenzaAt.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }),
        };
      }
    }

    // Acquisti a MERCATO CHIUSO (Art. 20): giocatori già aggiudicati che entreranno
    // in rosa alla decorrenza. Servono alla view per non mostrare "🔒 Nominato"
    // (che fa pensare a un'asta in corso) ma lo stato reale.
    const acquistiInArrivoByGiocatore = {};
    try {
      const differite = await prisma.propostaContrattoAsta.findMany({
        where: {
          differitaAl: { not: null },
          status:      { notIn: ['CANCELLED', 'RELEASED', 'ACTIVATED'] },
          giocatoreId: { in: giocatori.map(g => g.id) },
        },
        select: {
          giocatoreId: true, differitaAl: true, offerta: true, categoria: true, durataContratto: true,
          fantaTeam: { select: { id: true, nome: true, user: { select: { nickname: true } } } },
        },
      });
      for (const d of differite) {
        acquistiInArrivoByGiocatore[d.giocatoreId] = {
          teamId:        d.fantaTeam?.id || null,
          teamNome:      d.fantaTeam?.nome || null,
          presidente:    d.fantaTeam?.user?.nickname || null,
          categoria:     d.categoria,
          durata:        d.durataContratto,
          offerta:       d.offerta != null ? Number(d.offerta) : null,
          decorrenza:    d.differitaAl,
          decorrenzaStr: d.differitaAl.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }),
        };
      }
    } catch (err) {
      console.error("showListaGiocatori acquisti in arrivo error:", err.message);
    }

    res.render("fanta/lista-giocatori", {
      giocatori, ruoliEstesi, squadre, prelazioniByGiocatore, acquistiInArrivoByGiocatore,
      currentUser: req.user,
      gSaved:   req.query.gSaved === "1",
      gDeleted: req.query.gDeleted === "1",
      gError:   req.query.gError || null,
      error: null,
      dateDisponibili,
      dataFiltro,
      valoriStorici,
      nextMonday,
      windowOpen,
      mieNominations,
      maxNominationsPerAsta,
      nominationsInviate,
      userCrediti,
    });
  } catch (err) {
    console.error("DB error:", err.message);
    res.render("fanta/lista-giocatori", {
      giocatori: [], ruoliEstesi: [], squadre: [],
      currentUser: req.user,
      gSaved: false, gDeleted: false, gError: null,
      error: err.message,
      dateDisponibili: [], dataFiltro: null, valoriStorici: null,
      nextMonday: null, windowOpen: false, mieNominations: [], maxNominationsPerAsta: 2, nominationsInviate: false, userCrediti: 0,
      prelazioniByGiocatore: {},
      acquistiInArrivoByGiocatore: {},
    });
  }
}

// ── Movimenti helpers ────────────────────────────────────────────────────────

function _mvDelta(obj) {
  if (!obj || obj.prima == null || obj.dopo == null) return 0;
  return Math.round((Number(obj.dopo) - Number(obj.prima)) * 100) / 100;
}
function _mvDelta2(a, b) {
  if (a == null || b == null) return 0;
  return Math.round((Number(b) - Number(a)) * 100) / 100;
}
function _mvExtractDeltas(det, src) {
  if (src === "premi") {
    return {
      crediti:    _mvDelta2(det.prima && det.prima.crediti, det.dopo && det.dopo.crediti),
      stipendi:   0,
      valoreRosa: 0,
    };
  }
  if (src === "rinnovo") {
    const oldStip = det.pre  && det.pre.importoOperazione  != null ? Number(det.pre.importoOperazione)  : 0;
    const newStip = det.post && det.post.importoOperazione != null ? Number(det.post.importoOperazione) : 0;
    return {
      crediti:    0,
      stipendi:   Math.round((newStip - oldStip) * 100) / 100,
      valoreRosa: 0,
    };
  }
  if (src === "differita") {
    const mv = det.movimento;
    if (!mv) return { crediti: 0, stipendi: 0, valoreRosa: 0 };
    return {
      crediti:    _mvDelta(mv.crediti),
      stipendi:   _mvDelta(mv.stipendi),
      valoreRosa: 0,
    };
  }
  if (det.movimento) {
    const m = det.movimento;
    return {
      crediti:    _mvDelta(m.crediti),
      stipendi:   _mvDelta(m.stipendi),
      valoreRosa: 0,
    };
  }
  if (det.operazione === "aggiustamento_crediti") {
    return {
      crediti:    _mvDelta2(det.prima && det.prima.crediti, det.dopo && det.dopo.crediti),
      stipendi:   0,
      valoreRosa: 0,
    };
  }
  if (det.tipo === "fine-stagione-svincolo") {
    return {
      crediti:    _mvDelta2(det.pre && det.pre.crediti,    det.post && det.post.crediti),
      stipendi:   _mvDelta2(det.pre && det.pre.stipendi,   det.post && det.post.stipendi),
      valoreRosa: _mvDelta2(det.pre && det.pre.valoreRose, det.post && det.post.valoreRose),
    };
  }
  // Operazioni asta con sfPre/sfPost (applyAssegna, annullaProposte)
  if (det.sfPre && det.sfPost) {
    return {
      crediti:    _mvDelta2(det.sfPre.crediti,  det.sfPost.crediti),
      stipendi:   _mvDelta2(det.sfPre.stipendi, det.sfPost.stipendi),
      valoreRosa: 0,
    };
  }
  if (det.tipo === "movimento-finanziario") {
    return {
      crediti:    Number(det.deltaCrediti  || 0),
      stipendi:   Number(det.deltaStipendi || 0),
      valoreRosa: 0,
    };
  }
  // generic prima/dopo
  if (det.prima && det.dopo) {
    return {
      crediti:    _mvDelta2(det.prima.crediti, det.dopo.crediti),
      stipendi:   _mvDelta2(det.prima.stipendi, det.dopo.stipendi),
      valoreRosa: _mvDelta2(det.prima.valoreRose, det.dopo.valoreRose),
    };
  }
  return { crediti: 0, stipendi: 0, valoreRosa: 0 };
}
function _mvTipoOp(det, src) {
  if (src === "premi")   return "PREMIO";
  if (src === "rinnovo")  return "RINNOVO";
  if (src === "differita") {
    return det.movimento && det.movimento.ruolo === "venditore" ? "VENDITA" : "ACQUISTO";
  }
  if (det.movimento && det.movimento.ruolo === "acquirente") return "ACQUISTO";
  if (det.movimento && det.movimento.ruolo === "venditore")  return "VENDITA";
  if (det.operazione === "aggiustamento_crediti")   return "AGGIUSTAMENTO";
  if (det.tipo === "fine-stagione-svincolo")        return "SVINCOLO";
  if (det.tipo === "asta-proposta")                 return "ACQUISTO";
  if (det.tipo === "annullo-proposta-asta")          return "STORNO";
  if (det.tipo === "reset-manuale-admin")            return "AGGIUSTAMENTO";
  if (det.tipo === "movimento-finanziario") {
    const causale = det.causale || "";
    if (causale === "TRASFERIMENTO_P2P_ACQUISTO") return "ACQUISTO";
    if (causale === "TRASFERIMENTO_P2P_VENDITA")  return "VENDITA";
    if (causale === "ATTIVAZIONE_DIFFERITO") {
      const ctx = det.contesto || {};
      return ctx.ruolo === "venditore" ? "VENDITA" : "ACQUISTO";
    }
    if ((causale || "").startsWith("STORNO")) return "STORNO";
    if (causale === "SVINCOLO_RIMBORSO" || causale === "SVINCOLO_RIMBORSO_CLAUSOLA") return "SVINCOLO";
    return "STIPENDIO";
  }
  return "ALTRO";
}
function _mvDescrizione(det, contratto, src, giocatoreMap = new Map()) {
  if (src === "premi") {
    const pos  = det.posizione  || "?";
    const pct  = det.percentuale || "";
    const prem = det.premio      != null ? Number(det.premio).toFixed(2) + " M" : "";
    return `Premio classifica – pos. ${pos}${pct ? " (" + pct + ")" : ""}${prem ? " → +" + prem : ""}`;
  }
  if (src === "differita") {
    const mv  = det.movimento;
    const fd  = det._fullDet || {};
    const nome = fd.giocatoreNome || "?";
    const cart = fd.importo != null ? Number(fd.importo).toFixed(2) + " M" : "?";
    const dec  = fd.decorrenza || "";
    if (mv && mv.ruolo === "venditore")
      return `Vendita differita: ${nome} \u2014 cartellino ${cart}${dec ? " (dec. " + dec + ")" : ""}`;
    return `Acquisto differito: ${nome} \u2014 cartellino ${cart}${dec ? " (dec. " + dec + ")" : ""}`;
  }
  if (src === "trattativa_p2p") {
    const mv     = det.movimento;
    const fd     = det._fullDet || {};
    const nome   = fd.giocatoreNome || "?";
    const cartellino = fd.importo != null ? Number(fd.importo).toFixed(2) + " M" : "?";
    const decorrenza = fd.decorrenza || fd.dataDecorrenza || "";
    const anni   = fd.anniContratto ? fd.anniContratto + " ann." : "";
    const diff   = fd.tipo_operazione === "differita" ? " [differito]" : "";
    const movArr = Array.isArray(fd.movimenti) ? fd.movimenti : [];
    if (mv && mv.ruolo === "acquirente") {
      const seller = movArr.find((m) => m.ruolo === "venditore");
      const from   = seller?.presidente || "?";
      const extra  = [anni, decorrenza].filter(Boolean).join(" · ");
      return `Acquisto P2P: ${nome} da ${from} — cartellino ${cartellino}${extra ? " (" + extra + ")" : ""}${diff}`;
    }
    const buyer = movArr.find((m) => m.ruolo === "acquirente");
    const to    = buyer?.presidente || "?";
    const extra = decorrenza ? " (" + decorrenza + ")" : "";
    return `Vendita P2P: ${nome} a ${to} — cartellino ${cartellino}${extra}${diff}`;
  }
  if (det.movimento) {
    const g = contratto?.giocatore
      || (det.giocatoreId ? giocatoreMap.get(det.giocatoreId) : null);
    const nome    = g ? g.nome : (det.contrattoId ? `#${det.contrattoId}` : "?");
    const ruolo   = g ? g.ruolo : "";
    const nomeStr = ruolo ? `[${ruolo}] ${nome}` : nome;
    if (det.movimento.ruolo === "acquirente") {
      const prov = det.movimento.provenienza || null;
      return `Acquisto: ${nomeStr}${prov ? " da " + prov : ""}`;
    }
    return `Vendita P2P: ${nomeStr}`;
  }
  if (det.operazione === "aggiustamento_crediti") {
    const imp = det.importo != null ? (Number(det.importo) > 0 ? "+" : "") + Number(det.importo).toFixed(2) + " M" : "";
    return `Aggiustamento crediti${imp ? " " + imp : ""}${det.motivo ? " – " + det.motivo : ""}`;
  }
  if (det.tipo === "asta-proposta") {
    const nome = det.giocatoreNome || "?";
    const imp  = det.cTot != null ? Number(det.cTot).toFixed(2) + " M" : "?";
    return `Acquisto asta: ${nome} (costo tot. ${imp})`;
  }
  if (det.tipo === "annullo-proposta-asta") {
    const nome = det.giocatoreNome || "?";
    const imp  = det.rimborso != null ? Number(det.rimborso).toFixed(2) + " M" : "?";
    return `Rimborso annullo asta: ${nome} (+${imp})`;
  }
  if (det.tipo === "reset-manuale-admin") {
    const nome = det.giocatoreNome || (det.giocatoreId ? `#${det.giocatoreId}` : "?");
    return `Operazione asta (rimborso/addebito) – ${nome}`;
  }
  if (det.tipo === "fine-stagione-svincolo") {
    const gn = det.giocatoreNome || "?";
    const mot = det.motivo === "rinnovo-bocciato" ? "bocciato"
              : det.motivo === "inattivo"          ? "non più in Serie A"
              : "scaduto";
    const qt  = det.quotazioneAccredito != null ? " +Q" + Number(det.quotazioneAccredito).toFixed(2) : "";
    return `Svincolo (${mot}): ${gn}${qt}`;
  }
  if (det.tipo === "fine-stagione-rinnovo") {
    const g = contratto && contratto.giocatore;
    const nome = g ? `[${g.ruolo}] ${g.nome}` : (det.post && det.post.giocatoreId ? `#${det.post.giocatoreId}` : "?");
    const oldStip = det.pre  && det.pre.importoOperazione  != null ? Number(det.pre.importoOperazione).toFixed(2)  : "?";
    const newStip = det.post && det.post.importoOperazione != null ? Number(det.post.importoOperazione).toFixed(2) : "?";
    const durata  = det.post && det.post.durataContratto ? det.post.durataContratto + "a" : "";
    return `Rinnovo: ${nome} \u2013 stip. ${oldStip} \u2192 ${newStip} M${durata ? " (" + durata + ")" : ""}`;
  }
  if (det.tipo === "movimento-finanziario") {
    const ctx    = det.contesto || {};
    const nome   = ctx.giocatoreNome || "?";
    const causale = det.causale || "";
    if (causale === "TRASFERIMENTO_P2P_ACQUISTO") {
      const controp = ctx.contropartiteTeam || "?";
      const cartellino = ctx.importoCartellino != null ? Number(ctx.importoCartellino).toFixed(2) + " M" : "?";
      return `Acquisto P2P: ${nome} da ${controp} \u2014 cartellino ${cartellino}`;
    }
    if (causale === "TRASFERIMENTO_P2P_VENDITA") {
      const controp = ctx.contropartiteTeam || "?";
      const cartellino = ctx.importoCartellino != null ? Number(ctx.importoCartellino).toFixed(2) + " M" : "?";
      return `Vendita P2P: ${nome} a ${controp} \u2014 cartellino ${cartellino}`;
    }
    if (causale === "ATTIVAZIONE_DIFFERITO") {
      const controp = ctx.contropartiteTeam || "?";
      const cartellino = ctx.importoCartellino != null ? Number(ctx.importoCartellino).toFixed(2) + " M" : "?";
      const ruolo = ctx.ruolo === "venditore" ? `Vendita differita: ${nome} a ${controp}` : `Acquisto differito: ${nome} da ${controp}`;
      return `${ruolo} \u2014 cartellino ${cartellino}`;
    }
    if (causale === "STORNO_STIPENDIO_INATTIVO")
      return `Rimborso stipendio (non pi\u00f9 in Serie A): ${nome}`;
    if (causale === "STORNO_STIPENDIO_P2P")
      return `Storno stipendio P2P: ${nome}`;
    if (causale === "PAGAMENTO_STIPENDIO_PLURIENNALE") {
      const stip = Math.abs(Number(det.deltaCrediti || 0)).toFixed(2);
      return `Stipendio annuale: ${nome} (${stip} M)`;
    }
    if (causale === "PAGAMENTO_STIPENDIO_RINNOVO") {
      const stip = Math.abs(Number(det.deltaCrediti || 0)).toFixed(2);
      return `Stipendio rinnovo: ${nome} (${stip} M)`;
    }
    if (causale === "AGGIUSTAMENTO_MANUALE" && ctx.tipo === "fix-stipendio-asta-oggi") {
      const delta = Number(ctx.delta || 0).toFixed(2);
      return `Correzione stipendio asta: ${nome} (+${delta} M rimborsato)`;
    }
    if (causale === "SVINCOLO_RIMBORSO" || causale === "SVINCOLO_RIMBORSO_CLAUSOLA") {
      const mot = ctx.motivo === "inattivo" ? "non più in Serie A"
                : ctx.motivo === "rinnovo-bocciato" ? "bocciato"
                : "scaduto";
      const qt = ctx.quotazione != null ? ` +Q${Number(ctx.quotazione).toFixed(2)}` : "";
      return `Svincolo (${mot}): ${nome}${qt}`;
    }
    return `Movimento finanziario: ${causale}`;
  }
  return det.tipo || det.operazione || "Movimento";
}

// ── GET /fanta/movimenti ────────────────────────────────────────────────────
// Estratto conto progressivo del presidente: ogni riga mostra delta e saldo
// running calcolato in ordine ASC createdAt, id. Visualizzato in DESC.
// Nessun filtro per stagione: i movimenti sono continui e globali.
async function showMovimenti(req, res) {
  const params = await parametriService.getAll();
  const budgetIniziale = parseFloat(params.budget_iniziale || "100");

  const team = await prisma.fantaTeam.findFirst({ where: { userId: req.user.id } });
  if (!team) {
    return res.render("fanta/movimenti", {
      currentUser: req.user, team: null,
      righe: [], saldoIniziale: budgetIniziale, saldoAttuale: null, valoreRosaAttuale: 0, params,
    });
  }

  // Tutti i record SF del team — cerca per fantaTeamId OPPURE per nomePresidente
  // (fallback necessario quando fantaTeamId non è stato ancora associato al record SF).
  const nickname = req.user.nickname || req.user.email.split("@")[0];
  const tuttiSf = await prisma.situazioneFinanziaria.findMany({
    where: {
      OR: [
        { fantaTeamId: team.id },
        { nomePresidente: { equals: nickname, mode: "insensitive" } },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  // Deduplica per id (OR potrebbe matchare la stessa riga su entrambi i criteri)
  const sfById = new Map(tuttiSf.map((s) => [s.id, s]));
  const sfIds = [...sfById.keys()];

  if (sfIds.length === 0) {
    return res.render("fanta/movimenti", {
      currentUser: req.user, team,
      righe: [], saldoIniziale: budgetIniziale, saldoAttuale: null, valoreRosaAttuale: 0, params,
    });
  }

  // ── 1. Log diretti sulle SF (P2P, aggiustamenti, svincoli, rimborsi asta)
  const logsSf = await prisma.log.findMany({
    where: { entita: "situazione_finanziaria", entitaId: { in: sfIds } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  // Set per lookup O(1)
  const sfIdSet = new Set(sfIds);

  // ── 1b. Log asta-proposta (addebiti applyAssegna) — entita 'proposta_contratto_asta'
  //   Il log contiene sfId nel dettaglio ma entita != situazione_finanziaria,
  //   quindi non viene catturato dalla query precedente.
  const logsAstaProposta = [];
  {
    const candidati = await prisma.log.findMany({
      where: { entita: "proposta_contratto_asta", azione: "CREATE" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    for (const l of candidati) {
      let det = {};
      try { det = JSON.parse(l.dettaglio || "{}"); } catch { continue; }
      if (det.tipo !== "asta-proposta") continue;
      if (!sfIdSet.has(det.sfId)) continue;
      logsAstaProposta.push(l);
    }
  }

  // ── 2. Premi erogati: log con movimenti[].sfId in sfIds
  const logsPremiRaw = await prisma.log.findMany({
    where: { entita: "premi_erogati" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const logsPremi = [];
  for (const l of logsPremiRaw) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || "{}"); } catch { continue; }
    if (!Array.isArray(det.movimenti)) continue;
    const mv = det.movimenti.find((m) => sfIdSet.has(m.sfId));
    if (!mv) continue;
    logsPremi.push({ _raw: l, _mv: mv });
  }

  // ── 3. Rinnovi: log CREATE su contratti del team con tipo "fine-stagione-rinnovo"
  const teamContrattiIds = await prisma.contratto.findMany({
    where: { fantaTeamId: team.id },
    select: { id: true },
  });
  const logsRinnoviRaw = teamContrattiIds.length
    ? await prisma.log.findMany({
        where: { entita: "contratto", azione: "CREATE", entitaId: { in: teamContrattiIds.map((c) => c.id) } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    : [];
  const logsRinnovi = [];
  for (const l of logsRinnoviRaw) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || "{}"); } catch { continue; }
    if (det.tipo !== "fine-stagione-rinnovo") continue;
    logsRinnovi.push({ _raw: l, _det: det });
  }

  // ── 4. Trattative P2P completate (acquisti/vendite tra presidenti)
  const allTrattativaLogs = await prisma.log.findMany({
    where: { entita: "trattativa_mercato", azione: "CREATE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const logsTrattative = [];
  for (const l of allTrattativaLogs) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || "{}"); } catch { continue; }
    if (det.tipo !== "finalizzazione") continue;
    if (!Array.isArray(det.movimenti)) continue;
    const mv = det.movimenti.find((m) => sfIdSet.has(m.sfId));
    if (!mv) continue;
    logsTrattative.push({ _raw: l, _mv: mv, _fullDet: det });
  }

  // ── 5. Movimenti finanziari (stipendi pagati e storni stipendio)
  const movimentiFinanziari = sfIds.length
    ? await prisma.movimentoFinanziario.findMany({
        where: { sfId: { in: sfIds } },
        include: { log: { select: { rollbacked: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    : [];

  // ── 6. Trasferimenti differiti attivati
  const allDifferitiLogs = await prisma.log.findMany({
    where: { entita: "trattativa_mercato", azione: "UPDATE" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const logsDifferiti = [];
  for (const l of allDifferitiLogs) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || "{}"); } catch { continue; }
    if (det.tipo_operazione !== "attivazione_differita") continue;
    if (!Array.isArray(det.movimenti)) continue;
    const mv = det.movimenti.find((m) => sfIdSet.has(m.sfId));
    if (!mv) continue;
    logsDifferiti.push({ _raw: l, _mv: mv, _fullDet: det });
  }

  // ── Unisci e ordina ASC (createdAt ASC, id ASC — determinismo assoluto)
  // logsTrattative e logsDifferiti esclusi: già coperti da movimentiFinanziari
  // con creditiPre/creditiPost esatti (scritti da modificaCreditiTeam).
  const allEntries = [
    ...logsSf.map((l)  => ({ id: l.id, createdAt: l.createdAt, rollbacked: l.rollbacked, _src: "sf",            _log: l,        _det: null })),
    ...logsAstaProposta.map((l) => ({ id: l.id, createdAt: l.createdAt, rollbacked: l.rollbacked, _src: "sf", _log: l, _det: null })),
    ...logsPremi.map((x) => ({ id: x._raw.id, createdAt: x._raw.createdAt, rollbacked: x._raw.rollbacked, _src: "premi",  _log: x._raw,   _det: x._mv })),
    ...logsRinnovi.map((x) => ({ id: x._raw.id, createdAt: x._raw.createdAt, rollbacked: x._raw.rollbacked, _src: "rinnovo", _log: x._raw, _det: x._det })),
    ...movimentiFinanziari.map((mf) => {
      let ctx = {};
      try { ctx = mf.contesto ? JSON.parse(mf.contesto) : {}; } catch {}
      return {
        id: mf.id,
        createdAt: mf.createdAt,
        rollbacked: mf.log?.rollbacked || false,
        _src: "movimento_finanziario",
        _log: null,
        _det: {
          tipo:          "movimento-finanziario",
          causale:       mf.causale,
          deltaCrediti:  Number(mf.importo),
          deltaStipendi: 0,
          contesto:      ctx,
          // Valori reali registrati al momento della transazione
          creditiPre:    mf.creditiPre  != null ? Number(mf.creditiPre)  : null,
          creditiPost:   mf.creditiPost != null ? Number(mf.creditiPost) : null,
        },
      };
    }),
  ].sort((a, b) => {
    const dt = new Date(a.createdAt) - new Date(b.createdAt);
    if (dt !== 0) return dt;
    return a.id - b.id;
  });

  // ── 5. Batch-fetch contratti per arricchire le descrizioni (SF + rinnovi)
  const contrattoIds = [];
  for (const e of allEntries) {
    if (e._src === "sf") {
      let det = {};
      try { det = JSON.parse(e._log.dettaglio || "{}"); } catch { continue; }
      if (det.contrattoId) contrattoIds.push(det.contrattoId);
    } else if (e._src === "rinnovo") {
      if (e._det && e._det.post && e._det.post.id) contrattoIds.push(e._det.post.id);
    }
  }
  const contrattiBatch = contrattoIds.length
    ? await prisma.contratto.findMany({
        where: { id: { in: [...new Set(contrattoIds)] } },
        include: { giocatore: { select: { nome: true, ruolo: true } } },
      })
    : [];
  const contrattoMap = new Map(contrattiBatch.map((c) => [c.id, c]));

  // Batch-fetch giocatori per i log SF con giocatoreId ma senza nome (admin P2P)
  const giocatoreIdsExtra = new Set();
  for (const e of allEntries) {
    if (e._src !== "sf") continue;
    let det = {};
    try { det = JSON.parse(e._log.dettaglio || "{}"); } catch { continue; }
    if (det.giocatoreId && det.movimento) giocatoreIdsExtra.add(det.giocatoreId);
  }
  const giocatoriBatch = giocatoreIdsExtra.size
    ? await prisma.giocatore.findMany({
        where: { id: { in: [...giocatoreIdsExtra] } },
        select: { id: true, nome: true, ruolo: true },
      })
    : [];
  const giocatoreMap = new Map(giocatoriBatch.map((g) => [g.id, g]));

  // Valore rosa live: usa giocatore.valore (campo aggiornato) con deduplicazione
  // (stesso approccio di showClassifica – evita il nested quotazioni select/take)
  const contrattiValidi = await prisma.contratto.findMany({
    where: { fantaTeamId: team.id, tipo: "Acquisto", valido: true },
    select: {
      giocatoreId: true,
      giocatore:   { select: { valore: true } },
    },
  });
  const seenG = new Set();
  const valoreRosaAttuale = contrattiValidi.reduce((sum, c) => {
    if (seenG.has(c.giocatoreId)) return sum;
    seenG.add(c.giocatoreId);
    const v = c.giocatore?.valore ? Number(c.giocatore.valore) : 0;
    return Math.round((sum + v) * 100) / 100;
  }, 0);

  // ── 5. Calcolo running total (ASC → progressivo corretto)
  let runCrediti    = budgetIniziale;
  let runStipendi   = 0;
  let runValoreRosa = 0;

  const righe = allEntries.map((entry) => {
    let det = {};
    if (entry._src === "sf") {
      try { det = JSON.parse(entry._log.dettaglio || "{}"); } catch {}
    } else {
      det = entry._det;
    }

    const deltas    = _mvExtractDeltas(det, entry._src);
    // Per rinnovi il contratto si trova tramite det.post.id, non det.contrattoId
    const contrattoLookupId = entry._src === "rinnovo"
      ? (det.post && det.post.id)
      : det.contrattoId;
    const contratto = contrattoLookupId ? contrattoMap.get(contrattoLookupId) : null;

    runCrediti    = Math.round((runCrediti    + deltas.crediti)    * 100) / 100;
    runStipendi   = Math.round((runStipendi   + deltas.stipendi)   * 100) / 100;
    runValoreRosa = Math.round((runValoreRosa + deltas.valoreRosa) * 100) / 100;

    // Per movimenti_finanziari con creditiPost reale: usa come ancora affidabile
    // e riallinea il running total per evitare deriva da operazioni non tracciate.
    if (entry._src === "movimento_finanziario" && det.creditiPost != null) {
      runCrediti = det.creditiPost;
    }

    // Saldi puntuali reali (quando disponibili dalla fonte primaria)
    let creditiPreEff = null;
    let creditiPostEff = null;
    if (entry._src === "movimento_finanziario") {
      creditiPreEff  = det.creditiPre  != null ? det.creditiPre  : null;
      creditiPostEff = det.creditiPost != null ? det.creditiPost : null;
    } else if (det.sfPre && det.sfPost) {
      creditiPreEff  = Number(det.sfPre.crediti);
      creditiPostEff = Number(det.sfPost.crediti);
    } else if (entry._src === "premi" && det.prima && det.dopo) {
      creditiPreEff  = Number(det.prima.crediti);
      creditiPostEff = Number(det.dopo.crediti);
    }

    return {
      logId:          entry.id,
      createdAt:      entry.createdAt,
      tipoOp:         _mvTipoOp(det, entry._src),
      descrizione:    _mvDescrizione(det, contratto, entry._src, giocatoreMap),
      deltaCrediti:   deltas.crediti,
      deltaStipendi:  deltas.stipendi,
      deltaValoreRosa: deltas.valoreRosa,
      saldoCrediti:   runCrediti,
      saldoStipendi:  runStipendi,
      saldoValoreRosa: runValoreRosa,
      creditiPreEff,
      creditiPostEff,
      rollbacked:     entry.rollbacked || false,
    };
  });

  // Saldo attuale dalla SF (fonte di verità)
  const sfAttuale = tuttiSf.length > 0
    ? tuttiSf.reduce((last, s) => s.updatedAt > last.updatedAt ? s : last)
    : null;
  const creditiSfReali = sfAttuale ? Number(sfAttuale.crediti) : null;

  // Se c'è un gap tra l'ultimo saldo calcolato e la SF reale,
  // aggiunge una riga sintetica "Operazioni non tracciate" per colmare il divario.
  const ultimoSaldoCalcolato = righe.length > 0 ? righe[righe.length - 1].saldoCrediti : budgetIniziale;
  const gap = creditiSfReali != null
    ? Math.round((creditiSfReali - ultimoSaldoCalcolato) * 100) / 100
    : 0;

  if (Math.abs(gap) >= 0.01) {
    righe.push({
      logId:          null,
      createdAt:      sfAttuale?.updatedAt || new Date(),
      tipoOp:         'AGGIUSTAMENTO',
      descrizione:    `Operazioni non tracciate nel registro movimenti (es. acquisti asta, aggiustamenti diretti). Gap: ${gap > 0 ? '+' : ''}${gap.toFixed(2)} M`,
      deltaCrediti:   gap,
      deltaStipendi:  0,
      deltaValoreRosa: 0,
      saldoCrediti:   Math.round((ultimoSaldoCalcolato + gap) * 100) / 100,
      saldoStipendi:  righe.length > 0 ? righe[righe.length - 1].saldoStipendi : 0,
      saldoValoreRosa: righe.length > 0 ? righe[righe.length - 1].saldoValoreRosa : 0,
      rollbacked:     false,
      _isGap:         true,
    });
  }

  // Saldo attuale = ultima riga del running total (oppure budgetIniziale se nessun movimento)
  const saldoAttuale = righe.length > 0 ? {
    crediti:    righe[righe.length - 1].saldoCrediti,
    stipendi:   righe[righe.length - 1].saldoStipendi,
    valoreRosa: righe[righe.length - 1].saldoValoreRosa,
  } : null;

  // ── 6. Inverti per visualizzazione DESC (più recente in cima)
  righe.reverse();

  // ── 7. Paginazione (20 righe per pagina)
  const PAGE_SIZE = 20;
  const totalRighe = righe.length;
  const totalPages = Math.max(1, Math.ceil(totalRighe / PAGE_SIZE));
  const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page) || 1));
  const righePaginate = righe.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  res.render("fanta/movimenti", {
    currentUser: req.user,
    team,
    righe: righePaginate,
    totalRighe,
    page,
    totalPages,
    saldoIniziale: budgetIniziale,
    saldoAttuale,
    valoreRosaAttuale,
    params,
  });
}

// ── GET /fanta/rinnovi/check ────────────────────────────────────────────────
// Riepilogo dei rinnovi/svincoli di fine stagione per il team del presidente loggato.
async function showRinnoviCheck(req, res) {
  const params = await parametriService.getAll();
  const team = await prisma.fantaTeam.findFirst({ where: { userId: req.user.id } });

  if (!team) {
    return res.render("fanta/rinnovi-check", {
      currentUser: req.user, team: null,
      rinnovi: [], svincoliBocciati: [], svincoliNaturali: [], confermati: [],
      batchDate: null, totaleStipendi: 0, stipendiRinnovi: 0, salaryCap: null, params,
    });
  }

  // Tutti i contratti del team (validi e non)
  const allContracts = await prisma.contratto.findMany({
    where: { fantaTeamId: team.id },
    include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } } },
  });
  const allIds = allContracts.map((c) => c.id);
  const contractMap = {};
  for (const c of allContracts) contractMap[c.id] = c;

  // Log fine-stagione su tutti i contratti del team
  const logs = allIds.length
    ? await prisma.log.findMany({
        where: { entita: "contratto", entitaId: { in: allIds } },
        orderBy: { createdAt: "desc" },
      })
    : [];

  const rinnoviMap   = {}; // nuovoContrattoId → info
  const svincoliMap  = {}; // oldContrattoId → info

  for (const l of logs) {
    let det = {};
    try { det = JSON.parse(l.dettaglio || "{}"); } catch { /* ignore */ }

    if (l.azione === "CREATE" && det.tipo === "fine-stagione-rinnovo") {
      rinnoviMap[l.entitaId] = {
        preId:          det.pre  && det.pre.id,
        preStipendio:   det.pre  && det.pre.importoOperazione,
        preDurata:      det.pre  && det.pre.durataContratto,
        quotazione:     det.quotazione,
        nuovoStipendio: det.post && det.post.importoOperazione,
        nuovaDurata:    det.post && det.post.durataContratto,
        nuovaDataFine:  det.post && det.post.dataFine,
        createdAt:      l.createdAt,
      };
    }

    if (l.azione === "UPDATE" && det.tipo === "fine-stagione-svincolo") {
      svincoliMap[l.entitaId] = {
        motivo:    det.motivo,
        stipendio: det.pre && (det.pre.importoOperazione !== undefined ? det.pre.importoOperazione : null),
        createdAt: l.createdAt,
      };
    }
  }

  const RUOLO_ORD = { P: 0, D: 1, C: 2, A: 3 };

  // Rinnovi
  const rinnovi = Object.entries(rinnoviMap).map(([nuovoId, info]) => {
    const c = contractMap[parseInt(nuovoId, 10)];
    return {
      giocatore:      c && c.giocatore,
      preStipendio:   info.preStipendio,
      preDurata:      info.preDurata,
      quotazione:     info.quotazione,
      nuovoContrattoId: parseInt(nuovoId, 10),
      nuovoStipendio: info.nuovoStipendio !== undefined ? info.nuovoStipendio
                        : (c && c.importoOperazione ? Number(c.importoOperazione) : null),
      nuovaDurata:    info.nuovaDurata !== undefined ? info.nuovaDurata : (c && c.durataContratto),
      nuovaDataFine:  info.nuovaDataFine || (c && c.dataFine),
    };
  }).sort((a, b) => (RUOLO_ORD[a.giocatore && a.giocatore.ruolo] ?? 4) - (RUOLO_ORD[b.giocatore && b.giocatore.ruolo] ?? 4));

  // Svincoli
  const svincoliBocciati = [];
  const svincoliNaturali = [];
  const stipPct = parseFloat(params.stipendio_percentuale || "0.10");
  for (const [oldId, info] of Object.entries(svincoliMap)) {
    const c = contractMap[parseInt(oldId, 10)];
    const valore = c && c.giocatore && c.giocatore.valore ? Number(c.giocatore.valore) : null;
    const stipendioProposto = valore !== null ? Math.round(valore * stipPct * 100) / 100 : null;
    const item = {
      giocatore:        c && c.giocatore,
      contrattoId:      parseInt(oldId, 10),
      stipendioProposto,
      tipo:        c && c.tipo,
      stipendio:   info.stipendio !== null ? info.stipendio
                     : (c && c.importoOperazione ? Number(c.importoOperazione) : null),
    };
    if (info.motivo === "rinnovo-bocciato") svincoliBocciati.push(item);
    else                                     svincoliNaturali.push(item);
  }
  const svSort = (a, b) => (RUOLO_ORD[a.giocatore && a.giocatore.ruolo] ?? 4) - (RUOLO_ORD[b.giocatore && b.giocatore.ruolo] ?? 4);
  svincoliBocciati.sort(svSort);
  svincoliNaturali.sort(svSort);

  // Confermati: contratti validi non generati da rinnovo di questa stagione
  const rinnoviNewIds = new Set(Object.keys(rinnoviMap).map(Number));
  const confermati = allContracts
    .filter((c) => c.valido && !rinnoviNewIds.has(c.id))
    .sort((a, b) => {
      const ro = (RUOLO_ORD[a.giocatore && a.giocatore.ruolo] ?? 4) - (RUOLO_ORD[b.giocatore && b.giocatore.ruolo] ?? 4);
      return ro !== 0 ? ro : Number(b.importoOperazione || 0) - Number(a.importoOperazione || 0);
    });

  // Data del batch più recente
  const batchDates = [...Object.values(rinnoviMap), ...Object.values(svincoliMap)]
    .map((x) => x.createdAt).filter(Boolean).sort((a, b) => new Date(b) - new Date(a));
  const batchDate = batchDates[0]
    ? new Date(batchDates[0]).toLocaleDateString("it-IT", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : null;

  // Totale stipendi rosa attuale
  const validContracts = allContracts.filter((c) => c.valido);
  const totaleStipendi = validContracts.reduce((sum, c) => sum + (c.importoOperazione ? Number(c.importoOperazione) : 0), 0);

  // Stipendi aggiornati dei soli rinnovi effettuati
  const stipendiRinnovi = rinnovi.reduce((sum, r) => sum + (r.nuovoStipendio !== null && r.nuovoStipendio !== undefined ? Number(r.nuovoStipendio) : 0), 0);

  // Salary cap: legge il valore effettivamente usato dalla finalizzazione.
  // Priorità: 1) parametro storico manuale, 2) motivoStato proposte APPROVED
  let salaryCap = null;
  if (params.rinnovi_salary_cap_storico) {
    const v = parseFloat(params.rinnovi_salary_cap_storico);
    if (!isNaN(v) && v > 0) salaryCap = v;
  }
  if (salaryCap === null) {
    const propApprovata = await prisma.propostaRinnovo.findFirst({
      where: { fantaTeamId: team.id, status: "APPROVED" },
      select: { motivoStato: true },
    });
    if (propApprovata && propApprovata.motivoStato) {
      const capMatch = propApprovata.motivoStato.match(/totale impegnato [\d.]+\/([\d.]+)/);
      if (capMatch) salaryCap = parseFloat(capMatch[1]);
    }
  }

  res.render("fanta/rinnovi-check", {
    currentUser: req.user,
    team, rinnovi, svincoliBocciati, svincoliNaturali, confermati,
    batchDate, totaleStipendi: Math.round(totaleStipendi * 100) / 100,
    stipendiRinnovi: Math.round(stipendiRinnovi * 100) / 100,
    salaryCap, params,
  });
}

// ── GET /fanta/storico-aste ───────────────────────────────────────────────────
// Lista tutte le aste passate con le offerte rivelate per ogni giocatore.
// Visibile a tutti i presidenti autenticati.
async function showStoricoAste(req, res) {
  try {
    // Tutte le aste da mostrare: quelle con almeno un'offerta rivelata PIÙ quelle
    // che hanno prodotto una proposta di contratto (asta con 0 offerte reali, dove
    // il nominante vince al valore base: senza questo passaggio l'asta non compare).
    const [offerteDates, proposteDates] = await Promise.all([
      prisma.offertaAsta.findMany({
        where:    { revealed: true },
        select:   { auctionDate: true },
        distinct: ['auctionDate'],
        orderBy:  { auctionDate: 'desc' },
      }),
      prisma.propostaContrattoAsta.findMany({
        select:   { auctionDate: true },
        distinct: ['auctionDate'],
        orderBy:  { auctionDate: 'desc' },
      }),
    ]);
    const visti = new Set();
    const auctionDates = [];
    for (const { auctionDate } of [...offerteDates, ...proposteDates]) {
      const k = auctionDate.getTime();
      if (visti.has(k)) continue;
      visti.add(k);
      auctionDates.push({ auctionDate });
    }
    auctionDates.sort((a, b) => b.auctionDate - a.auctionDate);

    const aste = await Promise.all(auctionDates.map(async ({ auctionDate }) => {
      // Nomination per questa asta
      const nominations = await prisma.nomination.findMany({
        where:   { auctionDate, status: { not: 'CANCELLED' } },
        include: {
          giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
          user:      { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
        },
        orderBy: [{ giocatore: { ruolo: 'asc' } }, { giocatore: { nome: 'asc' } }],
      });

      // Offerte rivelate per questa asta, raggruppate per giocatore
      const offerte = await prisma.offertaAsta.findMany({
        where:   { auctionDate, revealed: true },
        include: {
          user: { select: { nickname: true, email: true, fantaTeam: { select: { nome: true } } } },
        },
        orderBy: { importo: 'desc' },
      });

      // Mappa giocatoreId → offerte ordinate per importo desc
      const oferteByGiocatore = {};
      for (const o of offerte) {
        if (!oferteByGiocatore[o.giocatoreId]) oferteByGiocatore[o.giocatoreId] = [];
        oferteByGiocatore[o.giocatoreId].push({
          presidente: o.user?.nickname || o.user?.email?.split('@')[0] || '?',
          team:       o.user?.fantaTeam?.nome || '?',
          importo:    o.importo ? Number(o.importo) : null,
          priorita:   o.priorita,
        });
      }

      // Proposte confermate, auto-scadute o in attesa = giocatore assegnato in questa asta.
      // ATTENZIONE: includere TUTTI gli stati "assegnato", compresi gli acquisti a
      // mercato chiuso (ACCEPTED_DEFERRED) e quelli già attivati (ACTIVATED):
      // altrimenti il vincitore risulta "Non assegnato" nello storico.
      const proposteVinte = await prisma.propostaContrattoAsta.findMany({
        where: {
          auctionDate,
          status: { in: ['ACCEPTED', 'EXPIRED_AUTO', 'PENDING', 'ACCEPTED_DEFERRED', 'ACTIVATED'] },
        },
        select: {
          giocatoreId: true,
          stipendio:   true,
          status:      true,
          differitaAl: true,
          fantaTeam:   { select: { nome: true } },
          user:        { select: { nickname: true, email: true } },
        },
      });
      const vincitriciByGiocatore = {};
      for (const p of proposteVinte) {
        vincitriciByGiocatore[p.giocatoreId] = {
          team:       p.fantaTeam?.nome || '?',
          presidente: p.user?.nickname || p.user?.email?.split('@')[0] || '?',
          importo:    p.stipendio ? Number(p.stipendio) : null,
          pending:    p.status === 'PENDING',
          deferred:   p.status === 'ACCEPTED_DEFERRED',
          activated:  p.status === 'ACTIVATED',
          decorrenza: p.differitaAl || null,
        };
      }

      const giocatoriInAsta = nominations.map(n => ({
        id:      n.giocatore.id,
        nome:    n.giocatore.nome,
        ruolo:   n.giocatore.ruolo,
        squadra: n.giocatore.squadra,
        // Valore base dell'asta = quotazione bloccata alla nomination
        valore:  n.valoreNomina != null
          ? Number(n.valoreNomina)
          : (n.giocatore.valore ? Number(n.giocatore.valore) : null),
        nominatoDa: n.user?.nickname || n.user?.email?.split('@')[0] || '?',
        offerte: oferteByGiocatore[n.giocatore.id] || [],
        vincitore: vincitriciByGiocatore[n.giocatore.id] || null,
      }));

      return { auctionDate, giocatori: giocatoriInAsta };
    }));

    // Conta nomination, acquisti e offerte per presidente su tutte le aste
    const conteggioMap = {};
    const acquistatiMap = {};
    const offerteMap = {};
    for (const asta of aste) {
      for (const g of asta.giocatori) {
        const pres = g.nominatoDa;
        conteggioMap[pres] = (conteggioMap[pres] || 0) + 1;
        if (g.vincitore) {
          const pKey = g.vincitore.presidente;
          acquistatiMap[pKey] = (acquistatiMap[pKey] || 0) + 1;
        }
        for (const o of g.offerte) {
          offerteMap[o.presidente] = (offerteMap[o.presidente] || 0) + 1;
        }
      }
    }
    const nominazioniPerPresidente = Object.entries(conteggioMap)
      .map(([presidente, totale]) => ({ presidente, totale }))
      .sort((a, b) => b.totale - a.totale);
    const acquistatiPerPresidente = Object.entries(acquistatiMap)
      .map(([presidente, totale]) => ({ presidente, totale }))
      .sort((a, b) => b.totale - a.totale);
    const offertePerPresidente = Object.entries(offerteMap)
      .map(([presidente, totale]) => ({ presidente, totale }))
      .sort((a, b) => b.totale - a.totale);

    res.render('fanta/storico-aste', {
      aste,
      nominazioniPerPresidente,
      acquistatiPerPresidente,
      offertePerPresidente,
      currentUser: req.user,
    });
  } catch (err) {
    console.error('showStoricoAste error:', err.message);
    res.render('fanta/storico-aste', { aste: [], nominazioniPerPresidente: [], acquistatiPerPresidente: [], offertePerPresidente: [], currentUser: req.user });
  }
}

// ── GET /fanta/plusvalenze  (Cruscotto Finanziario) ───────────────────────────
async function showPlusvalenze(req, res) {
  const r2 = (n) => Math.round(n * 100) / 100;
  const _errView = (team, err) => ({
    title: 'Cruscotto Finanziario', currentUser: req.user,
    team: team || { nome: '—' }, stagione: '',
    sf: { crediti: 0, valoreRose: 0, patrimonio: 0, stipendi: 0 },
    fairValue: [], fairValueTotale: { totalePagato: 0, totaleValoreOra: 0, delta: 0 },
    salaryEff: [], avgCoefficienti: 0,
    contoEco: { categorie: [], totalEntrate: 0, totalUscite: 0, saldo: 0 },
    trendPatrimonio: [],
    p2p: { entrate: 0, uscite: 0, netto: 0, dettagli: [] },
    svincoli: { entrate: 0, netto: 0, dettagli: [] },
    pmNetto: 0, chartJson: '{}',
    rivalutazioneRanking: [],
    topAffariP2P: [], topSopravvalutazioniP2P: [],
    topAffariAsta: [], topSopravvalutazioniAsta: [],
    error: 'Errore nel caricamento: ' + err.message,
  });

  try {
    const team = await prisma.fantaTeam.findFirst({
      where: { userId: req.user.id },
      select: { id: true, nome: true },
    });
    if (!team) return res.redirect('/fanta/classifica');

    // Stagione e finestra temporale
    const now   = new Date();
    const year  = now.getFullYear();
    const month = now.getMonth() + 1;
    const stagione = month >= 7
      ? `${year}/${String(year + 1).slice(2)}`
      : `${year - 1}/${String(year).slice(2)}`;
    const [annoInizio] = stagione.split('/');
    const inizioStagione = new Date(`${annoInizio}-07-01T00:00:00Z`);

    // Query parallele
    const [sfRecord, contrattiValidi, movimentiTutti, movimentiStagioneRaw, snapshotsDesc] = await Promise.all([
      prisma.situazioneFinanziaria.findFirst({
        where: { fantaTeamId: team.id },
        select: { id: true, crediti: true, nomePresidente: true },
      }),
      prisma.contratto.findMany({
        where: { fantaTeamId: team.id, valido: true, tipo: 'Acquisto' },
        select: {
          prezzoAcquisto: true, importoOperazione: true,
          giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
        },
        orderBy: { giocatore: { nome: 'asc' } },
      }),
      prisma.movimentoFinanziario.findMany({
        where: { fantaTeamId: team.id },
        select: { causale: true, importo: true, contesto: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.movimentoFinanziario.groupBy({
        by: ['causale'],
        _sum: { importo: true },
        where: { fantaTeamId: team.id, createdAt: { gte: inizioStagione } },
      }),
      snapshotSvc.listSnapshots(null),  // tutti gli snapshot per il trend personale (storico incluso)
    ]);

    // ── Valori live da contratti (deduplicazione per giocatore) ──────────────
    const seenLive = new Set();
    let valoreRose = 0, stipendi = 0;
    for (const c of contrattiValidi) {
      if (seenLive.has(c.giocatore.id)) continue;
      seenLive.add(c.giocatore.id);
      valoreRose += c.giocatore.valore ? +c.giocatore.valore : 0;
      stipendi   += c.importoOperazione ? +c.importoOperazione : 0;
    }
    const crediti   = sfRecord ? +sfRecord.crediti : 0;
    valoreRose      = r2(valoreRose);
    stipendi        = r2(stipendi);
    const patrimonio = r2(valoreRose + crediti);
    const sf = { crediti, valoreRose, patrimonio, stipendi };

    // ── Fair Value della Rosa ────────────────────────────────────────────────
    const seenFV  = new Set();
    const fairValue = [];
    for (const c of contrattiValidi) {
      if (seenFV.has(c.giocatore.id)) continue;
      seenFV.add(c.giocatore.id);
      const valoreOra  = c.giocatore.valore ? +c.giocatore.valore : 0;
      const prezzoAcq  = c.prezzoAcquisto  ? +c.prezzoAcquisto  : null;
      const delta      = prezzoAcq !== null ? r2(valoreOra - prezzoAcq) : null;
      const deltaPct   = (prezzoAcq !== null && prezzoAcq > 0)
        ? r2(((valoreOra - prezzoAcq) / prezzoAcq) * 100)
        : null;
      fairValue.push({
        giocatore: c.giocatore,
        prezzoAcquisto: prezzoAcq,
        importoOperazione: c.importoOperazione ? +c.importoOperazione : 0,
        valoreOra,
        delta,
        deltaPct,
      });
    }
    fairValue.sort((a, b) => {
      if (a.delta === null && b.delta === null) return 0;
      if (a.delta === null) return 1;
      if (b.delta === null) return -1;
      return b.delta - a.delta;
    });
    const fvConDelta = fairValue.filter(f => f.delta !== null);
    const fairValueTotale = {
      totalePagato:    r2(fvConDelta.reduce((s, f) => s + f.prezzoAcquisto, 0)),
      totaleValoreOra: r2(fvConDelta.reduce((s, f) => s + f.valoreOra, 0)),
      delta:           r2(fvConDelta.reduce((s, f) => s + f.delta, 0)),
    };

    // ── Salary Efficiency ────────────────────────────────────────────────────
    const salaryEff = [];
    const seenSE = new Set();
    for (const c of contrattiValidi) {
      if (seenSE.has(c.giocatore.id)) continue;
      seenSE.add(c.giocatore.id);
      const stip = c.importoOperazione ? +c.importoOperazione : 0;
      const val  = c.giocatore.valore ? +c.giocatore.valore : 0;
      if (stip > 0 && val > 0) {
        salaryEff.push({
          nome: c.giocatore.nome,
          ruolo: c.giocatore.ruolo,
          stipendio: stip,
          valore: val,
          coefficiente: r2(stip / val * 100),
        });
      }
    }
    salaryEff.sort((a, b) => b.coefficiente - a.coefficiente);
    const avgCoefficienti = salaryEff.length
      ? r2(salaryEff.reduce((s, e) => s + e.coefficiente, 0) / salaryEff.length)
      : 0;

    // ── Conto Economico Stagione ─────────────────────────────────────────────
    const causaleLabel = {
      ACQUISTO_ASTA:                   'Acquisti Asta',
      TRASFERIMENTO_P2P_ACQUISTO:      'Acquisti P2P',
      ATTIVAZIONE_DIFFERITO:           'Acquisti P2P',
      PAGAMENTO_STIPENDIO_RINNOVO:     'Stipendi',
      PAGAMENTO_STIPENDIO_P2P:         'Stipendi',
      PAGAMENTO_STIPENDIO_PLURIENNALE: 'Stipendi',
      STORNO_STIPENDIO_P2P:            'Stipendi',
      STORNO_STIPENDIO_INATTIVO:       'Stipendi',
      PENALE_TAGLIO:                   'Penali',
      TRASFERIMENTO_P2P_VENDITA:       'Vendite P2P',
      SVINCOLO_RIMBORSO:               'Svincoli',
      SVINCOLO_RIMBORSO_CLAUSOLA:      'Svincoli',
      PREMIO_CLASSIFICA:               'Premi',
      AGGIUSTAMENTO_MANUALE:           'Aggiustamenti',
    };
    const contoEcoMap = {};
    for (const row of movimentiStagioneRaw) {
      const label = causaleLabel[row.causale] || 'Altro';
      const imp   = Number(row._sum.importo);
      if (!contoEcoMap[label]) contoEcoMap[label] = { entrate: 0, uscite: 0 };
      if (imp >= 0) contoEcoMap[label].entrate += imp;
      else          contoEcoMap[label].uscite  += Math.abs(imp);
    }
    const ORDINE_CONTO = ['Acquisti Asta', 'Acquisti P2P', 'Stipendi', 'Penali', 'Vendite P2P', 'Svincoli', 'Premi', 'Aggiustamenti', 'Altro'];
    const categorie = ORDINE_CONTO
      .filter(l => contoEcoMap[l])
      .map(l => ({ label: l, entrate: r2(contoEcoMap[l].entrate), uscite: r2(contoEcoMap[l].uscite) }));
    const totalEntrate = r2(categorie.reduce((s, c) => s + c.entrate, 0));
    const totalUscite  = r2(categorie.reduce((s, c) => s + c.uscite, 0));
    const contoEco = { categorie, totalEntrate, totalUscite, saldo: r2(totalEntrate - totalUscite) };

    // ── Trend Patrimonio (snapshot + punto "Ora") ────────────────────────────
    const snapshots     = [...snapshotsDesc].reverse();
    const sfId          = sfRecord?.id;
    const nomePresidente = sfRecord?.nomePresidente || null;
    const trendPatrimonio = snapshots
      .map(s => {
        const riga = s.righe.find(r =>
          r.fantaTeamId === team.id ||
          (sfId && r.sfId === sfId) ||
          (nomePresidente && r.nomePresidente === nomePresidente)
        );
        if (!riga) return null;
        const d = new Date(s.createdAt);
        const dateStr = d.toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: '2-digit' });
        return {
          label: s.label ? `${s.label} (${dateStr})` : (s.trigger !== 'manuale' && s.trigger !== 'storico' ? `${s.trigger} (${dateStr})` : dateStr),
          patrimonio: r2(Number(riga.patrimonio)),
          crediti:    r2(Number(riga.crediti)),
          valoreRose: r2(Number(riga.valoreRose)),
        };
      })
      .filter(Boolean);
    trendPatrimonio.push({ label: 'Ora', patrimonio, crediti, valoreRose });

    // ── P/M Realizzate (storico) ─────────────────────────────────────────────
    let p2pEntrate = 0, p2pUscite = 0, svincoliEntrate = 0;
    const dettagliP2P = [], dettagliSvincoli = [];
    for (const m of movimentiTutti) {
      const imp = Number(m.importo);
      let ctx = {};
      try { ctx = m.contesto ? JSON.parse(m.contesto) : {}; } catch { /* ignore */ }
      if (m.causale === 'TRASFERIMENTO_P2P_VENDITA')  { p2pEntrate     += imp;           dettagliP2P.push({ tipo: 'vendita',  imp,             ctx, data: m.createdAt }); }
      if (m.causale === 'TRASFERIMENTO_P2P_ACQUISTO') { p2pUscite      += Math.abs(imp); dettagliP2P.push({ tipo: 'acquisto', imp: Math.abs(imp), ctx, data: m.createdAt }); }
      if (m.causale === 'SVINCOLO_RIMBORSO' || m.causale === 'SVINCOLO_RIMBORSO_CLAUSOLA') {
        svincoliEntrate += imp;
        dettagliSvincoli.push({ imp, ctx, data: m.createdAt });
      }
    }
    const pmNetto = r2(p2pEntrate - p2pUscite + svincoliEntrate);

    // ── Statistiche comparative lega (A, B, C) ───────────────────────────────
    let rivalutazioneRanking = [], topAffariP2P = [], topSopravvalutazioniP2P = [];
    let topAffariAsta = [], topSopravvalutazioniAsta = [];
    try {
      const [contrattiTuttiTeam, trattatativeP2P, movimentiAstaStagione] = await Promise.all([
        prisma.contratto.findMany({
          where: { valido: true, tipo: 'Acquisto', prezzoAcquisto: { not: null } },
          select: {
            prezzoAcquisto: true, fantaTeamId: true,
            fantaTeam: { select: { nome: true } },
            giocatore: { select: { valore: true } },
          },
        }),
        prisma.trattativaMercato.findMany({
          where: { stato: 'COMPLETED' },
          select: {
            importoOfferta: true, valoreRiferimento: true, createdAt: true,
            fantaTeamMittente: { select: { id: true, nome: true } },
            fantaTeamRicevente: { select: { id: true, nome: true } },
            giocatore: { select: { nome: true, ruolo: true } },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.movimentoFinanziario.findMany({
          where: { causale: 'ACQUISTO_ASTA', createdAt: { gte: inizioStagione } },
          select: { contesto: true },
        }),
      ]);

      // A: Rivalutazione Latente per team
      const rivalutazioneMap = {};
      for (const c of contrattiTuttiTeam) {
        const val = c.giocatore?.valore != null ? Number(c.giocatore.valore) : null;
        if (val === null) continue;
        const id = c.fantaTeamId;
        if (!rivalutazioneMap[id]) rivalutazioneMap[id] = { nome: c.fantaTeam.nome, totale: 0, count: 0 };
        rivalutazioneMap[id].totale += val - Number(c.prezzoAcquisto);
        rivalutazioneMap[id].count++;
      }
      rivalutazioneRanking = Object.entries(rivalutazioneMap)
        .map(([id, d]) => ({ id: Number(id), nome: d.nome, totale: r2(d.totale), count: d.count, isMyTeam: Number(id) === team.id }))
        .sort((a, b) => b.totale - a.totale);

      // B: Efficienza P2P vs TM storico (solo trattative con valoreRiferimento > 0)
      const trattatativeConDelta = trattatativeP2P
        .filter(t => t.valoreRiferimento != null && Number(t.valoreRiferimento) > 0)
        .map(t => ({
          giocatoreNome: t.giocatore.nome,
          ruolo: t.giocatore.ruolo,
          acquirente: t.fantaTeamMittente?.nome || '—',
          venditore: t.fantaTeamRicevente?.nome || '—',
          importoOfferta: Number(t.importoOfferta),
          valoreRiferimento: Number(t.valoreRiferimento),
          delta: r2(Number(t.importoOfferta) - Number(t.valoreRiferimento)),
          data: t.createdAt,
        }));
      topAffariP2P = [...trattatativeConDelta].sort((a, b) => a.delta - b.delta).slice(0, 5);
      topSopravvalutazioniP2P = [...trattatativeConDelta].sort((a, b) => b.delta - a.delta).slice(0, 5);

      // C: Efficienza Asta vs TM storico
      const contrattoIdsAsta = [...new Set(
        movimentiAstaStagione
          .map(m => { try { const cid = JSON.parse(m.contesto)?.contrattoId; return cid ? Number(cid) : null; } catch { return null; } })
          .filter(Boolean)
      )];

      const contrattiAstaRaw = contrattoIdsAsta.length > 0
        ? await prisma.contratto.findMany({
            where: { id: { in: contrattoIdsAsta } },
            select: {
              id: true, giocatoreId: true, prezzoAcquisto: true, dataStipula: true,
              fantaTeamId: true,
              fantaTeam: { select: { nome: true } },
              giocatore: { select: { nome: true, ruolo: true } },
            },
          })
        : [];

      // dataStipula è "MM-YYYY" per effetto dell'estensione Prisma — convertire a Date per la lookup
      const contrattiAsta = await Promise.all(
        contrattiAstaRaw.map(async (c) => {
          if (!c.prezzoAcquisto || !c.dataStipula) return null;
          const parts = String(c.dataStipula).split('-');
          if (parts.length !== 2) return null;
          const [mm, yyyy] = parts;
          const dataRef = new Date(`${yyyy}-${mm}-01T00:00:00Z`);
          if (isNaN(dataRef.getTime())) return null;
          const q = await prisma.quotazione.findFirst({
            where: { giocatoreId: c.giocatoreId, fonte: 'transfermarkt', createdAt: { lte: dataRef } },
            orderBy: { createdAt: 'desc' },
          });
          if (!q) return null;
          const valoreTMAsta = r2(Number(q.valore));
          const delta = r2(Number(c.prezzoAcquisto) - valoreTMAsta);
          return {
            giocatore: c.giocatore,
            fantaTeam: c.fantaTeam,
            prezzoAcquisto: r2(Number(c.prezzoAcquisto)),
            valoreTMAsta,
            delta,
          };
        })
      );
      const _astaConDelta = contrattiAsta.filter(Boolean);
      topAffariAsta = [..._astaConDelta].sort((a, b) => a.delta - b.delta).slice(0, 5);
      topSopravvalutazioniAsta = [..._astaConDelta].sort((a, b) => b.delta - a.delta).slice(0, 5);
    } catch (errLega) {
      console.error('showPlusvalenze statistiche lega error:', errLega.message);
      // graceful degradation: le sezioni comparative rimangono vuote
    }

    // ── Chart JSON ───────────────────────────────────────────────────────────
    const chartDataObj = {
      salaryEff: {
        labels: salaryEff.map(e => e.nome),
        data:   salaryEff.map(e => e.coefficiente),
        avg:    avgCoefficienti,
      },
      contoEco: {
        labels:  categorie.map(c => c.label),
        entrate: categorie.map(c => c.entrate),
        uscite:  categorie.map(c => c.uscite),
      },
      trend: {
        labels:     trendPatrimonio.map(t => t.label),
        patrimonio: trendPatrimonio.map(t => t.patrimonio),
        crediti:    trendPatrimonio.map(t => t.crediti),
        valoreRose: trendPatrimonio.map(t => t.valoreRose),
      },
      rivalutazione: {
        labels:    rivalutazioneRanking.map(r => r.nome),
        data:      rivalutazioneRanking.map(r => r.totale),
        isMyTeam:  rivalutazioneRanking.map(r => r.isMyTeam),
      },
    };
    const chartJson = JSON.stringify(chartDataObj).replace(/<\//g, '<\\/');

    res.render('fanta/plusvalenze', {
      title: 'Cruscotto Finanziario',
      currentUser: req.user, team, stagione, sf,
      fairValue, fairValueTotale,
      salaryEff, avgCoefficienti,
      contoEco,
      trendPatrimonio,
      p2p: { entrate: r2(p2pEntrate), uscite: r2(p2pUscite), netto: r2(p2pEntrate - p2pUscite), dettagli: dettagliP2P },
      svincoli: { entrate: r2(svincoliEntrate), netto: r2(svincoliEntrate), dettagli: dettagliSvincoli },
      pmNetto, chartJson,
      rivalutazioneRanking,
      topAffariP2P, topSopravvalutazioniP2P,
      topAffariAsta, topSopravvalutazioniAsta,
      error: null,
    });
  } catch (err) {
    console.error('showPlusvalenze error:', err.message);
    res.status(500).render('fanta/plusvalenze', _errView(null, err));
  }
}

// ── Statistiche ──────────────────────────────────────────────────────────────

async function showStatistiche(req, res) {
  const r2 = (n) => Math.round(n * 100) / 100;

  const _emptyPv = () => ({
    pvTeam: null,
    pvSf: { crediti: 0, valoreRose: 0, patrimonio: 0, stipendi: 0 },
    pvFairValue: [], pvFairValueTotale: { totalePagato: 0, totaleValoreOra: 0, delta: 0 },
    pvSalaryEff: [], pvAvgCoefficienti: 0,
    pvContoEco: { categorie: [], totalEntrate: 0, totalUscite: 0, saldo: 0 },
    pvTrendPatrimonio: [],
    pvP2p: { entrate: 0, uscite: 0, netto: 0, dettagli: [] },
    pvSvincoli: { entrate: 0, netto: 0, dettagli: [] },
    pvPmNetto: 0,
    pvRivalutazioneRanking: [],
    pvTopAffariP2P: [], pvTopSopravvalutazioniP2P: [],
    pvTopAffariAsta: [], pvTopSopravvalutazioniAsta: [],
  });

  try {
    const now   = new Date();
    const year  = now.getFullYear();
    const month = now.getMonth() + 1;
    const stagione = month >= 7
      ? `${year}/${String(year + 1).slice(2)}`
      : `${year - 1}/${String(year).slice(2)}`;
    const [annoInizio] = stagione.split('/');
    const inizioStagione = new Date(`${annoInizio}-07-01T00:00:00Z`);

    const myTeam = await prisma.fantaTeam.findFirst({
      where: { userId: req.user.id },
      select: { id: true, nome: true },
    });

    // Tutte le query in parallelo (league + personal)
    const [
      snapshotsDesc,
      allSnapshotsDesc,
      rawRecords,
      movRaw,
      sfRecord,
      contrattiValidi,
      movimentiTutti,
      movimentiStagioneRaw,
    ] = await Promise.all([
      snapshotSvc.listSnapshots(stagione),
      snapshotSvc.listSnapshots(null),   // tutti gli snapshot (storico + stagioni) per il grafico evoluzione
      prisma.situazioneFinanziaria.findMany({
        orderBy: { patrimonio: 'desc' },
        include: {
          fantaTeam: {
            include: {
              contratti: {
                where: { valido: true },
                select: {
                  id: true, tipo: true, importoOperazione: true,
                  giocatore: { select: { id: true, valore: true, eta: true } },
                },
              },
            },
          },
        },
      }),
      prisma.movimentoFinanziario.groupBy({
        by: ['causale'],
        _sum: { importo: true },
        where: { importo: { lt: 0 }, createdAt: { gte: inizioStagione } },
      }),
      myTeam ? prisma.situazioneFinanziaria.findFirst({
        where: { fantaTeamId: myTeam.id },
        select: { id: true, crediti: true, nomePresidente: true },
      }) : Promise.resolve(null),
      myTeam ? prisma.contratto.findMany({
        where: { fantaTeamId: myTeam.id, valido: true, tipo: 'Acquisto' },
        select: {
          prezzoAcquisto: true, importoOperazione: true,
          giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } },
        },
        orderBy: { giocatore: { nome: 'asc' } },
      }) : Promise.resolve([]),
      myTeam ? prisma.movimentoFinanziario.findMany({
        where: { fantaTeamId: myTeam.id },
        select: { causale: true, importo: true, contesto: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }) : Promise.resolve([]),
      myTeam ? prisma.movimentoFinanziario.groupBy({
        by: ['causale'],
        _sum: { importo: true },
        where: { fantaTeamId: myTeam.id, createdAt: { gte: inizioStagione } },
      }) : Promise.resolve([]),
    ]);

    const snapshots      = [...snapshotsDesc].reverse();   // stagione corrente, ASC
    const snapshotsTutti = [...allSnapshotsDesc].reverse(); // tutti, ASC — per grafico evoluzione

    // ── League stats ──────────────────────────────────────────────────────────
    const classifica = rawRecords.map((p) => {
      const contratti = p.fantaTeam?.contratti ?? [];
      const seen = new Set();
      let valoreRose = 0, stipendi = 0, montePrestiti = 0, etaSomma = 0, etaCount = 0;
      for (const c of contratti) {
        if (seen.has(c.giocatore.id)) continue;
        seen.add(c.giocatore.id);
        if (c.tipo === 'Acquisto') {
          valoreRose += c.giocatore.valore ? +c.giocatore.valore : 0;
          stipendi   += c.importoOperazione ? +c.importoOperazione : 0;
        } else if (c.tipo === 'Prestito') {
          montePrestiti += c.importoOperazione ? +c.importoOperazione : 0;
        }
        if (c.giocatore.eta != null) { etaSomma += c.giocatore.eta; etaCount++; }
      }
      const crediti    = +p.crediti;
      valoreRose       = r2(valoreRose);
      stipendi         = r2(stipendi);
      montePrestiti    = r2(montePrestiti);
      const patrimonio = r2(valoreRose + crediti);
      const giocatoriTesserati = seen.size;
      const etaMedia = etaCount > 0 ? r2(etaSomma / etaCount) : 0;
      return { nomePresidente: p.nomePresidente, valoreRose, crediti, patrimonio, giocatoriTesserati, etaMedia, stipendi, montePrestiti };
    }).sort((a, b) => b.patrimonio - a.patrimonio);

    const macroLabel = {
      ACQUISTO_ASTA:                   'Acquisti Asta',
      TRASFERIMENTO_P2P_ACQUISTO:      'Mercato P2P',
      PAGAMENTO_STIPENDIO_RINNOVO:     'Stipendi',
      PAGAMENTO_STIPENDIO_P2P:         'Stipendi',
      PAGAMENTO_STIPENDIO_PLURIENNALE: 'Stipendi',
      PENALE_TAGLIO:                   'Penali',
      PREMIO_CLASSIFICA:               'Premi',
      AGGIUSTAMENTO_MANUALE:           'Aggiustamenti',
    };
    const movPerCausale = {};
    for (const row of movRaw) {
      const label  = macroLabel[row.causale] || 'Altro';
      const valore = Math.abs(Number(row._sum.importo));
      movPerCausale[label] = r2((movPerCausale[label] || 0) + valore);
    }

    const totPatrimonio = r2(classifica.reduce((s, t) => s + t.patrimonio, 0));
    const totStipendi   = r2(classifica.reduce((s, t) => s + t.stipendi,   0));
    const avgCrediti    = classifica.length
      ? r2(classifica.reduce((s, t) => s + t.crediti, 0) / classifica.length)
      : 0;

    let deltaSnapshot = [];
    if (snapshots.length >= 2) {
      const primo  = snapshots[0];
      const ultimo = snapshots[snapshots.length - 1];
      const primoMap  = Object.fromEntries(primo.righe.map(r => [r.nomePresidente, Number(r.patrimonio)]));
      const ultimoMap = Object.fromEntries(ultimo.righe.map(r => [r.nomePresidente, Number(r.patrimonio)]));
      const nomi = [...new Set([...Object.keys(primoMap), ...Object.keys(ultimoMap)])];
      deltaSnapshot = nomi.map(nome => ({
        nomePresidente:   nome,
        patrimonioInizio: r2(primoMap[nome]  ?? 0),
        patrimonioFine:   r2(ultimoMap[nome] ?? 0),
        delta: r2((ultimoMap[nome] ?? 0) - (primoMap[nome] ?? 0)),
      })).sort((a, b) => b.delta - a.delta);
    }

    // ── Personal cruscotto (pv*) ──────────────────────────────────────────────
    let {
      pvTeam, pvSf, pvFairValue, pvFairValueTotale,
      pvSalaryEff, pvAvgCoefficienti, pvContoEco, pvTrendPatrimonio,
      pvP2p, pvSvincoli, pvPmNetto,
      pvRivalutazioneRanking, pvTopAffariP2P, pvTopSopravvalutazioniP2P,
      pvTopAffariAsta, pvTopSopravvalutazioniAsta,
    } = _emptyPv();

    if (myTeam) {
      pvTeam = myTeam;

      // sf
      const seenLive = new Set();
      let _vr = 0, _st = 0;
      for (const c of contrattiValidi) {
        if (seenLive.has(c.giocatore.id)) continue;
        seenLive.add(c.giocatore.id);
        _vr += c.giocatore.valore ? +c.giocatore.valore : 0;
        _st += c.importoOperazione ? +c.importoOperazione : 0;
      }
      const _cr = sfRecord ? +sfRecord.crediti : 0;
      pvSf = { crediti: _cr, valoreRose: r2(_vr), patrimonio: r2(r2(_vr) + _cr), stipendi: r2(_st) };

      // fairValue
      const seenFV = new Set();
      for (const c of contrattiValidi) {
        if (seenFV.has(c.giocatore.id)) continue;
        seenFV.add(c.giocatore.id);
        const valoreOra = c.giocatore.valore ? +c.giocatore.valore : 0;
        const prezzoAcq = c.prezzoAcquisto  ? +c.prezzoAcquisto  : null;
        const delta     = prezzoAcq !== null ? r2(valoreOra - prezzoAcq) : null;
        const deltaPct  = (prezzoAcq !== null && prezzoAcq > 0) ? r2(((valoreOra - prezzoAcq) / prezzoAcq) * 100) : null;
        pvFairValue.push({ giocatore: c.giocatore, prezzoAcquisto: prezzoAcq, importoOperazione: c.importoOperazione ? +c.importoOperazione : 0, valoreOra, delta, deltaPct });
      }
      pvFairValue.sort((a, b) => {
        if (a.delta === null && b.delta === null) return 0;
        if (a.delta === null) return 1;
        if (b.delta === null) return -1;
        return b.delta - a.delta;
      });
      const fvConDelta = pvFairValue.filter(f => f.delta !== null);
      pvFairValueTotale = {
        totalePagato:    r2(fvConDelta.reduce((s, f) => s + f.prezzoAcquisto, 0)),
        totaleValoreOra: r2(fvConDelta.reduce((s, f) => s + f.valoreOra, 0)),
        delta:           r2(fvConDelta.reduce((s, f) => s + f.delta, 0)),
      };

      // salaryEff
      const seenSE = new Set();
      for (const c of contrattiValidi) {
        if (seenSE.has(c.giocatore.id)) continue;
        seenSE.add(c.giocatore.id);
        const stip = c.importoOperazione ? +c.importoOperazione : 0;
        const val  = c.giocatore.valore ? +c.giocatore.valore : 0;
        if (stip > 0 && val > 0) pvSalaryEff.push({ nome: c.giocatore.nome, ruolo: c.giocatore.ruolo, stipendio: stip, valore: val, coefficiente: r2(stip / val * 100) });
      }
      pvSalaryEff.sort((a, b) => b.coefficiente - a.coefficiente);
      pvAvgCoefficienti = pvSalaryEff.length ? r2(pvSalaryEff.reduce((s, e) => s + e.coefficiente, 0) / pvSalaryEff.length) : 0;

      // contoEco
      const causaleLabel = {
        ACQUISTO_ASTA: 'Acquisti Asta', TRASFERIMENTO_P2P_ACQUISTO: 'Acquisti P2P', ATTIVAZIONE_DIFFERITO: 'Acquisti P2P',
        PAGAMENTO_STIPENDIO_RINNOVO: 'Stipendi', PAGAMENTO_STIPENDIO_P2P: 'Stipendi', PAGAMENTO_STIPENDIO_PLURIENNALE: 'Stipendi',
        STORNO_STIPENDIO_P2P: 'Stipendi', STORNO_STIPENDIO_INATTIVO: 'Stipendi',
        PENALE_TAGLIO: 'Penali', TRASFERIMENTO_P2P_VENDITA: 'Vendite P2P',
        SVINCOLO_RIMBORSO: 'Svincoli', SVINCOLO_RIMBORSO_CLAUSOLA: 'Svincoli',
        PREMIO_CLASSIFICA: 'Premi', AGGIUSTAMENTO_MANUALE: 'Aggiustamenti',
      };
      const ceMap = {};
      for (const row of movimentiStagioneRaw) {
        const label = causaleLabel[row.causale] || 'Altro';
        const imp   = Number(row._sum.importo);
        if (!ceMap[label]) ceMap[label] = { entrate: 0, uscite: 0 };
        if (imp >= 0) ceMap[label].entrate += imp; else ceMap[label].uscite += Math.abs(imp);
      }
      const ORDINE_CONTO = ['Acquisti Asta','Acquisti P2P','Stipendi','Penali','Vendite P2P','Svincoli','Premi','Aggiustamenti','Altro'];
      const categorie = ORDINE_CONTO.filter(l => ceMap[l]).map(l => ({ label: l, entrate: r2(ceMap[l].entrate), uscite: r2(ceMap[l].uscite) }));
      pvContoEco = { categorie, totalEntrate: r2(categorie.reduce((s, c) => s + c.entrate, 0)), totalUscite: r2(categorie.reduce((s, c) => s + c.uscite, 0)), saldo: r2(categorie.reduce((s, c) => s + c.entrate - c.uscite, 0)) };

      // trendPatrimonio
      const sfId = sfRecord?.id;
      const mioNome = sfRecord?.nomePresidente || null;
      pvTrendPatrimonio = snapshotsTutti.map(s => {
        const riga = s.righe.find(r =>
          r.fantaTeamId === myTeam.id ||
          (sfId && r.sfId === sfId) ||
          (mioNome && r.nomePresidente === mioNome)
        );
        if (!riga) return null;
        const d = new Date(s.createdAt);
        const ds = d.toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: '2-digit' });
        return { label: s.label ? `${s.label} (${ds})` : (s.trigger !== 'manuale' && s.trigger !== 'storico' ? `${s.trigger} (${ds})` : ds), patrimonio: r2(Number(riga.patrimonio)), crediti: r2(Number(riga.crediti)), valoreRose: r2(Number(riga.valoreRose)) };
      }).filter(Boolean);
      pvTrendPatrimonio.push({ label: 'Ora', patrimonio: pvSf.patrimonio, crediti: pvSf.crediti, valoreRose: pvSf.valoreRose });

      // p2p + svincoli
      let _p2pE = 0, _p2pU = 0, _svE = 0;
      const _dP2p = [], _dSv = [];
      for (const m of movimentiTutti) {
        const imp = Number(m.importo);
        let ctx = {};
        try { ctx = m.contesto ? JSON.parse(m.contesto) : {}; } catch { /* ignore */ }
        if (m.causale === 'TRASFERIMENTO_P2P_VENDITA')  { _p2pE += imp;           _dP2p.push({ tipo: 'vendita',  imp,             ctx, data: m.createdAt }); }
        if (m.causale === 'TRASFERIMENTO_P2P_ACQUISTO') { _p2pU += Math.abs(imp); _dP2p.push({ tipo: 'acquisto', imp: Math.abs(imp), ctx, data: m.createdAt }); }
        if (m.causale === 'SVINCOLO_RIMBORSO' || m.causale === 'SVINCOLO_RIMBORSO_CLAUSOLA') { _svE += imp; _dSv.push({ imp, ctx, data: m.createdAt }); }
      }
      pvPmNetto = r2(_p2pE - _p2pU + _svE);
      pvP2p     = { entrate: r2(_p2pE), uscite: r2(_p2pU), netto: r2(_p2pE - _p2pU), dettagli: _dP2p };
      pvSvincoli = { entrate: r2(_svE), netto: r2(_svE), dettagli: _dSv };

      // Confronto lega
      try {
        const [contrattiTuttiTeam, trattatativeP2P, movimentiAstaStagione] = await Promise.all([
          prisma.contratto.findMany({
            where: { valido: true, tipo: 'Acquisto', prezzoAcquisto: { not: null } },
            select: { prezzoAcquisto: true, fantaTeamId: true, fantaTeam: { select: { nome: true } }, giocatore: { select: { valore: true } } },
          }),
          prisma.trattativaMercato.findMany({
            where: { stato: 'COMPLETED' },
            select: { importoOfferta: true, valoreRiferimento: true, createdAt: true, fantaTeamMittente: { select: { id: true, nome: true } }, fantaTeamRicevente: { select: { id: true, nome: true } }, giocatore: { select: { nome: true, ruolo: true } } },
            orderBy: { createdAt: 'desc' },
          }),
          prisma.movimentoFinanziario.findMany({
            where: { causale: 'ACQUISTO_ASTA', createdAt: { gte: inizioStagione } },
            select: { contesto: true },
          }),
        ]);

        const rivMap = {};
        for (const c of contrattiTuttiTeam) {
          const val = c.giocatore?.valore != null ? Number(c.giocatore.valore) : null;
          if (val === null) continue;
          if (!rivMap[c.fantaTeamId]) rivMap[c.fantaTeamId] = { nome: c.fantaTeam.nome, totale: 0 };
          rivMap[c.fantaTeamId].totale += val - Number(c.prezzoAcquisto);
        }
        pvRivalutazioneRanking = Object.entries(rivMap)
          .map(([id, d]) => ({ id: Number(id), nome: d.nome, totale: r2(d.totale), isMyTeam: Number(id) === myTeam.id }))
          .sort((a, b) => b.totale - a.totale);

        const tratConDelta = trattatativeP2P
          .filter(t => t.valoreRiferimento != null && Number(t.valoreRiferimento) > 0)
          .map(t => ({ giocatoreNome: t.giocatore.nome, ruolo: t.giocatore.ruolo, acquirente: t.fantaTeamMittente?.nome || '—', venditore: t.fantaTeamRicevente?.nome || '—', importoOfferta: Number(t.importoOfferta), valoreRiferimento: Number(t.valoreRiferimento), delta: r2(Number(t.importoOfferta) - Number(t.valoreRiferimento)) }));
        pvTopAffariP2P = [...tratConDelta].sort((a, b) => a.delta - b.delta).slice(0, 5);
        pvTopSopravvalutazioniP2P = [...tratConDelta].sort((a, b) => b.delta - a.delta).slice(0, 5);

        const idsAsta = [...new Set(movimentiAstaStagione.map(m => { try { const cid = JSON.parse(m.contesto)?.contrattoId; return cid ? Number(cid) : null; } catch { return null; } }).filter(Boolean))];
        const contrattiAstaRaw = idsAsta.length > 0
          ? await prisma.contratto.findMany({ where: { id: { in: idsAsta } }, select: { id: true, giocatoreId: true, prezzoAcquisto: true, dataStipula: true, fantaTeam: { select: { nome: true } }, giocatore: { select: { nome: true, ruolo: true } } } })
          : [];
        const contrattiAsta = await Promise.all(contrattiAstaRaw.map(async (c) => {
          if (!c.prezzoAcquisto || !c.dataStipula) return null;
          const parts = String(c.dataStipula).split('-');
          if (parts.length !== 2) return null;
          const [mm, yyyy] = parts;
          const dataRef = new Date(`${yyyy}-${mm}-01T00:00:00Z`);
          if (isNaN(dataRef.getTime())) return null;
          const q = await prisma.quotazione.findFirst({ where: { giocatoreId: c.giocatoreId, fonte: 'transfermarkt', createdAt: { lte: dataRef } }, orderBy: { createdAt: 'desc' } });
          if (!q) return null;
          const valoreTMAsta = r2(Number(q.valore));
          return { giocatore: c.giocatore, fantaTeam: c.fantaTeam, prezzoAcquisto: r2(Number(c.prezzoAcquisto)), valoreTMAsta, delta: r2(Number(c.prezzoAcquisto) - valoreTMAsta) };
        }));
        const astaConDelta = contrattiAsta.filter(Boolean);
        pvTopAffariAsta = [...astaConDelta].sort((a, b) => a.delta - b.delta).slice(0, 5);
        pvTopSopravvalutazioniAsta = [...astaConDelta].sort((a, b) => b.delta - a.delta).slice(0, 5);
      } catch (errLega) {
        console.error('showStatistiche cruscotto lega error:', errLega.message);
      }
    }

    // ── Impatto scraping (solo se la tab dedicata è richiesta: query pesanti) ──
    let impattoScraping = null;
    if (String(req.query.tab || '') === 'scraping') {
      try {
        impattoScraping = await scrapingStats.getImpattoScraping({
          runId:    req.query.run || null,
          myTeamId: myTeam ? myTeam.id : null,
        });
      } catch (errScraping) {
        console.error('showStatistiche impatto scraping error:', errScraping.message);
        impattoScraping = { error: errScraping.message, runs: [], run: null, teams: [], migliorati: [], peggiorati: [], altre: [], kpi: {} };
      }
    }

    // ── Chart JSON (dati lega + cruscotto unificati) ──────────────────────────
    const allNomi = [...new Set(snapshotsTutti.flatMap(s => s.righe.map(r => r.nomePresidente)))];
    const _snapLabel = s => {
      const d = new Date(s.createdAt);
      const ds = d.toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: '2-digit' });
      return s.label ? `${s.label} (${ds})` : (s.trigger !== 'manuale' && s.trigger !== 'storico' ? `${s.trigger} (${ds})` : ds);
    };
    const chartDataObj = {
      evoluzione: {
        labels: snapshotsTutti.map(_snapLabel),
        datasets: allNomi.map(nome => ({
          label: nome,
          data: snapshotsTutti.map(snap => { const riga = snap.righe.find(row => row.nomePresidente === nome); return riga ? r2(Number(riga.patrimonio)) : null; }),
        })),
      },
      evoluzioneRose: {
        labels: snapshotsTutti.map(_snapLabel),
        datasets: allNomi.map(nome => ({
          label: nome,
          data: snapshotsTutti.map(snap => { const riga = snap.righe.find(row => row.nomePresidente === nome); return riga ? r2(Number(riga.valoreRose)) : null; }),
        })),
      },
      classifica: {
        nomi:      classifica.map(t => t.nomePresidente),
        rosa:      classifica.map(t => t.valoreRose),
        crediti:   classifica.map(t => t.crediti),
        stipendi:  classifica.map(t => t.stipendi),
        etaMedia:  classifica.map(t => t.etaMedia),
        giocatori: classifica.map(t => t.giocatoriTesserati),
      },
      distribuzione: { labels: Object.keys(movPerCausale), data: Object.values(movPerCausale) },
      salaryEff: pvSalaryEff.length ? { labels: pvSalaryEff.map(e => e.nome), data: pvSalaryEff.map(e => e.coefficiente), avg: pvAvgCoefficienti } : null,
      contoEco:  pvContoEco.categorie.length ? { labels: pvContoEco.categorie.map(c => c.label), entrate: pvContoEco.categorie.map(c => c.entrate), uscite: pvContoEco.categorie.map(c => c.uscite) } : null,
      trend:     pvTrendPatrimonio.length >= 2 ? { labels: pvTrendPatrimonio.map(t => t.label), patrimonio: pvTrendPatrimonio.map(t => t.patrimonio), crediti: pvTrendPatrimonio.map(t => t.crediti), valoreRose: pvTrendPatrimonio.map(t => t.valoreRose) } : null,
      rivalutazione: pvRivalutazioneRanking.length ? { labels: pvRivalutazioneRanking.map(r => r.nome), data: pvRivalutazioneRanking.map(r => r.totale), isMyTeam: pvRivalutazioneRanking.map(r => r.isMyTeam) } : null,
    };
    const chartJson = JSON.stringify(chartDataObj).replace(/<\//g, '<\\/');

    // dati rose passati separatamente per isolarli da potenziali problemi con chartJson
    const _roseData = {
      labels:   snapshotsTutti.map(_snapLabel),
      datasets: allNomi.map(nome => ({
        label: nome,
        data: snapshotsTutti.map(snap => {
          const riga = snap.righe.find(r => r.nomePresidente === nome);
          return riga ? r2(Number(riga.valoreRose)) : null;
        }),
      })),
    };
    const evoluzioneRoseJson = JSON.stringify(_roseData).replace(/<\//g, '<\\/');

    res.render('fanta/statistiche', {
      title: 'Statistiche',
      currentUser: req.user,
      stagione,
      numSnapshot: snapshotsTutti.length,
      totPatrimonio, totStipendi, avgCrediti, deltaSnapshot,
      pvTeam, pvSf, pvFairValue, pvFairValueTotale,
      pvSalaryEff, pvAvgCoefficienti, pvContoEco, pvTrendPatrimonio,
      pvP2p, pvSvincoli, pvPmNetto,
      pvRivalutazioneRanking, pvTopAffariP2P, pvTopSopravvalutazioniP2P,
      pvTopAffariAsta, pvTopSopravvalutazioniAsta,
      chartJson,
      evoluzioneRoseJson,
      impattoScraping,
      error: null,
    });
  } catch (err) {
    console.error('showStatistiche error:', err.message);
    const pv = _emptyPv();
    res.status(500).render('fanta/statistiche', {
      title: 'Statistiche', currentUser: req.user,
      stagione: '', numSnapshot: 0,
      totPatrimonio: 0, totStipendi: 0, avgCrediti: 0, deltaSnapshot: [],
      ...pv,
      chartJson: '{}',
      evoluzioneRoseJson: '{"labels":[],"datasets":[]}',
      impattoScraping: null,
      error: 'Errore nel caricamento: ' + err.message,
    });
  }
}

// ── GET /fanta/archivio-mercato ───────────────────────────────────────────────
async function showArchivioMercato(req, res) {
  const filterTeamId    = req.query.team      ? parseInt(req.query.team, 10) : null;
  const filterSettimana = req.query.settimana === '1';
  try {
    const dal7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [fantaTeams, trattative] = await Promise.all([
      prisma.fantaTeam.findMany({
        orderBy: { nome: 'asc' },
        select:  { id: true, nome: true },
      }),
      prisma.trattativaMercato.findMany({
        where: {
          stato: { in: ['COMPLETED', 'COMPLETED_DEFERRED'] },
          ...(filterSettimana ? { updatedAt: { gte: dal7 } } : {}),
          ...(filterTeamId ? {
            OR: [
              { fantaTeamMittenteId:  filterTeamId },
              { fantaTeamRiceventeId: filterTeamId },
            ],
          } : {}),
        },
        include: {
          giocatore:          { select: { nome: true, ruolo: true, squadra: true } },
          fantaTeamMittente:  { select: { nome: true } },
          fantaTeamRicevente: { select: { nome: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    res.render('fanta/archivio-mercato', { trattative, fantaTeams, filterTeamId, filterSettimana, currentUser: req.user });
  } catch (err) {
    console.error('showArchivioMercato error:', err.message);
    res.render('fanta/archivio-mercato', { trattative: [], fantaTeams: [], filterTeamId, filterSettimana: false, currentUser: req.user });
  }
}

// ── GET /fanta/acquisti-mercato-chiuso ───────────────────────────────────────
// Elenco PUBBLICO degli acquisti perfezionati a MERCATO CHIUSO (Art. 20):
// il prezzo è già pagato, il giocatore entra in rosa all'apertura della sessione
// successiva e lo stipendio si calcola allora sul valore aggiornato.
async function showAcquistiMercatoChiuso(req, res) {
  const vuoto = { currentUser: req.user, rows: [], teams: [], totaleLega: 0, sessione: null, adesso: new Date() };
  try {
    const params = await parametriService.getAll();
    const proposte = await prisma.propostaContrattoAsta.findMany({
      where: {
        differitaAl: { not: null },
        status:      { notIn: ['CANCELLED', 'RELEASED', 'ACTIVATED'] },
      },
      include: {
        giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, eta: true } },
        fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
      },
      orderBy: [{ differitaAl: 'asc' }, { offerta: 'desc' }],
    });

    // Tagli dichiarati alla conferma (con penale di lega)
    const tagliIds = proposte.map(p => p.taglioContrattoId).filter(Boolean);
    const tagli = tagliIds.length
      ? await prisma.contratto.findMany({
          where:  { id: { in: tagliIds } },
          select: {
            id: true, dataFine: true, durataContratto: true, importoOperazione: true,
            giocatore: { select: { nome: true, ruolo: true } },
          },
        })
      : [];
    const taglioById = new Map(tagli.map(t => [t.id, { ...t, ...calcolaPenaleTaglio(t) }]));

    const rows = proposte.map(p => {
      const tg = taglioById.get(p.taglioContrattoId);
      const decorrenza = p.differitaAl;
      const durata     = p.durataContratto || 1;
      return {
        id:            p.id,
        status:        p.status,
        confermata:    p.status === 'ACCEPTED_DEFERRED',
        presidente:    p.fantaTeam?.user?.nickname || p.fantaTeam?.user?.email?.split('@')[0] || '?',
        teamId:        p.fantaTeamId,
        teamNome:      p.fantaTeam?.nome || '?',
        giocatore:     p.giocatore,
        prezzo:        Number(p.offerta),
        categoria:     p.categoria || 'FuoriRosa',
        durata,
        decorrenza,
        decorrenzaStr: decorrenza.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }),
        dataFine:      calcDataFine(mercatoSessioni.meseAnno(decorrenza), durata, params),
        taglioNome:    tg?.giocatore?.nome || null,
        taglioRuolo:   tg?.giocatore?.ruolo || null,
        taglioPenale:  tg ? tg.penale : null,
      };
    });

    const perTeam = new Map();
    for (const r of rows) {
      if (!perTeam.has(r.teamId)) perTeam.set(r.teamId, { teamId: r.teamId, teamNome: r.teamNome, presidente: r.presidente, righe: [], totale: 0, penali: 0 });
      const t = perTeam.get(r.teamId);
      t.righe.push(r);
      t.totale = Math.round((t.totale + r.prezzo) * 100) / 100;
      t.penali = Math.round((t.penali + (r.taglioPenale || 0)) * 100) / 100;
    }
    const teams      = [...perTeam.values()].sort((a, b) => b.totale - a.totale);
    const totaleLega = Math.round(rows.reduce((s, r) => s + r.prezzo, 0) * 100) / 100;

    res.render('fanta/acquisti-mercato-chiuso', {
      currentUser: req.user,
      rows, teams, totaleLega,
      sessione: mercatoSessioni.decorrenzaAcquisto(params, new Date()),
      adesso:   new Date(),
    });
  } catch (err) {
    console.error('showAcquistiMercatoChiuso error:', err.message);
    res.render('fanta/acquisti-mercato-chiuso', vuoto);
  }
}

module.exports = { showClassifica, showListaGiocatori, showRose, showRosaDettaglio, showRegolamento, showDashboard, showRinnoviCheck, showMovimenti, showStoricoAste, showPlusvalenze, showStatistiche, showModificaRosa, saveModificaRosa, showArchivioMercato, showAcquistiMercatoChiuso, spostaCategoriaRosa, toggleCedibile, promuoviSostitutoSvincolato, ignoraSostituzioneSvincolato };

// ── POST /fanta/rose/cedibile/toggle ─────────────────────────────────────────
async function toggleCedibile(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.status(403).json({ error: 'Nessun team.' });

  const rosaGiocatoreId = parseInt(req.body.rosaGiocatoreId, 10) || null;
  const giocatoreId     = parseInt(req.body.giocatoreId, 10)     || null;

  if (!rosaGiocatoreId && !giocatoreId) return res.status(400).json({ error: 'ID non valido.' });

  let rosaEntry;
  if (rosaGiocatoreId) {
    rosaEntry = await prisma.rosaGiocatore.findFirst({
      where: { id: rosaGiocatoreId, fantaTeamId: myTeam.id },
      include: {
        giocatore: { select: { nome: true, ruolo: true, squadra: true, valore: true } },
        fantaTeam: { select: { nome: true } },
      },
    });
  } else {
    // Crea la riga RosaGiocatore se mancante (giocatore con contratto ma non in rosa_giocatori)
    const now        = new Date();
    const meseInizio = 7;
    const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
    const stagione   = `${annoInizio}-${annoInizio + 1}`;
    rosaEntry = await prisma.rosaGiocatore.upsert({
      where:  { fantaTeamId_giocatoreId: { fantaTeamId: myTeam.id, giocatoreId } },
      create: { fantaTeamId: myTeam.id, giocatoreId, categoria: 'InRosa', stagione },
      update: {},
      include: {
        giocatore: { select: { nome: true, ruolo: true, squadra: true, valore: true } },
        fantaTeam: { select: { nome: true } },
      },
    });
  }
  if (!rosaEntry) return res.status(404).json({ error: 'Giocatore non trovato in rosa.' });

  const nuovoCedibile = !rosaEntry.cedibile;
  await prisma.rosaGiocatore.update({ where: { id: rosaEntry.id }, data: { cedibile: nuovoCedibile } });

  if (nuovoCedibile) {
    const presidente = req.user.nickname || req.user.email.split('@')[0];
    const valore = rosaEntry.giocatore.valore ? Number(rosaEntry.giocatore.valore).toFixed(2) : '—';
    const nome  = rosaEntry.giocatore.nome;
    const ruolo = rosaEntry.giocatore.ruolo;
    const squad = rosaEntry.giocatore.squadra || '?';
    const team  = rosaEntry.fantaTeam.nome;

    const frasi = [
      `😭 DISPERAZIONE TOTALE\n${presidente} ha aperto le porte del rifugio per *${nome}*.\nL'uomo non sa più come pagare le bollette. Qualcuno lo aiuti.\n📍 Ruolo: ${ruolo} | Squadra: ${squad} | Valore TM: ${valore} M\n🏚️ Provenienza: ${team}`,
      `🚨 SOS FINANZIARIO\n${presidente} implora l'universo di prendersi *${nome}* (${squad}).\nIl bilancio piange. La famiglia piange. Anche il cane piange.\n💶 Valore TM: ${valore} M — Ruolo: ${ruolo} — Team: ${team}`,
      `🏳️ RESA INCONDIZIONATA\n${presidente} getta la spugna su *[${ruolo}] ${nome}*.\n"Non lo voglio più, portatelo via, vi prego" — sue parole testuali.\n📊 ${squad} | ${valore} M | Team: ${team}`,
      `🔥 SALDI DI FINE STAGIONE\n*${nome}* messo in vetrina da ${presidente} (${team}).\nL'affare del secolo? Probabile. La disperazione del secolo? Certa.\n👤 ${ruolo} | ${squad} | TM: ${valore} M`,
      `😤 ${presidente.toUpperCase()} HA PERSO LA TESTA\nMette in vendita *${nome}* come se fosse un divano su subito.it.\nRuolo: ${ruolo} | ${squad} | Valore: ${valore} M | Team: ${team}\n⚠️ Verificare le condizioni mentali del presidente`,
      `📢 ANNUNCIO DISPERATO\n${presidente} offre *${nome}* in cambio di qualsiasi cosa.\nCrediti, figurine, uno sguardo di compassione — tutto vale.\n🏷️ ${ruolo} | ${squad} | ${valore} M — ${team}`,
    ];
    const msg = frasi[Math.floor(Math.random() * frasi.length)];
    try {
      const whatsappService = require('../services/whatsapp.service');
      whatsappService.sendToGroup(msg, 'cedibili');
    } catch (_) {}
  }

  return res.json({ ok: true, cedibile: nuovoCedibile });
}

// ── POST /fanta/rose/sposta-categoria ────────────────────────────────────────
// Sposta un giocatore tra InRosa, FuoriRosa e U21 senza impatto finanziario.
// Usato per liberare lo slot corretto quando l'acquisto non può andare in U21.
async function spostaCategoriaRosa(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) return res.redirect('/fanta/rose');

  const giocatoreId    = parseInt(req.body.giocatoreId, 10);
  const nuovaCategoria = (req.body.nuovaCategoria || '').trim();
  const CATEGORIE_VALIDE = ['InRosa', 'FuoriRosa', 'U21'];
  const redirectBase   = `/fanta/rose/${myTeam.id}`;

  if (isNaN(giocatoreId) || !CATEGORIE_VALIDE.includes(nuovaCategoria)) {
    return res.redirect(redirectBase + '?error=' + encodeURIComponent('Parametri non validi.'));
  }

  const rosaEntry = await prisma.rosaGiocatore.findFirst({
    where:   { giocatoreId, fantaTeamId: myTeam.id },
    include: { giocatore: { select: { nome: true, eta: true, ruolo: true } } },
  });
  if (!rosaEntry) {
    return res.redirect(redirectBase + '?error=' + encodeURIComponent('Giocatore non trovato in rosa.'));
  }
  if (rosaEntry.categoria === nuovaCategoria) {
    return res.redirect(redirectBase + '?message=' + encodeURIComponent('Nessun cambiamento: giocatore già in ' + nuovaCategoria + '.'));
  }

  const params       = await parametriService.getAll();
  const maxInRosa    = parseInt(params.rosa_max_giocatori || '25', 10);
  const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa || '5',  10);
  const maxU21       = parseInt(params.rosa_max_under21   || '2',  10);

  const allRosa = await prisma.rosaGiocatore.findMany({
    where:   { fantaTeamId: myTeam.id },
    include: { giocatore: { select: { ruolo: true } } },
  });

  const inRosaCount    = allRosa.filter(r => r.categoria === 'InRosa').length;
  const fuoriRosaCount = allRosa.filter(r => r.categoria === 'FuoriRosa').length;
  const u21Count       = allRosa.filter(r => r.categoria === 'U21').length;
  const { eta, ruolo, nome } = rosaEntry.giocatore;

  if (nuovaCategoria === 'U21') {
    if (eta == null || eta > 21) {
      return res.redirect(redirectBase + '?error=' + encodeURIComponent(`${nome} non è eleggibile per lo slot U21 (età: ${eta ?? '—'}).`));
    }
    if (u21Count >= maxU21) {
      return res.redirect(redirectBase + '?error=' + encodeURIComponent(`Slot U21 già pieni (${u21Count}/${maxU21}).`));
    }
    // Fuori Rosa → U21 è ammesso solo come recupero di uno sforamento del limite
    // Fuori Rosa (es. dopo uno scambio): altrimenti sarebbe un modo per aggirarlo.
    if (rosaEntry.categoria === 'FuoriRosa' && fuoriRosaCount <= maxFuoriRosa) {
      return res.redirect(redirectBase + '?error=' + encodeURIComponent(
        `Il passaggio Fuori Rosa → U21 serve solo a rientrare dal limite: sei a ${fuoriRosaCount}/${maxFuoriRosa}.`
      ));
    }
  } else if (nuovaCategoria === 'FuoriRosa') {
    if (fuoriRosaCount >= maxFuoriRosa) {
      return res.redirect(redirectBase + '?error=' + encodeURIComponent(`Slot Fuori Rosa pieni (${fuoriRosaCount}/${maxFuoriRosa}).`));
    }
  } else if (nuovaCategoria === 'InRosa') {
    if (inRosaCount >= maxInRosa) {
      return res.redirect(redirectBase + '?error=' + encodeURIComponent(`Slot In Rosa pieni (${inRosaCount}/${maxInRosa}).`));
    }
    const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };
    const maxPerRuolo = ROLE_MAX[ruolo];
    if (maxPerRuolo !== undefined) {
      const countRuolo = allRosa.filter(r => r.categoria === 'InRosa' && r.giocatore.ruolo === ruolo).length;
      if (countRuolo >= maxPerRuolo) {
        return res.redirect(redirectBase + '?error=' + encodeURIComponent(`Slot ${ruolo} in Rosa esauriti (${countRuolo}/${maxPerRuolo}).`));
      }
    }
  }

  await prisma.rosaGiocatore.updateMany({
    where: { giocatoreId, fantaTeamId: myTeam.id },
    data:  { categoria: nuovaCategoria },
  });

  const { logAction } = require('../services/log.service');
  await logAction({
    azione:    'UPDATE',
    entita:    'rosa_giocatore',
    entitaId:  rosaEntry.id,
    dettaglio: {
      tipo: 'spostamento_categoria', giocatoreId, giocatore: nome,
      da: rosaEntry.categoria, a: nuovaCategoria, fantaTeamId: myTeam.id,
    },
    adminId: req.user.id,
  });

  return res.redirect(redirectBase + '?message=' + encodeURIComponent(`${nome} spostato in ${nuovaCategoria}.`));
}

// ── GET /fanta/rose ───────────────────────────────────────────────────────────
async function showRose(req, res) {
  try {
    const params = await parametriService.getAll();
    const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
    const now = new Date();
    const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
    const stagione = `${annoInizio}-${annoInizio + 1}`;

    // Tutti i team con contratti validi e rosa assignments (solo utenti attivi)
    const teams = await prisma.fantaTeam.findMany({
      where: { OR: [{ userId: null }, { user: { isActive: true } }] },
      orderBy: { nome: "asc" },
      include: {
        user: { select: { nickname: true, email: true } },
        contratti: {
          where: { valido: true },
          include: { giocatore: true },
        },
        rosaGiocatori: {
          select: { giocatoreId: true, categoria: true },
        },
        situazioniFinanziarie: {
          orderBy: { id: "desc" },
          take: 1,
          select: { crediti: true },
        },
      },
    });

    const ruoloOrdine = { P: 0, D: 1, C: 2, A: 3 };

    // Acquisti a MERCATO CHIUSO in arrivo (Art. 20): sezione mostrata dopo gli U21
    // di ogni squadra, così la vedono TUTTI i presidenti anche dalla pagina Rose.
    const proposteDifferite = await prisma.propostaContrattoAsta.findMany({
      where: {
        differitaAl: { not: null },
        status:      { notIn: ['CANCELLED', 'RELEASED', 'ACTIVATED'] },
      },
      select: {
        fantaTeamId: true, offerta: true, categoria: true, durataContratto: true, differitaAl: true,
        giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, eta: true, valore: true, transfermarktId: true } },
      },
      orderBy: [{ differitaAl: 'asc' }, { offerta: 'desc' }],
    });
    const inArrivoByTeam = new Map();
    for (const p of proposteDifferite) {
      if (!inArrivoByTeam.has(p.fantaTeamId)) inArrivoByTeam.set(p.fantaTeamId, []);
      inArrivoByTeam.get(p.fantaTeamId).push({
        giocatore:     p.giocatore,
        offerta:       p.offerta != null ? Number(p.offerta) : null,
        categoria:     p.categoria,
        durata:        p.durataContratto,
        decorrenza:    p.differitaAl,
        decorrenzaStr: p.differitaAl.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }),
      });
    }
    const decorrenzaLabel = proposteDifferite.length
      ? proposteDifferite.map(p => p.differitaAl).sort((a, b) => a - b)[0].toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : null;

    const roseData = teams.map((team) => {
      const rosaMap = {};
      team.rosaGiocatori.forEach((r) => { rosaMap[r.giocatoreId] = r.categoria; });

      const giocatori = team.contratti.map((c) => {
        const anni = getRemainingContractYears(c.dataFine);
        return {
          id: c.giocatore.id,
          contrattoId: c.id,
          nome: c.giocatore.nome,
          ruolo: c.giocatore.ruolo,
          squadra: c.giocatore.squadra,
          eta: c.giocatore.eta,
          valore: c.giocatore.valore ? +c.giocatore.valore : null,
          anniContratto: anni != null ? anni : c.durataContratto,
          tipo: c.tipo,
          dataFine: c.dataFine || null,
          categoria: rosaMap[c.giocatore.id] || "InRosa",
          stipendio: c.importoOperazione ? +c.importoOperazione : 0,
          transfermarktId: c.giocatore.transfermarktId || null,
        };
      });

      const inRosa = giocatori
        .filter((g) => g.categoria === "InRosa")
        .sort((a, b) => (ruoloOrdine[a.ruolo] ?? 9) - (ruoloOrdine[b.ruolo] ?? 9) || a.nome.localeCompare(b.nome));
      const fuoriRosa = giocatori
        .filter((g) => g.categoria === "FuoriRosa")
        .sort((a, b) => (ruoloOrdine[a.ruolo] ?? 9) - (ruoloOrdine[b.ruolo] ?? 9) || a.nome.localeCompare(b.nome));
      const u21 = giocatori
        .filter((g) => g.categoria === "U21")
        .sort((a, b) => (ruoloOrdine[a.ruolo] ?? 9) - (ruoloOrdine[b.ruolo] ?? 9) || a.nome.localeCompare(b.nome));

      return {
        id: team.id,
        nome: team.nome,
        presidente: team.user?.nickname || team.user?.email || "—",
        isOwner: team.user?.id === req.user?.id,
        crediti: team.situazioniFinanziarie[0]?.crediti != null ? +team.situazioniFinanziarie[0].crediti : null,
        inRosa,
        fuoriRosa,
        u21,
        inArrivo: inArrivoByTeam.get(team.id) || [],
        totale: giocatori.length,
      };
    });

    res.render("fanta/rose", {
      roseData,
      stagione,
      params,
      decorrenzaLabel,
      currentUser: req.user,
      error: null,
    });
  } catch (err) {
    console.error("showRose error:", err.message);
    res.render("fanta/rose", {
      roseData: [],
      stagione: "",
      params: {},
      decorrenzaLabel: null,
      currentUser: req.user,
      error: "Errore nel caricamento: " + err.message,
    });
  }
}

// ── GET /fanta/rose/:fantaTeamId ──────────────────────────────────────────────
async function showRosaDettaglio(req, res) {
  try {
    const fantaTeamId = parseInt(req.params.fantaTeamId, 10);
    if (isNaN(fantaTeamId)) return res.redirect("/fanta/rose");

    const params = await parametriService.getAll();
    const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
    const now = new Date();
    const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
    const stagione = `${annoInizio}-${annoInizio + 1}`;

    const fantaTeam = await prisma.fantaTeam.findUnique({
      where: { id: fantaTeamId },
      include: {
        user: { select: { id: true, nickname: true, email: true } },
        contratti: {
          where: { valido: true },
          include: { giocatore: true },
        },
        rosaGiocatori: {
          select: { id: true, giocatoreId: true, categoria: true, cedibile: true },
        },
      },
    });

    if (!fantaTeam) return res.redirect("/fanta/rose");

    const rosaMap = {};
    const cedibileMap = {};
    const rosaIdMap = {};
    fantaTeam.rosaGiocatori.forEach((r) => {
      rosaMap[r.giocatoreId]    = r.categoria;
      cedibileMap[r.giocatoreId] = r.cedibile;
      rosaIdMap[r.giocatoreId]   = r.id;
    });

    const ruoloOrdine = { P: 0, D: 1, C: 2, A: 3 };

    const giocatori = fantaTeam.contratti.map((c) => {
      const anni = getRemainingContractYears(c.dataFine);
      return {
        id: c.giocatore.id,
        contrattoId: c.id,
        nome: c.giocatore.nome,
        ruolo: c.giocatore.ruolo,
        squadra: c.giocatore.squadra,
        eta: c.giocatore.eta,
        valore: c.giocatore.valore ? +c.giocatore.valore : null,
        anniContratto: anni != null ? anni : c.durataContratto,
        tipo: c.tipo,
        dataFine: c.dataFine || null,
        categoria: rosaMap[c.giocatore.id] || "InRosa",
        stipendio: c.importoOperazione ? +c.importoOperazione : 0,
        transfermarktId: c.giocatore.transfermarktId || null,
        cedibile:         cedibileMap[c.giocatore.id] ?? false,
        rosaGiocatoreId:  rosaIdMap[c.giocatore.id]   ?? null,
      };
    }).sort((a, b) => (ruoloOrdine[a.ruolo] ?? 9) - (ruoloOrdine[b.ruolo] ?? 9) || a.nome.localeCompare(b.nome));

    const isOwner = fantaTeam.user?.id === req.user.id;

    // Sostituzioni svincolati: Tile visibile solo al presidente proprietario
    let sostituzioniData = null;
    if (isOwner) {
      try {
        const sostSvc = require("../services/sostituzione-svincolato.service");
        sostituzioniData = await sostSvc.getSostituzioniPending(fantaTeamId);
      } catch (err) {
        console.error("showRosaDettaglio sostituzioni error:", err.message);
      }
    }

    // Acquisti a MERCATO CHIUSO (Art. 20): in arrivo alla decorrenza + chi è
    // destinato al taglio all'apertura del mercato standard.
    let acquistiDifferiti = null;
    try {
      const propDifferite = await prisma.propostaContrattoAsta.findMany({
        where:  {
          fantaTeamId,
          differitaAl: { not: null },
          status:      { notIn: ['CANCELLED', 'RELEASED', 'ACTIVATED'] },
        },
        select: {
          id: true, status: true, differitaAl: true, offerta: true, categoria: true,
          durataContratto: true, taglioContrattoId: true,
          giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true, eta: true } },
        },
        orderBy: { differitaAl: 'asc' },
      });
      if (propDifferite.length > 0) {
        const tagliIds = propDifferite.map(p => p.taglioContrattoId).filter(Boolean);
        const tagli = tagliIds.length
          ? await prisma.contratto.findMany({
              where:  { id: { in: tagliIds } },
              select: {
                id: true, giocatoreId: true, dataFine: true, durataContratto: true,
                importoOperazione: true,
                giocatore: { select: { nome: true, ruolo: true } },
              },
            })
          : [];
        // Penale di lega del taglio dichiarato (1 stipendio per ogni anno oltre il primo)
        const taglioById = new Map(tagli.map(t => [t.id, { ...t, ...calcolaPenaleTaglio(t) }]));
        acquistiDifferiti = {
          data: propDifferite.map(p => {
            const tg = taglioById.get(p.taglioContrattoId);
            return {
              ...p,
              taglioNome:    tg?.giocatore?.nome || null,
              taglioRuolo:   tg?.giocatore?.ruolo || null,
              taglioPenale:  tg ? tg.penale : null,
              taglioAnniRim: tg ? tg.anniRim : null,
            };
          }),
          taglioGiocatoreIds: tagli.map(t => t.giocatoreId),
          // Data dell'apertura del mercato in cui entreranno (la più vicina)
          decorrenzaLabel: (() => {
            const d = propDifferite.map(p => p.differitaAl).filter(Boolean).sort((a, b) => a - b)[0];
            return d ? d.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }) : null;
          })(),
        };
      }
    } catch (err) {
      console.error("showRosaDettaglio acquisti differiti error:", err.message);
    }

    res.render("fanta/rosa-dettaglio", {
      fantaTeam,
      presidente: fantaTeam.user?.nickname || fantaTeam.user?.email || "—",
      giocatori,
      stagione,
      isOwner,
      params,
      sostituzioni: sostituzioniData,
      acquistiDifferiti,
      currentUser: req.user,
      error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
      message: req.query.message ? decodeURIComponent(req.query.message) : null,
    });
  } catch (err) {
    console.error("showRosaDettaglio error:", err.message);
    res.redirect("/fanta/rose");
  }
}

// ── GET /fanta/regolamento ────────────────────────────────────────────────────
async function showRegolamento(req, res) {
  try {
    const row = await prisma.parametro.findUnique({ where: { chiave: 'regolamento_html' } });
    res.render("fanta/regolamento", { currentUser: req.user, htmlContent: row?.valore || null });
  } catch {
    res.render("fanta/regolamento", { currentUser: req.user, htmlContent: null });
  }
}

// ── GET / (Dashboard del fantapresidente loggato) ─────────────────────────────
async function showDashboard(req, res) {
  const user = req.user;
  try {
    if (!user.fantaTeam) {
      return res.render("dashboard", {
        currentUser: user, fantaTeam: null, stagione: null, stats: null,
      });
    }

    const params = await parametriService.getAll();
    const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
    const now = new Date();
    const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
    const stagione = `${annoInizio}-${annoInizio + 1}`;

    const [contratti, sf, rosaAssegnazioni, proposteAstaAperte, trasferimentiDifferiti] = await Promise.all([
      prisma.contratto.findMany({
        where:   { fantaTeamId: user.fantaTeam.id, valido: true },
        include: {
          giocatore: {
            select: {
              id: true, nome: true, ruolo: true, ruoloEsteso: true,
              valore: true, eta: true, squadra: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.situazioneFinanziaria.findFirst({
        where:   { fantaTeamId: user.fantaTeam.id },
        orderBy: { updatedAt: "desc" },
        select: { crediti: true },
      }),
      prisma.rosaGiocatore.findMany({
        where:  { fantaTeamId: user.fantaTeam.id },
        select: { giocatoreId: true, categoria: true },
      }),
      prisma.propostaContrattoAsta.findMany({
        // PENDING = da confermare; ACCEPTED_DEFERRED = acquisto a mercato chiuso già
        // assegnato: il presidente deve ancora scegliere come fare posto in rosa.
        where:   { fantaTeamId: user.fantaTeam.id, status: { in: ['PENDING', 'ACCEPTED_DEFERRED'] } },
        include: {
          giocatore: { select: { nome: true, ruolo: true } },
          mosse:     { select: { id: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.trattativaMercato.count({
        where: {
          stato: "COMPLETED_DEFERRED",
          OR: [
            { fantaTeamMittenteId: user.fantaTeam.id },
            { fantaTeamRiceventeId: user.fantaTeam.id },
          ],
        },
      }).then(n => { console.log(`[dashboard] trasferimentiDifferiti count=${n} teamId=${user.fantaTeam.id}`); return n; }),
    ]);

    const proposteAstaPending   = proposteAstaAperte.filter(p => p.status === 'PENDING');
    const proposteAstaDifferite = proposteAstaAperte.filter(p => p.status === 'ACCEPTED_DEFERRED');

    // mappa giocatoreId → categoria (default InRosa)
    const categoriaMap = {};
    for (const r of rosaAssegnazioni) categoriaMap[r.giocatoreId] = r.categoria;

    // anni rimanenti via helper centralizzato (Regola di Giugno applicata)
    const anniRimanenti = (dataFine) => getRemainingContractYears(dataFine);

    // Aggreghiamo solo i contratti Acquisto, evitando duplicati per giocatore
    const ruoloOrdine = { P: 0, D: 1, C: 2, A: 3 };
    let totaleStipendi = 0;
    const acquistiVisti = new Set();
    const gruppi = { InRosa: [], FuoriRosa: [], U21: [] };
    let inScadenzaCount = 0;
    for (const c of contratti) {
      if (c.tipo !== "Acquisto") continue;
      if (acquistiVisti.has(c.giocatoreId)) continue;
      acquistiVisti.add(c.giocatoreId);
      totaleStipendi += c.importoOperazione ? +c.importoOperazione : 0;
      const anni = anniRimanenti(c.dataFine);
      if (anni !== null && anni <= 1) inScadenzaCount++;
      const categoria = categoriaMap[c.giocatoreId] || "InRosa";
      (gruppi[categoria] || gruppi.InRosa).push({
        nome:        c.giocatore.nome,
        ruolo:       c.giocatore.ruolo,
        ruoloEsteso: c.giocatore.ruoloEsteso || "",
        valore:      c.giocatore.valore !== null ? +c.giocatore.valore : null,
        eta:         c.giocatore.eta,
        squadra:     c.giocatore.squadra || "",
        anni,
        dataFine:    c.dataFine,
      });
    }
    const sortByRuolo = (a, b) =>
      (ruoloOrdine[a.ruolo] ?? 9) - (ruoloOrdine[b.ruolo] ?? 9) ||
      a.nome.localeCompare(b.nome);
    gruppi.InRosa.sort(sortByRuolo);
    gruppi.FuoriRosa.sort(sortByRuolo);
    gruppi.U21.sort(sortByRuolo);

    // Finestra modifica rosa: auto dopo la giornata parametrizzata o manuale.
    const winSvc      = require("../services/modifica-rosa-window.service");
    const finestra    = await winSvc.getFinestra();
    const rosaModPeriodoAttivo = finestra.attiva;
    let rosaModBloccata      = false;
    if (rosaModPeriodoAttivo && user.role !== "ADMIN" && user.fantaTeam) {
      rosaModBloccata = await winSvc.isLocked(user.fantaTeam.id, finestra);
    }

    res.render("dashboard", {
      currentUser: user,
      fantaTeam:   user.fantaTeam,
      stagione,
      proposteAstaPending,
      proposteAstaDifferite,
      rosaModPeriodoAttivo,
      rosaModBloccata,
      rosaModFinestra: finestra,
      stats: {
        totaleGiocatori: acquistiVisti.size,
        inScadenzaCount,
        gruppi,
        countInRosa:    gruppi.InRosa.length,
        countFuoriRosa: gruppi.FuoriRosa.length,
        countU21:       gruppi.U21.length,
        totaleStipendi:  Math.round(totaleStipendi * 100) / 100,
        crediti:         sf ? +sf.crediti : null,
        trasferimentiDifferiti,
      },
    });
  } catch (err) {
    console.error("showDashboard error:", err.message);
    res.render("dashboard", {
      currentUser: user, fantaTeam: user.fantaTeam || null, stagione: null, stats: null, proposteAstaPending: [], proposteAstaDifferite: [],
      rosaModPeriodoAttivo: false,
      rosaModBloccata:      false,
      rosaModFinestra:      null,
    });
  }
}

// ── GET /fanta/modifica-rosa ──────────────────────────────────────────────────
async function showModificaRosa(req, res) {
  const user    = req.user;
  const isAdmin = user.role === "ADMIN";
  const params  = await parametriService.getAll();
  const winSvc  = require("../services/modifica-rosa-window.service");
  const finestra = await winSvc.getFinestra();
  const rosaModInizio = params.rosa_mod_inizio || "";
  const rosaModFine   = params.rosa_mod_fine   || "";
  const now = new Date();

  const paramsRosa = {
    maxPortieri:       3,
    maxDifensori:      8,
    maxCentrocampisti: 8,
    maxAttaccanti:     6,
    maxFuoriRosa: parseInt(params.rosa_max_fuorirosa, 10) || 5,
    maxU21:       parseInt(params.rosa_max_under21,   10) || 2,
  };

  if (!isAdmin) {
    if (!user.fantaTeam) return res.redirect("/");
    if (!finestra.attiva) return res.redirect("/?fuori_periodo=1");
    // Blocca se il presidente ha già salvato la rosa in questa finestra
    // (lock per finestra: `rosa_mod_salvata_<teamId>` = signature della finestra).
    if (await winSvc.isLocked(user.fantaTeam.id, finestra)) {
      return res.redirect("/?rosa_mod_bloccata=1");
    }
  }

  const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
  const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
  const stagione   = `${annoInizio}-${annoInizio + 1}`;

  // Admin: carica lista team e gestisce il selettore
  let allTeams   = null;
  let fantaTeam  = null;
  let fantaTeamId;

  if (isAdmin) {
    allTeams = await prisma.fantaTeam.findMany({
      where:   { OR: [{ userId: null }, { user: { isActive: true } }] },
      orderBy: { nome: "asc" },
      include: { user: { select: { nickname: true } } },
    });
    const rawId = req.query.teamId ? parseInt(req.query.teamId, 10) : null;
    if (!rawId || isNaN(rawId)) {
      // Mostra solo il selettore squadra
      return res.render("fanta/modifica-rosa", {
        currentUser: user, isAdmin: true, allTeams,
        fantaTeam: null, rosa: null, params: paramsRosa,
        rosaModInizio, rosaModFine, finestra, message: null,
      });
    }
    fantaTeam = allTeams.find(t => t.id === rawId) || null;
    if (!fantaTeam) return res.redirect("/fanta/modifica-rosa");
    fantaTeamId = fantaTeam.id;
  } else {
    fantaTeam   = user.fantaTeam;
    fantaTeamId = user.fantaTeam.id;
  }

  const contratti = await prisma.contratto.findMany({
    where: { fantaTeamId, valido: true },
    include: { giocatore: true },
    orderBy: { giocatore: { nome: "asc" } },
  });

  const rosaRecords = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId } });
  const rosaMap = {};
  rosaRecords.forEach(r => { rosaMap[r.giocatoreId] = r.categoria; });

  const rosa = { portieri: [], difensori: [], centrocampisti: [], attaccanti: [], fuoriRosa: [], u21: [] };
  for (const c of contratti) {
    const g    = c.giocatore;
    const item = { id: g.id, nome: g.nome, ruolo: g.ruolo, squadra: g.squadra || "", eta: g.eta || 0, categoria: rosaMap[g.id] || "InRosa" };
    if      (item.categoria === "FuoriRosa") rosa.fuoriRosa.push(item);
    else if (item.categoria === "U21")       rosa.u21.push(item);
    else if (g.ruolo === "P")                rosa.portieri.push(item);
    else if (g.ruolo === "D")                rosa.difensori.push(item);
    else if (g.ruolo === "C")                rosa.centrocampisti.push(item);
    else if (g.ruolo === "A")                rosa.attaccanti.push(item);
  }

  res.render("fanta/modifica-rosa", {
    currentUser: user, isAdmin, allTeams,
    fantaTeam, rosa, stagione,
    rosaModInizio, rosaModFine, finestra,
    params: paramsRosa,
    message: req.query.saved === "1" ? "Rosa aggiornata con successo." : null,
  });
}

// ── POST /fanta/modifica-rosa/save ────────────────────────────────────────────
async function saveModificaRosa(req, res) {
  res.setHeader("Content-Type", "application/json");
  const user    = req.user;
  const isAdmin = user.role === "ADMIN";
  const params  = await parametriService.getAll();
  const now     = new Date();
  const winSvc      = require("../services/modifica-rosa-window.service");
  const finestra    = await winSvc.getFinestra();

  // Risolve il team: admin può passare fantaTeamId nel body, presidente usa il suo
  let fantaTeamId;
  if (isAdmin) {
    const rawId = parseInt(req.body.fantaTeamId, 10);
    if (!rawId || isNaN(rawId)) return res.status(400).json({ ok: false, error: "Team non specificato." });
    fantaTeamId = rawId;
  } else {
    if (!user.fantaTeam) return res.status(403).json({ ok: false, error: "Nessun team assegnato." });
    fantaTeamId = user.fantaTeam.id;

    // Verifica finestra (auto dal calendario o override manuale) + lock
    if (!finestra.attiva) {
      return res.status(403).json({ ok: false, error: "Periodo di modifica rose non attivo o non configurato." });
    }
    if (await winSvc.isLocked(fantaTeamId, finestra)) {
      return res.status(403).json({ ok: false, error: "Hai già salvato la rosa per questo periodo." });
    }
  }

  try {
    const { assignments } = req.body;
    if (!Array.isArray(assignments)) return res.status(400).json({ ok: false, error: "Dati non validi." });

    const meseInizio = parseInt((params.stagione_inizio || "01-07").split("-")[1], 10) || 7;
    const annoInizio = now.getMonth() + 1 >= meseInizio ? now.getFullYear() : now.getFullYear() - 1;
    const stagione   = `${annoInizio}-${annoInizio + 1}`;

    const validCategorie = ["InRosa", "FuoriRosa", "U21"];

    const rosaPrec = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId } });
    const precMap  = {};
    rosaPrec.forEach(r => { precMap[r.giocatoreId] = r.categoria; });

    const contrattiValidi = await prisma.contratto.findMany({
      where:  { fantaTeamId, valido: true },
      select: { giocatoreId: true },
    });
    const contrattiIds = new Set(contrattiValidi.map(c => c.giocatoreId));

    const movimentiIds = []; // { giocatoreId, da, a }
    for (const { giocatoreId: gIdRaw, categoria } of assignments) {
      const giocatoreId = parseInt(gIdRaw, 10);
      if (isNaN(giocatoreId) || !validCategorie.includes(categoria)) continue;
      if (!contrattiIds.has(giocatoreId)) continue;

      const catPrec = precMap[giocatoreId] || "InRosa";
      if (catPrec !== categoria) movimentiIds.push({ giocatoreId, da: catPrec, a: categoria });

      await prisma.rosaGiocatore.upsert({
        where:  { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId } },
        update: { categoria },
        create: { fantaTeamId, giocatoreId, categoria, stagione },
      });
    }

    // Lock: il presidente non può più modificare in questa finestra
    if (!isAdmin) {
      await winSvc.setLocked(fantaTeamId, finestra);
      winSvc.invalidateCache();
    }

    // Email agli admin (fire-and-forget)
    _inviaEmailRosaModificata(fantaTeamId, movimentiIds, assignments, params).catch(() => {});

    return res.json({ ok: true, movimenti: movimentiIds.length, bloccato: !isAdmin });
  } catch (err) {
    console.error("[saveModificaRosa]", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}

async function _inviaEmailRosaModificata(fantaTeamId, movimentiIds, allAssignments, params) {
  const [fantaTeam, admins] = await Promise.all([
    prisma.fantaTeam.findUnique({ where: { id: fantaTeamId }, select: { nome: true } }),
    prisma.user.findMany({ where: { role: "ADMIN", isActive: true }, select: { email: true, nickname: true } }),
  ]);
  if (!admins.length) return;

  const teamNome = fantaTeam?.nome || `Team #${fantaTeamId}`;

  // Risolvi nomi giocatori degli spostamenti
  let movimentiConNome = [];
  if (movimentiIds.length > 0) {
    const ids = movimentiIds.map(m => m.giocatoreId);
    const giocatori = await prisma.giocatore.findMany({ where: { id: { in: ids } }, select: { id: true, nome: true, ruolo: true } });
    const gMap = {};
    giocatori.forEach(g => { gMap[g.id] = g; });
    movimentiConNome = movimentiIds.map(m => ({
      nome:  gMap[m.giocatoreId]?.nome  || `ID ${m.giocatoreId}`,
      ruolo: gMap[m.giocatoreId]?.ruolo || "?",
      da:    m.da,
      a:     m.a,
    }));
  }

  // Lista InRosa finale
  const inRosaIds = allAssignments
    .filter(a => a.categoria === "InRosa")
    .map(a => parseInt(a.giocatoreId, 10));
  const giocatoriInRosa = inRosaIds.length
    ? await prisma.giocatore.findMany({ where: { id: { in: inRosaIds } }, select: { nome: true, ruolo: true, squadra: true }, orderBy: [{ ruolo: "asc" }, { nome: "asc" }] })
    : [];

  const categoriaLabel = { InRosa: "In Rosa", FuoriRosa: "Fuori Rosa", U21: "U21" };
  const moveRows = movimentiConNome.map(m =>
    `<tr><td style="padding:4px 10px;">${m.nome}</td><td style="padding:4px 10px;">${m.ruolo}</td><td style="padding:4px 10px;">${categoriaLabel[m.da] || m.da}</td><td style="padding:4px 10px;">→ ${categoriaLabel[m.a] || m.a}</td></tr>`
  ).join("");

  const rosaRows = giocatoriInRosa.map(g =>
    `<tr><td style="padding:4px 10px;">${g.nome}</td><td style="padding:4px 10px;">${g.ruolo}</td><td style="padding:4px 10px;">${g.squadra || "—"}</td></tr>`
  ).join("");

  const html = `
    <h2 style="color:#166534;">🔀 Modifica Rosa — ${teamNome}</h2>
    ${movimentiConNome.length > 0 ? `
    <h3>Spostamenti (${movimentiConNome.length})</h3>
    <table border="1" cellspacing="0" style="border-collapse:collapse;font-size:.9rem;">
      <tr style="background:#f0fdf4;"><th style="padding:4px 10px;">Giocatore</th><th style="padding:4px 10px;">R</th><th style="padding:4px 10px;">Da</th><th style="padding:4px 10px;">A</th></tr>
      ${moveRows}
    </table>` : `<p>Nessuno spostamento rispetto alla situazione precedente.</p>`}
    <h3>In Rosa (${giocatoriInRosa.length})</h3>
    <table border="1" cellspacing="0" style="border-collapse:collapse;font-size:.9rem;">
      <tr style="background:#f0fdf4;"><th style="padding:4px 10px;">Giocatore</th><th style="padding:4px 10px;">R</th><th style="padding:4px 10px;">Squadra</th></tr>
      ${rosaRows}
    </table>
  `;

  const subject = `[Modifica Rosa] ${teamNome} ha salvato la propria rosa`;
  for (const admin of admins) {
    await sendEmailTo(admin.email, subject, html, admin.nickname || "Admin").catch(() => {});
  }
}

// ── POST /fanta/rose/sostituzioni/:id/promuovi ───────────────────────────────
// Promuove in rosa un sostituto (FuoriRosa/U21, stesso reparto) al posto di un
// giocatore svincolato che ha creato un buco di rosa (Tile su "La mia Rosa").
async function promuoviSostitutoSvincolato(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) {
    return res.redirect("/fanta/rose?error=" + encodeURIComponent("Nessun FantaTeam associato."));
  }
  const sostituzioneId = parseInt(req.params.id, 10);
  const sostitutoId    = parseInt(req.body.sostitutoId, 10);

  if (isNaN(sostituzioneId) || isNaN(sostitutoId)) {
    return res.redirect(`/fanta/rose/${myTeam.id}?error=` + encodeURIComponent("Parametri non validi."));
  }

  const sostSvc = require("../services/sostituzione-svincolato.service");
  const out = await sostSvc.promuoviSostituto({
    fantaTeamId:    myTeam.id,
    sostituzioneId,
    sostitutoId,
    userId:         req.user.id,
  });
  if (!out.ok) {
    return res.redirect(`/fanta/rose/${myTeam.id}?error=` + encodeURIComponent(out.error));
  }
  return res.redirect(`/fanta/rose/${myTeam.id}?message=` + encodeURIComponent(out.message));
}

// ── POST /fanta/rose/sostituzioni/:id/ignora ─────────────────────────────────
// L'utente chiude la Tile senza promuovere nessuno (Sostituzione → IGNORED).
async function ignoraSostituzioneSvincolato(req, res) {
  const myTeam = req.user.fantaTeam;
  if (!myTeam) {
    return res.redirect("/fanta/rose?error=" + encodeURIComponent("Nessun FantaTeam associato."));
  }
  const sostituzioneId = parseInt(req.params.id, 10);
  if (isNaN(sostituzioneId)) {
    return res.redirect(`/fanta/rose/${myTeam.id}?error=` + encodeURIComponent("Parametri non validi."));
  }

  const sostSvc = require("../services/sostituzione-svincolato.service");
  const out = await sostSvc.ignoraSostituzione({
    fantaTeamId:    myTeam.id,
    sostituzioneId,
    userId:         req.user.id,
  });
  if (!out.ok) {
    return res.redirect(`/fanta/rose/${myTeam.id}?error=` + encodeURIComponent(out.error));
  }
  return res.redirect(`/fanta/rose/${myTeam.id}?message=` + encodeURIComponent("Sostituzione ignorata."));
}
