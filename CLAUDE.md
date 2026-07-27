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

### Prelazione / riscatto-rientro
- `checkRientriAndNotify` in `src/services/riscatto-rientro.service.js` notifica i presidenti
  con contratti `valido=false, dataFine > now` quando un giocatore torna in Serie A.
- **Bug corretto (2026-07-26)**: il vecchio proprietario riceveva notifica di prelazione anche se
  aveva VENDUTO il giocatore (contratto invalidato con `destinazione = nome_team`).
  Fix: skip se il giocatore ha un contratto `valido=true` da qualsiasi team (è già di proprietà);
  filtro aggiuntivo su `destinazione IN (null, 'Scaduto')`.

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
