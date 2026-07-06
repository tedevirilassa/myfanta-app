// src/services/snapshot-finanze.service.js
// Crea e legge snapshot della situazione finanziaria.
// Uno snapshot congela, per ogni team, i valori calcolati dinamicamente
// (valoreRose, stipendi, ecc.) così come appaiono nella classifica in quel momento.

const prisma = require("../lib/prisma");

function r2(n) { return Math.round(n * 100) / 100; }

/**
 * Legge la SituazioneFinanziaria corrente (con contratti e giocatori) e
 * calcola le stesse statistiche di fanta.controller.showClassifica.
 * Restituisce un array di righe pronte per lo snapshot.
 */
async function _buildRighe() {
  const sfList = await prisma.situazioneFinanziaria.findMany({
    orderBy: { patrimonio: "desc" },
    include: {
      fantaTeam: {
        include: {
          contratti: {
            where: { valido: true },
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

  const righe = sfList.map((sf, idx) => {
    const contratti = sf.fantaTeam?.contratti ?? [];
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

    const crediti   = +sf.crediti;
    valoreRose      = r2(valoreRose);
    stipendi        = r2(stipendi);
    montePrestiti   = r2(montePrestiti);
    const patrimonio = r2(valoreRose + crediti);
    const giocatoriTesserati = seen.size;
    const etaMedia  = etaCount > 0 ? r2(etaSomma / etaCount) : 0;

    return {
      sfId:              sf.id,
      fantaTeamId:       sf.fantaTeamId ?? null,
      nomePresidente:    sf.nomePresidente,
      crediti,
      valoreRose,
      patrimonio,
      stipendi,
      montePrestiti,
      giocatoriTesserati,
      etaMedia,
      ultimoPlusMinus:   r2(+sf.ultimoPlusMinus),
    };
  });

  return righe;
}

/**
 * Crea uno snapshot della situazione finanziaria attuale.
 * @param {object} opts
 * @param {string} opts.stagione   - es. "2026/27"
 * @param {string} opts.trigger    - codice evento: "manuale", "premi_classifica", "fine_stagione", ...
 * @param {string} [opts.label]    - etichetta libera
 * @param {string} [opts.note]     - note aggiuntive
 * @param {number} [opts.adminId]  - ID admin che ha scatenato lo snapshot
 * @returns {Promise<object>} - snapshot header con righe
 */
async function creaSnapshot({ stagione, trigger, label = null, note = null, adminId = null }) {
  const righe = await _buildRighe();

  const snapshot = await prisma.snapshotFinanziario.create({
    data: {
      stagione,
      trigger,
      label,
      note,
      adminId,
      righe: {
        create: righe,
      },
    },
    include: { righe: true },
  });

  return snapshot;
}

/**
 * Restituisce la lista degli snapshot, dalla più recente alla meno recente.
 * Senza righe (solo header).
 * @param {string} [stagione] - filtra per stagione
 */
async function listSnapshots(stagione) {
  const where = stagione ? { stagione } : {};
  return prisma.snapshotFinanziario.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: {
      righe: {
        orderBy: { patrimonio: "desc" },
      },
    },
  });
}

/**
 * Restituisce un singolo snapshot con le sue righe.
 * @param {number} id
 */
async function getSnapshot(id) {
  return prisma.snapshotFinanziario.findUnique({
    where: { id },
    include: { righe: { orderBy: { patrimonio: "desc" } } },
  });
}

/**
 * Cancella uno snapshot e tutte le sue righe (CASCADE).
 * @param {number} id
 */
async function deleteSnapshot(id) {
  return prisma.snapshotFinanziario.delete({ where: { id } });
}

module.exports = { creaSnapshot, listSnapshots, getSnapshot, deleteSnapshot };
