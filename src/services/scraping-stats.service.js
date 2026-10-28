'use strict';

// src/services/scraping-stats.service.js
// Impatto dello scraping Transfermarkt sulle quotazioni dei fanta team.
//
// Come funziona la ricostruzione "prima → dopo":
//  - Lo storico `quotazioni` contiene una riga per ogni giocatore il cui valore
//    viene (ri)scritto dallo scraping. Il job automatico gira con
//    `skipUnchanged: true` → scrive SOLO per i giocatori che cambiano realmente,
//    quindi le righe di un run = le variazioni di quel run.
//  - Le righe di un singolo run sono scritte in pochi minuti: raggruppando per
//    "gap" (> 2 ore) si ricostruiscono i singoli run senza bisogno di una tabella
//    dedicata.
//  - Valore "dopo"  = `quotazione.valore` della riga del run (coincide con
//    `giocatori.valore`, aggiornato nello stesso momento).
//  - Valore "prima" = ultima `quotazione` PRECEDENTE al run per lo stesso
//    giocatore. Se non esiste (giocatore mai quotato) il delta è sconosciuto.
//  - Valore di una rosa = somma di `giocatori.valore` dei giocatori con contratto
//    valido (Acquisto + Prestito), deduplicati per giocatore.

const prisma           = require('../lib/prisma');
const parametriService = require('./parametri.service');
const cadence          = require('./sync-tm-cadence.service');

const GAP_MIN_DEFAULT = 120;  // minuti: sotto questa distanza due righe = stesso run
const GIORNI_DEFAULT  = 120;  // finestra di storico analizzata (giorni)

// Un run con almeno N variazioni è un "aggiornamento Transfermarkt" vero (le
// notti normali ne hanno 1-30): serve a scegliere automaticamente il run da
// mostrare senza far selezionare a mano.
const SOGLIA_VARIAZIONI_TM = 50;

const MS_GIORNO = 24 * 60 * 60 * 1000;

const r2  = (n) => Math.round(n * 100) / 100;
const num = (v) => (v === null || v === undefined ? null : Number(v));

// ── Formattazione date (Europe/Rome) ────────────────────────────────────────
const _fmtGiorno = new Intl.DateTimeFormat('it-IT', {
  timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric',
});
const _fmtOra = new Intl.DateTimeFormat('it-IT', {
  timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit',
});
const _fmtDataOra = new Intl.DateTimeFormat('it-IT', {
  timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit',
});

// ── Clusterizzazione righe di quotazione in "run" ───────────────────────────
function _clusterizza(righe, gapMin) {
  const runs = [];
  let cur = null;
  for (const r of righe) {
    const t = new Date(r.createdAt);
    if (!cur || (t - cur.fine) / 60000 > gapMin) {
      cur = { inizio: t, fine: t, righe: [] };
      runs.push(cur);
    }
    cur.righe.push(r);
    cur.fine = t;
  }
  return runs;
}

function _runInfo(c) {
  return {
    id:           c.inizio.toISOString(),
    inizio:       c.inizio,
    fine:         c.fine,
    label:        `${_fmtGiorno.format(c.inizio)} · ${_fmtOra.format(c.inizio)}`,
    dataOra:      _fmtDataOra.format(c.inizio),
    ora:          _fmtOra.format(c.inizio),
    fineLabel:    _fmtOra.format(c.fine),
    durataMin:    Math.max(1, Math.round((c.fine - c.inizio) / 60000)),
    nVariazioni:  c.righe.length,
  };
}

/** Elenco dei run di scraping ricostruiti dallo storico quotazioni (dal più recente). */async function listRuns({ giorni = GIORNI_DEFAULT, gapMin = GAP_MIN_DEFAULT } = {}) {
  const righe = await _loadQuotazioni(giorni);
  return _clusterizza(righe, gapMin).map(_runInfo).reverse();
}

function _loadQuotazioni(giorni) {
  return prisma.quotazione.findMany({
    where:  { createdAt: { gte: new Date(Date.now() - giorni * MS_GIORNO) } },
    orderBy: { createdAt: 'asc' },
    select: { giocatoreId: true, valore: true, createdAt: true },
  });
}

// ── Scelta automatica del run da mostrare ───────────────────────────────────
/**
 * Sceglie l'aggiornamento TM da mostrare senza intervento dell'utente:
 *  1. l'ultimo run FUORI finestra di mercato con molte variazioni (in finestra le
 *     modifiche sono fisiologiche: mercato aperto);
 *  2. altrimenti l'ultimo run con molte variazioni;
 *  3. altrimenti l'ultimo run disponibile.
 */
function _scegliRun(clusters, params, soglia = SOGLIA_VARIAZIONI_TM) {
  const molte         = (c) => c.righe.length >= soglia;
  const fuoriFinestra = (c) => !cadence.finestreMercato(params, c.inizio).aperta;
  const criteri = [
    { ok: (c) => fuoriFinestra(c) && molte(c), motivo: `aggiornamento TM fuori finestra di mercato (≥ ${soglia} variazioni)` },
    { ok: molte,                               motivo: `run con molte variazioni (≥ ${soglia})` },
    { ok: () => true,                          motivo: 'ultimo run disponibile' },
  ];
  for (const crit of criteri) {
    for (let i = clusters.length - 1; i >= 0; i--) {
      if (crit.ok(clusters[i])) return { cluster: clusters[i], motivo: crit.motivo };
    }
  }
  return { cluster: clusters[clusters.length - 1], motivo: 'ultimo run disponibile' };
}

// ── Stima del valore delle rose (contratti validi, Acquisto + Prestito) ─────
async function _valoreRoseAttuali() {
  const contratti = await prisma.contratto.findMany({
    where:  { valido: true },
    select: { fantaTeamId: true, giocatoreId: true, giocatore: { select: { valore: true } } },
  });
  const seen = new Set();
  const mappa = new Map(); // fantaTeamId → valore rosa attuale
  for (const c of contratti) {
    const key = `${c.fantaTeamId}|${c.giocatoreId}`;
    if (seen.has(key)) continue;   // stesso giocatore con 2 contratti validi → conta una volta
    seen.add(key);
    mappa.set(c.fantaTeamId, (mappa.get(c.fantaTeamId) || 0) + (num(c.giocatore.valore) || 0));
  }
  return mappa;
}

function _emptyRisultato(runs, finestre, giorni = GIORNI_DEFAULT) {
  return {
    runs,
    run: null,
    selezione: { auto: true, motivo: 'nessun run disponibile', soglia: SOGLIA_VARIAZIONI_TM },
    giorniAnalizzati: giorni,
    finestreRun: finestre,
    kpi: {
      variazioni: 0, migliorati: 0, peggiorati: 0, altreVariazioni: 0,
      senzaPrecedente: 0, tesseratiCoinvolti: 0, esclusiSenzaRosa: 0,
      esclusiMigliorati: 0, esclusiPeggiorati: 0, deltaEsclusi: 0,
      totaleAttivi: 0, deltaRose: 0, deltaTotale: 0,
      sommaMigliorati: 0, sommaPeggiorati: 0,
      plusRealeTot: 0, minusRealeTot: 0, plusRealeN: 0, minusRealeN: 0, senzaPrezzoN: 0,
      valoreRosePrima: 0, valoreRoseDopo: 0,
    },
    teams: [], migliorati: [], peggiorati: [], altre: [],
    finestre,
  };
}

/**
 * Ricostruisce l'impatto di un run di scraping: valore delle rose di ogni team
 * prima/dopo, giocatori migliorati e peggiorati.
 *
 * @param {object}  opts
 * @param {string}  [opts.runId]     id del run (ISO di inizio). Default: ultimo run.
 * @param {number}  [opts.giorni]    finestra di storico analizzata.
 * @param {number}  [opts.gapMin]    gap (minuti) che separa due run.
 * @param {number}  [opts.myTeamId]  team del presidente (per evidenziarlo).
 */
async function getImpattoScraping({
  runId = null, giorni = GIORNI_DEFAULT, gapMin = GAP_MIN_DEFAULT, myTeamId = null,
} = {}) {
  const [righe, params] = await Promise.all([_loadQuotazioni(giorni), parametriService.getAll()]);
  const clusters = _clusterizza(righe, gapMin);
  const runs     = clusters.map(_runInfo).reverse();            // DESC
  const finestreOggi = cadence.finestreMercato(params);

  if (clusters.length === 0) return _emptyRisultato(runs, finestreOggi, giorni);

  // Run da mostrare: automatico (aggiornamento TM fuori finestra) salvo `runId` esplicito.
  const forzato = runId ? clusters.find(c => c.inizio.toISOString() === runId) : null;
  const scelta  = forzato ? { cluster: forzato, motivo: 'run scelto manualmente' } : _scegliRun(clusters, params);
  const cluster = scelta.cluster;
  const run     = _runInfo(cluster);
  const selezione = { auto: !forzato, motivo: scelta.motivo, soglia: SOGLIA_VARIAZIONI_TM };
  const finestreRun = cadence.finestreMercato(params, run.inizio);

  // Una riga per giocatore (l'ultima del run vince)
  const perGiocatore = new Map();
  for (const r of cluster.righe) perGiocatore.set(r.giocatoreId, r);
  const ids = [...perGiocatore.keys()];

  const [prevRows, giocatori, valoriRose, teams, totaleAttivi] = await Promise.all([
    // Ultima quotazione precedente al run, per ciascun giocatore coinvolto
    prisma.$queryRaw`
      SELECT DISTINCT ON (q."giocatoreId")
             q."giocatoreId" AS "giocatoreId", q.valore
      FROM quotazioni q
      WHERE q."giocatoreId" = ANY(${ids}::int[])
        AND q."createdAt" < ${run.inizio}::timestamptz
      ORDER BY q."giocatoreId", q."createdAt" DESC
    `,
    prisma.giocatore.findMany({
      where:  { id: { in: ids } },
      select: {
        id: true, nome: true, ruolo: true, ruoloEsteso: true, squadra: true, eta: true, active: true,
        contratti: {
          where:  { valido: true },
          select: {
            tipo: true, prezzoAcquisto: true,
            fantaTeam: { select: { id: true, nome: true, user: { select: { nickname: true } } } },
          },
        },
      },
    }),
    _valoreRoseAttuali(),
    prisma.fantaTeam.findMany({
      select: { id: true, nome: true, user: { select: { nickname: true } } },
      orderBy: { nome: 'asc' },
    }),
    prisma.giocatore.count({ where: { active: true } }),
  ]);

  const prevMap = new Map(prevRows.map(p => [p.giocatoreId, num(p.valore)]));
  const gMap    = new Map(giocatori.map(g => [g.id, g]));

  // ── Variazioni per giocatore ─────────────────────────────────────────────
  // Nota: i giocatori SENZA contratto valido non sono nella rosa di nessun
  // presidente → restano fuori dalle liste e da tutti i conteggi (il loro Δ
  // non muove il valore di nessuna rosa); il run continua a riportarli come
  // "non considerati" in `kpi.esclusiSenzaRosa`.
  const migliorati = [], peggiorati = [], altre = [];
  let senzaPrecedente = 0, tesseratiCoinvolti = 0;
  let esclusiSenzaRosa = 0, esclusiMigliorati = 0, esclusiPeggiorati = 0, deltaEsclusi = 0;

  for (const [id, riga] of perGiocatore) {
    const g = gMap.get(id);
    if (!g) continue; // giocatore rimosso dal DB

    const dopo  = num(riga.valore);
    const prima = prevMap.has(id) ? prevMap.get(id) : null;
    if (prima === null) senzaPrecedente++;

    const teamsGiocatore = [];
    const seenTeam = new Set();
    let prezzoAcquisto = null;   // prezzo pagato dal presidente (contratto Acquisto valido)
    for (const c of g.contratti) {
      if (c.tipo === 'Acquisto' && c.prezzoAcquisto != null && prezzoAcquisto === null) {
        prezzoAcquisto = num(c.prezzoAcquisto);
      }
      if (!c.fantaTeam || seenTeam.has(c.fantaTeam.id)) continue;
      seenTeam.add(c.fantaTeam.id);
      teamsGiocatore.push({
        id:     c.fantaTeam.id,
        nome:   c.fantaTeam.nome,
        presidente: c.fantaTeam.user?.nickname || c.fantaTeam.nome,
        label: `${c.fantaTeam.user?.nickname || c.fantaTeam.nome} (${c.fantaTeam.nome})`,
        tipo:   c.tipo,
      });
    }

    const delta = (prima !== null && dopo !== null) ? r2(dopo - prima) : null;
    const deltaPct = (delta !== null && prima > 0) ? r2((delta / prima) * 100) : null;

    // Plus/minusvalenza REALE: confronto col prezzo pagato all'acquisto del
    // giocatore (non con la quotazione TM del momento dell'acquisto).
    const plusReale    = (prezzoAcquisto !== null && dopo !== null) ? r2(dopo - prezzoAcquisto) : null;
    const plusRealePct = (plusReale !== null && prezzoAcquisto > 0) ? r2((plusReale / prezzoAcquisto) * 100) : null;

    const voce = {
      giocatoreId: id,
      nome:        g.nome,
      ruolo:       g.ruolo || 'C',
      ruoloEsteso: g.ruoloEsteso || null,
      squadraTM:   g.squadra || '—',
      eta:         g.eta,
      active:      g.active,
      valoreAttuale: num(g.valore),
      prima,
      dopo,
      delta,
      deltaPct,
      prezzoAcquisto,
      plusReale,
      plusRealePct,
      teams:       teamsGiocatore,
      teamsLabel:  teamsGiocatore.length ? teamsGiocatore.map(t => t.label).join(' · ') : 'senza contratto',
      tesserato:   teamsGiocatore.length > 0,
    };

    if (!voce.tesserato) {
      esclusiSenzaRosa++;
      if (delta !== null) {
        deltaEsclusi += delta;
        if (delta > 0) esclusiMigliorati++; else if (delta < 0) esclusiPeggiorati++;
      }
      continue; // non è nella rosa di nessun presidente: non entra nelle liste
    }
    tesseratiCoinvolti++;

    if (delta === null || delta === 0) altre.push(voce);
    else if (delta > 0)                migliorati.push(voce);
    else                               peggiorati.push(voce);
  }

  migliorati.sort((a, b) => b.delta - a.delta || a.nome.localeCompare(b.nome));
  peggiorati.sort((a, b) => a.delta - b.delta || a.nome.localeCompare(b.nome));
  altre.sort((a, b) => a.nome.localeCompare(b.nome));

  // ── Valore rose per team: prima / dopo ───────────────────────────────────
  const deltaPerTeam = new Map(); // fantaTeamId → { somma, nMigliorati, nPeggiorati }
  for (const v of [...migliorati, ...peggiorati]) {
    for (const t of v.teams) {
      if (!deltaPerTeam.has(t.id)) deltaPerTeam.set(t.id, { somma: 0, nMigliorati: 0, nPeggiorati: 0 });
      const e = deltaPerTeam.get(t.id);
      e.somma += v.delta;
      if (v.delta > 0) e.nMigliorati++; else e.nPeggiorati++;
    }
  }

  let deltaRose = 0;
  const teamsOut = teams.map(t => {
    const dopo = r2(valoriRose.get(t.id) || 0);
    const d    = deltaPerTeam.get(t.id);
    const delta = r2(d ? d.somma : 0);
    deltaRose += delta;
    return {
      id:        t.id,
      nome:      t.nome,
      presidente: t.user?.nickname || t.nome,
      isMyTeam:  myTeamId != null && t.id === myTeamId,
      hasRosa:   valoriRose.has(t.id),
      prima:     r2(dopo - delta),
      dopo,
      delta,
      deltaPct:  (dopo - delta) > 0 ? r2((delta / (dopo - delta)) * 100) : null,
      nMigliorati: d ? d.nMigliorati : 0,
      nPeggiorati: d ? d.nPeggiorati : 0,
    };
  }).sort((a, b) => b.delta - a.delta || a.presidente.localeCompare(b.presidente));

  const valoreRosePrima = r2(teamsOut.reduce((s, t) => s + t.prima, 0));
  const valoreRoseDopo  = r2(teamsOut.reduce((s, t) => s + t.dopo, 0));
  deltaRose             = r2(deltaRose);

  // ── Plus/minusvalenza reale (vs prezzo di acquisto) sui giocatori delle liste ──
  const nelleListe   = [...migliorati, ...peggiorati];
  const conPrezzo    = nelleListe.filter(v => v.plusReale !== null);
  const sopraPrezzo  = conPrezzo.filter(v => v.plusReale > 0);
  const sottoPrezzo  = conPrezzo.filter(v => v.plusReale < 0);

  return {
    runs,
    run,
    selezione,
    finestreRun,
    finestreOggi,
    giorniAnalizzati: giorni,
    kpi: {
      variazioni:   perGiocatore.size,
      migliorati:   migliorati.length,
      peggiorati:   peggiorati.length,
      altreVariazioni: altre.length,
      senzaPrecedente,
      tesseratiCoinvolti,
      esclusiSenzaRosa,
      esclusiMigliorati,
      esclusiPeggiorati,
      deltaEsclusi: r2(deltaEsclusi),
      totaleAttivi,
      deltaRose,
      deltaEsclusi,
      deltaTotale: r2(deltaRose + deltaEsclusi),
      sommaMigliorati: r2(migliorati.reduce((s, v) => s + v.delta, 0)),
      sommaPeggiorati: r2(peggiorati.reduce((s, v) => s + v.delta, 0)),
      plusRealeTot:  r2(sopraPrezzo.reduce((s, v) => s + v.plusReale, 0)),
      minusRealeTot: r2(sottoPrezzo.reduce((s, v) => s + v.plusReale, 0)),
      plusRealeN:    sopraPrezzo.length,
      minusRealeN:   sottoPrezzo.length,
      senzaPrezzoN:  nelleListe.length - conPrezzo.length,
      valoreRosePrima,
      valoreRoseDopo,
    },
    teams: teamsOut,
    migliorati,
    peggiorati,
    altre,
  };
}

module.exports = { listRuns, getImpattoScraping, GAP_MIN_DEFAULT, GIORNI_DEFAULT };
