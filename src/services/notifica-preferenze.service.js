// src/services/notifica-preferenze.service.js
// Catalog dei tipi di notifica e helper per leggere le preferenze utente.
'use strict';

const prisma = require('../lib/prisma');

// Catalog completo — ogni tipo può essere inviato via banner, email o niente.
const CATALOG = [
  {
    key:   'mercato_offerta_ricevuta',
    label: 'Offerta P2P ricevuta',
    desc:  'Quando un presidente ti invia un\'offerta di mercato per uno dei tuoi giocatori',
    icon:  '📨',
  },
  {
    key:   'mercato_risposta',
    label: 'Risposta a un\'offerta inviata',
    desc:  'Quando la tua offerta viene accettata, rifiutata o scade',
    icon:  '📩',
  },
  {
    key:   'mercato_completato',
    label: 'Trasferimento completato',
    desc:  'Quando un trasferimento P2P (anche differito) viene finalizzato',
    icon:  '✅',
  },
  {
    key:   'asta_offerte_aperte',
    label: 'Apertura finestra offerte',
    desc:  'Reminder quando si apre la finestra offerte dell\'asta settimanale',
    icon:  '⏰',
  },
  {
    key:   'asta_assegnazione',
    label: 'Assegnazione asta',
    desc:  'Quando viene pubblicato il risultato delle offerte e i contratti vengono assegnati',
    icon:  '🏆',
  },
  {
    key:   'nomination_riepilogo',
    label: 'Riepilogo nomination',
    desc:  'Riepilogo settimanale dei giocatori nominati e reminder per le offerte',
    icon:  '🎯',
  },
  {
    key:   'nomination_altri',
    label: 'Nomination degli altri presidenti',
    desc:  'Quando altri presidenti aggiungono nomination all\'asta in corso',
    icon:  '👥',
  },
  {
    key:   'rinnovi',
    label: 'Risultato rinnovi stagione',
    desc:  'Riepilogo rinnovi/svincoli elaborati a fine stagione',
    icon:  '🔄',
  },
  {
    key:   'rosa_movimenti',
    label: 'Movimenti rosa',
    desc:  'Tagli, svincoli, riscatti e operazioni che riguardano i tuoi giocatori',
    icon:  '✂️',
  },
  {
    key:   'rosa_esubero',
    label: 'Allarme esubero rosa',
    desc:  'Quando la tua rosa supera i limiti di slot previsti dal regolamento',
    icon:  '⚠️',
  },
  {
    key:   'cedibili_risposta',
    label: 'Risposta a giocatore cedibile',
    desc:  'Quando un presidente mostra interesse per uno dei tuoi giocatori dichiarati cedibili',
    icon:  '🏷️',
  },
  {
    key:   'cedibile_scaduto',
    label: 'Annuncio in vendita scaduto',
    desc:  'Quando i tuoi annunci "in vendita" vengono rimossi alla scadenza (reset periodico): ti ricorda di ripubblicarli se vuoi ancora vendere',
    icon:  '⏰',
  },
  {
    key:   'svincolo_sostituzione',
    label: 'Sostituzione dopo svincolo',
    desc:  'Quando un tuo giocatore esce dalla Serie A (svincolato) e devi sostituirlo con uno dello stesso reparto per non restare sotto il minimo di rosa',
    icon:  '🔁',
  },
  {
    key:   'modifica_rosa',
    label: 'Apertura finestra Modifica Rosa',
    desc:  'Quando si apre il periodo (dopo la giornata di campionato parametrizzata) in cui puoi spostare un giocatore da FuoriRosa/U21 in rosa',
    icon:  '🌿',
  },
];

/** Mappa tipo → canale per un utente, con fallback ai flag globali. */
async function getPreferenzeUtente(userId) {
  const [user, righe] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { notifBanner: true, notifEmail: true } }),
    prisma.notificaPreferenza.findMany({ where: { userId } }),
  ]);
  if (!user) return {};

  // Default globale: se Banner ON + Email ON → 'banner'; se solo Email → 'email'; se niente → 'niente'
  const globalDefault = (user.notifBanner !== false && user.notifEmail !== false) ? 'banner'
                      : (user.notifEmail !== false) ? 'email'
                      : (user.notifBanner !== false) ? 'banner'
                      : 'niente';

  const map = {};
  for (const tipo of CATALOG.map(c => c.key)) {
    map[tipo] = globalDefault;
  }
  for (const r of righe) {
    map[r.tipo] = r.canale;
  }
  return map;
}

/**
 * True se il tipo è nel catalogo, cioè se l'utente può configurarne il canale.
 * I tipi fuori catalogo (es. avvisi operativi agli admin) non hanno preferenze
 * per-tipo: per loro valgono i flag globali notifEmail / notifBanner.
 */
function isTipoCatalogato(tipo) {
  return CATALOG.some(c => c.key === tipo);
}

/** Restituisce il canale per un singolo tipo (banner | email | niente). */
async function getCanale(userId, tipo) {
  const pref = await prisma.notificaPreferenza.findUnique({
    where: { userId_tipo: { userId, tipo } },
  });
  if (pref) return pref.canale;
  // Fallback ai flag globali
  const user = await prisma.user.findUnique({
    where:  { id: userId },
    select: { notifBanner: true, notifEmail: true },
  });
  if (!user) return 'niente';
  if (user.notifBanner !== false) return 'banner';
  if (user.notifEmail  !== false) return 'email';
  return 'niente';
}

/** Salva tutte le preferenze di un utente in bulk. */
async function savePreferenze(userId, prefsMap) {
  const ops = Object.entries(prefsMap).map(([tipo, canale]) =>
    prisma.notificaPreferenza.upsert({
      where:  { userId_tipo: { userId, tipo } },
      update: { canale },
      create: { userId, tipo, canale },
    })
  );
  await Promise.all(ops);
}

module.exports = { CATALOG, isTipoCatalogato, getPreferenzeUtente, getCanale, savePreferenze };
