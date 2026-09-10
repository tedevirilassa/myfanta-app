# Changelog — Lega Manageriale

---

## [2026-09-10] `task/notificaMovimenti` (cadenza scraping)

### Scraping Transfermarkt: ogni 4 giorni fuori dalla finestra di mercato

- Nuova sezione **Admin → Parametri → “Cadenza Scraping Quotazioni”** con intervalli configurabili tra
  due sync consecutivi: **in finestra di mercato** (estivo o invernale aperto) default **1 giorno**
  (comportamento attuale, il cron gira già ogni giorno) e **fuori finestra** default **4 giorni**.
  Include il toggle “Sync automatico attivo” (`sync_tm_auto_enabled`) e un pannello di stato live
  (finestra attiva oggi, cadenza in vigore, ultimo sync reale, prossima esecuzione, pulsante
  “Azzera timer”).
- Nuovo servizio `src/services/sync-tm-cadence.service.js`: stato finestre di mercato (`isInFinestra`,
  confronto GG-MM indipendente dall'anno), calcolo cadenza (`getStato`), `motivoSkip`, `segnaEseguito`
  e `resetTimer`. Timer persistito nel parametro `sync_tm_last_run` (ISO dell'ultima esecuzione reale).
- `src/jobs/cron-sync-tm.job.js`: espressione di default da `0 3 */2 * *` a **`0 3 * * *`** (check
  giornaliero) + **guard di cadenza**: se l'intervallo non è trascorso il job esce senza scraping,
  senza email di riepilogo e senza WhatsApp. Un run con errore fatale **non** aggiorna il timer
  (ritenta al giro successivo). “Avvia ora” da `/admin/cron-jobs` passa `ignoraCadenza: true`
  → esegue sempre e riallinea il timer.
- `src/jobs/cron-anteprima-giornaliera.job.js`: la preview delle 09:00 mostra il sync di domani solo se
  la cadenza lo prevede (non più “giorni dispari del mese”) e riporta la cadenza in vigore.
- Route nuove: `POST /admin/parametri/sync-tm-cadenza` (`saveParametroSyncTmCadenza`) e
  `POST /admin/parametri/sync-tm-reset-timer` (`resetSyncTmTimer`).
- `prisma/seed-parametri.js`: default `sync_tm_giorni_mercato = 1`, `sync_tm_giorni_fuori = 4`.
  **Nessuna migration.**

## [2026-09-09] `task/notificaMovimenti`

### WhatsApp gruppo default — posizioni rosa cambiate alla conferma acquisto asta

- Quando un presidente conferma un acquisto dall'asta (`confermaProposta` in
  `src/controllers/proposte-asta.controller.js`) e il giocatore entra in rosa con una
  posizione scelta (InRosa/FuoriRosa/U21) — eventualmente spostando un InRosa dello
  stesso ruolo in FuoriRosa/U21 per liberare lo slot — viene inviato un messaggio al
  **gruppo WhatsApp di default** (`whatsapp_group_id`, `sendToGroup` senza tipo).
- Il messaggio specifica: la squadra (`*Team*`), chi è stato acquistato e la lista dei
  giocatori che hanno **cambiato posizione**, raggruppati per destinazione
  (`✅ In rosa` / `🚫 Fuori rosa` / `👶 U21`). Fire-and-forget, non blocca il redirect.
- Helper `_inviaWaPosizioniRosaAsta` + `WA_CAT_LABEL` nel controller. Nessuna migration.

### WhatsApp gruppo default — posizioni rosa cambiate negli acquisti P2P (mercato privato)

- Quando un acquisto **P2P immediato** viene completato (`_eseguiTransferimento` in
  `src/controllers/mercato.controller.js`) e l'acquirente **mette subito il giocatore
  InRosa** (categoria = "InRosa") — con l'eventuale spostamento di un suo InRosa dello
  stesso ruolo in FuoriRosa/U21 per fargli posto — viene inviato un messaggio al
  **gruppo WhatsApp di default** (`whatsapp_group_id`, `sendToGroup` senza tipo).
- Il messaggio specifica: la squadra acquirente (`*Team*`), chi è stato acquistato (e da
  quale team) e i giocatori che hanno **cambiato posizione** (`✅ In rosa` / `🚫 Fuori rosa`
  / `👶 U21`). Fire-and-forget, dopo il commit del trasferimento.
- **NON** scatta per: trasferimenti con decorrenza futura (differiti — la rosa cambia solo
  all'attivazione in `attivaTrattativeDifferite`, fuori scope) e acquisti messi subito in
  FuoriRosa/U21. Il messaggio esistente sul gruppo `acquisto_p2p` resta invariato.
- Helper `_inviaWaPosizioniRosaP2P` + `P2P_WA_CAT_LABEL` nel controller. Nessuna migration.

---

## [2026-09-09] Fix riepilogo assegnazione asta — falsi "supera budget / non assegnata"

- **Problema**: riaperta DOPO l'applicazione, la pagina `/admin/asta/:data/assegna` ricalcolava la
  simulazione con i **crediti attuali**, che però erano già stati **scalati/impegnati all'applicazione**
  (SF aggiornate alle 22:25 per l'asta del 07/09). Risultato: presidenti che avevano appena "pagato" i
  propri acquisti venivano dichiarati `supera budget` e i loro giocatori mostrati come `non assegnata`,
  in contrasto con le assegnazioni reali (12/12, come da WhatsApp). Es.: BOrdello (crediti ora 4.17M,
  dopo aver prenotato Mastantuono 45M) risultava "rilasciato".
- **Fix** in `src/controllers/asta-assignment.controller.js` (`showAssegna`): se l'asta è **già applicata**
  (esistono proposte non CANCELLED) la pagina mostra le assegnazioni **REALI** lette dalle
  `proposta_contratto_asta` (vincitore = fantaTeam della proposta, importo/stipendio/costo reale),
  nasconde la cascata (log vuoto) e nel riepilogo budget ripristina i crediti "prima dell'impegno"
  (`attuali + impegno` → residuo = attuali). La simulazione con cascata resta solo per aste NON applicate.
- `daApplicare` = proposte ancora da creare: per asta applicata conta solo i giocatori senza proposta
  (pulsante "Applica" nascosto quando tutti sono già assegnati). View `admin/asta-assegna.ejs` aggiornata.
- Nessuna migration (solo controller + view).

---

## [2026-08-26] `task/fix_svincolati`

### Svincoli giocatori inattivi — rosa_giocatori non ripulita

- **Bug**: `approveSvincoliInattivi` (`src/controllers/admin.controller.js`) invalidava il contratto (`valido: false`) e accreditava il rimborso su SF, ma **non eliminava la riga `rosa_giocatori`** → lasciava righe ORPHAN_ROSA (giocatore in rosa senza contratto valido) che occupavano slot di rosa bloccando il mercato P2P (i contatori slot InRosa/FuoriRosa/U21 leggono direttamente `rosa_giocatori`).
- **Caso reale**: lo svincolo di Christopher Nkunku (Ragionierugocaprozzi, InRosa) e Michele Di Gregorio (Meteorafagia FC, FuoriRosa) del 26/08/2026 06:30 UTC ha lasciato 2 righe orfane.
- **Fix** in `src/controllers/admin.controller.js` → `approveSvincoliInattivi`: dentro la stessa `$transaction` ora esegue `tx.rosaGiocatore.deleteMany({ where: { fantaTeamId, giocatoreId } })` (stessa regola di `annullaContratto`, `finalizeRinnovi` REJECTED e fine-stagione step 3).
- **Pulizia dati**: script `scripts/fix-svincoli-orphan-rosa.js` — rimuove le righe ORPHAN_ROSA residue (Nkunku rosa#130, Di Gregorio rosa#1125). Verifica finale: 0 ORPHAN_ROSA, 0 MISSING_ROSA.

---

## [2026-08-16] `task/deepseek`

### Fix lock modifica-rosa

- **Bug**: dopo aver salvato la modifica rosa, un presidente poteva riaprire `/fanta/modifica-rosa`, modificare e risalvare (il lock `rosa_mod_salvata_<teamId>` non veniva mai rilevato).
- **Root cause**: `parametriService.getAll()` converte `"1"` → numero `1`, ma i guard usavano l'uguaglianza stretta `=== "1"` (stringa), che non matcherebbe mai.
- **Fix** in `src/controllers/fanta.controller.js`: `showModificaRosa` e `saveModificaRosa` ora leggono il lock **direttamente dal DB** (`prisma.parametro.findUnique`) e confrontano con `Number(...) === 1` → pagina bloccata (redirect `/?rosa_mod_bloccata=1`) e secondo salvataggio rifiutato (403).
- `src/middleware/auth.middleware.js`: `rosaModBloccata` con `Number(...) === 1` → link sidebar "Modifica Rosa" disabilitato dopo il salvataggio.
- `src/views/dashboard.ejs` + `showDashboard`: quando il presidente ha già salvato, il banner mostra "✅ Rosa già salvata" (pulsante disabilitato) al posto del pulsante attivo.

### Dashboard admin — rose salvate

- `src/controllers/admin.controller.js` (`showAdminDashboard`): nuova sezione che elenca i presidenti che hanno salvato la modifica rosa (dai parametri `rosa_mod_salvata_<fantaTeamId>`), con nome team, presidente e data/ora di salvataggio.
- `src/views/admin/dashboard.ejs`: sezione "🔀 Rose già salvate dai presidenti" con badge `salvati/totale`, tabella e link a `/admin/rose_mod_test`.

### Mercato P2P — spostamento InRosa → U21

- **Estensione**: quando lo slot del ruolo InRosa è esaurito, l'offerta P2P ora consente di liberare lo slot spostando un proprio giocatore InRosa dello stesso ruolo anche in **U21** (se ha ≤ 21 anni e c'è uno slot U21 libero), oltre alla già esistente opzione FuoriRosa.
- `prisma/schema.prisma` + migration `20260816000002_add_spostamento_u21`: nuova colonna `TrattativaMercato.spostamentoU21Id` (FK → giocatori).
- `src/controllers/mercato.controller.js`:
  - `creaOfferta`: validazione `spostamentoU21Id` (giocatore InRosa, stesso ruolo, età ≤ 21, slot U21 libero); risposta `roleFull` con flag `u21Libero`.
  - `_eseguiTransferimento` e `attivaTrattativeDifferite`: applicazione dello spostamento a U21 (immediato e differito).
  - `showInviaOfferta`: `miaRosaInRosa` include `eta` per la UI.
- `src/views/mercato/invia-offerta.ejs`: sezione spostamento con doppia opzione FuoriRosa / U21 (pulsanti dedicati).

---

## [2026-08-16] `task/movimenti_rosa`

### Nuovo modulo Movimenti Rosa

- **Nuovo modello Prisma `RichiestaMovimentoRosa`** (tabella `richieste_movimento_rosa`) per gli scambi dentro/fuori rosa: tipi `INFORTUNIO` (richiede approvazione admin) e `MERCATO_RT` (auto-approvato, tracciato per il blocco re-swap), stati `PENDING | APPROVATO | RIFIUTATO`, con relazione admin (`AdminRMR`) e relazioni giocatore (`RMREntra`/`RMREsce`).
- **Nuovo controller `src/controllers/movimentoRosa.controller.js`** — flusso completo di richiesta/approvazione/rifiuto movimenti rosa.
- **Nuovo job `src/jobs/rosa-mod-alert.job.js`** — alert sulle modifiche rosa.
- **Nuove viste**: `admin/movimenti-rosa.ejs` e `fanta/movimenti-rosa.ejs`, link aggiunto nel nav (`src/views/partials/nav.ejs`).
- **Route**: aggiunte in `src/routes/admin.js` e `src/routes/fanta.js`; mount in `src/server.js`.

### Modifiche correlate

- `src/controllers/mercato.controller.js` — supporto `spostamentoFuoriRosa` nelle trattative (relazione `TrattativaMercato.spostamentoFuoriRosaId` → Giocatore, `TmSpostamento`).
- `src/controllers/richiesta-taglio.controller.js` — nuovo campo `tipo` (`IMMEDIATO | FINE_STAGIONE | NON_RINNOVO`) nelle richieste di taglio; gestione esubero condizionale.
- `src/controllers/rinnovi.controller.js` — adeguamento alle nuove logiche.
- `src/views/admin/richieste-taglio.ejs` e `src/views/fanta/rinnovi-mie.ejs` — aggiornate per il nuovo campo `tipo`.
- **Migration**: nuove migration per `richieste_movimento_rosa` e campo `tipo` su `richieste_taglio`.

---

## [2026-08-02] `task/improvement_2ago2026` *(branch corrente)*

### Automazione cron job

- **Nuovo job `cron-sync-tm`** — Sync Transfermarkt automatico ogni 2 giorni alle 03:00; scrive nel DB solo se ci sono variazioni reali; riallinea i ruoli dei giocatori liberi (senza contratto) come tail del sync. Email di riepilogo a `mrdownload@gmail.com` con log completo ed eventuali errori.
- **Nuovo job `cron-svincoli-alert`** — Ogni mercoledì alle 10:00 notifica gli admin via banner se esistono contratti validi su giocatori diventati inattivi. I rimborsi restano manuali.
- **Nuovo job `cron-prelazioni-decay`** — Ogni giorno alle 01:00 marca `DECADUTA` le prelazioni scadute (stesso codice già in `listPrelazioni`, ora eseguito anche senza che l'admin apra la pagina).
- **Nuovo job `cron-snapshot-weekly`** — Ogni domenica alle 23:00 crea uno snapshot finanziario come baseline settimanale con idempotenza su parametro DB.
- **Nuovo job `cron-fine-stagione-step2`** — 30 giugno 05:00: esegue la decisione rinnovi (APPROVED/REJECTED) in base al salary cap, setta il parametro `fine_stagione_rollover_pronto`, invia email con tabella completa rinnovi/bocciati.
- **Nuovo job `cron-fine-stagione-rollover`** — 1° luglio 02:00: esegue step 3 (svincoli) + step 4 (rinnovi contratti) in transazione atomica, solo se lo step 2 è stato completato e il rollover non è stato bloccato dall'admin.
- **Nuovo job `cron-anteprima-giornaliera`** — Ogni giorno alle 09:00 invia agli admin una email con la preview delle attività significative previste per il giorno successivo (sync TM, svincoli alert, riepilogo P2P, snapshot, fine stagione step 2/rollover/2B).

### Meccanismo veto rollover automatico

- Aggiunta route `POST /admin/fine-stagione/rollover/blocca` e `/sblocca` per bloccare/riattivare il rollover automatico del 1° luglio.
- Widget di stato nella pagina Fine Stagione con pulsante `⛔ Blocca rollover` / `✅ Sblocca rollover`.
- Parametri DB introdotti: `fine_stagione_rollover_pronto`, `fine_stagione_rollover_bloccato`, `fine_stagione_rollover_eseguito`, `fine_stagione_step2_auto_enabled`, `fine_stagione_rollover_auto_enabled`.

### Audit azioni su finanze e rose

- **Fix `decadiPrelazione`**: aggiunto `logAction` con `stato_precedente`/`stato_successivo`; l'operazione è ora reversibile dal pannello Log.
- **Fix `rollbackLog`**: aggiunto `prelazione` in `ENTITA_MAP` — le prelazioni decadute possono essere ripristinate con il meccanismo rollback generico.
- `fine-stagione.controller.js`: esportati `_planStep2`, `_planStep3`, `_planStep4`, `_executeStep2Core`, `_executeRolloverCore` per i cron job.
- `sync-quotazioni.service.js`: aggiunto `opts.skipUnchanged` e campo `realChanges` nelle statistiche restituite.
- `prisma/seed-parametri.js`: aggiunto parametro `sync_tm_auto_enabled = true`.

---

## [2026-08-02] `task/UI_optimization`

### Admin nav — riorganizzazione menu

- `src/views/admin/_tabs.ejs`: nav riscritta con **5 gruppi tematici** separati da divisori visivi (Contratti, Rosa, Finanze, Lega, Dati).
- Rimossa voce **"Nuovo Contratto"** (ridondante — accessibile da Contratti e dal Pannello).
- Aggiunta voce **"Calendario"** (pagina esistente ma assente dal nav).
- Voci rinominate per chiarezza: `Differiti → Trasferimenti Differiti`, `Snapshot SF → Snapshot Finanze`, `Sync TM → Quotazioni TM`, `Classifica → Premi Classifica`, `Modifica Rose → Rose`, `Riordina Rose → Ordine Rose`.

### Cruscotto finanziario integrato in Statistiche

- `src/views/fanta/statistiche.ejs`: aggiunto sistema a tab **"Statistiche Lega" / "Cruscotto Personale"**; il secondo tab incorpora tutto il contenuto della pagina plusvalenze (KPI, Fair Value, Salary Efficiency, Conto Economico, Trend, P/M Realizzate, Confronto Lega).
- `src/controllers/fanta.controller.js` (`showStatistiche`): carica in parallelo dati lega + dati personali; `chartJson` unificato con chiavi di entrambe le pagine.
- `src/routes/fanta.js`: `/fanta/plusvalenze` redirige (301) a `/fanta/statistiche?tab=cruscotto`.
- `src/views/partials/nav.ejs`: rimosso link "Plusvalenze", aggiunto "Cruscotto Fin." che punta al tab corretto.
- URL `?tab=cruscotto` attiva il tab corretto al caricamento; `history.replaceState` mantiene l'URL sincronizzato.

---

## [2026-08-02] `task/fix_notifiche`

- `src/routes/notifiche.js`: fix bug nel sistema di notifiche (gestione corretta degli stati letti/non letti).

---

## [2026-08-02] `task/UI_fix`

- Fix errore `pvTeam is not defined` in `src/views/fanta/statistiche.ejs` causato da cache del controller pre-aggiornamento (guard `typeof pvTeam !== 'undefined'` aggiunta).
- Riavvio forzato del server nodemon dopo modifiche non rilevate.

---

## [2026-08-01] `task/whatsapp`

- `src/services/whatsapp.service.js`: miglioramenti client WhatsApp Web (gestione sessione, invio per tipo di evento con gruppi configurabili).
- `src/views/partials/nav.ejs`: ottimizzazioni sidebar mobile, miglioramento responsività.
- `src/controllers/mercato.controller.js`: fix bug doppia vendita su trattativa — `creaOfferta` e `rispondiOfferta` ora controllano trattative `COMPLETED_DEFERRED` attive prima di procedere.
- `src/controllers/fine-stagione.controller.js`: fix `annullaContratto` per contratti differiti (`valido=false`).
- `src/services/riscatto-rientro.service.js`: fix prelazione notificata anche a chi aveva venduto il giocatore.
- Fix minori in `asta-assignment`, `proposte-asta`, `proposte-riscatto`.

---

## [2026-07-31] `task/snapshot`

- `src/jobs/snapshot-assenza-nomination.job.js`: nuovo job cron (09:00 ogni giorno) che crea uno snapshot automatico se non ci sono nomination nelle ultime 2 settimane.
- `src/views/fanta/plusvalenze.ejs`: nuova pagina "Cruscotto Finanziario" con KPI patrimonio, fair value della rosa, salary efficiency, conto economico, trend patrimonio, plus/minusvalenze e confronto lega.
- `src/controllers/fanta.controller.js` (`showPlusvalenze`): controller completo per il cruscotto.
- `src/controllers/admin.controller.js` e `asta-assignment`: aggiornamenti minori.

---

## [2026-07-29] `task/temp`

- Fix `src/controllers/mercato.controller.js`: gestione corretta categorie proposta nelle offerte P2P.
- Fix `src/controllers/offerta-asta.controller.js` e `proposte-asta.controller.js`: correzioni validazione e scadenze.
- `src/jobs/riepilogo-mercato-p2p.job.js`: fix calcolo settimana ISO.
- `src/views/fanta/archivio-mercato.ejs`: miglioramenti statistiche rapide e filtri.
- `scripts/_fix-rosa-orfani.js`: script one-off per pulizia record `rosa_giocatori` orfani.

---

## [2026-07-27] `task/browserUI`

- `src/views/partials/nav.ejs`: ottimizzazioni layout sidebar per browser desktop (spaziature, gerarchia visiva, collapse sezioni).

---

## [2026-07-27] `task/smartphoneUI`

- Ottimizzazione responsive per mobile su ~15 template (admin e area fanta): layout card, tabelle overflow-x, form mobile-friendly.
- File aggiornati: `_tabs.ejs`, `asta-assegna.ejs`, `contratti-riepilogo.ejs`, `dashboard.ejs`, `log.ejs`, `mercato-differiti.ejs`, `parametri.ejs`, `richieste-taglio.ejs`, `snapshots-finanziari.ejs`, `classifica.ejs`, `finanze.ejs`, `giocatori.ejs`, `lista-giocatori.ejs`, `nominations.ejs`.

---

## [2026-07-27] `task/fix_mercatop2p`

- `src/controllers/mercato.controller.js`: fix logica P2P — validazione corretta stato `COMPLETED_DEFERRED` nei controlli pre-offerta.
- `src/controllers/proposte-riscatto.controller.js`: fix flow conferma riscatto prelazione.
- `src/controllers/admin.controller.js`: cleanup impersonazione e aggiustamenti finanziari.

---

## [2026-07-22] `task/storico_p2p`

- `src/views/fanta/archivio-mercato.ejs`: nuova pagina archivio storico trattative P2P con filtri per team e settimana, statistiche aggregate.
- `src/controllers/fanta.controller.js` (`showArchivioMercato`): controller per la pagina archivio.
- `src/routes/fanta.js`: aggiunta route `GET /fanta/archivio-mercato`.
- `src/views/partials/nav.ejs`: aggiunto link "Archivio Mercato" nella sidebar.

---

## [2026-07-22] `task/visual_rose`

- Ottimizzazioni visuali minori alla gestione rose (nessuna modifica funzionale rilevante).

---

## [2026-07-22] `task/trasferimenti`

- Implementazione differimento trasferimenti P2P con `dataDecorrenza` futura.
- `src/controllers/mercato.controller.js`: logica `COMPLETED_DEFERRED`, contratto pre-creato con `valido=false`, crediti non movimentati fino all'attivazione.
- Job `attivaTrattativeDifferite` chiamato come middleware ogni ora nel router admin.
