// src/services/notifiche.service.js
'use strict';

const prisma           = require('../lib/prisma');
const parametriService = require('./parametri.service');
const { isOfferWindowOpen, getAuctionDayForOffers, isNominationWindowOpen, getNextAstaDay } = require('../utils/nomination');

/**
 * Verifica se la data odierna cade nella finestra [inizioStr, fineStr] (formato GG-MM).
 * Gestisce finestre a cavallo di capodanno (es. 01-11 → 28-02).
 */
function _inFinestra(oggi, inizioStr, fineStr) {
  const [giI, meI] = inizioStr.split('-').map(Number);
  const [giF, meF] = fineStr.split('-').map(Number);
  const n  = (oggi.getMonth() + 1) * 100 + oggi.getDate();
  const nI = meI * 100 + giI;
  const nF = meF * 100 + giF;
  if (nI <= nF) return n >= nI && n <= nF;
  return n >= nI || n <= nF; // a cavallo di capodanno
}

function _stagioneCorrente(params) {
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
  const oggi = new Date();
  const anno = (oggi.getMonth() + 1) >= meseInizio ? oggi.getFullYear() : oggi.getFullYear() - 1;
  return { annoFine: anno + 1 };
}

/**
 * Calcola tutte le notifiche attive per l'utente corrente.
 * @param {object} user – req.user (con fantaTeam incluso)
 * @returns {{ items: Array<{key,label,count,href}>, count: number }}
 */
async function getNotifiche(user) {
  if (!user) return { items: [], count: 0 };

  // Se il presidente ha disattivato il banner, restituisce sempre 0
  if (user.notifBanner === false) return { items: [], count: 0 };

  const teamId = user.fantaTeam?.id ?? null;
  const userId = user.id;
  const oggi   = new Date();

  const [params, cal] = await Promise.all([
    parametriService.getAll(),
    parametriService.getCalendarioNomination(),
  ]);

  const tasks = [];

  if (teamId) {
    // 1. Offerte di mercato PENDING ricevute → richiede azione
    tasks.push(
      prisma.trattativaMercato.count({
        where: { fantaTeamRiceventeId: teamId, stato: 'PENDING' },
      }).then(n => ({ key: 'mercato_pending', label: 'Offerte ricevute', count: n, href: '/mercato/inbox' }))
    );

    // 2. Trattative ACCEPTED in attesa di finalizzazione → richiede azione
    tasks.push(
      prisma.trattativaMercato.count({
        where: {
          stato: 'ACCEPTED',
          OR: [{ fantaTeamMittenteId: teamId }, { fantaTeamRiceventeId: teamId }],
        },
      }).then(n => ({ key: 'mercato_accepted', label: 'Da finalizzare', count: n, href: '/mercato/inbox' }))
    );

    // 2b. Scambi P2P ricevuti in attesa di risposta → richiede azione
    tasks.push(
      prisma.scambio.count({
        where: { controparteId: teamId, stato: 'PENDING' },
      }).then(n => ({ key: 'scambi_pending', label: '🔄 Scambi da rispondere', count: n, href: '/mercato/inbox' }))
    );

    // 3. Contratti in scadenza senza proposta rinnovo → richiede azione (solo da maggio)
    // Mostrato solo se non già visto dall'utente nella sessione di mercato corrente.
    tasks.push((async () => {
      if (oggi.getMonth() + 1 < 5) return null;
      const { annoFine } = _stagioneCorrente(params);
      const contratti = await prisma.contratto.findMany({
        where: { fantaTeamId: teamId, tipo: 'Acquisto', valido: true },
        select: { dataFine: true, propostaRinnovo: { select: { id: true } } },
      });
      const n = contratti.filter(c => {
        if (!c.dataFine || c.propostaRinnovo) return false;
        const yyyy = parseInt(String(c.dataFine).split('-')[1], 10);
        return Number.isFinite(yyyy) && yyyy <= annoFine;
      }).length;

      if (n === 0) return null;

      // Controlla se l'utente ha già visto la notifica rinnovi di recente.
      // Si mostra di nuovo dall'inizio del mercato invernale successivo a quando è stata vista.
      const dismissParam = await prisma.parametro.findUnique({
        where:  { chiave: `notif_rinnovi_vista_${userId}` },
        select: { valore: true },
      }).catch(() => null);

      if (dismissParam?.valore) {
        const dismissedAt = new Date(dismissParam.valore);
        // Data inizio mercato invernale (GG-MM → data di quest'anno o dell'anno prossimo)
        const [giI, meI] = (params.mercato_invernale_inizio || '01-01').split('-').map(Number);
        const thisYear = oggi.getFullYear();
        const iniInv = new Date(thisYear, meI - 1, giI);
        const prevInv = new Date(thisYear - 1, meI - 1, giI);
        // Mercato invernale "corrente di riferimento": il più recente già passato
        const lastInv = iniInv <= oggi ? iniInv : prevInv;
        // Non mostrare se è stato visto dopo l'inizio dell'ultimo mercato invernale
        if (dismissedAt >= lastInv) return null;
      }

      return { key: 'rinnovi', label: 'Contratti in scadenza', count: n, href: '/fanta/rinnovi' };
    })());

    // 4. Finestra di mercato aperta (informativa, una volta per finestra)
    const finestreCheck = [
      { label: 'Mercato estivo aperto',    i: params.mercato_estivo_inizio    || '01-07', f: params.mercato_estivo_fine    || '15-09' },
      { label: 'Mercato invernale aperto', i: params.mercato_invernale_inizio || '01-01', f: params.mercato_invernale_fine || '15-02' },
      { label: 'Mercato privato aperto',   i: params.mercato_privato_inizio   || '01-07', f: params.mercato_privato_fine   || '15-02' },
    ];
    const finestraAttiva = finestreCheck.find(f => _inFinestra(oggi, f.i, f.f));
    if (finestraAttiva) {
      tasks.push((async () => {
        const paramKey   = `notif_mercato_aperto_${userId}`;
        const dismissed  = await prisma.parametro.findUnique({ where: { chiave: paramKey } });
        if (dismissed?.valore) {
          const dismissedAt = new Date(dismissed.valore);
          const [giI, meI]  = finestraAttiva.i.split('-').map(Number);
          // anno d'inizio della finestra corrente (può essere l'anno scorso per finestre a cavallo)
          const annoInizio   = (meI * 100 + giI > (oggi.getMonth() + 1) * 100 + oggi.getDate())
            ? oggi.getFullYear() - 1
            : oggi.getFullYear();
          const inizioFinestra = new Date(annoInizio, meI - 1, giI);
          if (dismissedAt >= inizioFinestra) return { key: 'mercato_aperto', label: '', count: 0, href: '/mercato/inbox' };
        }
        return {
          key:   'mercato_aperto',
          label: finestraAttiva.label,
          count: 1,
          href:  `/notifiche/snooze/mercato_aperto?to=${encodeURIComponent('/mercato/inbox')}`,
          info:  true,
        };
      })());
    }
  }

  // 5. Nominations: notifica solo se la finestra è aperta e l'utente ha ancora slot disponibili
  tasks.push((async () => {
    const { astaGiorno, oraChiusura, maxPerAsta, dateOverride: _calDO } = cal;
    if (!isNominationWindowOpen(oggi, astaGiorno, oraChiusura, _calDO)) {
      return { key: 'nominations', label: 'Nomination', count: 0, href: '/fanta/nominations' };
    }
    const nextAsta = getNextAstaDay(oggi, astaGiorno, _calDO);
    const usate = await prisma.nomination.count({
      where: { userId, auctionDate: nextAsta, status: 'PENDING' },
    });
    const rimasti = maxPerAsta - usate;
    if (rimasti <= 0 || usate > 0) {
      return { key: 'nominations', label: 'Nomination', count: 0, href: '/fanta/nominations' };
    }
    // Promemoria urgente: è il giorno dell'asta (usa la data effettiva, rispetta dateOverride)
    const isAstaDay = nextAsta ? nextAsta.toISOString().slice(0, 10) === oggi.toISOString().slice(0, 10) : false;
    const oreRimaste = oraChiusura - oggi.getHours();
    if (isAstaDay && usate === 0) {
      // Snooze per oggi: se l'utente ha già chiuso questa notifica oggi, non riaprirla
      const snoozeParam = await prisma.parametro.findUnique({
        where:  { chiave: `notif_nominations_${userId}` },
        select: { valore: true },
      }).catch(() => null);
      if (snoozeParam?.valore) {
        const snoozedDate = new Date(snoozeParam.valore).toISOString().slice(0, 10);
        if (snoozedDate === oggi.toISOString().slice(0, 10)) {
          return { key: 'nominations', label: 'Nomination', count: 0, href: '/fanta/nominations' };
        }
      }
      const urgenza = oreRimaste <= 2 ? '🚨' : '⏰';
      const oreLabel = oreRimaste <= 1 ? 'meno di 1 ora' : `${oreRimaste} or${oreRimaste === 1 ? 'a' : 'e'}`;
      return {
        key:   'nominations',
        label: `${urgenza} Oggi è giorno d'asta! Non hai ancora nominato nessun giocatore — chiude tra ${oreLabel}`,
        count: rimasti,
        href:  '/fanta/nominations',
      };
    }
    return { key: 'nominations', label: `Nomina giocatore (${usate}/${maxPerAsta})`, count: rimasti, href: '/fanta/nominations' };
  })());

  // 6. Offerte asta in corso: notifica SOLO se la finestra è aperta e l'utente non ha ancora offerto
  tasks.push((async () => {
    const { astaGiorno, oraChiusura, dateOverride } = cal;
    if (!isOfferWindowOpen(oggi, astaGiorno, oraChiusura, dateOverride)) {
      return { key: 'asta', label: 'Offerte asta', count: 0, href: '/fanta/nominations' };
    }
    const auctionDate = getAuctionDayForOffers(oggi, astaGiorno, oraChiusura, dateOverride);
    // Conta le nomination attive per questa asta
    const nomCount = await prisma.nomination.count({
      where: { auctionDate, status: { not: 'CANCELLED' } },
    });
    if (nomCount === 0) {
      return { key: 'asta', label: 'Offerte asta', count: 0, href: '/fanta/nominations' };
    }
    // Controlla se l'utente ha già inviato almeno un'offerta
    const haOfferto = await prisma.offertaAsta.findFirst({ where: { userId, auctionDate } });
    if (haOfferto) {
      return { key: 'asta', label: 'Offerte asta', count: 0, href: '/fanta/nominations' };
    }
    return { key: 'asta', label: 'Invia offerte asta', count: 1, href: '/fanta/nominations' };
  })());

  // 7. Rivela offerte: notifica se la finestra è CHIUSA e l'utente ha offerte non ancora rivelate
  tasks.push((async () => {
    const { astaGiorno, oraChiusura, dateOverride } = cal;
    // Mostra solo quando la finestra offerte è chiusa
    if (isOfferWindowOpen(oggi, astaGiorno, oraChiusura, dateOverride)) {
      return { key: 'rivela_asta', label: 'Rivela offerte', count: 0, href: '/fanta/nominations' };
    }
    // Cerca offerte non rivelate dell'utente nell'asta più recente
    const offertaNonRivelata = await prisma.offertaAsta.findFirst({
      where:   { userId, revealed: false },
      orderBy: { auctionDate: 'desc' },
    });
    if (!offertaNonRivelata) {
      return { key: 'rivela_asta', label: 'Rivela offerte', count: 0, href: '/fanta/nominations' };
    }
    return {
      key:   'rivela_asta',
      label: '🔓 Inserisci la password per rivelare le tue offerte',
      count: 1,
      href:  '/fanta/nominations',
      info:  true,
    };
  })());

  // 8. Proposte contratto asta PENDING: il presidente deve scegliere durata e posizione
  tasks.push((async () => {
    const pendingProposte = await prisma.propostaContrattoAsta.count({
      where: { userId, status: 'PENDING' },
    }).catch(() => 0);
    if (pendingProposte === 0) {
      return { key: 'proposte_asta', label: 'Proposte asta', count: 0, href: '/fanta/proposte-asta' };
    }
    return {
      key:   'proposte_asta',
      label: `🏆 Scegli durata e posizione per ${pendingProposte} acquist${pendingProposte === 1 ? 'o' : 'i'} dall'asta`,
      count: pendingProposte,
      href:  '/fanta/proposte-asta',
    };
  })());

  // 9. Proposte asta in scadenza entro 24h
  tasks.push((async () => {
    const tra24h = new Date(oggi.getTime() + 24 * 60 * 60 * 1000);
    const scadono = await prisma.propostaContrattoAsta.count({
      where: { userId, status: 'PENDING', scadenzaAt: { lte: tra24h } },
    }).catch(() => 0);
    if (scadono === 0) return { key: 'proposte_asta_scadenza', label: '', count: 0, href: '/fanta/proposte-asta' };
    return {
      key:   'proposte_asta_scadenza',
      label: `⏰ ${scadono} propost${scadono === 1 ? 'a' : 'e'} asta scad${scadono === 1 ? 'e' : 'ono'} entro 24h`,
      count: scadono,
      href:  '/fanta/proposte-asta',
    };
  })());

  // 10. Proposte riscatto (prelazione) PENDING e non scadute
  tasks.push((async () => {
    const pendingRiscatti = await prisma.propostaRiscatto.count({
      where: { userId, status: 'PENDING', scadenzaAt: { gt: oggi } },
    }).catch(() => 0);
    if (pendingRiscatti === 0) return { key: 'proposte_riscatto', label: '', count: 0, href: '/fanta/proposte-riscatto' };
    return {
      key:   'proposte_riscatto',
      label: `🔄 Scegli durata e posizione per ${pendingRiscatti} riscatt${pendingRiscatti === 1 ? 'o' : 'i'}`,
      count: pendingRiscatti,
      href:  '/fanta/proposte-riscatto',
    };
  })());

  // 11. Proposte riscatto in scadenza entro 24h (non ancora scadute)
  tasks.push((async () => {
    const tra24h = new Date(oggi.getTime() + 24 * 60 * 60 * 1000);
    const scadono = await prisma.propostaRiscatto.count({
      where: { userId, status: 'PENDING', scadenzaAt: { gt: oggi, lte: tra24h } },
    }).catch(() => 0);
    if (scadono === 0) return { key: 'proposte_riscatto_scadenza', label: '', count: 0, href: '/fanta/proposte-riscatto' };
    return {
      key:   'proposte_riscatto_scadenza',
      label: `⏰ ${scadono} riscatt${scadono === 1 ? 'o' : 'i'} scad${scadono === 1 ? 'e' : 'ono'} entro 24h`,
      count: scadono,
      href:  '/fanta/proposte-riscatto',
    };
  })());

  if (teamId) {
    const { astaGiorno, oraChiusura, dateOverride } = cal;

    // Esubero rosa: priorità massima, mostra sempre se il team è sopra limite
    tasks.push((async () => {
      const maxInRosa = parseInt(params.rosa_max_giocatori || '25', 10);
      const maxFuori  = parseInt(params.rosa_max_fuorirosa || '5',  10);
      const maxU21    = parseInt(params.rosa_max_under21   || '2',  10);
      const maxTotale = maxInRosa + maxFuori + maxU21;
      const totale    = await prisma.contratto.count({ where: { fantaTeamId: teamId, tipo: 'Acquisto', valido: true } });
      const esubero   = totale - maxTotale;
      if (esubero <= 0) return { key: 'esubero', label: '', count: 0, href: '/fanta/esuberi' };
      // Controlla se ci sono già richieste pendenti per tutti gli esuberi
      const richPending = await prisma.richiestaTaglio.count({
        where: { fantaTeamId: teamId, stato: { in: ['PENDING', 'CONDIZIONALE'] } },
      });
      const daRisolvere = esubero - richPending;
      const label = daRisolvere > 0
        ? `❗ Rosa in esubero: ${esubero} giocator${esubero === 1 ? 'e' : 'i'} in eccesso — invia richiesta di taglio`
        : `⏳ Esubero in attesa di approvazione admin (${richPending} richiesta/e pendente/i)`;
      return { key: 'esubero', label, count: esubero, href: '/fanta/esuberi' };
    })());

    // 10. Nomination degli altri per l'asta corrente (finestra nomination aperta o chiusa-offerte)
    tasks.push((async () => {
      const nextAsta = getNextAstaDay(oggi, astaGiorno, cal.dateOverride);
      const totaleNom = await prisma.nomination.count({
        where: { auctionDate: nextAsta, status: { not: 'CANCELLED' }, NOT: { userId } },
      });
      if (totaleNom === 0) return { key: 'nominations_altri', label: '', count: 0, href: '/fanta/nominations' };

      // Snooze: non mostrare se il conteggio non è aumentato rispetto all'ultima chiusura
      const snoozeParam = await prisma.parametro.findUnique({
        where:  { chiave: `notif_nominations_altri_${userId}` },
        select: { valore: true },
      }).catch(() => null);
      if (snoozeParam?.valore) {
        const snoozedN = parseInt(snoozeParam.valore, 10);
        if (!isNaN(snoozedN) && totaleNom <= snoozedN) {
          return { key: 'nominations_altri', label: '', count: 0, href: '/fanta/nominations' };
        }
      }

      return {
        key:   'nominations_altri',
        label: `\ud83d\udc65 ${totaleNom} giocator${totaleNom === 1 ? 'e nominato' : 'i nominati'} da altri presidenti`,
        count: totaleNom,
        href:  `/notifiche/snooze/nominations_altri?to=${encodeURIComponent('/fanta/nominations')}&n=${totaleNom}`,
        info:  true,
      };
    })());

    // 11. Durante finestra offerte: quanti ALTRI presidenti hanno già inviato le offerte
    tasks.push((async () => {
      if (!isOfferWindowOpen(oggi, astaGiorno, oraChiusura, dateOverride)) {
        return { key: 'offerte_asta_altri', label: '', count: 0, href: '/fanta/nominations' };
      }
      const auctionDate = getAuctionDayForOffers(oggi, astaGiorno, oraChiusura, dateOverride);
      // Conta team distinti che hanno offerto (escluso il team corrente)
      const offerenti = await prisma.offertaAsta.findMany({
        where:   { auctionDate, NOT: { userId } },
        select:  { fantaTeamId: true },
        distinct: ['fantaTeamId'],
      });
      if (offerenti.length === 0) return { key: 'offerte_asta_altri', label: '', count: 0, href: '/fanta/nominations' };

      // Snooze: nasconde la notifica se l'utente ha cliccato X durante la finestra corrente,
      // a meno che il numero di presidenti che hanno inviato non sia aumentato.
      const snoozeParam = await prisma.parametro.findUnique({
        where:  { chiave: `notif_offerte_asta_altri_${userId}` },
        select: { valore: true },
      }).catch(() => null);
      if (snoozeParam?.valore) {
        const snoozedN = parseInt(snoozeParam.valore, 10);
        if (!isNaN(snoozedN) && offerenti.length <= snoozedN) {
          return { key: 'offerte_asta_altri', label: '', count: 0, href: '/fanta/nominations' };
        }
        // Anche se il valore è una data ISO (dismiss da X), hide per l'intera finestra offerte
        if (isNaN(snoozedN)) {
          const snoozedAt = new Date(snoozeParam.valore);
          if (!isNaN(snoozedAt.getTime()) && (oggi - snoozedAt) < 36 * 60 * 60 * 1000) {
            return { key: 'offerte_asta_altri', label: '', count: 0, href: '/fanta/nominations' };
          }
        }
      }

      return {
        key:   'offerte_asta_altri',
        label: `📬 ${offerenti.length} president${offerenti.length === 1 ? 'e ha' : 'i hanno'} già inviato le offerte`,
        count: offerenti.length,
        href:  `/notifiche/snooze/offerte_asta_altri?to=${encodeURIComponent('/fanta/nominations')}&n=${offerenti.length}`,
        info:  true,
      };
    })());

    // 12. Trattative mercato scadute senza risposta (PENDING da > 7 giorni)
    tasks.push((async () => {
      const sogliaScadenza = new Date(oggi.getTime() - 7 * 24 * 60 * 60 * 1000);
      const scadute = await prisma.trattativaMercato.count({
        where: { fantaTeamRiceventeId: teamId, stato: 'PENDING', createdAt: { lt: sogliaScadenza } },
      });
      if (scadute === 0) return { key: 'mercato_scadute', label: '', count: 0, href: '/mercato/inbox' };
      return {
        key:   'mercato_scadute',
        label: `⚠️ ${scadute} offert${scadute === 1 ? 'a' : 'e'} di mercato senz${scadute === 1 ? 'a' : 'a'} risposta da 7+ giorni`,
        count: scadute,
        href:  '/mercato/inbox',
      };
    })());

    // 13. Giocatori in rosa diventati inattivi (active=false)
    tasks.push((async () => {
      const inattivi = await prisma.contratto.count({
        where: { fantaTeamId: teamId, valido: true, giocatore: { active: false } },
      });
      if (inattivi === 0) return { key: 'giocatori_inattivi', label: '', count: 0, href: '/admin/svincoli-inattivi' };
      return {
        key:   'giocatori_inattivi',
        label: `❗ ${inattivi} giocator${inattivi === 1 ? 'e' : 'i'} in rosa non più attiv${inattivi === 1 ? 'o' : 'i'} in Serie A`,
        count: inattivi,
        href:  '/admin/svincoli-inattivi',
      };
    })());

    // 14. Crediti sotto soglia
    tasks.push((async () => {
      const sf = await prisma.situazioneFinanziaria.findFirst({ where: { fantaTeamId: teamId } });
      if (!sf) return { key: 'crediti_bassi', label: '', count: 0, href: '/fanta/finanze' };
      const crediti = Number(sf.crediti);
      if (crediti > 5) return { key: 'crediti_bassi', label: '', count: 0, href: '/fanta/finanze' };
      const emoji = crediti <= 2 ? '🚨' : '⚠️';
      return {
        key:   'crediti_bassi',
        label: `${emoji} Crediti quasi esauriti: ${crediti.toFixed(2)} M disponibili`,
        count: 1,
        href:  '/fanta/finanze',
      };
    })());

    // 15. Rosa sotto il minimo di giocatori (con snooze 7 giorni al click)
    tasks.push((async () => {
      const minGiocatori = parseInt(params.rosa_min_giocatori || '25', 10);
      const totale = await prisma.contratto.count({ where: { fantaTeamId: teamId, valido: true } });
      if (totale >= minGiocatori) return { key: 'rosa_sotto_min', label: '', count: 0, href: '/fanta/rose/' + teamId };

      // Controlla se l'utente ha già visto/snoozato questa notifica negli ultimi 7 giorni
      const snoozeParam = await prisma.parametro.findUnique({
        where:  { chiave: `notif_rosa_sotto_min_${userId}` },
        select: { valore: true },
      }).catch(() => null);
      if (snoozeParam?.valore) {
        const snoozedAt = new Date(snoozeParam.valore);
        if (Date.now() - snoozedAt.getTime() < 7 * 24 * 60 * 60 * 1000) {
          return { key: 'rosa_sotto_min', label: '', count: 0, href: '/fanta/rose/' + teamId };
        }
      }

      const mancanti = minGiocatori - totale;
      return {
        key:   'rosa_sotto_min',
        label: `⚠️ Rosa incompleta: mancano ${mancanti} giocator${mancanti === 1 ? 'e' : 'i'} al minimo (${totale}/${minGiocatori})`,
        count: mancanti,
        // Passa per il route di snooze che aggiorna il timestamp e poi redirige
        href:  `/notifiche/snooze/rosa_sotto_min?to=${encodeURIComponent('/fanta/rose/' + teamId)}`,
      };
    })());

    // 16. Finestra mercato in chiusura (entro 7 giorni)
    tasks.push((() => {
      const finestreCheck = [
        { label: 'Mercato estivo',    i: params.mercato_estivo_inizio    || '01-07', f: params.mercato_estivo_fine    || '15-09', href: '/mercato/inbox' },
        { label: 'Mercato invernale', i: params.mercato_invernale_inizio || '01-01', f: params.mercato_invernale_fine || '15-02', href: '/mercato/inbox' },
      ];
      for (const fm of finestreCheck) {
        if (!_inFinestra(oggi, fm.i, fm.f)) continue; // non siamo nella finestra
        const [giF, meF] = fm.f.split('-').map(Number);
        const annoF = (oggi.getMonth() + 1) > meF ? oggi.getFullYear() + 1 : oggi.getFullYear();
        const fineDate = new Date(annoF, meF - 1, giF);
        const msLeft = fineDate - oggi;
        const daysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));
        if (daysLeft > 7) continue;
        return Promise.resolve({
          key:   'mercato_chiusura',
          label: `📅 ${fm.label} in scadenza tra ${daysLeft} giorn${daysLeft === 1 ? 'o' : 'i'}`,
          count: 1,
          href:  fm.href,
          info:  true,
        });
      }
      return Promise.resolve({ key: 'mercato_chiusura', label: '', count: 0, href: '/mercato/inbox' });
    })());

    // 17. Contratti in scadenza questa stagione senza proposta rinnovo (deadline anticipo)
    tasks.push((async () => {
      const { annoFine } = _stagioneCorrente(params);
      const meseAnticipo = parseInt(params.mese_anticipo_scadenze || '5', 10);
      // Contratti in scadenza quest'anno senza proposta rinnovo
      const contratti = await prisma.contratto.findMany({
        where: { fantaTeamId: teamId, tipo: 'Acquisto', valido: true },
        select: { id: true, dataFine: true, propostaRinnovo: { select: { id: true } } },
      });
      const oggi_mese = oggi.getMonth() + 1;
      const inScadenzaSenzaProposta = contratti.filter(c => {
        if (!c.dataFine || c.propostaRinnovo) return false;
        const yyyy = parseInt(String(c.dataFine).split('-')[1], 10);
        // mostra solo quando siamo nell'anno di scadenza del contratto e dopo il mese anticipo
        return Number.isFinite(yyyy) && yyyy <= annoFine && oggi.getFullYear() === yyyy && oggi_mese >= meseAnticipo;
      }).length;
      if (inScadenzaSenzaProposta === 0) return { key: 'rinnovi_scadenza_alert', label: '', count: 0, href: '/fanta/rinnovi' };
      return {
        key:   'rinnovi_scadenza_alert',
        label: `⏰ ${inScadenzaSenzaProposta} contratt${inScadenzaSenzaProposta === 1 ? 'o' : 'i'} in scadenza senza proposta rinnovo`,
        count: inScadenzaSenzaProposta,
        href:  '/fanta/rinnovi',
      };
    })());

    // 18. Trasferimenti differiti pronti ad attivarsi questo mese
    tasks.push((async () => {
      const inizioMese = new Date(oggi.getFullYear(), oggi.getMonth(), 1);
      const fineMese   = new Date(oggi.getFullYear(), oggi.getMonth() + 1, 0, 23, 59, 59, 999);
      const differiti = await prisma.trattativaMercato.count({
        where: {
          stato:          'COMPLETED_DEFERRED',
          dataDecorrenza: { gte: inizioMese, lte: fineMese },
          OR: [{ fantaTeamMittenteId: teamId }, { fantaTeamRiceventeId: teamId }],
        },
      });
      if (differiti === 0) return { key: 'differiti_pronti', label: '', count: 0, href: '/mercato/inbox' };
      return {
        key:   'differiti_pronti',
        label: `🔄 ${differiti} trasferiment${differiti === 1 ? 'o differito' : 'i differiti'} in attivazione questo mese`,
        count: differiti,
        href:  '/mercato/inbox',
        info:  true,
      };
    })());
  }

  const all    = await Promise.all(tasks);
  const items  = all.filter(r => r && r.count > 0);

  // Auto-archivia notifiche persistenti più vecchie di 3 mesi
  const treeMesiFA = new Date(oggi.getTime() - 90 * 24 * 60 * 60 * 1000);
  prisma.notificaBanner.updateMany({
    where: { userId, letta: false, createdAt: { lt: treeMesiFA } },
    data:  { letta: true },
  }).catch(() => {});

  // Notifiche banner persistenti non lette (svincoli, etc.)
  const notifPersistenti = await prisma.notificaBanner.findMany({
    where:   { userId, letta: false },
    orderBy: { createdAt: 'desc' },
    take:    10,
  });
  for (const n of notifPersistenti) {
    items.unshift({
      key:       `notifica_${n.id}`,
      label:     n.messaggio,
      count:     1,
      href:      `/notifiche/${n.id}/leggi`,
      bannerId:  n.id,
      dismissibile: true,
    });
  }

  // Offerte ricevute in mercato P2P: devono comparire sempre per prime
  const pendingIdx = items.findIndex(i => i.key === 'mercato_pending');
  if (pendingIdx > 0) {
    const [pendingItem] = items.splice(pendingIdx, 1);
    items.unshift(pendingItem);
  }

  // Ogni voce è una notifica distinta: il badge conta gli item, non la somma dei conteggi interni
  const count  = items.length;

  return { items, count };
}

/**
 * Crea una notifica banner persistente per un utente.
 * Rispetta la preferenza notifBanner dell'utente.
 */
async function createNotificaBanner(userId, messaggio, href = '/fanta/movimenti', tipo = null) {
  if (tipo) {
    const { getCanale, isTipoCatalogato } = require('./notifica-preferenze.service');
    // I tipi fuori catalogo (es. avvisi operativi agli admin) non hanno una
    // preferenza per-tipo: si usa il flag globale notifBanner.
    if (isTipoCatalogato(tipo)) {
      const canale = await getCanale(userId, tipo);
      if (canale === 'email' || canale === 'niente') return { ok: false, skipped: true };
    } else {
      const user = await prisma.user.findUnique({
        where:  { id: userId },
        select: { notifBanner: true },
      });
      if (!user || user.notifBanner === false) return { ok: false, skipped: true };
    }
  } else {
    const user = await prisma.user.findUnique({
      where:  { id: userId },
      select: { notifBanner: true },
    });
    if (!user || user.notifBanner === false) return { ok: false, skipped: true };
  }
  await prisma.notificaBanner.create({ data: { userId, messaggio, href } });
  return { ok: true };
}

module.exports = { getNotifiche, createNotificaBanner };
