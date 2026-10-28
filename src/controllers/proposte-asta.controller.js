// src/controllers/proposte-asta.controller.js
'use strict';

const prisma           = require('../lib/prisma');
const parametriService = require('../services/parametri.service');
const { logAction, sfRollbackSQL } = require('../services/log.service');
const { calcolaPenaleTaglio } = require('../utils/contractUtils');
const mercatoSessioni  = require('../services/mercato-sessioni.service');

function _stagione() {
  const d = new Date();
  const y = d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1;
  return `${y}-${y + 1}`;
}

// ── Helper: calcola dataFine dal formato dataStipula MM-YYYY + durata ─────────
function calcDataFine(dataStipula, durata, params) {
  const [mm, yyyy] = dataStipula.split('-').map(Number);
  const meseInizio = parseInt((params.stagione_inizio || '01-07').split('-')[1], 10) || 7;
  // Acquisto pubblico (asta): dataFine = meseInizio-(yyyy+durata) o (yyyy+durata-1)
  const fineAnno = mm >= meseInizio ? yyyy + durata : yyyy + durata - 1;
  return '06-' + fineAnno;
}

// ── Auto-expire: processa proposte scadute (chiamato come middleware/job) ─────
async function processExpiredProposte(adminUserId = 1) {
  const now  = new Date();
  const params = await parametriService.getAll();
  const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa || '5', 10);

  const scadute = await prisma.propostaContrattoAsta.findMany({
    where:   { status: 'PENDING', scadenzaAt: { lte: now } },
    include: {
      giocatore: { select: { id: true, nome: true, valore: true } },
      fantaTeam: { include: { user: { select: { id: true, nickname: true, email: true } } } },
    },
    orderBy: { createdAt: 'asc' },
  });

  for (const proposta of scadute) {
    try {
      const { fantaTeamId, giocatoreId } = proposta;

      // Acquisto a MERCATO CHIUSO (Art. 20): alla scadenza dei 7 giorni non entra
      // in rosa. Va solo confermato d'ufficio (1 anno, FuoriRosa): l'inserimento
      // avverrà alla decorrenza tramite il job `acquisti-differiti`.
      if (proposta.differitaAl) {
        await prisma.propostaContrattoAsta.update({
          where: { id: proposta.id },
          data:  {
            status:          'ACCEPTED_DEFERRED',
            durataContratto: 1,
            categoria:       'FuoriRosa',
            dataStipula:     mercatoSessioni.meseAnno(proposta.differitaAl),
            updatedAt:       now,
          },
        });
        console.log(`[proposte-asta] acquisto a mercato chiuso #${proposta.id} (${proposta.giocatore.nome}) confermato d'ufficio → attivazione ${new Date(proposta.differitaAl).toISOString().slice(0, 10)}`);
        continue;
      }

      const dataFine = calcDataFine(proposta.dataStipula, 1, params); // sempre 1 anno

      // Conta FuoriRosa attuali
      const fuoriRosaCount = await prisma.rosaGiocatore.count({
        where: { fantaTeamId, categoria: 'FuoriRosa' },
      });

      if (fuoriRosaCount >= maxFuoriRosa) {
        // FuoriRosa piena → RILASCIO, nessun rimborso crediti
        await prisma.$transaction(async (tx) => {
          await tx.propostaContrattoAsta.update({
            where: { id: proposta.id },
            data:  { status: 'RELEASED', updatedAt: now },
          });
          await tx.log.create({
            data: {
              azione:    'UPDATE',
              entita:    'proposta_contratto_asta',
              entitaId:  proposta.id,
              dettaglio: JSON.stringify({
                tipo:   'auto-scaduta-rilascio',
                motivo: 'FuoriRosa piena',
                fuoriRosaCount, maxFuoriRosa,
                giocatoreId, fantaTeamId,
              }),
              adminId: adminUserId,
            },
          });
        });
        console.log(`[proposte-asta] AUTO-RILASCIO: ${proposta.giocatore.nome} per team ${proposta.fantaTeam.nome} (FR piena)`);
      } else {
        // FuoriRosa disponibile → crea contratto con 1 anno + FuoriRosa
        const valoreG      = proposta.giocatore.valore ? Number(proposta.giocatore.valore) : null;
        const destinazione = proposta.fantaTeam.user?.nickname || proposta.fantaTeam.user?.email || '?';

        await prisma.$transaction(async (tx) => {
          await tx.contratto.updateMany({
            where: { giocatoreId, valido: true },
            data:  { valido: false },
          });

          const contratto = await tx.contratto.create({
            data: {
              tipo:              'Acquisto',
              dataStipula:       proposta.dataStipula,
              durataContratto:   1,
              dataFine,
              giocatoreId,
              fantaTeamId,
              valoreGiocatore:   valoreG,
              importoOperazione: Number(proposta.stipendio),
              prezzoAcquisto:    Number(proposta.offerta),
              provenienza:       'Asta',
              destinazione,
              valido:            true,
            },
          });

          await tx.rosaGiocatore.deleteMany({ where: { giocatoreId } });
          await tx.rosaGiocatore.create({
            data: { fantaTeamId, giocatoreId, categoria: 'FuoriRosa', stagione: _stagione() },
          });

          await tx.propostaContrattoAsta.update({
            where: { id: proposta.id },
            data:  { status: 'EXPIRED_AUTO', contrattoId: contratto.id, durataContratto: 1, categoria: 'FuoriRosa', updatedAt: now },
          });

          await tx.log.create({
            data: {
              azione:    'CREATE',
              entita:    'contratto',
              entitaId:  contratto.id,
              dettaglio: JSON.stringify({
                tipo:        'asta-auto-expire',
                propostaId:  proposta.id,
                giocatoreId, fantaTeamId,
                durataContratto: 1,
                categoria:   'FuoriRosa',
                dataFine,
              }),
              adminId: adminUserId,
            },
          });
        });
        console.log(`[proposte-asta] AUTO-SCADUTA: ${proposta.giocatore.nome} → FuoriRosa 1 anno per ${proposta.fantaTeam.nome}`);
      }
    } catch (err) {
      console.error(`[proposte-asta] Errore auto-expire proposta ${proposta.id}:`, err.message);
    }
  }
}

// ── GET /fanta/proposte-asta ──────────────────────────────────────────────────
async function showProposte(req, res) {
  try {
    await processExpiredProposte(req.user.id);

    const userId = req.user.id;
    const params = await parametriService.getAll();
    const durataMin = parseInt(params.contratto_durata_min || '1', 10);
    const durataMax = parseInt(params.contratto_durata_max || '3', 10);

    const proposte = await prisma.propostaContrattoAsta.findMany({
      where:   { userId },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, squadra: true, valore: true } } },
      orderBy: [{ status: 'asc' }, { scadenzaAt: 'asc' }],
    });

    // Per le pending, calcola giorni rimanenti e posizioni rosa disponibili
    let rosaInfo = null;
    if (proposte.some(p => p.status === 'PENDING') && req.user.fantaTeam) {
      const ftId = req.user.fantaTeam.id;
      const rosaRecords = await prisma.rosaGiocatore.findMany({ where: { fantaTeamId: ftId } });
      const inRosa     = rosaRecords.filter(r => r.categoria === 'InRosa').length;
      const fuoriRosa  = rosaRecords.filter(r => r.categoria === 'FuoriRosa').length;
      const u21        = rosaRecords.filter(r => r.categoria === 'U21').length;
      const maxFuoriRosaInfo = parseInt(params.rosa_max_fuorirosa || '5', 10);
      const maxU21Info       = parseInt(params.rosa_max_under21  || '2', 10);
      const maxInRosaInfo    = parseInt(params.rosa_max_giocatori || '25', 10);
      rosaInfo = {
        totale:      inRosa + fuoriRosa + u21,
        maxTotale:   maxInRosaInfo + maxFuoriRosaInfo + maxU21Info,
        inRosa,
        fuoriRosa,
        maxFuoriRosa: maxFuoriRosaInfo,
        u21,
        maxU21:       maxU21Info,
      };

      // Contratti tagliabili: servono per dichiarare il taglio all'attivazione di
      // un acquisto a mercato chiuso quando la rosa è piena. `calcolaPenaleTaglio`
      // espone la penale di lega (1 stipendio per ogni anno oltre il primo) così il
      // presidente vede subito quanto gli costerà il taglio.
      const contrattiTagliabili = await prisma.contratto.findMany({
        where:   { fantaTeamId: ftId, valido: true, tipo: 'Acquisto' },
        select:  {
          id: true, dataFine: true, durataContratto: true, importoOperazione: true,
          giocatore: { select: { nome: true, ruolo: true } },
        },
        orderBy: { giocatore: { nome: 'asc' } },
      });
      rosaInfo.contratti = contrattiTagliabili.map(c => ({ ...c, ...calcolaPenaleTaglio(c) }));

      const ROLE_MAX = { P: 3, D: 8, C: 8, A: 6 };
      const rosaInRosa = await prisma.rosaGiocatore.findMany({
        where: { fantaTeamId: ftId, categoria: 'InRosa' },
        include: { giocatore: { select: { id: true, nome: true, ruolo: true, eta: true } } },
      });
      for (const proposta of proposte.filter(p => p.status === 'PENDING')) {
        proposta.ruoloPieno = ROLE_MAX[proposta.giocatore.ruolo] !== undefined &&
          rosaInRosa.filter(r => r.giocatore.ruolo === proposta.giocatore.ruolo).length >= ROLE_MAX[proposta.giocatore.ruolo];
        proposta.spostamentiFuoriRosa = proposta.ruoloPieno
          ? rosaInRosa.filter(r => r.giocatore.ruolo === proposta.giocatore.ruolo).map(r => r.giocatore)
          : [];
        proposta.spostamentiU21 = proposta.spostamentiFuoriRosa.filter(g => g.eta != null && g.eta <= 21);
      }
    }

    res.render('fanta/proposte-asta', {
      currentUser: req.user,
      proposte,
      rosaInfo,
      durataMin,
      durataMax,
      error:   req.query.error   ? decodeURIComponent(req.query.error)   : null,
      message: req.query.message ? decodeURIComponent(req.query.message) : null,
    });
  } catch (err) {
    console.error('showProposte error:', err.message);
    res.redirect('/fanta/nominations?error=' + encodeURIComponent('Errore caricamento proposte: ' + err.message));
  }
}

// ── WhatsApp (gruppo di DEFAULT): posizioni di rosa cambiate dopo la conferma ─
const WA_CAT_LABEL = { InRosa: '✅ In rosa', FuoriRosa: '🚫 Fuori rosa', U21: '👶 U21' };

/**
 * Dopo la conferma di un acquisto dall'asta annuncia sul gruppo WhatsApp di
 * default (whatsapp_group_id) i giocatori che hanno CAMBIATO posizione in rosa:
 * il nuovo acquisto (inserito nella categoria scelta) e, se c'è stato, lo
 * spostamento di un InRosa dello stesso ruolo in FuoriRosa/U21. Il messaggio
 * specifica la squadra e chi va in rosa / fuori rosa / U21.
 * Fire-and-forget: non blocca il redirect e non lancia errori.
 */
async function _inviaWaPosizioniRosaAsta({ fantaTeamId, nuovo, spostato }) {
  const whatsapp = require('../services/whatsapp.service');

  const [team, gNuovo, gSpostato] = await Promise.all([
    prisma.fantaTeam.findUnique({
      where:   { id: fantaTeamId },
      include: { user: { select: { nickname: true, email: true } } },
    }),
    prisma.giocatore.findUnique({
      where:  { id: nuovo.giocatoreId },
      select: { nome: true, ruolo: true, squadra: true },
    }),
    spostato
      ? prisma.giocatore.findUnique({
          where:  { id: spostato.giocatoreId },
          select: { nome: true, ruolo: true, squadra: true },
        })
      : Promise.resolve(null),
  ]);
  if (!team || !gNuovo) return;

  const teamNome   = team.nome || `Team #${fantaTeamId}`;
  const presidente = team.user?.nickname || team.user?.email || '';

  // Raggruppa per destinazione i giocatori che hanno cambiato posizione
  const perCat = { InRosa: [], FuoriRosa: [], U21: [] };
  if (nuovo.categoria && perCat[nuovo.categoria]) perCat[nuovo.categoria].push(gNuovo);
  if (spostato && spostato.categoria && perCat[spostato.categoria] && gSpostato) {
    perCat[spostato.categoria].push(gSpostato);
  }

  const righe = [];
  for (const cat of ['InRosa', 'FuoriRosa', 'U21']) {
    if (!perCat[cat].length) continue;
    const dettagli = perCat[cat].map((g) => `*${g.nome}* (${g.ruolo})`).join(', ');
    righe.push(`• ${WA_CAT_LABEL[cat]}: ${dettagli}`);
  }
  if (!righe.length) return;

  const msg = [
    `🛒 *${teamNome}* conferma l'acquisto di *${gNuovo.nome}* (${gNuovo.ruolo}${gNuovo.squadra ? `, ${gNuovo.squadra}` : ''}) dall'asta.`,
    `🔀 Posizioni di rosa aggiornate${presidente ? ` da *${presidente}*` : ''}:`,
    ...righe,
  ].join('\n');

  whatsapp.sendToGroup(msg).catch((err) => {
    console.error('[proposte-asta] WA posizioni rosa error:', err?.message);
  });
}

// ── POST /fanta/proposte-asta/:id/conferma ────────────────────────────────────
async function confermaProposta(req, res) {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('ID non valido.'));

  try {
    await processExpiredProposte(req.user.id);

    const params    = await parametriService.getAll();
    const durataMin = parseInt(params.contratto_durata_min || '1', 10);
    const durataMax = parseInt(params.contratto_durata_max || '3', 10);
    const maxFuoriRosa = parseInt(params.rosa_max_fuorirosa || '5', 10);
    const maxU21       = parseInt(params.rosa_max_under21   || '2', 10);
    const maxInRosa    = parseInt(params.rosa_max_giocatori || '25', 10);
    const maxTotale    = maxInRosa + maxFuoriRosa + maxU21;

    const proposta = await prisma.propostaContrattoAsta.findUnique({
      where:   { id },
      include: { giocatore: { select: { id: true, nome: true, ruolo: true, valore: true, eta: true } } },
    });

    if (!proposta)                       return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Proposta non trovata.'));
    if (proposta.userId !== req.user.id) return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Non autorizzato.'));
    if (proposta.status !== 'PENDING')   return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Proposta non più modificabile.'));

    // Parse durata e categoria dal form
    const durata    = parseInt(req.body.durataContratto, 10);
    const categoria = req.body.categoria;
    const spostamentoFuoriRosaId = req.body.spostamentoFuoriRosaId ? parseInt(req.body.spostamentoFuoriRosaId, 10) : null;
    const spostamentoU21Id = req.body.spostamentoU21Id ? parseInt(req.body.spostamentoU21Id, 10) : null;

    if (isNaN(durata) || durata < durataMin || durata > durataMax) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(`Durata non valida (${durataMin}-${durataMax} anni).`));
    }
    const categorieLecite = ['InRosa', 'FuoriRosa', 'U21'];
    if (!categorieLecite.includes(categoria)) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Posizione rosa non valida.'));
    }

    const { fantaTeamId, giocatoreId } = proposta;

    // ── ACQUISTO A MERCATO CHIUSO (differito, Art. 20) ───────────────────────
    // Niente contratto/rosa/stipendio adesso: diventano effettivi alla decorrenza
    // (job `acquisti-differiti`). Il PREZZO è già stato pagato all'aggiudicazione.
    // Se la rosa è piena il presidente deve dichiarare chi taglierà alla data.
    if (proposta.differitaAl) {
      const decLabel   = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric' }).format(proposta.differitaAl);
      const totaleRosa = await prisma.contratto.count({ where: { fantaTeamId, valido: true } });
      const taglioId   = req.body.taglioContrattoId ? parseInt(req.body.taglioContrattoId, 10) : null;

      if (totaleRosa >= maxTotale && !taglioId) {
        return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(
          `Rosa piena (${totaleRosa}/${maxTotale}): per un acquisto a mercato chiuso devi indicare chi taglierai il ${decLabel}.`
        ));
      }
      if (taglioId) {
        const daTagliare = await prisma.contratto.findFirst({
          where:  { id: taglioId, fantaTeamId, valido: true, tipo: 'Acquisto' },
          select: { id: true },
        });
        if (!daTagliare) {
          return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(
            'Il giocatore da tagliare non è valido: deve essere un acquisto della tua rosa attuale.'
          ));
        }
      }

      await prisma.propostaContrattoAsta.update({
        where: { id },
        data:  {
          durataContratto:   durata,
          categoria,
          taglioContrattoId: taglioId || null,
          status:            'ACCEPTED_DEFERRED',
          dataStipula:       mercatoSessioni.meseAnno(proposta.differitaAl),
          updatedAt:         new Date(),
        },
      });

      await logAction({
        azione:    'UPDATE',
        entita:    'proposta_contratto_asta',
        entitaId:  id,
        adminId:   req.user.id,
        dettaglio: {
          tipo: 'conferma-acquisto-differito',
          propostaId: id, giocatoreId,
          giocatoreNome: proposta.giocatore.nome,
          durataContratto: durata, categoria,
          taglioContrattoId: taglioId || null,
          differitaAl: proposta.differitaAl,
        },
      }).catch(() => {});

      return res.redirect('/fanta/proposte-asta?message=' + encodeURIComponent(
        `${proposta.giocatore.nome} è tuo: acquisto a mercato chiuso, entra in rosa il ${decLabel} (${durata} ann${durata === 1 ? 'o' : 'i'}, ${categoria}). ` +
        `Stipendio calcolato a quella data sul valore aggiornato.`
      ));
    }

    // Verifica capienza rosa
    const rosaRecords = await prisma.rosaGiocatore.findMany({
      where:   { fantaTeamId },
      include: { giocatore: { select: { ruolo: true, eta: true } } },
    });
    const fuoriRosa   = rosaRecords.filter(r => r.categoria === 'FuoriRosa').length;
    const u21         = rosaRecords.filter(r => r.categoria === 'U21').length;
    const inRosa      = rosaRecords.filter(r => r.categoria === 'InRosa').length;
    const totale      = inRosa + fuoriRosa + u21;

    const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
    const ROLE_LABEL = { P: 'Portieri', D: 'Difensori', C: 'Centrocampisti', A: 'Attaccanti' };
    const countRuolo = rosaRecords.filter(r => r.categoria === 'InRosa' && r.giocatore.ruolo === proposta.giocatore.ruolo).length;
    const ruoloPieno = ROLE_MAX[proposta.giocatore.ruolo] !== undefined && countRuolo >= ROLE_MAX[proposta.giocatore.ruolo];
    if (spostamentoFuoriRosaId && spostamentoU21Id) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Scegli una sola destinazione per il giocatore spostato.'));
    }
    const spostamentoId = spostamentoFuoriRosaId || spostamentoU21Id;
    let giocatoreDaSpostare = null;
    if (spostamentoId) {
      const rosaDaSpostare = rosaRecords.find(r => r.giocatoreId === spostamentoId && r.categoria === 'InRosa');
      if (!rosaDaSpostare || rosaDaSpostare.giocatore.ruolo !== proposta.giocatore.ruolo) {
        return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Il giocatore da spostare deve essere in Rosa e avere lo stesso ruolo del nuovo acquisto.'));
      }
      if (spostamentoU21Id && (rosaDaSpostare.giocatore.eta == null || rosaDaSpostare.giocatore.eta > 21)) {
        return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Il giocatore da spostare in U21 deve avere al massimo 21 anni.'));
      }
      giocatoreDaSpostare = rosaDaSpostare;
    }
    if (categoria !== 'InRosa' && spostamentoId) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Lo spostamento serve solo per inserire il nuovo acquisto In Rosa.'));
    }
    if (spostamentoFuoriRosaId && fuoriRosa >= maxFuoriRosa) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(`Slot Fuori Rosa pieni (${fuoriRosa}/${maxFuoriRosa}): non puoi spostare il giocatore in Fuori Rosa.`));
    }
    if (categoria === 'InRosa' && ruoloPieno && !giocatoreDaSpostare) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(`Slot ${ROLE_LABEL[proposta.giocatore.ruolo] || proposta.giocatore.ruolo} esauriti: scegli chi spostare in Fuori Rosa o U21.`));
    }
    if (categoria === 'InRosa' && !ruoloPieno && giocatoreDaSpostare) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Non è necessario spostare un giocatore: lo slot ruolo è disponibile.'));
    }
    if (totale >= maxTotale) {
      return res.redirect('/fanta/esuberi?error=' + encodeURIComponent(
        `Rosa piena (${totale}/${maxTotale}). Richiedi il taglio di un giocatore prima di confermare questo acquisto.`
      ));
    }
    if (categoria === 'FuoriRosa' && fuoriRosa >= maxFuoriRosa) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(`Slot Fuori Rosa pieni (${fuoriRosa}/${maxFuoriRosa}).`));
    }
    if (categoria === 'U21' && u21 >= maxU21) {
      return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(`Slot U21 pieni (${u21}/${maxU21}).`));
    }

    if (categoria === 'InRosa') {
      const ruolo       = proposta.giocatore.ruolo;
      const maxPerRuolo = ROLE_MAX[ruolo];
      if (maxPerRuolo !== undefined) {
        const countRuolo = rosaRecords.filter(r => r.categoria === 'InRosa' && r.giocatore.ruolo === ruolo).length;
        if (countRuolo >= maxPerRuolo && !giocatoreDaSpostare) {
          return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(
            `Slot ${ROLE_LABEL[ruolo] || ruolo} esauriti (${countRuolo}/${maxPerRuolo}).`
          ));
        }
      }
    }

    if (categoria === 'U21') {
      const eta = proposta.giocatore.eta;
      if (eta == null || eta > 21) {
        return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent(
          `Il giocatore non è eleggibile per lo slot U21 (età: ${eta ?? '—'}).`
        ));
      }
    }

    const valoreG      = proposta.giocatore.valore ? Number(proposta.giocatore.valore) : null;
    const destinazione = req.user.nickname || req.user.email;
    const dataFine     = calcDataFine(proposta.dataStipula, durata, params);

    await prisma.$transaction(async (tx) => {
      if (giocatoreDaSpostare) {
        await tx.rosaGiocatore.update({
          where: { fantaTeamId_giocatoreId: { fantaTeamId, giocatoreId: giocatoreDaSpostare.giocatoreId } },
          data: { categoria: spostamentoU21Id ? 'U21' : 'FuoriRosa' },
        });
      }

      // 1. Invalida contratti precedenti
      await tx.contratto.updateMany({
        where: { giocatoreId, valido: true },
        data:  { valido: false },
      });

      // 2. Crea contratto con parametri scelti
      const contratto = await tx.contratto.create({
        data: {
          tipo:              'Acquisto',
          dataStipula:       proposta.dataStipula,
          durataContratto:   durata,
          dataFine,
          giocatoreId,
          fantaTeamId,
          valoreGiocatore:   valoreG,
          importoOperazione: Number(proposta.stipendio),
          prezzoAcquisto:    Number(proposta.offerta),
          provenienza:       'Asta',
          destinazione,
          valido:            true,
        },
      });

      // 3. RosaGiocatore: rimuovi da qualsiasi team precedente, poi inserisci nel nuovo
      await tx.rosaGiocatore.deleteMany({ where: { giocatoreId } });
      await tx.rosaGiocatore.create({
        data: { fantaTeamId, giocatoreId, categoria, stagione: _stagione() },
      });

      // 4. Aggiorna proposta
      await tx.propostaContrattoAsta.update({
        where: { id },
        data:  { status: 'ACCEPTED', durataContratto: durata, categoria, contrattoId: contratto.id, updatedAt: new Date() },
      });

      // 5. Log
      await tx.log.create({
        data: {
          azione:    'CREATE',
          entita:    'contratto',
          entitaId:  contratto.id,
          dettaglio: JSON.stringify({
            tipo:            'asta-accettazione-presidente',
            propostaId:      id,
            giocatoreId,
            giocatoreNome:   proposta.giocatore.nome,
            fantaTeamId,
            durataContratto: durata,
            categoria,
            dataFine,
          }),
          adminId: req.user.id,
        },
      });
    });

    // WhatsApp al gruppo di default: annuncia chi ha cambiato posizione in rosa
    _inviaWaPosizioniRosaAsta({
      fantaTeamId,
      nuovo:   { giocatoreId, categoria },
      spostato: giocatoreDaSpostare
        ? { giocatoreId: giocatoreDaSpostare.giocatoreId, categoria: spostamentoU21Id ? 'U21' : 'FuoriRosa' }
        : null,
    }).catch((err) => console.error('[proposte-asta] WA posizioni rosa error:', err?.message));

    return res.redirect('/fanta/proposte-asta?message=' + encodeURIComponent(
      `${proposta.giocatore.nome} aggiunto alla rosa — ${durata} ann${durata === 1 ? 'o' : 'i'}, posizione: ${categoria}.`
    ));
  } catch (err) {
    console.error('confermaProposta error:', err.message);
    return res.redirect('/fanta/proposte-asta?error=' + encodeURIComponent('Errore: ' + err.message));
  }
}

module.exports = { showProposte, confermaProposta, processExpiredProposte };
