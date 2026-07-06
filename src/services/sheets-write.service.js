// src/services/sheets-write.service.js
// Scrive dati sul foglio Google Sheets usando la Sheets API v4 con Service Account.
//
// Prerequisiti:
//   1. Creare un Service Account su Google Cloud Console con accesso al foglio.
//   2. Impostare in .env una delle seguenti variabili:
//        GOOGLE_SA_KEY_JSON={"type":"service_account","project_id":...}  (JSON inline)
//        GOOGLE_SA_KEY_FILE=/percorso/al/file/serviceaccount.json         (path file)
//   3. Condividere il foglio Google con l'email del Service Account
//      (es. my-sa@myproject.iam.gserviceaccount.com) con permesso "Editor".

'use strict';

const { google } = require('googleapis');
const prisma     = require('../lib/prisma');

const SHEET_ID   = process.env.SHEETS_ID || '1VQDWokZhWsj97ARkOQ-uAZVAUgNrlDC-xYdKnTxf9Zg';
const SHEET_NAME = 'TutteLeQuotazioni';
const SCOPES     = ['https://www.googleapis.com/auth/spreadsheets'];

/**
 * Carica e restituisce un client autenticato (GoogleAuth) dal Service Account.
 * Supporta credenziali inline (GOOGLE_SA_KEY_JSON) o da file (GOOGLE_SA_KEY_FILE).
 * @throws {Error} se nessuna credenziale è configurata
 */
function _getAuth() {
  if (process.env.GOOGLE_SA_KEY_JSON) {
    const credentials = JSON.parse(process.env.GOOGLE_SA_KEY_JSON);
    return new google.auth.GoogleAuth({ credentials, scopes: SCOPES });
  }
  if (process.env.GOOGLE_SA_KEY_FILE) {
    return new google.auth.GoogleAuth({ keyFile: process.env.GOOGLE_SA_KEY_FILE, scopes: SCOPES });
  }
  throw new Error(
    'Credenziali Google Service Account non configurate. ' +
    'Impostare GOOGLE_SA_KEY_JSON o GOOGLE_SA_KEY_FILE in .env.'
  );
}

/**
 * Legge tutti i giocatori attivi dal DB con l'ultima quotazione Transfermarkt.
 * Restituisce un array di righe (array of arrays) pronte per Sheets, inclusa
 * la riga di intestazione come prima riga.
 *
 * Colonne: A=Nome, B=RuoloEsteso, C=Ruolo, D=Squadra, E=Età, F=Valore
 */
async function _buildRows() {
  const giocatori = await prisma.giocatore.findMany({
    where:   { active: true },
    select: {
      nome:        true,
      ruoloEsteso: true,
      ruolo:       true,
      squadra:     true,
      eta:         true,
      quotazioni:  {
        orderBy: { createdAt: 'desc' },
        take:    1,
        select:  { valore: true },
      },
    },
    orderBy: [{ ruolo: 'asc' }, { nome: 'asc' }],
  });

  const header = ['Nome', 'RuoloEsteso', 'Ruolo', 'Squadra', 'Età', 'Valore'];

  const rows = giocatori.map(g => [
    g.nome        || '',
    g.ruoloEsteso || '',
    g.ruolo       || '',
    g.squadra     || '',
    g.eta         != null ? g.eta : '',
    g.quotazioni[0]?.valore != null ? Number(g.quotazioni[0].valore) : '',
  ]);

  return [header, ...rows];
}

/**
 * Aggiorna il foglio "TutteLeQuotazioni":
 *   1. Pulisce le colonne A:F
 *   2. Scrive header + dati (ultimo scraping)
 *
 * @returns {{ righe: number, ok: boolean }}
 */
async function writeQuotazioniToSheet() {
  const auth   = _getAuth();
  const sheets = google.sheets({ version: 'v4', auth });

  // 1. Ripulisce le colonne A:F (tutto il foglio)
  await sheets.spreadsheets.values.clear({
    spreadsheetId: SHEET_ID,
    range:         `${SHEET_NAME}!A:F`,
  });

  // 2. Costruisce le righe dal DB
  const values = await _buildRows();

  // 3. Scrive a partire da A1
  await sheets.spreadsheets.values.update({
    spreadsheetId:     SHEET_ID,
    range:             `${SHEET_NAME}!A1`,
    valueInputOption:  'USER_ENTERED',
    requestBody:       { values },
  });

  return { ok: true, righe: values.length - 1 }; // -1 per l'header
}

module.exports = { writeQuotazioniToSheet };
