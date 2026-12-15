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
- La sessione è gestita da `LocalAuth` in `./whatsapp-session/session/` (nessun `clientId` → cartella
  `session`, non `session-default`): dopo la prima scansione QR non serve ri-autenticarsi ai riavvii
  successivi del server.
- **Bug corretto (2026-11-22) — "non riesce più a inizializzare la sessione"**: se un browser
  (`msedge.exe`, unico disponibile sul server: Chrome non è installato) resta vivo dopo un riavvio
  o un crash del node server, tiene il `lockfile` del profilo e ogni avvio fallisce con
  `The browser is already running for ...whatsapp-session\session`. Il vecchio `_killBrowserProcess`
  usava `wmic`, **assente su questo Windows** → il kill non avveniva mai e `resetSession()` moriva con
  `EPERM` sul `rmSync` della cartella, lasciando il client bloccato per sempre.
  Ora in `whatsapp.service.js`: `_browserPids()` trova i processi via `Get-CimInstance Win32_Process`
  (execFileSync, no shell quoting), `_cleanupZombieBrowsers()` li termina **prima** di ogni
  `initWhatsApp()` e rimuove `lockfile`/`SingletonLock` solo se nessun processo tiene il profilo;
  `resetSession()` attende la chiusura, ritenta la cancellazione 5 volte e in fallback svuota il
  profilo. Lo stato espone `lastError`, mostrato in `/admin/whatsapp` quando è `DISCONNECTED`.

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
- **Applicare una migration da qui (2026-10-28)**: in questa cartella `DATABASE_URL` punta a
  `localhost:5432`, che esiste **solo sul server** → da qui non si connette. Il DB di produzione è su
  `fantaserver` (PostgreSQL 18) raggiungibile via SSH. Usare:
  `node scripts/db-exec-prod.js prisma/migrations/<nome>/migration.sql --migration-name <nome>`
  (apre il tunnel SSH come `backup-db.js`, applica lo SQL in transazione e registra la riga in
  `_prisma_migrations` con `applied_steps_count = 0`, cioè come `migrate resolve --applied`).
  `--dry-run` esegue e fa ROLLBACK, `--force` riapplica. La migration è idempotente rispetto al
  registro: se già presente esce senza fare nulla.

### Svincolo automatico giocatori inattivi — U21 eleggibili (2026-10-28)
- `/admin/svincoli-inattivi` (`listSvincoliInattivi` + `approveSvincoliInattivi` in `admin.controller.js`)
  considera **tutti** i contratti `valido=true` su giocatori `active=false`: il filtro che escludeva gli
  slot U21 e il guard "contratto protetto" sono stati rimossi. Lo svincolo di un U21 libera lo slot U21
  e **non** crea un buco nei 25 InRosa (quindi nessuna `SostituzioneSvincolato`). È una scelta
  dell'admin: il presidente può anche lasciare il giocatore inattivo nel suo slot U21.
- **Rimborso = ultima quotazione disponibile**: si usa `giocatori.valore` (lo scraping inattiva il
  giocatore con `active=false` ma **non azzera** il valore) con fallback sulla riga più recente di
  `quotazioni` se `valore` è null/0; si somma lo stipendio annuale (`contratto.importoOperazione`).
  Solo i contratti `Acquisto` generano rimborso.
- La pagina mostra la colonna **Categoria** (In Rosa / Fuori Rosa / U21) per distinguere i casi.

### Esuberi / slot rosa — slot "in arrivo" dall'asta
- **Bug corretto (2026-09-16)**: con rosa esattamente piena (32/32) e un acquisto vinto all'asta
  in attesa di conferma, `/fanta/esuberi` diceva "Nessun esubero" (vicolo cieco): l'esubero era
  `max(0, contrattiValidi - maxTotale)`, quindi 0 a rosa *esattamente* piena, mentre
  `confermaProposta` blocca già a `totale >= maxTotale` (serve uno slot libero PRIMA di confermare).
- **Regola**: `esubero = max(0, contrattiAcquistoValidi + slotInArrivo - maxTotale)` dove
  `slotInArrivo` = `PropostaContrattoAsta` del team con `status='PENDING'` (helper
  `_slotInArrivo()` in `src/controllers/richiesta-taglio.controller.js`).
- Le richieste di taglio già `PENDING`/`CONDIZIONALE` scalano l'esubero (`esuberoDaRichiedere`).
- Le offerte P2P **non** si contano: alla creazione dell'offerta a rosa piena viene già creata
  una `RichiestaTaglio` collegata alla trattativa (`taglioContrattoId` in `creaOfferta`).
- `maxTotale` = `rosa_max_giocatori + rosa_max_fuorirosa + rosa_max_under21` (25+5+2 = 32).
  I contratti `Acquisto valido=true` e le righe `rosa_giocatori` devono coincidere (verificato).

### Mercato P2P a rosa piena — dichiarazione taglio (tutte le categorie)
- **Bug corretto (2026-09-16)**: la dichiarazione `taglioContrattoId` era gestita **solo** nel ramo
  `categoriaProposta === "InRosa"` di `creaOfferta`. Per destinazioni **FuoriRosa/U21** il ramo
  rispondeva sempre `{ rosaColma: true }` ignorando la dichiarazione → la sezione taglio della pagina
  si apriva ma ogni reinvio dava lo stesso errore: **vicolo cieco**, richiesta di taglio mai creata.
- Helper condivisa: `_validaTaglioDichiarato()` in `src/controllers/mercato.controller.js`
  (ownership, regole NON_RINNOVO, popola `req._taglioContrattoId/_taglioGiocatoreId/_taglioTipo/
  _taglioCategoria/_taglioStessoRuolo`).
- **Regola**: a `totale >= maxTotale` il taglio **IMMEDIATO** deve liberare la stessa **categoria**
  di destinazione; se la destinazione è InRosa e il tagliato è dello **stesso ruolo**, lo slot ruolo
  è già libero → nessuno spostamento richiesto. Con taglio **differito** (FINE_STAGIONE/NON_RINNOVO,
  solo offerte a decorrenza futura) nessun vincolo categoria.
- A 32/32 tutte le categorie sono necessariamente piene (25+5+2 = 32): lo "spostamento" InRosa→FR/U21
  era quindi *sempre* impossibile → il ramo InRosa è sbloccato solo dal taglio stesso-ruolo.
- Guard: offerta **immediata** (`isDecorrenzaImmediata(dataDecorrenza)`) + taglio differito → 400.
- La tendina taglio in `src/views/mercato/invia-offerta.ejs` mostra `[ruolo · categoria]`.
- Il blocco del venditore resta `rispondiOfferta` (`richiestaTaglio` PENDING sulla trattativa).

### Statistiche impatto aggiornamento TM (feature 2026-09-24)
- Tab **"🔄 Impatto Aggiornamento TM"** in `/fanta/statistiche` (`?tab=scraping&run=<ISO inizio run>`),
  servizio `src/services/scraping-stats.service.js`.
- I run di scraping **non** hanno una tabella: si ricostruiscono dalle righe di `quotazioni`
  raggruppate per gap → due righe a distanza ≤ 120 min = stesso run. Il job automatico gira con
  `skipUnchanged: true`, quindi le righe di un run coincidono con le variazioni di quel run.
- Valore "prima" di un giocatore = ultima `quotazione` precedente all'inizio del run
  (`DISTINCT ON ("giocatoreId") … ORDER BY "createdAt" DESC`). Se manca, il Δ è sconosciuto.
- Valore rosa = somma di `giocatori.valore` dei contratti `valido=true` (Acquisto **e** Prestito),
  deduplicati per giocatore; `prima = dopo − ΣΔ` dei giocatori variati.
- I giocatori **senza contratto valido** (non in rosa a nessun presidente) sono **esclusi** dalle liste
  e da tutti i conteggi: restano solo in `kpi.esclusiSenzaRosa` / `kpi.deltaEsclusi` (nota informativa).
  `variazioni` = righe del run (143), `tesseratiCoinvolti` = di cui in rosa (81).
- **Niente selettore del run**: `_scegliRun()` prende l'ultimo run (1) fuori finestra di mercato con
  ≥ `SOGLIA_VARIAZIONI_TM` (50) variazioni, (2) con ≥ 50 variazioni, (3) in assoluto. `?run=<ISO>` forza
  un run specifico (`selezione.auto=false`).
- **Plusvalenza/Minusvalenza Reale** = `valore attuale − contratti.prezzoAcquisto` (prezzo pagato, NON
  `valoreGiocatore` = quotazione TM al momento dell'acquisto): per giocatore nelle liste (cr + %) e come
  totali di lega in `kpi.plusRealeTot`/`minusRealeTot`. Chi non ha `prezzoAcquisto` → `—` ed escluso dai
  totali (`kpi.senzaPrezzoN`).
- Dati calcolati **solo** con `?tab=scraping` (caricamento lazy) per non appesantire la pagina.
- Il nome della tab/sezione UI è **"🔄 Impatto Aggiornamento TM"** (nomi interni restano `scraping*`).
- **Testi "sul campo"**: `body` ha la foto `/public/images/campo.jpg` come sfondo, le `.card` sono
  bianche. I testi fuori dalle card (intestazione sezione, nota, label delle tab in
  `statistiche.ejs`) vanno tenuti **bianchi** con `text-shadow` (classi `.imp-on-bg`/`.imp-muted`),
  altrimenti grigio-su-foto è illeggibile. NB: il JS `activate()` delle tab salta gli elementi senza
  `data-tab` (l'anchor della tab scraping tiene la classe `active` renderizzata dal server).

### Taglio di un contratto — REGOLA PENALE (centralizzata 2026-09-24)
- **Regola di lega**: **1 anno residuo → 0 penali, nessun recupero dello stipendio**;
  **2+ anni residui → 1 annualità di stipendio per OGNI anno oltre il primo**
  (2 anni → 1 stipendio, 3 anni → 2 stipendi). `stipendio` = `contratto.importoOperazione`.
- Implementazione UNICA: `calcolaPenaleTaglio(contratto)` in `src/utils/contractUtils.js`
  (insieme a `getRemainingContractYears`, che gestisce la "regola di Giugno").
  **Non reimplementare la formula nei controller.**
- Taglio atomico condiviso: `eseguiTaglioCore(contrattoId, userId, opts)` in
  **`src/services/taglio.service.js`** (contratto `valido:false` + delete riga rosa + penale via
  `CAUSALI.PENALE_TAGLIO` + aggiornamento SF `valoreRose`/`giocatoriTesserati` + log con rollbackSQL).
  `controllers/contratti.controller.js` riesporta `_eseguiTaglioCore` per retro-compatibilità.
- `opts` utili: `tx` (transazione esterna, es. da `acquisti-differiti.service.js`),
  `contratto` (già caricato), `destinazione` (default 'Svincolato'), `checkCapienza:false`
  (addebita anche a crediti insufficienti), `tipoTaglio`, `extraLog`.
- Usato da: taglio diretto (`/fanta/contratti/:id/taglia`), approvazione richieste di taglio,
  attivazione degli acquisti a mercato chiuso.

### Prezzo base dell'asta = valore BLOCCATO alla nomination (`nominations.valoreNomina`)
- **Regola**: chi nomina un giocatore fissa il **prezzo base** dell'asta alla quotazione di quel
  momento. Lo scraping successivo **non** lo cambia (né in su né in giù).
- Colonna `nominations.valoreNomina` (Decimal, nullable) valorizzata **all'invio delle nomination**
  (`nomination.controller.js`, letta dal DB dentro la tx). Per le nomination pre-feature è stato
  fatto un backfill dall'ultima `quotazione` precedente a `nomination.createdAt`.
- **Dove si usa** (`valoreNomina ?? giocatore.valore`): offerte virtuali dei nominanti senza offerta
  in `showMieNominations`, `showAssegna`, `applyAssegna`; lista offerte e card in `nominations.ejs`
  (`data-valore`, auto-inclusione del nominante); `showStoricoAste`.
- **Dove NON si usa** (resta la quotazione corrente): stipendio (`valTM` all'assegnazione, alla
  decorrenza per gli acquisti a mercato chiuso) e tiebreaker VMR.
- Caso reale: Drobnic nominato il 20/09 a 0.80, scraping del 24/09 → 1.80. Con il valore bloccato
  Giulio (1.62 crediti) **vince** a 0.80; con la quotazione attuale veniva scartato (DROP).

### Acquisti a mercato CHIUSO → differiti al 01/01 (feature 2026-09-24)
- Regolamento Art. 20: fuori dalle sessioni standard l'acquisto è **perfezionato all'apertura**.
- `src/services/mercato-sessioni.service.js` → `decorrenzaAcquisto(params, data)`:
  `{ differita, decorrenza, etichetta, finestre }`. Delega a `sync-tm-cadence.finestreMercato`.
  Es.: asta 21/09/2026 → decorrenza **01/01/2027**; asta in finestra → `differita:false`.
- **Assegnazione** (`asta-assignment.controller.js` `applyAssegna`): se differita scrive
  `proposta.differitaAl` e scala **solo il prezzo** (`stipendio = 0`, nessun contratto/rosa).
  ⚠️ `computeAssignments` (simulazione budget che decide i **vincitori**) va chiamato con
  `stipendioPct = 0` quando `sessione.differita` (`stipendioPctSim`), altrimenti scarta
  acquirenti che possono pagare il solo cartellino.
- **Conferma** (`proposte-asta.controller.js` `confermaProposta`): la dichiarazione si fa nella
  **guida** `/fanta/proposte-asta/:id/prepara` (`showPrepara`) e viene validata sullo **stato finale**
  della rosa (`services/proposta-mosse.service.js`); stato → `ACCEPTED_DEFERRED`, nessun movimento
  finanziario. `processExpiredProposte` gestisce il caso scaduto senza rosa.
- **Attivazione** (`acquisti-differiti.service.js` + job `acquisti-differiti`, `30 5 * * *`):
  applica il taglio (via `services/taglio.service.js` → **penale di lega inclusa**: 1 annualità di
  stipendio per ogni anno oltre il primo, `checkCapienza:false` perché il taglio è obbligatorio),
  stipendio = ultima `quotazione.valore` × pct (10% estiva / 5% invernale) via
  `CAUSALI.ATTIVAZIONE_DIFFERITO` — anch'esso con `checkCapienza:false` (il prezzo è già stato
  pagato all'aggiudicazione: con crediti a zero l'attivazione fallirebbe ogni giorno),
  crea contratto (`dataStipula = MM-YYYY` decorrenza) + riga
  rosa → `ACTIVATED`/`RELEASED`.
- UI: `src/views/fanta/proposte-asta.ejs` (card con bottone “🧭 Prepara l'acquisto” → guida),
  `src/views/fanta/rosa-dettaglio.ejs` (blocco “🔒 Comprati a mercato chiuso” con la
  penale del taglio dichiarato + badge `✂ taglio 01/01`), dato `acquistiDifferiti`
  calcolato in `showRosaDettaglio` (`fanta.controller.js`).
- **Visibilità agli altri presidenti**: sezione *“🔒 Giocatori In Rosa a <data>”* dopo gli U21 sia in
  `rosa-dettaglio.ejs` (rosa del team) sia in **`rose.ejs`** (pagina Rose, `showRose` → `team.inArrivo`
  + `decorrenzaLabel`); badge **“🏆 Aggiudicato a <team>”** in Lista Giocatori
  (`acquistiInArrivoByGiocatore` in `showListaGiocatori`); pagina pubblica
  **`/fanta/acquisti-mercato-chiuso`** con la tabella di lega (voce sidebar “🔒 Mercato Chiuso”).
- Il PREZZO è già stato pagato al momento dell'aggiudicazione.
- La penale del taglio è quella di lega (vedi sezione "Taglio di un contratto") e viene
  addebitata all'attivazione con causale `PENALE_TAGLIO`.

### Svincoli di giocatori inattivi alla decorrenza di un acquisto a mercato chiuso (feature 2026-11-29)
- **Problema**: a rosa piena (25/5/2) un acquisto differito entrava solo **tagliando** un giocatore
  attivo (penale di lega), mentre in rosa possono esserci giocatori **inattivi** (fuori Serie A) il cui
  svincolo è previsto **con rimborso**.
- **Mosse dichiarate** nella tabella `proposta_mosse_rosa` (modello `PropostaMossaRosa`, migration
  `20261129120000_proposta_mosse_rosa`), una riga per mossa e per proposta:
  - `tipo='SVINCOLO'` + `contrattoId` → svincolo di un giocatore **inattivo** (`giocatori.active=false`),
    eseguito alla decorrenza con `src/services/svincolo-inattivo.service.js` (causale `SVINCOLO_RIMBORSO`);
  - `tipo='SPOSTAMENTO'` + `giocatoreId`/`aCategoria` → spostamento interno:
    **`aCategoria='U21'`** (da InRosa/FuoriRosa, età ≤ 21) oppure **`aCategoria='FuoriRosa'`**
    (solo da InRosa) per liberare un posto *In Rosa* e far entrare lì l'acquisto
    (es. Osmajic è A e In Rosa ha 6/6 attaccanti: serve un A che scenda in Fuori Rosa).
- **RIMBORSO SVINCOLO** = ultimo `giocatori.valore` (fallback ultima `quotazioni`) **+ quota stipendio**
  (`calcolaRimborsoStipendio`: 100% in sessione estiva, 50% in invernale). Nessuna penale. Solo i
  contratti `Acquisto` rimborsano. Come lo svincolo admin **non** tocca `valoreRose`/`giocatoriTesserati`.
- **Validazione** (`src/services/proposta-mosse.service.js` → `validaMosse`): proiezione sullo stato
  finale con `src/services/rosa-slots.service.js` (`applicaOperazioni` + `validaStatoFinale`). Blocca
  le combinazioni che alla decorrenza farebbero finire l'acquisto in `RELEASED` (InRosa 26/25, P 4/3,
  FuoriRosa 6/5…).
- **Attivazione** (`src/services/acquisti-differiti.service.js` `_attiva`, stessa transazione):
  `0) svincoli → 0b) spostamenti → 1) taglio → 2) stipendio → 3) contratto → 4) inserimento in rosa`.
  Gli svincoli sono **saltati** se il giocatore nel frattempo è tornato in Serie A
  (`eseguiSvincoloInattivoCore` lancia e la mossa viene annotata come `SALTATO`).
- **UI**: `/fanta/proposte-asta` → card “🔒 Acquisto a mercato chiuso” con bottone **🧭 Prepara l'acquisto**
  → `views/fanta/proposte-asta-prepara.ejs` (`showPrepara`), guida in 7 passi: acquisto, slot attuali,
  svincoli con rimborso, spostamenti in U21, taglio con penale, durata/categoria, **proiezione live**
  della rosa (JS su `datiProiezione`). Il form invia a `confermaProposta`: `svincoliContrattoIds[]`,
  `spostamentiU21Ids[]`, `spostamentiFuoriRosaIds[]` (`spostamentiGiocatoreIds[]` resta accettato come
  alias U21), `taglioContrattoId`. Le proposte `ACCEPTED_DEFERRED` restano **modificabili** fino alla decorrenza.
- **Slot**: lo svincolo libera solo la categoria del giocatore svincolato — per far entrare un acquisto
  in una categoria piena serve anche lo spostamento in U21 (o un taglio). Lo slot U21 è uno solo:
  con 25/5/2 non possono entrare due acquisti senza liberare un altro slot.
- **Test a secco**: `scripts/test-acquisti-differiti-dryrun.js` (usa `_attiva(..., { tx, skipSideEffects })`
  e fa sempre ROLLBACK; verifica che il DB resti identico prima/dopo).
- **Bug latente corretto**: l'addebito stipendio in `_attiva` chiamava `modificaCreditiTeam` senza
  `adminId` → `adminId obbligatorio` (l'attivazione sarebbe fallita al primo stipendio > 0).
- **Storico Aste** (`fanta.controller.js` `showStoricoAste`): un acquisto a mercato chiuso risultava
  “⛔ Non assegnato” perché il filtro delle proposte vincenti considerava solo
  `ACCEPTED`/`EXPIRED_AUTO`/`PENDING`. Ora include `ACCEPTED_DEFERRED` e `ACTIVATED`, con badge
  “🔒 in arrivo” e riga “Assegnato a mercato chiuso — entra in rosa il <data>”. Inoltre le aste sono
  costruite dall'**unione** delle date con offerte rivelate **e** con proposte: un'asta con 0 offerte
  reali (vincitore al valore base, es. Sportiello 26/11/2026) prima non compariva nello storico.
- **Schermata raggiungibile dal presidente**: il banner della dashboard (`views/dashboard.ejs`) mostrava
  le proposte asta solo con `status: 'PENDING'` (e `/fanta/proposte-asta` non è in sidebar) → un acquisto
  `ACCEPTED_DEFERRED` non era raggiungibile. Ora `showDashboard` carica `PENDING` + `ACCEPTED_DEFERRED`
  e mostra il banner “🔒 N acquisti a mercato chiuso da preparare” con link “Prepara la rosa”; in
  `proposte-asta.ejs` c'è un alert in cima con il link diretto alla guida per ogni proposta differita
  senza mosse/taglio dichiarati.
- **Reset 2026-11-29**: sulla proposta #166 (Sportiello) è stato azzerato il `taglioContrattoId` = 251
  (scelta fatta dal presidente *prima* che esistesse la guida, che avrebbe tagliato Nunziante senza
  rimborso). Le proposte restano `ACCEPTED_DEFERRED` con decorrenza 01/01/2027, in attesa che il
  presidente scelga le mosse dalla guida (log `reset-dichiarazione-acquisto-differito`).

### Asta con ZERO offerte → restava bloccata (fix 2026-09-24, branch `task/nominationIssue`)
- `showMieNominations` (`nomination.controller.js`) prendeva `revealAuctionDate` **dall'ultima riga di
  `offerte_asta`**: se un'asta non riceve NESSUNA offerta, la pagina restava ferma all'asta precedente
  e il bottone admin **"🏆 Assegna giocatori"** (renderizzato solo con `offerteRivelate.length > 0`)
  non compariva mai → l'asta non era più chiudibile.
- Solo `applyAssegna` (`asta-assignment.controller.js:537`) marca le nomination non assegnate
  `FAILED` e riporta `giocatori.availability` a `available`: senza quel passaggio i giocatori restano
  `nominated` e **nessuno può più nominarli** (`PLAYER_ALREADY_NOMINATED`), nemmeno chi li aveva nominati.
- Fix: `revealAuctionDate` = ultima asta con nomination `PENDING` e `auctionDate <= now`, con fallback
  all'ultima offerta. La pagina genera offerte "virtuali" al valore base per i nominatori senza offerta
  (etichetta "valore base — nessuna offerta inviata"), quindi il blocco classifica e il bottone ci sono
  anche con 0 offerte reali.
- Nota operativa: per liberare subito i giocatori di un'asta sbagliata c'è anche `✕ Annulla nom.`
  (`POST /api/nominations/:id/annulla` → nomination CANCELLED + `availability='available'`).
- Test read-only della pagina: chiamare il controller con `req`/`res` finti e catturare `res.render`
  (i GET handler di `nomination.controller.js` non scrivono su DB), poi render EJS + mini server
  statico con mount `/public`.

### Scambio P2P — permuta con rose piene (feature 2026-10-28, branch `task/scambioP2P`)

- **Problema**: due presidenti con 32/32 non potevano scambiarsi un giocatore. `creaOfferta` a rosa piena
  impone sempre `_validaTaglioDichiarato` → l'unica via era **tagliare** un giocatore (penale di lega)
  e aspettare l'approvazione admin; la permuta non era esprimibile nel modello dati.
- **Nuovo flusso**: `/mercato/scambio` (pagina) + `POST /mercato/scambio` (proposta) +
  `PATCH /mercato/scambio/:id/risposta` (accetta/rifiuta). L'accettazione esegue **due cessioni opposte
  in un'unica transazione**, ognuna con prezzo/durata/stipendio propri (stesse regole dell'acquisto P2P,
  range 60–140% del valore TM).
- **Modelli**: `Scambio`, `ScambioLato` (una riga per cessione), `ScambioMovimento` (mosse interne).
  `FantaTeam`/`Giocatore` sono riferimenti **scalari** (nessuna `@relation`, nessun back-relation sui team).
- **Storico**: a esecuzione avvenuta si creano due righe `trattative_mercato` in stato `COMPLETED`, quindi
  inbox, notifiche, riepiloghi settimanali e statistiche continuano a funzionare senza filtri sui nuovi campi.
- **Regola dura a 32/32**: 25+5+2 = 32 e ogni categoria è già al massimo → la categoria del giocatore
  **ricevuto** deve coincidere con quella del **ceduto**. Il vincolo reale è la distribuzione dei ruoli
  dentro InRosa (3/8/8/6 = 25): uno scambio fra ruoli diversi richiede un **assestamento**, cioè
  promuovere da FuoriRosa/U21 un giocatore del ruolo **ceduto** e retrocedere un giocatore del ruolo **ricevuto**.
- **Assestamento**: mosse dichiarate dai presidenti (N mosse, selezione manuale), validate sullo
  **stato finale** della rosa (`src/services/rosa-slots.service.js`: `applicaOperazioni` + `validaStatoFinale`),
  applicate nella stessa transazione. Validare solo il risultato evita il falso problema "InRosa a 26"
  durante una promozione+retrocessione simultanea.
- **Nessun flusso preesistente permetteva il cross-role**: `movimentoRosa` (INFORTUNIO e MERCATO_RT),
  `spostamentoFuoriRosaId`, `promozioneFuoriRosaId` e `sostituzione-svincolato` sono tutti same-role.
- **Crediti**: la capienza si valida sul **netto** dei due lati (i trasferimenti sono simultanei) e le due
  gambe girano con `_eseguiTransferimentoTx(..., { skipCreditiCheck: true })`.
- **Refactor**: `_eseguiTransferimento` è ora un wrapper (log/email/WhatsApp) attorno a
  `_eseguiTransferimentoTx(tx, …)`, stesso pattern di `eseguiTaglioCore` con `opts.tx`. Le due
  `trattative_mercato.update` sono protette da `if (id)` perché le gambe dello scambio non hanno riga propria.
- `calcolaStipendio`, `isDecorrenzaEstiva` e `calcolaRimborsoStipendio` sono in **`src/utils/contractUtils.js`**
  (fonte unica): non duplicarle nei controller.
- Migration `prisma/migrations/20261028150000_scambio_p2p` (storia migrations locale rotta: applicare con
  `prisma db execute --file`, `prisma migrate resolve --applied`, poi `prisma generate`).

### Sessione WhatsApp scaduta — email di alert agli admin (feature 2026-10-29)
- Servizio **`src/services/whatsapp-sessione-alert.service.js`**:
  - `registraNonInviato({ canale, tipo|destinatario, message, motivo, inCoda })` → registra la comunicazione
    non inviata (persistita in `parametri` chiave **`whatsapp_non_inviati`**, JSON, max 100 voci da 500 char).
  - `programmaAlert(motivo, stato)` → programma l'email agli admin (`role=ADMIN`, `isActive=true`).
  - `sessioneRipristinata()` → annulla il timer, chiude l'episodio e azzera la lista (chiamata sul `ready`).
  - `getNonInviati()` → elenco per la pagina `/admin/whatsapp` (card "🚨 Comunicazioni non inviate").
- **Trigger**: eventi client `qr`, `auth_failure`, `disconnected`, errore di `initialize()` → il client non è
  autorizzato. L'email parte dopo **2 minuti** (`WA_SESSION_ALERT_DELAY_MS` per override): un disconnessione
  passeggera rientra da sola (READY) e la notifica viene annullata.
- **Cosa elenca**: messaggi di gruppo accodati (`_queue`, `whatsapp_queue`, inviati alla riconnessione) +
  messaggi **diretti** a utente, che *non* vengono accodati e quindi sono **persi** (`sendToUser` con client
  non READY, oppure `sendToGroup`/`sendToUser` falliti quando `!isReady()`).
- **Anti-spam**: una sola email per episodio (`_inviataPerEpisodio` in memoria) + guard persistito
  `whatsapp_sessione_alert_at` (max 1 email ogni 6h, azzerato quando il client torna READY). `reinitWhatsApp({manual:true})`
  e `resetSession()` silenziano l'alert per 5 minuti (l'admin è già sulla pagina del QR); il watchdog usa
  `reinitWhatsApp()` senza `manual`, quindi notifica.
- Se il client torna READY con comunicazioni registrate e email non ancora inviata, l'email parte comunque
  (`sessioneRipristinata`), così i messaggi persi non passano inosservati.

### Finestra "Modifica Rosa" — automatica dopo la giornata X (default 10ª)
- `src/services/modifica-rosa-window.service.js`: la finestra in modalità **auto** si apre dal giorno dopo
  l'ultima partita della giornata `rosa_mod_giornata` (default 10) e dura `rosa_mod_giorni` giorni
  (default 7). Il calendario è letto da `botteghino_calendario` (`competizione='Campionato'`, stagione
  corrente). Override manuale con `rosa_mod_inizio`/`rosa_mod_fine`. Lock per presidente
  `rosa_mod_salvata_<fantaTeamId>` = `signature` della finestra (una modifica per finestra; si sblocca
  da sola alla finestra successiva).
- ⚠️ `_modalita()`: se il parametro `rosa_mod_auto` **non esiste** ma le date manuali sono valorizzate,
  vince la modalità **manuale**. Caso reale (04/11/2026): la 10ª giornata era stata giocata l'01/11 ma la
  finestra risultava `scaduta` perché `rosa_mod_auto` non era mai stato creato e restavano in DB le date
  16–20/08/2026. Fix: salvare la card "Periodo Modifica Rose" in `/admin/parametri` (crea `rosa_mod_auto=1`,
  `rosa_mod_giornata`, `rosa_mod_giorni` e resetta i lock) — impostare solo le date manuali NON abilita l'auto.
- Annuncio (WhatsApp gruppo `acquisto_p2p` + banner/email tipo `modifica_rosa`) dal job `rosa-mod-alert`
  (ogni giorno alle 09:00 Europe/Rome) o dal catch-up all'avvio; idempotente via `rosa_mod_alert_sent`
  = signature della finestra.

### Limite Fuori Rosa e recupero Fuori Rosa → U21 (2026-11-04)
- `creaMovimento` MERCATO_RT (`src/controllers/movimentoRosa.controller.js`) scambia 1:1 un
  FuoriRosa/U21 con un InRosa **dello stesso ruolo**: chi entra va in InRosa, chi esce va in
  FuoriRosa. Se il FuoriRosa è **pieno** e chi entra veniva dallo **U21**, l'uscente va nello slot
  U21 liberato (solo se età ≤ 21), altrimenti lo scambio è **rifiutato**. Prima l'uscente finiva
  sempre in FuoriRosa → si poteva arrivare a 6/5.
- Recupero di uno sforamento: tile in `/fanta/rose/:id` (`views/fanta/rosa-dettaglio.ejs`, solo
  proprietario) quando `countFuoriRosa > maxFR` → `POST /fanta/rose/sposta-categoria`
  (`spostaCategoriaRosa` in `fanta.controller.js`). Il passaggio FuoriRosa→U21 è ammesso **solo**
  se il FuoriRosa è oltre il limite (altrimenti sarebbe un aggiramento), richiede età ≤ 21 e uno
  slot U21 libero; viene loggato in `log_azioni` (`entita='rosa_giocatore'`).
- `showRosaDettaglio` propaga `req.query.error` (prima `error: null` → gli errori di
  `spostaCategoriaRosa` sparivano).
- Caso reale: La Banda del Gobbo (team 2) a 6/5 dopo lo scambio Lulli (942, 19) → InRosa /
  Beukema (138, 27) → FuoriRosa; risolto spostando Lontani (1173, 18) in U21 → 25/5/2.

### Deploy/riavvio PROD — attenzione a path e `restart-prod.js`
- Il codice in produzione è `C:\Users\fantauser\fantaprod` (share SMB `fantaprod` → quello che qui è
  `Z:` / `\\fantaserver\fantaprod`). `scripts/restart-prod.js` ha il default **sbagliato**
  (`C:\user\fantauser\fantaprod`) e usa `wmic`, che su questo Windows non esiste: non trova il PID,
  crede che il server sia spento e ne avvia un secondo (muore per EADDRINUSE).
- Riavvio corretto via SSH (la shell remota è **PowerShell**, non cmd):
  1. `netstat -ano | findstr :3000` → PID del server (il `node src/server.js`);
  2. `Stop-Process -Id <pid> -Force` (+ eventuale PID di `npm start`);
  3. avvio detached con WMI (un `Start-Process`/figlio della sessione SSH muore alla disconnessione):
     `([wmiclass]'Win32_Process').Create('cmd.exe /c cd /d C:\Users\fantauser\fantaprod && node src\server.js >> logs\server.log 2>&1')`
  4. verifica: `netstat -ano | findstr :3000` + `curl http://fantaserver:3000/` → 302.
