# myfanta-app — Contesto per Claude Code

## Cos'è
App web privata per la gestione di una lega di fantacalcio italiana.
Gestisce: rose, contratti, mercato P2P, aste, finanze, rinnovi, svincoli/tagli, rollover di fine stagione.

## Stack
- **Runtime**: Node.js (CommonJS), Express 5
- **View**: EJS (server-side rendering, CSS inline, niente bundler)
- **ORM**: Prisma 7 + `@prisma/adapter-pg` → PostgreSQL (hosted su Render, Frankfurt)
- **Auth**: JWT in cookie httpOnly + bcryptjs
- **Scraping quotazioni**: Playwright headless (Transfermarkt)
- **Email**: Nodemailer
- **Cron**: node-cron
- **Export**: ExcelJS

## Come si avvia
```bash
npm run dev       # sviluppo (nodemon)
npm start         # produzione
npm run build     # prisma generate + install Playwright chromium
```

## Variabili d'ambiente
File `.env` (locale, non versionato). Template in `.envpublic`.
Chiavi principali: `DATABASE_URL`, `JWT_SECRET`, `SHEETS_ID`, `NODE_ENV`, `PORT`.

## Struttura src/
```
src/
├── server.js           # entry point
├── app.js              # bootstrap Express, middleware, mount routes
├── routes/             # auth, admin, fanta, mercato, nomination, notifiche, offerta-asta, profile
├── controllers/        # un file per feature
├── services/           # logica di business riusabile
├── middleware/         # auth.middleware.js (requireAuth, requireAdmin, impersonazione)
├── lib/prisma.js       # client Prisma condiviso (singleton)
├── utils/
└── views/
    ├── admin/          # template EJS area admin
    └── fanta/          # template EJS area presidente
```

## Configurazione runtime
**Non esiste una cartella `config/`.**
I parametri di stagione (salary cap, date apertura mercati, limiti rosa, percentuali P2P, ecc.)
vivono nella tabella `parametri` del DB, gestita via `/admin/parametri`.

## Modelli Prisma principali
`User`, `FantaTeam`, `SituazioneFinanziaria`, `Giocatore`, `Quotazione`,
`Contratto`, `RosaGiocatore`, `PropostaRinnovo`, `TrattativaMercato`,
`RichiestaTaglio`, `Nomination`, `OffertaAsta`, `PropostaContrattoAsta`,
`Prelazione`, `MovimentoFinanziario`, `Log`, `Parametro`, `SnapshotFinanziario`,
`NotificaBanner`, `PremioErogato`.

## Convenzioni chiave
- Ogni operazione finanziaria passa per `finanze.service.js` (`modificaCreditiTeam` + `CAUSALI`)
- Audit trail sempre via `log.service.js` (AsyncLocalStorage per impersonazione admin)
- Notifiche banner create con `notifiche.service.js`
- Le offerte P2P usano prezzi derivati da parametri DB, mai hardcoded
- Il mercato P2P ha una logica complessa di validazione slot rosa (InRosa/FuoriRosa/U21) per ruolo

## Script utili
```bash
npm run prisma:migrate    # apply migrations
npm run prisma:studio     # UI DB
npm run db:backup-prod    # backup da Render
```

## Deploy
Tramite script SSH2 in `scripts/`. DB su Render (PostgreSQL Frankfurt).

---

## Gotcha tecnici e convenzioni scoperte in sessione

### Prisma client
- Il client singleton in `src/lib/prisma.js` ha un'estensione `result` che converte
  automaticamente `dataStipula` e `dataFine` (Contratto) da `Date` a stringa `"MM-YYYY"`,
  e `dataDecorrenza` (TrattativaMercato) idem. **Non fare `new Date(c.dataFine)`** — è già una stringa.
- Per script one-off fuori dall'app usare `@prisma/client` direttamente con adapter PrismaPg:
  ```js
  require('dotenv').config();
  const { PrismaClient } = require('@prisma/client');
  const { PrismaPg } = require('@prisma/adapter-pg');
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  ```
- La tabella `users` nel DB si chiama **`fantapresidenti`** (non `users`). Usare questo nome nelle query SQL raw.

### Mercato P2P — Trasferimenti differiti (COMPLETED_DEFERRED)
- Nei trasferimenti con `dataDecorrenza` futura, il contratto dell'acquirente viene
  **pre-creato con `valido=false`** e i crediti NON si muovono finché il job non attiva la trattativa.
- Il contratto del venditore rimane `valido=true` finché il job non lo invalida.
- **Bug corretto (2026-07-26)**: era possibile vendere lo stesso giocatore due volte in tempi diversi
  perché `creaOfferta` non controllava se il venditore aveva già una trattativa `COMPLETED_DEFERRED`
  o `PENDING` attiva per lo stesso giocatore. Fix: doppio check in `creaOfferta` e `rispondiOfferta`
  in `src/controllers/mercato.controller.js`.
- **Bug corretto (2026-07-26)**: `annullaContratto` in `admin.controller.js` falliva silenziosamente
  per contratti differiti (`valido=false`) perché cercava movimenti SF che non esistono ancora.
  Fix: se il contratto ha `valido=false` e c'è una trattativa `COMPLETED_DEFERRED` collegata,
  elimina contratto + rigetta trattativa senza rollback SF.

### Mercato P2P — spostamento per slot ruolo pieno
- Se lo slot del ruolo InRosa è esaurito, `creaOfferta` (`src/controllers/mercato.controller.js`)
  permette di liberare lo slot spostando un InRosa dello **stesso ruolo** in **FuoriRosa**
  (`spostamentoFuoriRosaId`) o in **U21** (`spostamentoU21Id`, solo se età ≤ 21 e slot U21 libero).
- I due campi sono salvati su `TrattativaMercato` e applicati in `_eseguiTransferimento`
  (immediato) e `attivaTrattativeDifferite` (differito).
- Lato UI: `src/views/mercato/invia-offerta.ejs` sezione `sposta-section` con doppia opzione;
  il server risponde `roleFull: true` + `u21Libero` quando serve lo spostamento.

### Cadenza scraping Transfermarkt (feature 2026-09-10)
- Il job `cron-sync-tm.job.js` gira **ogni giorno alle 03:00** (`0 3 * * *`) ma esegue lo scraping solo
  se è trascorso l'intervallo configurato: servizio `src/services/sync-tm-cadence.service.js`.
- Parametri DB: `sync_tm_giorni_mercato` (default **1**, in finestra estivo/invernale),
  `sync_tm_giorni_fuori` (default **4**, fuori finestra), `sync_tm_last_run` (timer ISO, gestito dal job).
- In finestra = mercato ESTIVO o INVERNALE aperto (`mercato_estivo_*` / `mercato_invernale_*`, confronto
  GG-MM). Quando la cadenza non è soddisfatta il job esce **senza** scraping, email e WhatsApp.
- Esecuzione manuale (“Avvia ora” in `/admin/cron-jobs`) → `runNow(id, { ignoraCadenza: true })`:
  bypassa il guard e aggiorna il timer. (Non usare `force`: `rosa-mod-alert.job.js` usa già `force`.)
- Config in **Admin → Parametri → “Cadenza Scraping Quotazioni”**; l'anteprima giornaliera delle 09:00
  (`cron-anteprima-giornaliera.job.js`) usa lo stesso `getStato(domani)` per mostrare il sync di domani.

### Prelazione / riscatto-rientro
- `checkRientriAndNotify` in `src/services/riscatto-rientro.service.js` notifica i presidenti
  quando un giocatore torna in Serie A.
- **Regola prelazione (aggiornata 2026-09-08)**: la prelazione scatta se valgono TUTTE queste
  condizioni:
  1. il giocatore rientra in Serie A (inattivo → attivo, rilevato dallo scraping);
  2. il contratto è INATTIVO (`valido=false`);
  3. NON esiste un altro contratto in essere (`valido=true`) con un altro presidente
     (cioè il giocatore non è stato venduto/ad oggi non è di proprietà di nessuno);
  4. la scadenza del contratto (`dataFine`) è successiva ad oggi di **almeno 4 mesi**
     (`MESI_RESIDUI_MIN`, costante nel service; filtro a livello DB `dataFine >= oggi + 4 mesi`).
  **NON si filtra su `destinazione`**: quel campo non è rilevante per il diritto di prelazione.
- **Bug validazione Prisma (2026-09-08)**: `destinazione: { in: [null, 'Scaduto'] }` (e anche
  `OR: [{destinazione: null}, …]`) non sono validi per il client Prisma del progetto → la query
  lanciava sempre e la prelazione al rientro NON veniva MAI creata (errori ingoiati dai `.catch`).
  Con la regola sopra il filtro per destinazione è stato rimosso del tutto.
- **Auto-sync (2026-09-08)**: `checkRientriAndNotify` ora viene chiamato anche dallo scraping
  automatico. `sync-quotazioni.service.js` accumula i "rientrati" (inattivi→attivi,
  `!existing.active`) e li espone in `stats.rientrati`; il job `cron-sync-tm.job.js` dopo il sync
  chiama `checkRientriAndNotify(stats.rientrati)`. Prima il rientro era gestito solo dal sync manuale
  `importTransfermarkt`. Nota: si rileva solo nel run della transizione inattivo→attivo (i già attivi
  non vengono ri-rilevati).
- **Caso reale (2026-09-08)**: Belghali (#712, Torino) è rientrato il 02/09/2026. Il suo contratto
  #231 (Giulio, BOrdello e PEcorina) era stato svincolato-inattivo il 04/07/2026 (rimborso 7M) ma ha
  `dataFine` 01/07/2027 (≥ +4 mesi) e nessun altro contratto attivo → PRELAZIONE valida. Create
  prelazione #4 + proposta #2 PENDING (scadenza 15/09/2026, prezzo riscatto 12 = valTM).

### Nomi tabelle DB (raw SQL)
| Modello Prisma        | Tabella reale              |
|-----------------------|---------------------------|
| User                  | fantapresidenti            |
| FantaTeam             | fanta_teams                |
| Contratto             | contratti                  |
| TrattativaMercato     | trattative_mercato         |
| SituazioneFinanziaria | situazione_finanziaria     |
| Log                   | log_azioni                 |
| NotificaBanner        | notifiche_banner           |
| Prelazione            | prelazioni                 |
| RosaGiocatore         | rosa_giocatori             |
| MovimentoFinanziario  | movimenti_finanziari       |

### rosa_giocatori — sincronizzazione obbligatoria con contratti
- La tabella `rosa_giocatori` deve sempre restare allineata con i contratti `valido=true`.
  Un contratto Acquisto valido senza riga in `rosa_giocatori` fa apparire il giocatore nella rosa
  col ruolo corretto ma non viene contato nei limiti di slot per ruolo (portieri max 3, ecc.).
- **Bug corretto (2026-08-13)**: `saveNuovoContratto` (admin), `finalizeRinnovi` (rinnovi),
  `fine-stagione rinnovi APPROVED` e `annullaContratto` non gestivano `rosa_giocatori`.
  Fix: ogni operazione su contratti ora fa upsert/delete su `rosa_giocatori` nella stessa tx.
- **Bug corretto (2026-08-26)**: `approveSvincoliInattivi` (svincolo giocatori inattivi da
  `/admin/svincoli-inattivi`) invalidava il contratto ma non eliminava `rosa_giocatori` →
  lasciava righe ORPHAN_ROSA che occupavano slot di rosa bloccando il mercato P2P.
  Fix: `tx.rosaGiocatore.deleteMany` nella stessa tx. Pulizia dati: `scripts/fix-svincoli-orphan-rosa.js`.
- Script di diagnosi in `scripts/_archivio/check-tutte-rose.js` e fix in `fix-tutte-rose.js`.
- Per verificare disallineamenti: contratti `valido=true` senza riga rosa = `MISSING_ROSA`;
  righe rosa senza contratto valido = `ORPHAN_ROSA`.

### Parametri — conversione "1" → numero (bug lock modifica-rosa)
- `parametriService.getAll()` in `src/services/parametri.service.js` converte i valori
  numerici: `map[key] = isNaN(num) ? valore : num`. Un parametro con valore `"1"` diventa
  **numero 1** in cache.
- **MAI confrontare `params[key] === "1"`** (stringa): non matcherà mai. Usare
  `Number(params[key]) === 1` oppure leggere direttamente dal DB con
  `prisma.parametro.findUnique` e confrontare il raw `'1'`.
- I check con `=== '1'` in `nomination.controller.js` sono CORRETTI perché lì il valore
  arriva da query Prisma dirette (stringa), non da `getAll()`.

### Lock modifica-rosa (`rosa_mod_salvata_<fantaTeamId>`)
- **Bug corretto (2026-08-16)**: il lock esisteva ma non veniva mai rilevato (mismatch
  stringa/numero sopra). Fix: i guard server-side in `showModificaRosa`/`saveModificaRosa`
  (`src/controllers/fanta.controller.js`) leggono il lock **direttamente dal DB** +
  `Number(...) === 1`; la sidebar usa `rosaModBloccata` in `auth.middleware.js`; la
  dashboard mostra "✅ Rosa già salvata" (`rosaModBloccata` in `showDashboard`).
- `saveParametroRoseMod` (admin parametri) resetta tutti i lock `rosa_mod_salvata_*`.

### SnapshotFinanziario — dati storici
- 30 snapshot storici (2017-2024) importati con `trigger='storico'` da foglio Google Sheets.
  Script: `scripts/_archivio/import-storico-patrimoni.js`.
- Il grafico "Evoluzione Patrimonio" usa `snapshotsTutti` (tutti gli snapshot, ASC) caricato
  con `listSnapshots(null)`; KPI e delta usano solo la stagione corrente.
- Le righe storiche hanno `fantaTeamId=null` e `sfId=null`: il match nel trend personale
  avviene per `nomePresidente` (aggiunto in `sfRecord.select`).

### WhatsApp — coda e sessione
- Coda messaggi senza TTL: i messaggi restano finché il client non torna READY (persistiti su DB).
- Il watchdog NON reinizializza Chrome se il client è in `QR_PENDING` (evita loop inutile).
  Reinit automatico solo per `INITIALIZING` (stuck >5 min) e `DISCONNECTED`.
- La sessione è gestita da `LocalAuth` in `./whatsapp-session/session-default/`: dopo la prima
  scansione QR non serve ri-autenticarsi ai riavvii successivi del server.

### Sostituzione dopo svincolo (buco in rosa) — `SostituzioneSvincolato`
- **Feature (2026-08-29)**: quando lo svincolo di un giocatore inattivo (uscito dalla Serie A,
  approvato in `/admin/svincoli-inattivi`) crea un "buco" nei 25 in rosa, il presidente viene
  notificato (banner/email secondo preferenze, tipo notifica `svincolo_sostituzione`) con link a
  "La mia Rosa", dove una Tile permette di promuovere un sostituto dello **stesso reparto** da
  FuoriRosa/U21.
- **Definizione di "buco"**: i "25 in rosa" sono gli slot **InRosa** (`rosa_giocatori.categoria='InRosa'`),
  NON il totale contratti. In DB `rosa_max_giocatori` e `rosa_min_giocatori` valgono entrambi `25`.
  Il buco esiste se `InRosa < rosa_min_giocatori` **dopo** lo svincolo.
- **Condizione di creazione**: `approveSvincoliInattivi` cattura `eraInRosa` (categoria del giocatore
  PRIMA dello svincolo) e chiama `creaSostituzioneSvincolato` in `src/services/sostituzione-svincolato.service.js`.
  Se il giocatore era FuoriRosa → nessun buco nei 25 → nessuna sostituzione/notifica (es. Miretti e
  Morata erano FuoriRosa; Zappa era InRosa → crea sostituzione).
- **Flusso UI**: Tile su `src/views/fanta/rosa-dettaglio.ejs` (solo owner) → POST
  `/fanta/rose/sostituzioni/:id/promuovi` (promuove il sostituto in InRosa e risolve) o
  `/fanta/rose/sostituzioni/:id/ignora` (stato `IGNORED`). Stato: `PENDING` → `RESOLVED`/`IGNORED`.
- **WhatsApp promozione**: dopo la promozione, `promuoviSostituto` invia al **gruppo acquisti P2P**
  (`acquisto_p2p`) il messaggio
  "🔁 Sostituzione dopo svincolo! Il presidente *X* ha sostituito il giocatore svincolato *Y*
  con *Z* che era FuoriRosa/U21".
- **Tabella DB**: `sostituzioni_svincolato`. Modello Prisma `SostituzioneSvincolato`.
- **WhatsApp svincoli**: `sendSvincoloInattivoWa` invia al gruppo `acquisto_p2p` (lo stesso degli
  acquisti P2P). Nella stessa approvazione il messaggio viene **deduplicato per giocatore**
  (preferito il contratto Acquisto/proprietario con rimborso), così per un calciatore con più
  contratti (proprietà + prestito) parte un solo messaggio.
- **Nota migrations (2026-08-29)**: la storia migrations è "rotta" localmente — manca la CREATE di
  `trattative_mercato` (le ALTER la referenziano). `prisma migrate dev` fallisce sulla shadow DB.
  Workaround: creare la cartella migration a mano, applicare il SQL con `prisma db execute --file`,
  marcare con `prisma migrate resolve --applied <name>` e poi `prisma generate`.
