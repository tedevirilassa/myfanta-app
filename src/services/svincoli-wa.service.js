// src/services/svincoli-wa.service.js
// Notifiche WhatsApp per gli svincoli di giocatori inattivi (active=false).
// Vengono inviate sullo STESSO gruppo dei trasferimenti P2P (tipo 'acquisto_p2p').

function _fmt(n) {
  const v = Math.round(Number(n || 0) * 100) / 100;
  return String(v).replace('.', ',');
}

/**
 * Costruisce il messaggio WhatsApp per uno svincolo di giocatore inattivo.
 * @param {object} opts
 * @param {object}  opts.giocatore            { nome, ruolo, squadra }
 * @param {object}  opts.fantaTeam            { nome, user: { nickname, email } }
 * @param {number}  opts.rimborso             quotazione TM rimborsata
 * @param {number}  opts.stipendio            stipendio annuale restituito
 * @param {number}  opts.stipendioRimborsato  storno stipendio pluriennale anticipato
 * @returns {string}
 */
function buildSvincoloInattivoWaMessage({ giocatore, fantaTeam, rimborso = 0, stipendio = 0, stipendioRimborsato = 0 }) {
  const r  = Number(rimborso) || 0;
  const s  = Number(stipendio) || 0;
  const st = Number(stipendioRimborsato) || 0;
  const totale = Math.round((r + s + st) * 100) / 100;

  const nome     = giocatore?.nome || 'Giocatore';
  const ruolo    = giocatore?.ruolo || '';
  const squadra  = giocatore?.squadra || '';
  const teamNome = fantaTeam?.nome || '';
  const presNome = fantaTeam?.user?.nickname || fantaTeam?.user?.email || '';

  const righe = [
    '🚪 SVINCOLO GIOCATORE INATTIVO!',
    `*${nome}* (${ruolo}${squadra ? ` — ${squadra}` : ''}) non è più in Serie A ed è stato *svincolato* da *${teamNome}*${presNome ? ` (${presNome})` : ''}.`,
  ];

  if (r + s + st > 0) {
    const dettagli = [];
    if (r > 0) dettagli.push(`${_fmt(r)} M quotazione`);
    if (s > 0) dettagli.push(`${_fmt(s)} M stipendio`);
    if (st > 0) dettagli.push(`${_fmt(st)} M stipendio rimborsato`);
    righe.push(`💶 Recuperati *${_fmt(totale)} M* (${dettagli.join(' + ')}).`);
  }

  righe.push('Il calciatore torna sul mercato 🔓');
  return righe.join('\n');
}

/**
 * Invia la notifica WhatsApp allo stesso gruppo degli acquisti P2P.
 * Fire-and-forget: eventuali errori vengono solo loggati.
 */
function sendSvincoloInattivoWa(message) {
  const whatsapp = require('./whatsapp.service');
  return whatsapp.sendToGroup(message, 'acquisto_p2p').catch((err) => {
    console.error('[svincolo-wa] sendToGroup error:', err?.message);
  });
}

module.exports = { buildSvincoloInattivoWaMessage, sendSvincoloInattivoWa };
