// src/services/whatsapp-sessione-alert.service.js
//
// Tiene traccia delle comunicazioni WhatsApp che NON è stato possibile inviare
// perché la sessione del client non è autorizzata (stato diverso da READY) e,
// quando la sessione scade/si interrompe, avvisa via email gli admin con
// l'elenco di quanto è rimasto in sospeso o è andato perso.
//
// Persistenza: due parametri in tabella `parametri` (nascosti nella pagina
// /admin/parametri perché il prefisso `whatsapp_` viene filtrato dalla view):
//   - whatsapp_non_inviati        → JSON array delle comunicazioni registrate
//   - whatsapp_sessione_alert_at  → ISO dell'ultima email inviata per l'episodio
'use strict';

const prisma          = require('../lib/prisma');
const { sendEmailTo } = require('./email.service');

const NON_INVIATI_KEY = 'whatsapp_non_inviati';
const ALERT_AT_KEY    = 'whatsapp_sessione_alert_at';

const MAX_NON_INVIATI = 100;   // righe tenute in memoria/DB
const MESSAGE_MAX     = 500;   // troncamento del testo salvato

// Attesa prima dell'invio: un disconnessione passeggera rientra da sola e
// annulla la notifica (il client torna READY e la coda viene svuotata).
const NOTIFY_DELAY_MS = Number(process.env.WA_SESSION_ALERT_DELAY_MS || 2 * 60 * 1000);
// Guard anti-spam valido solo all'interno dello stesso episodio (loop di riavvii
// del server senza sessione): viene azzerato quando il client torna READY.
const NOTIFY_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

const APP_URL = process.env.APP_URL || 'https://legamanageriale.it';

let _nonInviati = [];
let _loadPromise = null;
let _timer = null;
let _inviataPerEpisodio = false;
let _motivoPendente = null;
let _statoPendente  = null;

const ETICHETTA_STATO = {
  INITIALIZING: 'Inizializzazione in corso',
  QR_PENDING:   'QR in attesa di scansione (sessione scaduta)',
  DISCONNECTED: 'Client disconnesso',
  READY:        'Client connesso',
};

async function _doLoad() {
  try {
    const row = await prisma.parametro.findUnique({ where: { chiave: NON_INVIATI_KEY } });
    if (row?.valore) {
      const parsed = JSON.parse(row.valore);
      if (Array.isArray(parsed)) _nonInviati = parsed.slice(-MAX_NON_INVIATI);
    }
  } catch (err) {
    console.warn('[whatsapp-alert] caricamento non inviati fallito:', err.message);
  }
}

// Promise memoizzata: chi registra una voce attende il caricamento e non
// rischia di vedersi sovrascrivere l'array dal risultato della query.
function _load() {
  if (!_loadPromise) _loadPromise = _doLoad();
  return _loadPromise;
}

async function _persist() {
  try {
    const valore = JSON.stringify(_nonInviati);
    await prisma.parametro.upsert({
      where:  { chiave: NON_INVIATI_KEY },
      update: { valore },
      create: {
        chiave: NON_INVIATI_KEY,
        valore,
        descrizione: 'Comunicazioni WhatsApp non inviate per sessione assente (JSON)',
      },
    });
  } catch (err) {
    console.warn('[whatsapp-alert] salvataggio non inviati fallito:', err.message);
  }
}

async function _setAlertAt(iso) {
  try {
    const valore = iso || '';
    await prisma.parametro.upsert({
      where:  { chiave: ALERT_AT_KEY },
      update: { valore },
      create: { chiave: ALERT_AT_KEY, valore, descrizione: 'Ultimo alert email sessione WhatsApp scaduta (ISO)' },
    });
  } catch (err) {
    console.warn('[whatsapp-alert] salvataggio alert_at fallito:', err.message);
  }
}

/**
 * Registra una comunicazione non inviata e programma (se serve) l'email agli admin.
 * @param {{canale?: 'gruppo'|'utente', tipo?: string|null, destinatario?: string|null,
 *          message: string, motivo?: string, inCoda?: boolean}} voce
 */
async function registraNonInviato(voce) {
  await _load();
  const testo = String(voce?.message || '');
  _nonInviati.push({
    canale:       voce?.canale === 'utente' ? 'utente' : 'gruppo',
    tipo:         voce?.tipo || null,
    destinatario: voce?.destinatario || null,
    message:      testo.length > MESSAGE_MAX ? testo.slice(0, MESSAGE_MAX) + '…' : testo,
    motivo:       voce?.motivo || 'Sessione WhatsApp non attiva',
    inCoda:       !!voce?.inCoda,
    at:           new Date().toISOString(),
  });
  if (_nonInviati.length > MAX_NON_INVIATI) {
    _nonInviati = _nonInviati.slice(-MAX_NON_INVIATI);
  }
  _persist(); // fire-and-forget

  // Rete di sicurezza: se per qualche motivo l'evento di disconnessione non è
  // stato osservato, la sola presenza di comunicazioni non inviate programma l'alert.
  programmaAlert(voce?.motivo || 'Sessione WhatsApp non attiva', null);
}

async function getNonInviati() {
  await _load();
  return _nonInviati.map(v => ({ ...v }));
}

/**
 * Programma l'email agli admin (una sola volta per episodio).
 * Il motivo mantiene la causa radice (primo evento), lo stato viene aggiornato
 * con l'ultimo conosciuto fino all'invio.
 * @param {string} motivo
 * @param {string|null} stato  stato del client (INITIALIZING | QR_PENDING | DISCONNECTED)
 */
function programmaAlert(motivo, stato) {
  if (_inviataPerEpisodio) return;
  if (motivo && !_motivoPendente) _motivoPendente = motivo;
  if (stato) _statoPendente = stato;
  if (_timer) return;

  console.warn(`[whatsapp-alert] sessione non attiva (${_motivoPendente}) — email agli admin tra ${Math.round(NOTIFY_DELAY_MS / 1000)}s`);
  _timer = setTimeout(() => {
    _timer = null;
    const motivoInvio = _motivoPendente;
    const statoInvio  = _statoPendente;
    _motivoPendente = null;
    _statoPendente  = null;
    _inviaEmail(motivoInvio, statoInvio).catch(err => console.error('[whatsapp-alert] invio email fallito:', err.message));
  }, NOTIFY_DELAY_MS);
  if (typeof _timer.unref === 'function') _timer.unref();
}

/** Il client è di nuovo READY: annulla il timer e chiude l'episodio. */
async function sessioneRipristinata() {
  await _load();
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _motivoPendente = null;
  _statoPendente  = null;

  // Se non era ancora partita l'email ma ci sono state comunicazioni perse o in
  // attesa, la mandiamo comunque: l'admin deve sapere cosa non è passato.
  if (_nonInviati.length && !_inviataPerEpisodio) {
    await _inviaEmail('Sessione WhatsApp ripristinata', 'READY');
  }

  const daResettare = _inviataPerEpisodio || _nonInviati.length > 0;
  if (_nonInviati.length) {
    _nonInviati = [];
    _persist(); // fire-and-forget
  }
  _inviataPerEpisodio = false;
  // Episodio chiuso: un'eventuale nuova scadenza deve poter avvisare subito.
  if (daResettare) await _setAlertAt(null);
}

async function _adminsEmail() {
  return prisma.user.findMany({
    where:  { role: 'ADMIN', isActive: true },
    select: { email: true, nickname: true },
  }).catch(err => {
    console.error('[whatsapp-alert] lookup admin fallito:', err.message);
    return [];
  });
}

function _righeTabella(voci) {
  if (!voci.length) {
    return `<tr><td colspan="5" style="padding:10px;text-align:center;color:#6b7280;">Nessuna comunicazione registrata.</td></tr>`;
  }
  return voci.map(v => {
    const quando = new Date(v.at).toLocaleString('it-IT', { timeZone: 'Europe/Rome' });
    const stato  = v.inCoda
      ? '<span style="color:#92400e;">in coda — inviato alla riconnessione</span>'
      : '<span style="color:#b91c1c;font-weight:700;">NON inviato</span>';
    const dest   = v.canale === 'utente'
      ? `Utente ${v.destinatario || '?'}`
      : `Gruppo ${v.tipo || 'default'}`;
    const testo  = String(v.message || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/\n/g, '<br>');
    return `<tr>
      <td style="padding:6px 8px;white-space:nowrap;color:#6b7280;font-size:.78rem;">${quando}</td>
      <td style="padding:6px 8px;font-size:.8rem;">${dest}</td>
      <td style="padding:6px 8px;font-size:.78rem;max-width:320px;word-break:break-word;">${testo}</td>
      <td style="padding:6px 8px;font-size:.78rem;">${v.motivo || '—'}</td>
      <td style="padding:6px 8px;font-size:.78rem;white-space:nowrap;">${stato}</td>
    </tr>`;
  }).join('');
}

function _buildHtml(motivo, stato) {
  const voci    = _nonInviati;
  const inCoda  = voci.filter(v => v.inCoda).length;
  const persi   = voci.length - inCoda;
  const statoLbl = ETICHETTA_STATO[stato] || stato || '—';

  return `
    <h2 style="color:#b91c1c;margin-top:0;">⚠️ Sessione WhatsApp non attiva</h2>
    <p>La sessione del client WhatsApp non è autorizzata: le comunicazioni della lega
       <strong>non stanno partendo</strong>.</p>
    <p style="background:#fef2f2;border-left:4px solid #b91c1c;padding:10px 14px;margin:16px 0;">
      <strong>Motivo:</strong> ${motivo || 'sessione scaduta'}<br>
      <strong>Stato attuale del client:</strong> ${statoLbl}<br>
      <strong>Alert generato il:</strong> ${new Date().toLocaleString('it-IT', { timeZone: 'Europe/Rome' })}
    </p>
    <p><strong>${voci.length}</strong> comunicazioni registrate:
       ${inCoda} in coda (verranno inviate alla riconnessione),
       <strong>${persi}</strong> non inviate.</p>
    ${voci.length ? `<table border="1" cellspacing="0" style="border-collapse:collapse;width:100%;font-size:.82rem;">
      <thead>
        <tr style="background:#fef3c7;">
          <th style="padding:6px 8px;text-align:left;">Quando</th>
          <th style="padding:6px 8px;text-align:left;">Destinazione</th>
          <th style="padding:6px 8px;text-align:left;">Messaggio</th>
          <th style="padding:6px 8px;text-align:left;">Motivo</th>
          <th style="padding:6px 8px;text-align:left;">Esito</th>
        </tr>
      </thead>
      <tbody>${_righeTabella(voci)}</tbody>
    </table>` : ''}
    <p style="margin-top:18px;">
      <a href="${APP_URL}/admin/whatsapp"><strong>Vai a WhatsApp →</strong></a><br>
      Reinizializza il client, scansiona il QR e reinvia manualmente le comunicazioni perse.
    </p>`;
}

async function _inviaEmail(motivo, stato) {
  await _load();
  if (_inviataPerEpisodio) return;

  // Con le notifiche WhatsApp disattivate non c'è nulla da segnalare.
  let waAbilitato = true;
  try {
    const params = await require('./parametri.service').getAll();
    waAbilitato = params.whatsapp_enabled === 'true' || params.whatsapp_enabled === true;
  } catch { /* in caso di dubbio si notifica */ }
  if (!waAbilitato) {
    console.log('[whatsapp-alert] whatsapp_enabled non è true — email saltata');
    _inviataPerEpisodio = true;
    return;
  }

  const lastRow = await prisma.parametro
    .findUnique({ where: { chiave: ALERT_AT_KEY } })
    .catch(() => null);
  const lastTs = lastRow?.valore ? new Date(lastRow.valore).getTime() : 0;
  if (lastTs && Date.now() - lastTs < NOTIFY_MIN_INTERVAL_MS) {
    console.warn('[whatsapp-alert] email saltata: già inviata di recente per questo episodio');
    _inviataPerEpisodio = true;
    return;
  }

  const admins = await _adminsEmail();
  if (!admins.length) {
    console.warn('[whatsapp-alert] nessun admin attivo con email configurata — email saltata');
    _inviataPerEpisodio = true;
    return;
  }

  const subject = `🚨 WhatsApp non autorizzato — ${_nonInviati.length} comunicazioni non inviate`;
  const html    = _buildHtml(motivo, stato);
  for (const admin of admins) {
    await sendEmailTo(admin.email, subject, html, admin.nickname || 'Admin').catch(() => {});
  }
  console.log(`[whatsapp-alert] email inviata a ${admins.length} admin (${_nonInviati.length} comunicazioni)`);

  _inviataPerEpisodio = true;
  await _setAlertAt(new Date().toISOString());
}

module.exports = {
  registraNonInviato,
  programmaAlert,
  sessioneRipristinata,
  getNonInviati,
};
