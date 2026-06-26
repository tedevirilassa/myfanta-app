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

    // 3. Contratti in scadenza senza proposta rinnovo → richiede azione
    tasks.push((async () => {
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
      return { key: 'rinnovi', label: 'Contratti in scadenza', count: n, href: '/fanta/rinnovi' };
    })());

    // 4. Finestra di mercato aperta (informativa)
    const finestreCheck = [
      { label: 'Mercato estivo aperto',    i: params.mercato_estivo_inizio    || '01-07', f: params.mercato_estivo_fine    || '15-09' },
      { label: 'Mercato invernale aperto', i: params.mercato_invernale_inizio || '01-01', f: params.mercato_invernale_fine || '15-02' },
      { label: 'Mercato privato aperto',   i: params.mercato_privato_inizio   || '01-07', f: params.mercato_privato_fine   || '15-02' },
    ];
    const finestraAttiva = finestreCheck.find(f => _inFinestra(oggi, f.i, f.f));
    if (finestraAttiva) {
      tasks.push(Promise.resolve({
        key: 'mercato_aperto',
        label: finestraAttiva.label,
        count: 1,
        href: '/mercato/inbox',
        info: true,
      }));
    }
  }

  // 5. Nominations: notifica solo se la finestra è aperta e l'utente ha ancora slot disponibili
  tasks.push((async () => {
    const { astaGiorno, oraChiusura, maxPerAsta } = cal;
    if (!isNominationWindowOpen(oggi, astaGiorno, oraChiusura)) {
      return { key: 'nominations', label: 'Nomination', count: 0, href: '/fanta/nominations' };
    }
    const nextAsta = getNextAstaDay(oggi, astaGiorno);
    const usate = await prisma.nomination.count({
      where: { userId, auctionDate: nextAsta, status: 'PENDING' },
    });
    const rimasti = maxPerAsta - usate;
    if (rimasti <= 0) {
      return { key: 'nominations', label: 'Nomination', count: 0, href: '/fanta/nominations' };
    }
    return { key: 'nominations', label: `Nomina giocatore (${usate}/${maxPerAsta})`, count: rimasti, href: '/fanta/nominations' };
  })());

  // 6. Offerte asta in corso: notifica SOLO se la finestra è aperta e l'utente non ha ancora offerto
  tasks.push((async () => {
    const { astaGiorno, oraChiusura } = cal;
    if (!isOfferWindowOpen(oggi, astaGiorno, oraChiusura)) {
      return { key: 'asta', label: 'Offerte asta', count: 0, href: '/fanta/nominations' };
    }
    const auctionDate = getAuctionDayForOffers(oggi, astaGiorno, oraChiusura);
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
    const { astaGiorno, oraChiusura } = cal;
    // Mostra solo quando la finestra offerte è chiusa
    if (isOfferWindowOpen(oggi, astaGiorno, oraChiusura)) {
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

  const all    = await Promise.all(tasks);
  const items  = all.filter(r => r.count > 0);
  // Le voci "info:true" contribuiscono con 1 al badge, le altre con il loro conteggio esatto
  const count  = items.reduce((s, r) => s + (r.info ? 1 : r.count), 0);

  return { items, count };
}

module.exports = { getNotifiche };
