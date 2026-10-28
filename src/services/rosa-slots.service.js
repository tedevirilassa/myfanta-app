// src/services/rosa-slots.service.js
// Limiti slot rosa e validazione di uno stato di rosa SIMULATO.
//
// Regola di base: la rosa (in qualunque categoria) ha un tetto per categoria
// (InRosa / FuoriRosa / U21) e la sola InRosa ha un tetto per ruolo.
// Le operazioni che muovono giocatori (trasferimenti P2P, scambi, spostamenti
// interni) vanno validate sullo STATO FINALE, non passo-passo: promozione e
// retrocessione simultanee non devono mai passare da uno stato intermedio
// "InRosa a 26".
'use strict';

// Tetti per ruolo dentro InRosa (la loro somma è il massimo InRosa: 3+8+8+6=25)
const ROLE_MAX   = { P: 3, D: 8, C: 8, A: 6 };
const ROLE_LABEL = { P: 'Portieri', D: 'Difensori', C: 'Centrocampisti', A: 'Attaccanti' };
const RUOLI      = ['P', 'D', 'C', 'A'];

const CATEGORIE       = ['InRosa', 'FuoriRosa', 'U21'];
const CAT_LABEL       = { InRosa: 'In Rosa', FuoriRosa: 'Fuori Rosa', U21: 'U21' };
const CAT_PARAM_MAX   = { InRosa: 'rosa_max_giocatori', FuoriRosa: 'rosa_max_fuorirosa', U21: 'rosa_max_under21' };
const CAT_DEFAULT_MAX = { InRosa: 25, FuoriRosa: 5, U21: 2 };

// Minimi per ruolo (solo informativi: un buco in rosa è uno stato transitorio
// legittimo, es. dopo lo svincolo di un giocatore inattivo)
const RUOLO_MIN_PARAM   = { P: 'rosa_min_portieri', D: 'rosa_min_difensori', C: 'rosa_min_centrocampisti', A: 'rosa_min_attaccanti' };
const RUOLO_MIN_DEFAULT = { P: 3, D: 8, C: 8, A: 6 };

function getCaps(params = {}) {
  const caps = { perRuolo: { ...ROLE_MAX }, ruoliMin: {} };
  for (const cat of CATEGORIE) {
    const key = CAT_PARAM_MAX[cat];
    const raw = key ? params[key] : undefined;
    caps[cat] = raw != null && raw !== '' ? parseInt(raw, 10) : CAT_DEFAULT_MAX[cat];
    caps[`min${cat}`] = null;
  }
  caps.minInRosa = parseInt(params.rosa_min_giocatori ?? 25, 10);
  for (const r of RUOLI) {
    const raw = params[RUOLO_MIN_PARAM[r]];
    caps.ruoliMin[r] = Number.isFinite(parseInt(raw, 10)) ? parseInt(raw, 10) : RUOLO_MIN_DEFAULT[r];
  }
  caps.totale = caps.InRosa + caps.FuoriRosa + caps.U21;
  return caps;
}

/** Map giocatoreId -> { categoria, ruolo, eta } */
function indexRosa(righe) {
  const map = new Map();
  for (const r of righe || []) {
    map.set(Number(r.giocatoreId), {
      categoria: r.categoria,
      ruolo:     r.ruolo,
      eta:       r.eta == null ? null : Number(r.eta),
    });
  }
  return map;
}

/**
 * Applica le operazioni a una COPIA della rosa.
 * @param {Map} rosaMap
 * @param {object} ops
 * @param {number[]} [ops.rimozioni]  giocatori che escono dalla rosa
 * @param {Array}   [ops.aggiunte]    [{ giocatoreId, categoria, ruolo, eta }]
 * @param {Array}   [ops.spostamenti] [{ giocatoreId, aCategoria }]
 * @returns {Map} nuova mappa
 */
function applicaOperazioni(rosaMap, ops = {}) {
  const out = new Map();
  for (const [id, v] of rosaMap) out.set(id, { ...v });

  for (const id of ops.rimozioni || []) out.delete(Number(id));

  for (const a of ops.aggiunte || []) {
    out.set(Number(a.giocatoreId), {
      categoria: a.categoria,
      ruolo:     a.ruolo,
      eta:       a.eta == null ? null : Number(a.eta),
    });
  }

  for (const s of ops.spostamenti || []) {
    const cur = out.get(Number(s.giocatoreId));
    if (!cur) continue;
    out.set(Number(s.giocatoreId), { ...cur, categoria: s.aCategoria });
  }

  return out;
}

function contaRosa(rosaMap) {
  const stato = { InRosa: 0, FuoriRosa: 0, U21: 0, perRuoloInRosa: { P: 0, D: 0, C: 0, A: 0 }, totale: 0 };
  for (const v of rosaMap.values()) {
    if (v.categoria in stato && typeof stato[v.categoria] === 'number') stato[v.categoria] += 1;
    stato.totale += 1;
    if (v.categoria === 'InRosa' && stato.perRuoloInRosa[v.ruolo] !== undefined) {
      stato.perRuoloInRosa[v.ruolo] += 1;
    }
  }
  return stato;
}

/**
 * Valida lo stato simulato contro i tetti di lega.
 * @returns {{ errori: string[], avvisi: string[], stato: object }}
 */
function validaStatoFinale(rosaMap, params = {}) {
  const caps  = getCaps(params);
  const stato = contaRosa(rosaMap);
  const errori = [];
  const avvisi = [];

  for (const cat of CATEGORIE) {
    if (stato[cat] > caps[cat]) {
      errori.push(`Slot ${CAT_LABEL[cat]} esauriti: ${stato[cat]}/${caps[cat]}.`);
    }
    const min = cat === 'InRosa' ? caps.minInRosa : null;
    if (min != null && stato[cat] < min) {
      avvisi.push(`${CAT_LABEL[cat]}: ${stato[cat]}/${min} (rosa sotto il minimo).`);
    }
  }

  for (const r of RUOLI) {
    const n = stato.perRuoloInRosa[r];
    if (n > caps.perRuolo[r]) {
      errori.push(`${ROLE_LABEL[r]} in Rosa: ${n}/${caps.perRuolo[r]} — libera uno slot ${ROLE_LABEL[r]} (retrocedi o cedi un ${ROLE_LABEL[r]}).`);
    } else if (n < caps.ruoliMin[r]) {
      avvisi.push(`${ROLE_LABEL[r]} in Rosa: ${n}/${caps.ruoliMin[r]} (sotto il minimo).`);
    }
  }

  for (const [id, v] of rosaMap) {
    if (v.categoria === 'U21' && v.eta != null && v.eta > 21) {
      errori.push(`Giocatore #${id} in U21 ma con età ${v.eta} (> 21).`);
    }
  }

  return { errori, avvisi, stato, caps };
}

/** Idoneità anagrafica allo slot U21 */
function puoStareInU21(eta) {
  return eta != null && Number(eta) <= 21;
}

/** Etichetta compatta per i messaggi ("In Rosa · D") */
function etichettaCategoria(cat) {
  return CAT_LABEL[cat] || cat;
}

module.exports = {
  ROLE_MAX,
  ROLE_LABEL,
  RUOLI,
  CATEGORIE,
  CAT_LABEL,
  getCaps,
  indexRosa,
  applicaOperazioni,
  contaRosa,
  validaStatoFinale,
  puoStareInU21,
  etichettaCategoria,
};
