// src/jobs/cron-botteghino.job.js
// Botteghino: ogni giorno alle 23:00 (Europe/Rome) accredita ai presidenti dei
// team che giocano IN CASA l'importo configurato (`botteghino_importo`, default 2M).
// Se la riga del calendario ha `ospiteIncluso`, lo stesso importo va anche alla
// squadra OSPITE (stesso premio per entrambe le compagini).
//
// Calendario letto dal DB (tabella `botteghino_calendario`), caricato dall'admin
// in Parametri → Botteghino. Idempotenza per singola partita: colonna `accreditato`.
// Su una stessa data possono esserci più partite (campionato + coppe): tutte vengono
// accreditate la sera del giorno di gioco.
// `botteghino_abilitato` ('1'/'0') attiva/disattiva il job.
//
// Catch-up all'avvio: recupera le date passate con partite non accreditate (es.
// server spento alle 23:00) — oggi entra solo dopo le 23:00, altrimenti fino a ieri.
'use strict';

const prisma                     = require('../lib/prisma');
const parametriService           = require('../services/parametri.service');
const { modificaCreditiTeam }    = require('../services/finanze.service');
const { withMovimentoNotifiche } = require('../services/notifiche-movimento.service');
const { createNotificaBanner }   = require('../services/notifiche.service');
const { buildTeamLookup, _normAlias } = require('../data/calendario-botteghino');

const DEFAULT_IMPORTO = 2; // milioni, usato se il parametro botteghino_importo manca

/**
 * Data e ora correnti in Europe/Rome.
 * @returns {{ date: string, hour: number }} date="YYYY-MM-DD", hour 0-23
 */
function _nowRome() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

function _addDays(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

async function _getSysAdmin() {
  return prisma.user.findFirst({
    where: { role: 'ADMIN', isActive: true },
    select: { id: true },
  });
}

async function _notifyAdmins(messaggio, href = '/admin/parametri') {
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
  for (const a of admins) {
    await createNotificaBanner(a.id, messaggio, href);
  }
}

function _isEnabled(params) {
  const v = String(params.botteghino_abilitato ?? '1');
  return v === '1' || v === 'true';
}

function _fmtData(dataKey) {
  const [y, m, d] = String(dataKey).split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Costruisce il messaggio WhatsApp riepilogativo dell'accredito botteghino.
 * Ogni voce ha il proprio importo (per trofeo): il messaggio li riporta per competizione.
 * Se una partita ha `ospiteIncluso`, anche la squadra ospite è accreditata (tag "ospite").
 * @param {Array<{competizione:string, giornata:string, teamNome:string, presidente:string, importo:number, ruolo:string}>} accreditati
 * @param {string} dataKey - "YYYY-MM-DD"
 */
function _buildWaMessage(accreditati, dataKey) {
  // Raggruppa per competizione (su una stessa data possono esserci campionato + coppe)
  const byComp = new Map();
  for (const a of accreditati) {
    if (!byComp.has(a.competizione)) byComp.set(a.competizione, []);
    byComp.get(a.competizione).push(a);
  }

  const haOspiti = accreditati.some((a) => a.ruolo === 'ospite');
  let msg = `🎟️ *BOTTEGHINO — ${_fmtData(dataKey)}* 🎟️\n\n`;
  msg += haOspiti
    ? `Accredito ai presidenti delle squadre che hanno giocato in casa (e alle ospiti dove previsto):\n\n`
    : `Accredito ai presidenti delle squadre che hanno giocato in casa:\n\n`;

  for (const [comp, items] of byComp) {
    const imp = items[0].importo;
    msg += `🏆 *${comp}* — *${imp} M* ciascuno\n`;
    for (const it of items) {
      const pres = it.presidente ? ` → *${it.presidente}*` : '';
      const tag  = it.ruolo === 'ospite' ? ' 🚌(ospite)' : '';
      msg += `• ${it.teamNome} (${it.giornata})${tag}${pres}\n`;
    }
    msg += '\n';
  }

  msg += `_Totale: ${accreditati.length} president${accreditati.length === 1 ? 'e' : 'i'} accreditat${accreditati.length === 1 ? 'o' : 'i'}.`;
  return msg;
}

/**
 * Accreditamento botteghino per una data specifica (idempotente per partita).
 * @param {string} dataKey - "YYYY-MM-DD"
 * @returns {Promise<{accreditati:number, importo:number, skip:string|null, nonTrovati:string[]}>}
 */
async function _processData(dataKey) {
  const rows = await prisma.botteghinoCalendario.findMany({
    where: { data: dataKey, accreditato: false },
    orderBy: { competizione: 'asc' },
  });
  if (!rows.length) return { accreditati: 0, importo: DEFAULT_IMPORTO, skip: `nessuna partita da accreditare il ${dataKey}`, nonTrovati: [] };

  const params = await parametriService.getAll();
  if (!_isEnabled(params)) return { accreditati: 0, importo: DEFAULT_IMPORTO, skip: 'botteghino disabilitato (botteghino_abilitato != 1)', nonTrovati: [] };

  // Importo globale = default per i trofei che non ne hanno uno specifico
  const importoDefaultRaw = Number(params.botteghino_importo);
  const importoDefault    = Number.isFinite(importoDefaultRaw) && importoDefaultRaw > 0 ? importoDefaultRaw : DEFAULT_IMPORTO;

  const admin = await _getSysAdmin();
  if (!admin) throw new Error('Nessun admin di sistema per l\'accredito botteghino');

  const teams  = await prisma.fantaTeam.findMany({
    select: { id: true, nome: true, user: { select: { nickname: true } } },
  });
  const lookup = buildTeamLookup(teams);

  // Per ogni riga risolvo casa (sempre) e, se `ospiteIncluso`, anche la squadra ospite.
  // Ogni voce accreditabile ha un proprio "ruolo" (casa/ospite) per il riepilogo.
  const daAccreditare = []; // { row, team, importo, ruolo }
  const nonTrovati    = [];
  for (const row of rows) {
    // Importo specifico del trofeo (riga) se presente, altrimenti il default globale
    const importoRiga = Number(row.importo);
    const importoEff  = Number.isFinite(importoRiga) && importoRiga > 0 ? importoRiga : importoDefault;

    // La lookup è indicizzata sul nome normalizzato (case-insensitive, alias inclusi)
    const casa = lookup.get(_normAlias(row.casa));
    if (!casa) {
      nonTrovati.push(`${row.casa} (${row.competizione} ${row.giornata})`);
    } else {
      daAccreditare.push({ row, team: casa, importo: importoEff, ruolo: 'casa' });
    }

    // Stesso premio anche alla squadra ospite
    if (row.ospiteIncluso) {
      const ospite = lookup.get(_normAlias(row.ospite));
      if (!ospite) {
        nonTrovati.push(`${row.ospite} (${row.competizione} ${row.giornata}, ospite)`);
      } else if (!casa || ospite.id !== casa.id) {
        daAccreditare.push({ row, team: ospite, importo: importoEff, ruolo: 'ospite' });
      }
    }
  }

  if (daAccreditare.length) {
    await withMovimentoNotifiche(async () => {
      await prisma.$transaction(async (tx) => {
        // Chiude (marca come accreditata) ogni riga che ha ricevuto almeno un accredito
        const righeChiuse = new Set();
        for (const { row, team, importo, ruolo } of daAccreditare) {
          await modificaCreditiTeam(tx, {
            fantaTeamId:  team.id,
            deltaCrediti: importo,
            causale:      'INCASSO_BOTTEGHINO',
            contesto: {
              operazione:  'botteghino',
              competizione: row.competizione,
              giornata:    row.giornata,
              avversario:  ruolo === 'ospite' ? row.casa : row.ospite,
              data:        dataKey,
              importo,
              ruolo, // 'casa' | 'ospite'
            },
            adminId: admin.id,
            notify:  true,
          });
          righeChiuse.add(row.id);
        }
        for (const id of righeChiuse) {
          await tx.botteghinoCalendario.update({
            where: { id },
            data:  { accreditato: true, accreditatoAt: new Date() },
          });
        }
      });
    });

    // Riepilogo WhatsApp: importo per trofeo, giornata/competizione e presidenti accreditati
    try {
      const accreditati = daAccreditare.map(({ row, team, importo, ruolo }) => ({
        competizione: row.competizione,
        giornata:     row.giornata,
        teamNome:     team.nome,
        presidente:   team.user?.nickname || null,
        importo,
        ruolo,
      }));
      const whatsapp = require('../services/whatsapp.service');
      await whatsapp.sendToGroup(_buildWaMessage(accreditati, dataKey), 'botteghino');
    } catch (waErr) {
      console.error('[botteghino] Errore invio WhatsApp:', waErr.message);
    }
  }

  return { accreditati: daAccreditare.length, importo: importoDefault, skip: null, nonTrovati };
}

/** Handler cron: processo le partite di oggi (se ce ne sono da accreditare). */
async function _run() {
  try {
    const dataKey = _nowRome().date;
    const res = await _processData(dataKey);

    if (res.accreditati) {
      console.log(`[botteghino] ✅ ${res.accreditati} partite accreditate (${res.importo}M ciascuna) — ${dataKey}`);
    } else if (res.skip) {
      console.log(`[botteghino] ${res.skip}`);
    }
    if (res.nonTrovati.length) {
      console.warn(`[botteghino] ⚠️ Team non risolti per ${dataKey}: ${res.nonTrovati.join(', ')}`);
      await _notifyAdmins(`⚠️ Botteghino ${dataKey}: team non trovati nel DB → ${res.nonTrovati.join(', ')}. Controlla i nomi squadre.`, '/admin/parametri');
    }
  } catch (err) {
    console.error('[botteghino] Errore:', err.message);
  }
}

/**
 * Catch-up all'avvio del server: accredita le partite del passato non ancora
 * accreditate (es. server spento alle 23:00). Oggi entra solo se sono già
 * passate le 23:00 (Rome), altrimenti si arriva fino a ieri.
 */
async function runCatchUp() {
  try {
    const { date: todayKey, hour } = _nowRome();
    const maxKey = hour >= 23 ? todayKey : _addDays(todayKey, -1);

    const uncredited = await prisma.botteghinoCalendario.findMany({
      where: { accreditato: false, data: { lte: maxKey } },
      select: { data: true },
      orderBy: { data: 'asc' },
      distinct: ['data'],
    });

    for (const { data: d } of uncredited) {
      console.log(`[botteghino] Catch-up: accreditamento per ${d}`);
      const res = await _processData(d);
      if (res.accreditati) {
        console.log(`[botteghino] ✅ Catch-up: ${res.accreditati} partite per ${d}`);
      }
      if (res.nonTrovati.length) {
        await _notifyAdmins(`⚠️ Botteghino catch-up ${d}: team non trovati → ${res.nonTrovati.join(', ')}.`, '/admin/parametri');
      }
    }
  } catch (err) {
    console.error('[botteghino] Catch-up errore:', err.message);
  }
}

function scheduleBotteghino() {
  const cronManager = require('../lib/cron-manager');
  cronManager.schedule(
    'botteghino',
    '0 23 * * *',
    'Botteghino Giornata',
    'Accredita ai team che giocano in casa l\'importo botteghino configurato (23:00, solo nei giorni con partite)',
    _run
  );
  console.log('[botteghino] Job registrato (ogni giorno 23:00, Europe/Rome)');
}

module.exports = { scheduleBotteghino, runCatchUp, _processData, _run, DEFAULT_IMPORTO, _buildWaMessage, _fmtData };
