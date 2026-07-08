# Stato dell'arte — Fantaprod (lug-2026)

## Stack
- **Runtime**: Node.js + Express · **View**: EJS · **ORM**: Prisma 7 · **DB**: PostgreSQL 18 (locale, `fantaserver`)
- **Auth**: JWT in cookie · **Email**: Gmail SMTP via nodemailer · **Scraping**: Playwright + stealth
- **Deploy**: server LAN `fantaserver`, porta 3000, nodemon in dev · **Dominio**: `legamanageriale.it`

---

## File principali

| Percorso | Responsabilità |
|---|---|
| `src/server.js` | Entry point; registra 3 cron job all'avvio |
| `src/app.js` | Express setup, routing, middleware |
| `src/controllers/` | `admin`, `fanta`, `nomination`, `rinnovi`, `asta-assignment`, `offerta-asta`, `mercato`, `contratti`, `fine-stagione` |
| `src/services/finanze.service.js` | Unica funzione `modificaCreditiTeam` — **fonte di verità** per tutti i movimenti di crediti |
| `src/services/notifiche*.js` | Banner persistenti + email per movimenti finanziari e nomination |
| `src/services/riscatto-rientro.service.js` | Prelazione 7gg quando giocatore rientra in Serie A |
| `src/services/nomination-notifier.service.js` | Notifica consolidata all'invio nomination (flush on-demand) |
| `src/jobs/` | `step2b` (stipendi pluriennali), `riepilogo-nomination` (23:01 lun), `chiusura-offerte` (23:01 mar) |
| `prisma/schema.prisma` | Schema principale (drift significativo vs migration history) |

---

## Flusso nomination/asta (settimanale)

```
Lunedì ≤23:00  → Presidenti nominano giocatori (max 2, o 3 se <15 in rosa)
Lunedì  23:01  → Cron: email riepilogo nomination a tutti
Martedì ≤23:00 → Presidenti inviano offerte cifrate AES (batch atomico, locked dopo invio)
Martedì 23:01  → Cron: email "offerte chiuse, inserire password"
Fase rivelazione → Presidenti rivelano password; admin può inserire offerte manuali inline
Admin            → Clicca "Assegna giocatori" → proposta contratto + addebito SF
Presidente       → Conferma proposta (durata, categoria) entro 7gg
```

---

## Feature implementate (lug-2026)

- **Nomination**: limite dinamico (3 se <15 giocatori), drawer riepilogo, lock post-invio
- **Offerte**: batch atomico, storico aste pubblico, offerta manuale admin inline
- **Prelazione**: 7gg esclusiva per giocatori che rientrano in Serie A durante mercato
- **Rose**: vista con contatori per ruolo (avvisi P/D/C/A vs limiti)
- **Movimenti**: colonne Saldo Prima/Dopo, riconciliazione con SF reale, gap evidenziato
- **Rinnovi**: bloccati tranne a giugno, badge notifica con dismissal per utente
- **Snapshot SF**: fotografie periodiche per dashboard/statistiche
- **Export CSV quotazioni**: admin → scarica giocatori+valori TM
- **Cron email**: riepilogo nomination (lun 23:01) + chiusura offerte (mar 23:01)
- **Regolamento**: aggiornato luglio 2026 (Art. 3/6/7/16/31)

---

## Obiettivi aperti / debito tecnico

| Priorità | Descrizione |
|---|---|
| Alta | Wrappare `fine-stagione.eseguiFineStagione` (Step 3/4), `asta-assignment.annullaProposte`, `rinnovi.finalizzaRinnovi` con `modificaCreditiTeam` → oggi creano gap nei movimenti |
| Alta | Zombie node processes: necessaria soluzione stabile (systemd / PM2 per prod) |
| Media | Drift Prisma migrations: lo schema DB è avanzato oltre la storia delle migrazioni; impossibile fare `migrate dev` senza `--reset` |
| Media | Log `LOGIN_FAILED` senza `adminId` → errore Prisma in `log.service` (non bloccante ma rumoroso) |
| Bassa | `nomination-notifier.service.js` → `scheduleNominationNotif` non più chiamato (rimosso) ma il modulo `_pending` Map rimane in memoria inutilmente |

---

## Regole operative

- **URL email**: sempre assoluti con `https://legamanageriale.it` (mai IP privati)
- **Git**: `git-open-task.ps1 / git-close-task.ps1` per ogni feature
- **Zombie node**: `Get-CimInstance Win32_Process -Filter "Name='node.exe'"` → kill → `npm run dev`
- **psql**: `C:\Program Files\PostgreSQL\18\bin\psql.exe` (non 17)
- **Rinnovi**: disponibili SOLO a giugno (`calcolaRinnoviFrozen` → `mese !== 6`)
- **Notifica rinnovi**: si nasconde dopo visita pagina, ricompare all'inizio del mercato invernale successivo

---

*Ultimo aggiornamento: 2026-07-08*
