# Changelog â€” Lega Manageriale

---

## [2026-11-04] Limite Fuori Rosa dopo gli scambi + recupero Fuori Rosa -> U21

### Bug: uno scambio portava il Fuori Rosa oltre il massimo (6/5)

`creaMovimento` (MERCATO_RT, `src/controllers/movimentoRosa.controller.js`) spostava sempre il
giocatore che usciva da In Rosa in **Fuori Rosa** senza controllare il limite: promuovendo un U21 e
retrocedendo un titolare si finiva a 6 Fuori Rosa su 5 (caso reale: Lulli U21 -> In Rosa, Beukema
In Rosa -> Fuori Rosa). Ora, se il Fuori Rosa è pieno, il giocatore uscente va nello **slot U21
liberato** da chi entra (solo con età <= 21 anni), altrimenti lo scambio viene rifiutato con un
messaggio esplicativo.

### Feature: recupero dello sforamento (Fuori Rosa -> U21)

- Nuova tile in `/fanta/rose/:id` (solo proprietario) visibile quando il Fuori Rosa è **oltre** il
  limite: select dei giocatori con età <= 21 e pulsante "Sposta in U21", con indicazione degli slot
  U21 liberi e dei casi senza candidati.
- `POST /fanta/rose/sposta-categoria` (prima orfano) è ora usato dalla UI: il passaggio
  Fuori Rosa -> U21 è ammesso **solo** per rientrare dal limite e viene scritto in `log_azioni`.
- `showRosaDettaglio` mostra anche gli errori passati in query string (prima erano ignorati).
- Dati di lega: `La Banda del Gobbo` (6/5 dopo lo scambio) riportato a **25/5/2** spostando
  Simone Lontani (18 anni) in U21.

---

## [2026-10-29] Sessione WhatsApp scaduta â€” email di alert agli admin

### Feature: gli admin sanno subito cosa non Ã¨ partito su WhatsApp

Quando la sessione WhatsApp si scade (o il client viene disconnesso) le comunicazioni della lega
smettevano di partire senza che nessuno se ne accorgesse: i messaggi di gruppo restavano in coda e
quelli diretti ai presidenti venivano semplicemente scartati.

- **Email automatica agli admin** (utenti `role=ADMIN` attivi) quando il client richiede una nuova
  autorizzazione (`qr`, `auth_failure`, `disconnected`, errore di avvio). Parte dopo 2 minuti: se la
  connessione rientra da sola la notifica viene annullata.
- **Elenco delle comunicazioni non inviate**: destinazione (gruppo per tipo o presidente), testo del
  messaggio, motivo ed esito â€” *in coda* (parte alla riconnessione) oppure *non inviato* (perso).
- **Pagina `/admin/whatsapp`**: nuova card "ðŸš¨ Comunicazioni non inviate" con lo stesso elenco.
- **Una sola email per episodio** (piÃ¹ un guard di 6 ore che copre i riavvii del server), azzerato
  quando il client torna READY. I riavvii manuali del client dall'area admin non generano alert.
- **Nuovo servizio** `services/whatsapp-sessione-alert.service.js`; i dati sono persistiti in
  `parametri` (`whatsapp_non_inviati`, `whatsapp_sessione_alert_at`) e sopravvivono ai riavvii.

## [2026-10-28] `task/scambioP2P` (scambio di giocatori con rose piene)

### Feature: permuta P2P fra due presidenti

Con entrambe le rose a 32/32 lo scambio era **impossibile**: una cessione qualsiasi portava
l'acquirente a 33 giocatori e l'unica via prevista era il taglio di un giocatore (con penale di lega
e approvazione admin). Ora due presidenti possono scambiarsi un giocatore.

- **Pagina `/mercato/scambio`**: scegli la squadra, il giocatore che cedi, quello che ricevi, il prezzo
  che paghi per lui (60â€“140% del valore di mercato), durata e categoria di destinazione.
- **Inbox**: nuova sezione **ðŸ”„ Scambi P2P** con la proposta, l'anteprima delle mosse di assestamento e
  il form per accettare (prezzo, anni e categoria del giocatore che ricevi) o rifiutare.
- **Esecuzione atomica**: le due cessioni avvengono in un'unica transazione â€” o si chiudono entrambe o
  nessuna. Nessuna penale, nessun taglio, nessuna approvazione admin.
- **Assestamento rosa**: quando i ruoli dei due giocatori sono diversi serve sistemare gli slot
  (es. cedi un attaccante e ricevi un difensore â†’ promuovi un attaccante da FuoriRosa/U21 e retrocedi
  un difensore). Le mosse le dichiara il presidente e vengono validate sul **risultato finale** della rosa:
  a rosa piena i ruoli in Rosa devono tornare 3/8/8/6.
- **Economia invariata**: restano due cessioni indipendenti, ciascuna con il suo prezzo, stipendio e
  rimborso. La capienza crediti Ã¨ verificata sul saldo netto dei due trasferimenti.
- **Notifiche**: email e banner alla controparte alla proposta, email ai due presidenti e un messaggio
  al gruppo WhatsApp `acquisto_p2p` a scambio concluso.
- **Nuovi modelli**: `Scambio`, `ScambioLato`, `ScambioMovimento`; a esecuzione avvenuta vengono create
  due righe `trattative_mercato` `COMPLETED` per mantenere storico, riepiloghi e statistiche.
- **Nuovo servizio** `services/rosa-slots.service.js`: limiti slot e validazione dello stato finale della
  rosa, riutilizzabile da altri flussi (movimenti di rosa, aste, tagli).

## [2026-09-24] `task/nominationIssue` (visibilitÃ  degli acquisti a mercato chiuso)

### Feature: i giocatori "in arrivo" ora si vedono a colpo d'occhio

Prima erano visibili solo aprendo la rosa del proprietario (blocco â€œðŸ”’ Comprati a mercato chiusoâ€)
e nell'annuncio WhatsApp dell'asta; in Lista Giocatori comparivano come â€œðŸ”’ Nominatoâ€ (sembravano
in asta) e in Rose/Classifica erano invisibili.

- **Lista Giocatori** (`/fanta/lista-giocatori`): per i giocatori con un acquisto differito attivo
  il badge diventa **â€œðŸ† Aggiudicato a <squadra>â€** con â€œin rosa dal <data>â€ e link alla rosa;
  la colonna disponibilitÃ  mostra â€œðŸ”’ In arrivoâ€ invece di â€œAvailableâ€. Map
  `acquistiInArrivoByGiocatore` caricata in `showListaGiocatori` (pattern di `prelazioniByGiocatore`).
- **Nuova pagina pubblica `/fanta/acquisti-mercato-chiuso`** (`showAcquistiMercatoChiuso` +
  `views/fanta/acquisti-mercato-chiuso.ejs`, voce sidebar **ðŸ”’ Mercato Chiuso**): tabella di lega con
  squadra/presidente, giocatore, prezzo giÃ  pagato, data di ingresso, posizione Â· durata, scadenza
  contratto calcolata, taglio dichiarato (con penale) e stato (confermato / da confermare) +
  riepilogo spesa per squadra e totale lega.
- **Rosa** (`rosa-dettaglio.ejs` + `rose.ejs`): gli acquisti in arrivo sono ora una **sezione della
  tabella rosa, dopo gli U21**, intitolata *â€œðŸ”’ Giocatori In Rosa a <data apertura mercato>â€* con le
  stesse colonne (ruolo, squadra, etÃ , valore, durata, â€œpagato X Mâ€); il blocco di dettaglio sotto
  riporta prezzo, posizione e taglio/penale. La sezione Ã¨ presente **sia sulla rosa del singolo team
  sia sulla pagina Rose** (quella visibile a tutti i presidenti). Data calcolata in `showRosaDettaglio`
  / `showRose` (`decorrenzaLabel`).

---

## [2026-09-24] `task/nominationIssue` (prezzo base dell'asta bloccato alla nomination)

### Fix: lo scraping non deve cambiare il prezzo base di un'asta giÃ  nominata

**Caso reale**: Giulio ha nominato **Drobnic** il **20/09/2026 20:02** (asta 21/09) quando valeva
**0.80 M**; lo scraping del **24/09 01:02** l'ha portato a **1.80 M**. L'asta (mai assegnata)
sarebbe stata aggiudicata a **1.80** invece che a 0.80 â€” e con 1.62 crediti Giulio non avrebbe
potuto pagarla, mentre a 0.80 la vinceva.

- **Nuova colonna** `nominations.valoreNomina` (migration `20260924150000_nomination_valore_nomina`):
  quotazione TM **bloccata al momento della nomination** = prezzo base dell'asta. Scritta
  all'invio delle nomination leggendo il valore dal DB nella stessa transazione.
- **Backfill storico**: per le nomination esistenti Ã¨ stata ricostruita l'ultima `quotazione`
  precedente alla creazione della nomination (205 righe + 2 fallback). Drobnic â†’ `valoreNomina 0.80`.
- **Usata ovunque serve il "valore base"**: offerte virtuali dei nominanti senza offerta
  (`showMieNominations`, `showAssegna`, `applyAssegna`), lista offerte e card nomination,
  storico aste. Fallback al valore attuale per le nomination senza snapshot.
- La **quotazione attuale** resta invece la base dello **stipendio** (che a mercato chiuso si
  calcola alla decorrenza sulle quotazioni aggiornate) e del tiebreaker VMR.
- UI: nelle card nomination il valore bloccato Ã¨ marcato ðŸ”’ con tooltip che riporta anche la
  quotazione attuale; badge "base" nelle aste con tooltip "bloccato al giorno della nomination".

---

## [2026-09-24] `task/nominationIssue` (acquisti a mercato CHIUSO â†’ differiti)

### Feature: acquisto all'asta fuori sessione = prezzo subito, rosa e stipendio dal 01/01

**Regolamento Art. 20**: il mercato Ã¨ sempre aperto, ma gli acquisti fatti fuori dalle sessioni
standard vengono *perfezionati e integrati* all'apertura della sessione successiva.

- **Nuovo servizio** `src/services/mercato-sessioni.service.js`: dato il `auctionDate` dice se
  l'acquisto Ã¨ immediato o differito (`decorrenzaAcquisto`) â†’ es. asta 21/09/2026 â†’ **01/01/2027**,
  asta 15/12/2026 â†’ 01/01/2027, asta 05/01/2027 â†’ immediato (finestra invernale).
- **Assegnazione asta** (`applyAssegna`): se differito, allo stato `PropostaContrattoAsta` viene
  scritto `differitaAl = decorrenza` e viene scalato **solo il prezzo** (nessuno stipendio, nessun
  contratto, nessuna riga in `rosa_giocatori`). I crediti dell'offerta si pagano subito.
- **Conferma presidente** (`confermaProposta`): se `differitaAl` e rosa piena (`totale >= 32`),
  Ã¨ **obbligatorio dichiarare il taglio** (`taglioContrattoId`) che avverrÃ  all'apertura; la proposta
  passa a `ACCEPTED_DEFERRED` senza movimenti finanziari. UI: banner + select taglio in
  `src/views/fanta/proposte-asta.ejs`.
- **Attivazione** `src/services/acquisti-differiti.service.js` + job `acquisti-differiti`
  (`30 5 * * *`): il giorno della decorrenza applica il taglio dichiarato, calcola lo stipendio sul
  **valore aggiornato** (10% sessione estiva / 5% invernale), crea contratto + riga rosa e passa la
  proposta a `ACTIVATED` (o `RELEASED` se non c'Ã¨ piÃ¹ spazio).
- **Rosa** (`src/views/fanta/rosa-dettaglio.ejs`): blocco â€œðŸ”’ Comprati a mercato chiusoâ€ con i
  giocatori in arrivo, quanto Ã¨ giÃ  stato pagato, la data di ingresso e il taglio dichiarato
  (badge `âœ‚ taglio 01/01` sulla riga del giocatore che uscirÃ , con la penale che pagherÃ ).
- **DB**: `proposte_contratto_asta` +`differitaAl`, +`taglioContrattoId` (migration
  `20260924130000_asta_acquisti_differiti`).

### Refactor: regola penale di taglio centralizzata + `services/taglio.service.js`

- La regola di lega della penale era **duplicata in 3 punti** (taglio diretto, richieste di
  taglio, offerta P2P). Ora vive in `utils/contractUtils.calcolaPenaleTaglio(contratto)`:
  **1 anno residuo â†’ nessuna penale e nessun recupero dello stipendio**; **2+ anni â†’ 1 annualitÃ 
  di stipendio per ogni anno oltre il primo** (2 anni â†’ 1 stipendio, 3 anni â†’ 2 stipendi).
- Il taglio atomico Ã¨ stato spostato da `controllers/contratti.controller.js` a
  **`services/taglio.service.js`** (`eseguiTaglioCore`) perchÃ© ora Ã¨ usato anche dall'attivazione
  degli acquisti a mercato chiuso. Il controller riesporta `_eseguiTaglioCore` per retro-compatibilitÃ .
- `eseguiTaglioCore(contrattoId, userId, opts)` accetta `opts.tx` (transazione esterna),
  `opts.contratto`, `opts.destinazione`, `opts.checkCapienza`, `opts.tipoTaglio`, `opts.extraLog`.
- **Il taglio all'attivazione di un acquisto differito ora applica la penale** (prima non
  addebitava nulla): la dichiarazione del taglio in `/fanta/proposte-asta` mostra la penale per
  ogni candidato, e anche il blocco â€œðŸ”’ Comprati a mercato chiusoâ€ in rosa la riporta.

### Fix: budget e stipendio degli acquisti a mercato chiuso

- **Il simulatore dell'asta applicava la regola vecchia** (`computeAssignments` in
  `services/asta-assignment.service.js`, chiamato da `showAssegna`/`applyAssegna` con
  `stipendioPct`): a mercato chiuso l'unico esborso immediato Ã¨ il **cartellino**, quindi lo
  stipendio va **escluso** dal budget di asta (`stipendioPctSim = sessione.differita ? 0 : stipendioPct`).
  Prima venivano scartati acquirenti che potevano pagare (es. 1.8 M di cartellino contati come 1.98 M).
  La pagina `/admin/asta/:data/assegna` mostra ora un banner con la decorrenza.
- **Stipendio all'attivazione con `checkCapienza: false`**: il prezzo Ã¨ giÃ  stato pagato
  all'aggiudicazione (spesso lasciando i crediti a zero), quindi se lo stipendio non fosse
  addebitabile l'attivazione fallirebbe **ogni giorno** lasciando l'acquisto bloccato.

---

## [2026-09-24] `task/nominationIssue` (asta senza offerte: restava bloccata)

### Fix: un'asta senza NESSUNA offerta non era piÃ¹ chiudibile â†’ giocatori bloccati

**Problema** (caso reale: asta lunedÃ¬ 21/09/2026): 2 nomination (Jay Robinson da Lorenzo,
Dominik Drobnic da Giulio), **0 offerte**. L'asta non Ã¨ mai stata assegnata e i due giocatori
sono rimasti con `availability='nominated'`, quindi **non piÃ¹ nominabili da nessuno** (il controllo
in fase di invio risponde `PLAYER_ALREADY_NOMINATED`), nemmeno dai nominatori stessi.

**Causa**: in `showMieNominations` (`src/controllers/nomination.controller.js`) la data dell'asta
da mostrare era presa **dall'ultima riga di `offerte_asta`**: senza offerte restava ferma all'asta
precedente (14/09, giÃ  completata) â†’ la pagina mostrava "assegnazioni completate" e **il bottone
"ðŸ† Assegna giocatori" non compariva mai** (Ã¨ renderizzato solo con `offerteRivelate.length > 0`).
Senza quel bottone l'unico punto del codice che riporta `availability` a `available` e marca le
nomination `FAILED` (`applyAssegna`, `asta-assignment.controller.js:537`) era irraggiungibile.

**Fix**: `revealAuctionDate` ora Ã¨ la piÃ¹ recente asta con **nomination ancora `PENDING` e data giÃ 
passata** (`nomination.findFirst({ status: 'PENDING', auctionDate: { lte: now } })`), con fallback
all'ultima offerta (fase di rivelazione invariata). Con le offerte virtuali al valore base
giÃ  previste dalla pagina ("valore base â€” nessuna offerta inviata"), il blocco "Classifica Offerte"
e il bottone admin compaiono anche con 0 offerte reali.

**Verifica** (solo lettura, nessuna scrittura): render della pagina `fanta/nominations` come admin
dal controller reale â†’ `revealAuctionDate = 2026-09-21T12:00`, 2 nomination PENDING, 2 offerte
virtuali (Lulic 71 â†’ Robinson 8,0 Â· BOrdello e PEcorina â†’ Drobnic 1,8), bottone
`/admin/asta/2026-09-21T12%3A00%3A00.000Z/assegna` presente.

**Nota**: esito previsto dopo il click su "Assegna": Robinson â†’ Lorenzo (8 cr, proposta da
confermare in 7 giorni), Drobnic â†’ **FAILED + giocatore liberato** (1,62 crediti disponibili e rosa
32/32 contro un costo di 1,98 cr). Alternativa: annullare le due nomination da `âœ• Annulla nom.`
(`POST /api/nominations/:id/annulla`), che libera subito i giocatori.

---

## [2026-09-24] `main` (statistiche: impatto dello scraping sulle quotazioni)

### Feature: nuova tab "ðŸ”„ Impatto Aggiornamento TM" in `/fanta/statistiche`

**Contesto**: lo scraping di TM del 24/09/2026 (03:00) ha rilevato 143 variazioni di quotazione
in una notte **fuori finestra di mercato** â€” quindi aggiornamenti TM, non operazioni dei presidenti.
Serviva una vista per capire chi ci ha guadagnato e chi ci ha perso.

**Come si ricostruisce il "prima â†’ dopo"** (`src/services/scraping-stats.service.js`, nuovo):

- lo storico `quotazioni` contiene una riga per ogni giocatore (ri)scritto dallo scraping; il job
  automatico gira con `skipUnchanged: true` â†’ le righe di un run **sono** le variazioni del run;
- le righe di un run sono scritte in pochi minuti: raggruppando per gap (> 2 h) si ricostruiscono i
  singoli run **senza tabella dedicata** (40 run negli ultimi 120 giorni);
- valore "dopo" = `quotazione.valore` della riga del run; valore "prima" = ultima `quotazione`
  precedente al run (`DISTINCT ON (giocatoreId) â€¦ ORDER BY createdAt DESC`);
- valore di una rosa = somma di `giocatori.valore` dei giocatori con contratto **valido**
  (Acquisto + Prestito), deduplicati per giocatore; `prima = dopo âˆ’ Î”`.

**Nuova sezione** (tab + voce sidebar "ðŸ”„ Impatto Aggiornamento TM", caricamento **lazy**: i dati vengono
calcolati solo con `?tab=scraping`):

- **nessun selettore del run**: la sezione sceglie da sola l'aggiornamento da mostrare â€”
  (1) l'ultimo run **fuori finestra di mercato** con almeno `SOGLIA_VARIAZIONI_TM` (=50) variazioni,
  (2) altrimenti l'ultimo run con â‰¥ 50 variazioni, (3) altrimenti l'ultimo run. La scelta e il motivo
  sono mostrati in testa ("Selezionato automaticamente: aggiornamento TM fuori finestra di mercato");
  resta possibile forzare un run via `?run=<ISO inizio run>` (deep link/diagnostica);
- KPI: Î” valore rose lega (prima â†’ dopo), giocatori **in rosa** aggiornati (su variazioni del run e su
  attivi in Serie A), quotazioni salite/scese con somma dei Î”, **Plusvalenza Reale** e
  **Minusvalenza Reale**;
- tabella per team (presidente + nome team) con valore rosa **prima**, **dopo**, Î” cr, Î” %, â†‘/â†“ e barra;
  riga totale lega; nota sui giocatori senza contratto (Î” non attribuibile a nessuna rosa);
- due liste (rivalutati â–² / svalutati â–¼) con squadra TM, presidente proprietario, Prima, Dopo, Î” cr,
  Î” % e la colonna **Plusvalenza Reale** / **Minusvalenza Reale**, con **ordinamento** cliccando le
  intestazioni (anche sulla nuova colonna) e **filtro per ruolo** (Tutti/P/D/C/A) lato client;
- **Plusvalenza/Minusvalenza Reale** = valore attuale âˆ’ **prezzo pagato all'acquisto**
  (`contratti.prezzoAcquisto`, non la quotazione TM del momento dell'acquisto): per-giocatore nelle
  liste (cr + %, tooltip con prezzo e valore attuale) e come **totali di lega** nei KPI (somma dei Î”
  positivi 292,6 cr su 39 giocatori e dei Î” negativi âˆ’349,4 cr su 36 sul run del 24/09). Chi non ha un
  `prezzoAcquisto` registrato mostra "â€”" ed Ã¨ escluso dai totali (1 giocatore sul run del 24/09):
  âš ï¸ **non** cambia la colonna Prima/Dopo, che resta il movimento TM del run;
- **i giocatori senza contratto valido sono esclusi** (non sono nella rosa di nessun presidente):
  non compaiono nelle liste nÃ© nei conteggi, e il loro Î” non entra in nessun KPI â€” restano solo
  in una nota informativa ("Esclusi N giocatoriâ€¦ 32 saliti, 26 scesi, Î” âˆ’26,3 cr") e nel campo
  `kpi.esclusiSenzaRosa`/`deltaEsclusi`. Sul run del 24/09: 62 esclusi su 143 variazioni (81 in rosa);
- collassabile con le variazioni che non toccano il valore (squadra/etÃ /ruolo);
- **testi leggibili sul campo**: le informazioni della sezione e le label delle tab stanno fuori dalle
  card bianche, quindi sopra la foto di sfondo di `body` (`/public/images/campo.jpg`): ora sono
  **bianche** con `text-shadow` (`.imp-on-bg`, `.imp-muted`, `.page-tab-btn`), mentre restano grigie
  le diciture **dentro** le card (su bianco). Fix collaterale: il JS delle tab non rimuove piÃ¹ la
  classe `active` dal tab-anchor (link, non `button`), che altrimenti perdeva la sottolineatura.

**File**: `src/services/scraping-stats.service.js` (nuovo),
`src/controllers/fanta.controller.js` (`showStatistiche`),
`src/views/fanta/statistiche.ejs`, `src/views/partials/nav.ejs`.

**Verifica**: render della view con dati reali (81 giocatori in rosa: 59 saliti / 19 scesi / 3 altre,
62 esclusi senza contratto, Î” rose lega +243 cr, plus/minus reale +292,6 / âˆ’349,4 cr, 0 caratteri
mojibake) + test in browser di ordinamento (incl. Plusvalenza Reale) e filtro ruolo.
Coerenza: Î£Î” in-rosa = Î” rose lega (+309 âˆ’ 66 = +243); Î£ plus/minus reale delle due liste = somma dei due KPI (âˆ’56,8).

---

## [2026-09-16] `fix/mercato-p2p-taglio-fr-u21` (mercato privato a rosa piena)

### Fix: la dichiarazione di taglio era ignorata per le destinazioni Fuori Rosa e U21

**Problema**: a rosa piena (32/32) l'offerta dal mercato privato verso **Fuori Rosa** o **U21**
non poteva mai concludersi. La gestione del taglio dichiarato (`taglioContrattoId`) esisteva solo
dentro il ramo `categoriaProposta === "InRosa"`: i rami FR/U21 rispondevano sempre
`{ rosaColma: true }` senza mai leggere la dichiarazione. La pagina apriva quindi la sezione
"âœ‚ Rosa al completo â€” Dichiarazione richiesta", ma ogni reinvio riceveva lo stesso errore
all'infinito, senza che la richiesta di taglio venisse mai creata. Vicolo cieco.

**Fix** (`src/controllers/mercato.controller.js`):

- nuova helper `_validaTaglioDichiarato({ req, myTeam, catDest, ruoloNuovo, totalePlayers, maxTotale, decorrenzaImmediata })`:
  valida ownership/validitÃ  del contratto da tagliare, le regole NON_RINNOVO e popola `req._taglio*`
  (logica prima inline nel solo ramo InRosa);
- il controllo "rosa piena" ora usa la stessa helper per **tutte** le categorie di destinazione;
- con taglio **IMMEDIATO** lo slot liberato deve essere quello che serve al nuovo acquisto:
  il giocatore tagliato deve occupare la **stessa categoria** di destinazione (per la destinazione
  In Rosa, se Ã¨ anche **dello stesso ruolo**, lo slot ruolo si libera esattamente e non serve
  nessuno spostamento titolare â†’ risolve anche il vicolo cieco In Rosa a 32/32, dove FR e U21 sono
  necessariamente pieni e lo spostamento era sempre impossibile);
- con taglio **differito** (FINE_STAGIONE / NON_RINNOVO, offerte con decorrenza futura) resta il
  comportamento storico, senza vincoli di categoria;
- guard nuova: offerta a decorrenza **immediata** + taglio differito â†’ rifiutata, perchÃ© il taglio
  a fine stagione non libera lo slot adesso (prima poteva generare rose oltre il limite);
- messaggio del caso "slot ruolo In Rosa esauriti" reso piÃ¹ chiaro quando la rosa Ã¨ piena.

**Fix** (`src/views/mercato/invia-offerta.ejs`):

- la tendina "Giocatore da tagliare" mostra ora anche la **categoria** di rosa
  (`[A Â· Fuori Rosa] Che Adams`), indispensabile per scegliere il taglio corretto;
- riquadro esplicativo sulla regola categoria/ruolo del taglio immediato.

**Verifica**: harness isolato su `creaOfferta` (con `trattativaMercato.findFirst/create`
intercettati, nessuna scrittura sul DB) su 10 scenari + regressione su rosa non piena.

---

## [2026-09-16] `fix/esubero-slot-asta` (gestione richiesta taglio)

### Fix: la pagina Esuberi ignorava gli acquisti all'asta da confermare

**Problema**: con la rosa esattamente al limite (32/32) e un giocatore vinto all'asta in
attesa di conferma, la card di `/fanta/proposte-asta` avvisava correttamente
("Rosa piena (32/32): richiedi il taglio di un giocatore"), ma cliccando
"Gestisci richiesta di taglio" la pagina `/fanta/esuberi` rispondeva
"âœ… Nessun esubero. La rosa Ã¨ nei limiti" e non permetteva di inviare alcuna richiesta
â†’ vicolo cieco, l'acquisto non era piÃ¹ confermabile.

**Causa**: `esubero` era calcolato come `max(0, contrattiValidi - maxTotale)`, quindi valeva 0
quando la rosa era *esattamente* piena. `confermaProposta` (`proposte-asta.controller.js`)
blocca invece giÃ  a `totale >= maxTotale`, perchÃ© il nuovo acquisto ha bisogno di uno slot
libero *prima* di essere confermato.

**Fix** (`src/controllers/richiesta-taglio.controller.js`):

- nuovo helper `_slotInArrivo(fantaTeamId)` â†’ conta le `PropostaContrattoAsta` in stato
  `PENDING` del team (acquisti vinti non ancora confermati, ognuno occuperÃ  uno slot);
- `esubero = max(0, contrattiValidi + slotInArrivo - maxTotale)`;
- le richieste di taglio giÃ  pendenti (`PENDING`/`CONDIZIONALE`) vengono scalate: il form
  chiede solo gli slot ancora da coprire (`esuberoDaRichiedere`);
- stesso calcolo nel POST `/fanta/esuberi` (validazione del numero di tagli richiesti).

**Fix** (`src/views/fanta/esuberi.ejs`):

- header con "`+N in arrivo`" e box informativo sugli acquisti dall'asta in attesa;
- alert che spiega quanti slot liberare e perchÃ© (rosa giÃ  piena);
- il form di richiesta taglio compare solo se ci sono slot ancora da coprire.

**Nota**: le richieste di taglio del mercato P2P non sono contate in `_slotInArrivo` perchÃ©
sono giÃ  dichiarate in fase di offerta (`RichiestaTaglio` collegata alla trattativa).

---

## [2026-09-10] `task/notificaMovimenti` (cadenza scraping)

### Scraping Transfermarkt: ogni 4 giorni fuori dalla finestra di mercato

- Nuova sezione **Admin â†’ Parametri â†’ â€œCadenza Scraping Quotazioniâ€** con intervalli configurabili tra
  due sync consecutivi: **in finestra di mercato** (estivo o invernale aperto) default **1 giorno**
  (comportamento attuale, il cron gira giÃ  ogni giorno) e **fuori finestra** default **4 giorni**.
  Include il toggle â€œSync automatico attivoâ€ (`sync_tm_auto_enabled`) e un pannello di stato live
  (finestra attiva oggi, cadenza in vigore, ultimo sync reale, prossima esecuzione, pulsante
  â€œAzzera timerâ€).
- Nuovo servizio `src/services/sync-tm-cadence.service.js`: stato finestre di mercato (`isInFinestra`,
  confronto GG-MM indipendente dall'anno), calcolo cadenza (`getStato`), `motivoSkip`, `segnaEseguito`
  e `resetTimer`. Timer persistito nel parametro `sync_tm_last_run` (ISO dell'ultima esecuzione reale).
- `src/jobs/cron-sync-tm.job.js`: espressione di default da `0 3 */2 * *` a **`0 3 * * *`** (check
  giornaliero) + **guard di cadenza**: se l'intervallo non Ã¨ trascorso il job esce senza scraping,
  senza email di riepilogo e senza WhatsApp. Un run con errore fatale **non** aggiorna il timer
  (ritenta al giro successivo). â€œAvvia oraâ€ da `/admin/cron-jobs` passa `ignoraCadenza: true`
  â†’ esegue sempre e riallinea il timer.
- `src/jobs/cron-anteprima-giornaliera.job.js`: la preview delle 09:00 mostra il sync di domani solo se
  la cadenza lo prevede (non piÃ¹ â€œgiorni dispari del meseâ€) e riporta la cadenza in vigore.
- Route nuove: `POST /admin/parametri/sync-tm-cadenza` (`saveParametroSyncTmCadenza`) e
  `POST /admin/parametri/sync-tm-reset-timer` (`resetSyncTmTimer`).
- `prisma/seed-parametri.js`: default `sync_tm_giorni_mercato = 1`, `sync_tm_giorni_fuori = 4`.
  **Nessuna migration.**

## [2026-09-09] `task/notificaMovimenti`

### WhatsApp gruppo default â€” posizioni rosa cambiate alla conferma acquisto asta

- Quando un presidente conferma un acquisto dall'asta (`confermaProposta` in
  `src/controllers/proposte-asta.controller.js`) e il giocatore entra in rosa con una
  posizione scelta (InRosa/FuoriRosa/U21) â€” eventualmente spostando un InRosa dello
  stesso ruolo in FuoriRosa/U21 per liberare lo slot â€” viene inviato un messaggio al
  **gruppo WhatsApp di default** (`whatsapp_group_id`, `sendToGroup` senza tipo).
- Il messaggio specifica: la squadra (`*Team*`), chi Ã¨ stato acquistato e la lista dei
  giocatori che hanno **cambiato posizione**, raggruppati per destinazione
  (`âœ… In rosa` / `ðŸš« Fuori rosa` / `ðŸ‘¶ U21`). Fire-and-forget, non blocca il redirect.
- Helper `_inviaWaPosizioniRosaAsta` + `WA_CAT_LABEL` nel controller. Nessuna migration.

### WhatsApp gruppo default â€” posizioni rosa cambiate negli acquisti P2P (mercato privato)

- Quando un acquisto **P2P immediato** viene completato (`_eseguiTransferimento` in
  `src/controllers/mercato.controller.js`) e l'acquirente **mette subito il giocatore
  InRosa** (categoria = "InRosa") â€” con l'eventuale spostamento di un suo InRosa dello
  stesso ruolo in FuoriRosa/U21 per fargli posto â€” viene inviato un messaggio al
  **gruppo WhatsApp di default** (`whatsapp_group_id`, `sendToGroup` senza tipo).
- Il messaggio specifica: la squadra acquirente (`*Team*`), chi Ã¨ stato acquistato (e da
  quale team) e i giocatori che hanno **cambiato posizione** (`âœ… In rosa` / `ðŸš« Fuori rosa`
  / `ðŸ‘¶ U21`). Fire-and-forget, dopo il commit del trasferimento.
- **NON** scatta per: trasferimenti con decorrenza futura (differiti â€” la rosa cambia solo
  all'attivazione in `attivaTrattativeDifferite`, fuori scope) e acquisti messi subito in
  FuoriRosa/U21. Il messaggio esistente sul gruppo `acquisto_p2p` resta invariato.
- Helper `_inviaWaPosizioniRosaP2P` + `P2P_WA_CAT_LABEL` nel controller. Nessuna migration.

---

## [2026-09-09] Fix riepilogo assegnazione asta â€” falsi "supera budget / non assegnata"

- **Problema**: riaperta DOPO l'applicazione, la pagina `/admin/asta/:data/assegna` ricalcolava la
  simulazione con i **crediti attuali**, che perÃ² erano giÃ  stati **scalati/impegnati all'applicazione**
  (SF aggiornate alle 22:25 per l'asta del 07/09). Risultato: presidenti che avevano appena "pagato" i
  propri acquisti venivano dichiarati `supera budget` e i loro giocatori mostrati come `non assegnata`,
  in contrasto con le assegnazioni reali (12/12, come da WhatsApp). Es.: BOrdello (crediti ora 4.17M,
  dopo aver prenotato Mastantuono 45M) risultava "rilasciato".
- **Fix** in `src/controllers/asta-assignment.controller.js` (`showAssegna`): se l'asta Ã¨ **giÃ  applicata**
  (esistono proposte non CANCELLED) la pagina mostra le assegnazioni **REALI** lette dalle
  `proposta_contratto_asta` (vincitore = fantaTeam della proposta, importo/stipendio/costo reale),
  nasconde la cascata (log vuoto) e nel riepilogo budget ripristina i crediti "prima dell'impegno"
  (`attuali + impegno` â†’ residuo = attuali). La simulazione con cascata resta solo per aste NON applicate.
- `daApplicare` = proposte ancora da creare: per asta applicata conta solo i giocatori senza proposta
  (pulsante "Applica" nascosto quando tutti sono giÃ  assegnati). View `admin/asta-assegna.ejs` aggiornata.
- Nessuna migration (solo controller + view).

---

## [2026-08-26] `task/fix_svincolati`

### Svincoli giocatori inattivi â€” rosa_giocatori non ripulita

- **Bug**: `approveSvincoliInattivi` (`src/controllers/admin.controller.js`) invalidava il contratto (`valido: false`) e accreditava il rimborso su SF, ma **non eliminava la riga `rosa_giocatori`** â†’ lasciava righe ORPHAN_ROSA (giocatore in rosa senza contratto valido) che occupavano slot di rosa bloccando il mercato P2P (i contatori slot InRosa/FuoriRosa/U21 leggono direttamente `rosa_giocatori`).
- **Caso reale**: lo svincolo di Christopher Nkunku (Ragionierugocaprozzi, InRosa) e Michele Di Gregorio (Meteorafagia FC, FuoriRosa) del 26/08/2026 06:30 UTC ha lasciato 2 righe orfane.
- **Fix** in `src/controllers/admin.controller.js` â†’ `approveSvincoliInattivi`: dentro la stessa `$transaction` ora esegue `tx.rosaGiocatore.deleteMany({ where: { fantaTeamId, giocatoreId } })` (stessa regola di `annullaContratto`, `finalizeRinnovi` REJECTED e fine-stagione step 3).
- **Pulizia dati**: script `scripts/fix-svincoli-orphan-rosa.js` â€” rimuove le righe ORPHAN_ROSA residue (Nkunku rosa#130, Di Gregorio rosa#1125). Verifica finale: 0 ORPHAN_ROSA, 0 MISSING_ROSA.

---

## [2026-08-16] `task/deepseek`

### Fix lock modifica-rosa

- **Bug**: dopo aver salvato la modifica rosa, un presidente poteva riaprire `/fanta/modifica-rosa`, modificare e risalvare (il lock `rosa_mod_salvata_<teamId>` non veniva mai rilevato).
- **Root cause**: `parametriService.getAll()` converte `"1"` â†’ numero `1`, ma i guard usavano l'uguaglianza stretta `=== "1"` (stringa), che non matcherebbe mai.
- **Fix** in `src/controllers/fanta.controller.js`: `showModificaRosa` e `saveModificaRosa` ora leggono il lock **direttamente dal DB** (`prisma.parametro.findUnique`) e confrontano con `Number(...) === 1` â†’ pagina bloccata (redirect `/?rosa_mod_bloccata=1`) e secondo salvataggio rifiutato (403).
- `src/middleware/auth.middleware.js`: `rosaModBloccata` con `Number(...) === 1` â†’ link sidebar "Modifica Rosa" disabilitato dopo il salvataggio.
- `src/views/dashboard.ejs` + `showDashboard`: quando il presidente ha giÃ  salvato, il banner mostra "âœ… Rosa giÃ  salvata" (pulsante disabilitato) al posto del pulsante attivo.

### Dashboard admin â€” rose salvate

- `src/controllers/admin.controller.js` (`showAdminDashboard`): nuova sezione che elenca i presidenti che hanno salvato la modifica rosa (dai parametri `rosa_mod_salvata_<fantaTeamId>`), con nome team, presidente e data/ora di salvataggio.
- `src/views/admin/dashboard.ejs`: sezione "ðŸ”€ Rose giÃ  salvate dai presidenti" con badge `salvati/totale`, tabella e link a `/admin/rose_mod_test`.

### Mercato P2P â€” spostamento InRosa â†’ U21

- **Estensione**: quando lo slot del ruolo InRosa Ã¨ esaurito, l'offerta P2P ora consente di liberare lo slot spostando un proprio giocatore InRosa dello stesso ruolo anche in **U21** (se ha â‰¤ 21 anni e c'Ã¨ uno slot U21 libero), oltre alla giÃ  esistente opzione FuoriRosa.
- `prisma/schema.prisma` + migration `20260816000002_add_spostamento_u21`: nuova colonna `TrattativaMercato.spostamentoU21Id` (FK â†’ giocatori).
- `src/controllers/mercato.controller.js`:
  - `creaOfferta`: validazione `spostamentoU21Id` (giocatore InRosa, stesso ruolo, etÃ  â‰¤ 21, slot U21 libero); risposta `roleFull` con flag `u21Libero`.
  - `_eseguiTransferimento` e `attivaTrattativeDifferite`: applicazione dello spostamento a U21 (immediato e differito).
  - `showInviaOfferta`: `miaRosaInRosa` include `eta` per la UI.
- `src/views/mercato/invia-offerta.ejs`: sezione spostamento con doppia opzione FuoriRosa / U21 (pulsanti dedicati).

---

## [2026-08-16] `task/movimenti_rosa`

### Nuovo modulo Movimenti Rosa

- **Nuovo modello Prisma `RichiestaMovimentoRosa`** (tabella `richieste_movimento_rosa`) per gli scambi dentro/fuori rosa: tipi `INFORTUNIO` (richiede approvazione admin) e `MERCATO_RT` (auto-approvato, tracciato per il blocco re-swap), stati `PENDING | APPROVATO | RIFIUTATO`, con relazione admin (`AdminRMR`) e relazioni giocatore (`RMREntra`/`RMREsce`).
- **Nuovo controller `src/controllers/movimentoRosa.controller.js`** â€” flusso completo di richiesta/approvazione/rifiuto movimenti rosa.
- **Nuovo job `src/jobs/rosa-mod-alert.job.js`** â€” alert sulle modifiche rosa.
- **Nuove viste**: `admin/movimenti-rosa.ejs` e `fanta/movimenti-rosa.ejs`, link aggiunto nel nav (`src/views/partials/nav.ejs`).
- **Route**: aggiunte in `src/routes/admin.js` e `src/routes/fanta.js`; mount in `src/server.js`.

### Modifiche correlate

- `src/controllers/mercato.controller.js` â€” supporto `spostamentoFuoriRosa` nelle trattative (relazione `TrattativaMercato.spostamentoFuoriRosaId` â†’ Giocatore, `TmSpostamento`).
- `src/controllers/richiesta-taglio.controller.js` â€” nuovo campo `tipo` (`IMMEDIATO | FINE_STAGIONE | NON_RINNOVO`) nelle richieste di taglio; gestione esubero condizionale.
- `src/controllers/rinnovi.controller.js` â€” adeguamento alle nuove logiche.
- `src/views/admin/richieste-taglio.ejs` e `src/views/fanta/rinnovi-mie.ejs` â€” aggiornate per il nuovo campo `tipo`.
- **Migration**: nuove migration per `richieste_movimento_rosa` e campo `tipo` su `richieste_taglio`.

---

## [2026-08-02] `task/improvement_2ago2026` *(branch corrente)*

### Automazione cron job

- **Nuovo job `cron-sync-tm`** â€” Sync Transfermarkt automatico ogni 2 giorni alle 03:00; scrive nel DB solo se ci sono variazioni reali; riallinea i ruoli dei giocatori liberi (senza contratto) come tail del sync. Email di riepilogo a `mrdownload@gmail.com` con log completo ed eventuali errori.
- **Nuovo job `cron-svincoli-alert`** â€” Ogni mercoledÃ¬ alle 10:00 notifica gli admin via banner se esistono contratti validi su giocatori diventati inattivi. I rimborsi restano manuali.
- **Nuovo job `cron-prelazioni-decay`** â€” Ogni giorno alle 01:00 marca `DECADUTA` le prelazioni scadute (stesso codice giÃ  in `listPrelazioni`, ora eseguito anche senza che l'admin apra la pagina).
- **Nuovo job `cron-snapshot-weekly`** â€” Ogni domenica alle 23:00 crea uno snapshot finanziario come baseline settimanale con idempotenza su parametro DB.
- **Nuovo job `cron-fine-stagione-step2`** â€” 30 giugno 05:00: esegue la decisione rinnovi (APPROVED/REJECTED) in base al salary cap, setta il parametro `fine_stagione_rollover_pronto`, invia email con tabella completa rinnovi/bocciati.
- **Nuovo job `cron-fine-stagione-rollover`** â€” 1Â° luglio 02:00: esegue step 3 (svincoli) + step 4 (rinnovi contratti) in transazione atomica, solo se lo step 2 Ã¨ stato completato e il rollover non Ã¨ stato bloccato dall'admin.
- **Nuovo job `cron-anteprima-giornaliera`** â€” Ogni giorno alle 09:00 invia agli admin una email con la preview delle attivitÃ  significative previste per il giorno successivo (sync TM, svincoli alert, riepilogo P2P, snapshot, fine stagione step 2/rollover/2B).

### Meccanismo veto rollover automatico

- Aggiunta route `POST /admin/fine-stagione/rollover/blocca` e `/sblocca` per bloccare/riattivare il rollover automatico del 1Â° luglio.
- Widget di stato nella pagina Fine Stagione con pulsante `â›” Blocca rollover` / `âœ… Sblocca rollover`.
- Parametri DB introdotti: `fine_stagione_rollover_pronto`, `fine_stagione_rollover_bloccato`, `fine_stagione_rollover_eseguito`, `fine_stagione_step2_auto_enabled`, `fine_stagione_rollover_auto_enabled`.

### Audit azioni su finanze e rose

- **Fix `decadiPrelazione`**: aggiunto `logAction` con `stato_precedente`/`stato_successivo`; l'operazione Ã¨ ora reversibile dal pannello Log.
- **Fix `rollbackLog`**: aggiunto `prelazione` in `ENTITA_MAP` â€” le prelazioni decadute possono essere ripristinate con il meccanismo rollback generico.
- `fine-stagione.controller.js`: esportati `_planStep2`, `_planStep3`, `_planStep4`, `_executeStep2Core`, `_executeRolloverCore` per i cron job.
- `sync-quotazioni.service.js`: aggiunto `opts.skipUnchanged` e campo `realChanges` nelle statistiche restituite.
- `prisma/seed-parametri.js`: aggiunto parametro `sync_tm_auto_enabled = true`.

---

## [2026-08-02] `task/UI_optimization`

### Admin nav â€” riorganizzazione menu

- `src/views/admin/_tabs.ejs`: nav riscritta con **5 gruppi tematici** separati da divisori visivi (Contratti, Rosa, Finanze, Lega, Dati).
- Rimossa voce **"Nuovo Contratto"** (ridondante â€” accessibile da Contratti e dal Pannello).
- Aggiunta voce **"Calendario"** (pagina esistente ma assente dal nav).
- Voci rinominate per chiarezza: `Differiti â†’ Trasferimenti Differiti`, `Snapshot SF â†’ Snapshot Finanze`, `Sync TM â†’ Quotazioni TM`, `Classifica â†’ Premi Classifica`, `Modifica Rose â†’ Rose`, `Riordina Rose â†’ Ordine Rose`.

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
- `src/views/partials/nav.ejs`: ottimizzazioni sidebar mobile, miglioramento responsivitÃ .
- `src/controllers/mercato.controller.js`: fix bug doppia vendita su trattativa â€” `creaOfferta` e `rispondiOfferta` ora controllano trattative `COMPLETED_DEFERRED` attive prima di procedere.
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

- `src/controllers/mercato.controller.js`: fix logica P2P â€” validazione corretta stato `COMPLETED_DEFERRED` nei controlli pre-offerta.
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
