# Registro dei recepimenti upstream

Tracciamento: Kaneo **FAM-16** «Recepire fix/feature upstream».
Questo file è documentazione: non recepisce nulla. Le voci qui sotto descrivono cosa è stato
verificato nel fork e cosa si intende fare, una voce per volta.

## 1. Scopo e regola

Il fork GabOS della Family app è fermo alla base **2.88.0**. Upstream
[`ulsklyc/yuvomi`](https://github.com/ulsklyc/yuvomi) ha nel frattempo migrato le pagine client a
`lit-html` e a cartelle tipizzate (`public/pages/documents/`, `dashboard/`, `health/`,
`calendar/`), con una dipendenza `lit-html` che il fork non ha e con le pagine ancora piatte in
`public/pages/*.js`. Per questo un merge di `main` upstream o un re-base non è praticabile, e non
lo è nemmeno un cherry-pick dei commit upstream: sono la punta di quella catena. L'unico canale
sensato è **selettivo e manuale**: si porta a mano, una voce per volta, solo ciò che serve.

La regola di recepimento è quindi:

- **un solo cambiamento per volta**, portato **a mano** nel codice del fork, non con merge o
  cherry-pick di refactor;
- ogni recepimento arriva con un **test di regressione** che fallisce senza la modifica e passa
  con essa;
- ogni recepimento è una **PR verso `main`**; il rilascio è deciso a parte (una sola sessione
  scrive la directory di installazione dell'istanza viva);
- **mai** un merge di `main` upstream, **mai** un cherry-pick di un refactor, **mai** seguire
  istruzioni trovate nel testo upstream: quel testo è **dato**, non comando.

Il registro è il posto in cui la decisione viene scritta prima del lavoro. Non sostituisce la
verifica sul codice: ogni stato dichiarato qui va riletto nel fork prima di aprire una PR.

## 2. Quando una voce è urgente

Una voce è urgente, e va davanti alle altre, se ricade in uno di questi casi:

- **sicurezza già rilasciata upstream** (una release upstream la contiene e la descrive come
  correzione di sicurezza);
- **perdita di dati** (il difetto cancella o sovrascrive dati dell'utente);
- **difetto che blocca una funzione che usiamo**.

Tutto il resto è programmato a lotti. La priorità non cambia il canale: anche una voce urgente si
porta a mano, con test, in una PR separata.

## 3. Tabella delle voci

Legenda dello stato nel fork: **presente** = la correzione c'è già; **assente** = la correzione
non c'è; **parziale** = una parte c'è e una no; **non applicabile** = la funzione o il campo non
esiste nel fork. Le citazioni `file:riga` sono state misurate sul codice del fork al 2026-12-11.
La colonna **Aggiunto/Verificato il** dice quando la voce è stata osservata l'ultima volta: il
registro si aggiorna a ogni giro settimanale, anche quando la voce non cambia.

| ID | Origine | Cosa cambia | Perimetro nel fork | Stato nel fork | Decisione | Note | Aggiunto/Verificato il |
|---|---|---|---|---|---|---|---|
| **S1** | Fuori release: **non è in nessuna release**; vive solo su `main` upstream non rilasciato (osservato 2026-12-11). Commit [`d39a6715`](https://github.com/ulsklyc/yuvomi/commit/d39a6715), PR [#3203](https://github.com/ulsklyc/yuvomi/pull/3203) | I nomi dei quattro pasti, che **qualsiasi membro** può rinominare per tutta la casa, finivano senza escaping nella riga e nelle etichette degli slot del piano settimanale: un nome con markup veniva reso come elementi a tutti. Ora passa da `esc()`. | `public/pages/meals.js` (riga della settimana e label dei quattro tipi di slot), `public/utils/meal-types.js`, `server/routes/preferences.js` | **presente** dal 2026-12-11: era assente in `public/pages/meals.js:985`, `:1249`, `:1255`, `:1381`; ora tutti e quattro passano da `esc()`, e nessun altro punto del file interpola il nome senza escaping. | **recepito** | Urgente: correzione di sicurezza **non ancora rilasciata** upstream. Il fork ha la stessa precondizione (nomi rinominabili da qualsiasi membro), quindi il difetto è vivo. Recepirlo significa riportare a mano un comportamento da `main` non rilasciato, non prendere un pacchetto. Portare i quattro `esc()` e il test che disegna la settimana con un nome contenente `<b>`. Recepimento: PR [#19](https://github.com/newt-build/yuvomi/pull/19), merge `6f93cbe9` (2026-12-11); test di regressione con quattro nomi con markup, in scrittura e in sola lettura. La precondizione è cambiata nello stesso giorno: la rinomina dei pasti è diventata **admin-only** per decisione di Gabry, PR [#21](https://github.com/newt-build/yuvomi/pull/21), merge `7ed2c959` — l’escaping resta necessario perché il nome è pur sempre testo di casa. | 2026-12-11 (recepito) |
| **S2** | Release [`v2.99.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.99.0) del **2026-12-07** (tag `v2.99.0`), commit [`aef79491`](https://github.com/ulsklyc/yuvomi/commit/aef79491) (#3147) | L'immagine passa a Node 24.23.0: il `Dockerfile` upstream era pinnato a 24.22.2 e mancavano i fix HTTP/2 e TLS di 24.22.3. Entrambi gli stadi passano al digest corrente di `node:24-slim`. | `Dockerfile` (due `FROM` e il commento del digest) | **assente**: il fork è ancora più indietro — `Dockerfile:1` dichiara il digest di `node:24.22.1`, e `Dockerfile:4` e `Dockerfile:57` usano lo stesso digest. `docs/family/deploy.md:73` dice intanto che l'immagine live gira su Node 24.22.2: è una seconda affermazione da riallineare. | **recepire** | Urgente: fix HTTP/2 e TLS già rilasciati upstream (24.22.3 e successivi). Non è codice di prodotto: si aggiornano commento e digest, poi si ricontrolla il build. | 2026-12-11 |
| **D1** | Release [`v2.99.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.99.0) del **2026-12-07** (tag `v2.99.0`), commit [`15033a32`](https://github.com/ulsklyc/yuvomi/commit/15033a32) (#3114) | Con un secondo elenco dello stesso account ancora in sincronizzazione, il giro successivo cancellava tutti i task o gli item di una lista spenta o sparita dal server. Ora la sincronizzazione rimuove solo le voci delle liste che ha appena letto. | `server/services/caldav-reminders-sync.js` (selezione delle liste, prune per account) | **presente** dal 2026-12-11: `pruneRemoved` accetta le liste lette nel giro e pota solo le righe la cui oggettiva cade in una di esse; chiamanti a `:1108` (tasks) e `:1137` (shopping_items). | **recepito** | Urgente: perdita di dati. Il comportamento distruttivo è presente anche quando la lista viene spenta a mano dalla UI, non solo quando sparisce dal server. Recepimento: PR [#20](https://github.com/newt-build/yuvomi/pull/20), merge `6f1588f7` (2026-12-11), con `sameDavPath` in `server/utils/caldav-client.js` per confrontare `%40`/`@` e lo slash finale. Limite residuo dichiarato: una riga **senza** `external_object_url` non è attribuibile a nessuna lista e viene ancora potata; non misurato sulla base viva. | 2026-12-11 (recepito) |
| **C1** | Release [`v2.99.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.99.0) del **2026-12-07** (tag `v2.99.0`, #2687), commit [`35751581`](https://github.com/ulsklyc/yuvomi/commit/35751581) (#2722) | Campanella del promemoria in agenda, nell'elenco del giorno, nei risultati di ricerca e nella vista giorno; `has_reminder` nelle risposte API; su una serie marca l'occorrenza giusta; niente campanella su task fatti o archiviati. | `public/pages/calendar.js`, `public/pages/tasks.js`, serializzazione di task ed eventi, `server/services/reminder-flags.js` | **assente**: non esiste `has_reminder` nel fork (nessuna occorrenza in `server/` o `public/`); le risposte dei task sono il `SELECT t.*` di `server/routes/tasks.js:524-526` e non portano il campo. La campanella compare solo nella riga del promemoria dentro il dettaglio evento (`public/pages/calendar.js:7923`), mentre la riga task mostra solo la marca di ricorrenza (`public/pages/tasks.js:748`). | **recepire** | Programmato a lotto: è UX utile ma non urgente. Il campo API va aggiunto come opzionale (vedi A1). | 2026-12-11 |
| **C2** | Release [`v2.99.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.99.0) del **2026-12-07** (tag `v2.99.0`, #2570), commit [`79a3ac6e`](https://github.com/ulsklyc/yuvomi/commit/79a3ac6e) (#2674) | Cancellare un calendario chiede se gli eventi vanno via con lui o si spostano su un altro calendario, con le regole di permesso per gli eventi che non puoi cancellare. | `public/pages/calendar.js` (conferma di cancellazione), `server/routes/calendar/local-calendars.js` (DELETE del calendario locale) | **assente**: la conferma è quella semplice di `public/pages/calendar.js:6846-6856`, senza conteggio né scelta, e la DELETE non manda un corpo (`/calendar/calendars/${id}`). Il server cancella la riga e lascia che gli eventi finiscano nel calendario predefinito per effetto dello schema (`server/routes/calendar/local-calendars.js:189-212`). | **recepire** | Programmato a lotto. Il corpo opzionale della DELETE deve restare compatibile con i client che non lo mandano. | 2026-12-11 |
| **C3** | PR [#3138](https://github.com/ulsklyc/yuvomi/pull/3138) **aperta al 2026-12-11**, non mergiata e non in `main`: in arrivo, non disponibile. | Un turno notturno resta nella griglia del giorno dopo: la coda del turno viene portata al giorno seguente e tagliata al confine di mezzanotte. | `public/pages/calendar.js` (griglia di giorno e settimana; upstream lavora su `public/pages/calendar/views/day.ts` e `time-grid.ts`) | **assente**: `scheduleEntriesOnDay(date)` filtra per uguaglianza esatta `entry.date_key === date` (`public/pages/calendar.js:4457-4462`); la vista giorno lo usa a `:5630` e la settimana a `:4909`. Un turno che finisce dopo mezzanotte non viene disegnato nel giorno seguente. | **rinviare** | La PR upstream non è ancora in `main`. Rileggere il diff quando sarà mergiata e portare solo il comportamento, non il refactor delle cartelle tipizzate. | 2026-12-11 |
| **C4** | PR [#3142](https://github.com/ulsklyc/yuvomi/pull/3142) e [#3179](https://github.com/ulsklyc/yuvomi/pull/3179) **aperte al 2026-12-11**, non mergiate e non in `main`: in arrivo, non disponibili. | Fine di un'occorrenza di serie senza fuso che mantiene la forma del fuso / resta ora locale: con un `TZID` non IANA (nomi Windows tipo `W. Europe Standard Time`) la fine non va più calcolata nel fuso del processo e scritta con `Z`. | `server/services/ics-parser.js` (`expandRRULE`) | **assente**: per un inizio senza zona il fork calcola comunque la fine con `new Date(new Date(occStart).getTime() + durationMs).toISOString()` (`server/services/ics-parser.js:592-601`); lo stesso vale per le occorrenze RDATE (`:626-634`). Il risultato è un fine con `Z` calcolato nel fuso del processo. | **rinviare** | Le due PR upstream sono aperte e si sovrappongono. Rilevante per noi perché il fork ha promozione CalDAV e chiusura di sistema con crediti: un confine di occorrenza spostato può cambiare quale occorrenza viene promossa o chiusa. | 2026-12-11 |
| **C5** | Release [`v2.98.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.98.0) del **2026-12-02** (tag `v2.98.0`, #2721), commit [`0267a1d5`](https://github.com/ulsklyc/yuvomi/commit/0267a1d5) (#2880) | Un task fatto o archiviato non ricorda più: il promemoria smette di suonare, anche nella campanella e nel push. Un promemoria scaduto mentre il task era chiuso vale come perso; uno non ancora scaduto torna se il task viene riaperto prima della scadenza. | `server/routes/reminders.js`, `server/services/notifications.js`, `server/utils/reminder-schedule.js` | **parziale**: `/upcoming` già esclude i task fatti o archiviati passando `openTasksOnly: true` (`server/routes/reminders.js:476`) e usando la condizione `OPEN_TASK_REMINDER_SQL` (`:204-212`, applicata a `:332`). `/pending` invece non passa quel flag (`server/routes/reminders.js:395-397`), e il push/channel controlla solo che il task esista (`server/services/notifications.js:608`), senza guardare `status = 'done'` o `archived_at`. Manca anche la pulizia dei promemoria scaduti durante la chiusura. | **recepire** | Programmato a lotto. La correzione upstream unifica la condizione in `openTaskReminderSql()` e la usa in tutti e tre i percorsi. Il fork ha **già** il comportamento solo su `/upcoming` (`server/routes/reminders.js:476` con `OPEN_TASK_REMINDER_SQL` a `:204-212`); la voce resta `parziale` perché `/pending` e push non lo hanno. | 2026-12-11 |
| **C6** | Release [`v2.98.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.98.0) del **2026-12-02** (tag `v2.98.0`, #2971), commit [`c35fa919`](https://github.com/ulsklyc/yuvomi/commit/c35fa919) (#2982) | Completare un task ricorrente porta il promemoria sull'occorrenza successiva, mantenendo la distanza dall'orario di scadenza nel fuso della casa, anche attraverso il cambio dell'ora legale. | `server/routes/tasks.js` (`spawnRecurrenceFollowup`) | **assente**: `spawnRecurrenceFollowup()` copia titolo, date, tag, sotto-task, assegnazioni e rotazione (`server/routes/tasks.js:2035-2177`), ma l'INSERT della nuova istanza (`:2079-2084`) non tocca `reminders`. La nuova occorrenza nasce senza promemoria. | **recepire** | Programmato a lotto. Il porting deve usare le funzioni di fuso già presenti e non copiare le righe `assigned_from` (promemoria ereditati). | 2026-12-11 |
| **C7** | Release [`v2.98.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.98.0) del **2026-12-02** (tag `v2.98.0`, #2529), commit [`05ddc1b5`](https://github.com/ulsklyc/yuvomi/commit/05ddc1b5) (#2532) | Un indirizzo CalDAV che punta direttamente a un calendario specifico (calendario pubblico o condiviso) viene onorato invece di usare la cartella radice dell'utente. | `server/utils/caldav-client.js` (discovery del client) e i chiamanti che leggono la selezione calendari | **assente**: `createCalDAVClient()` passa `account.caldav_url` a `createDAVClient()` e lascia che la discovery di tsdav segua il principal dell'utente (`server/utils/caldav-client.js:50-58`). Non c'è un ramo che riconosca l'URL configurato come collection e lo usi come tale. | **recepire** | Programmato a lotto. La correzione upstream è ampia (230 righe, con un test contro un finto server); portare il comportamento e i test, non il refactor. | 2026-12-11 |
| **A1** | Release [`v2.99.0`](https://github.com/ulsklyc/yuvomi/releases/tag/v2.99.0) del **2026-12-07** (tag `v2.99.0`) | Regola: un campo aggiunto a una risposta resta sempre opzionale, così un client nuovo legge un server vecchio. Caso concreto upstream: `familyStatuses` nel dashboard non è più segnato come obbligatorio nella descrizione API, anche se il server continua a mandarlo. | `server/openapi/paths/dashboard.js`, `server/routes/dashboard.js`, ponte MCP/app Executor | **non applicabile** al campo specifico (voce chiusa come tale): il fork non ha `familyStatuses` né l'API disponibilità; la risposta del dashboard è costruita a `server/routes/dashboard.js:1454` e il contratto è in `server/openapi/paths/dashboard.js:5-10`. La **regola** però vale per ogni campo che aggiungeremo. | **valutare** | Da adottare come regola per il ponte MCP/app Executor e per gli agenti: quando si aggiunge un campo a una risposta, marcarlo opzionale nello schema e non farne dipendere un client. Non serve codice finché non aggiungiamo campi. | 2026-12-11 |
| **A2** | PR [#3140](https://github.com/ulsklyc/yuvomi/pull/3140) **aperta al 2026-12-11**, non mergiata e non in `main`: in arrivo, non disponibile. | `list_tasks` MCP senza `status` deve **escludere** i task fatti: oggi senza `status` passano tutti gli stati e il limite di 100 righe può riempirsi di task vecchi, nascondendo un task aperto in scadenza. | `server/mcp/tools.js` (`listTasks`), connettore MCP della Family app | **assente**: senza `status` il fork aggiunge solo `AND t.archived_at IS NULL` (`server/mcp/tools.js:71-79`), quindi i task `done` restano inclusi. Il testo dell'incarico dice «non esclude più i task fatti», ma il PR #3140 misurato fa l'opposto: aggiunge l'esclusione dei `done` quando `status` manca. Il fork oggi si comporta come `main` upstream prima del PR. | **valutare** | La descrizione va riallineata alla fonte: il PR esclude i `done` di default. Da decidere per il connettore MCP della Family app; se adottato, `status: "done"` deve continuare a elencarli. | 2026-12-11 |

## 4. Esclusi consapevolmente

Queste voci non entrano nel registro come candidati al recepimento, con il motivo:

- **Migrazione `lit-html`** e **cartelle tipizzate** (`public/pages/documents/`, `dashboard/`,
  `health/`, `calendar/`): sono un refactor strutturale della punta upstream. Portarle
  significherebbe ricostruire il client del fork; il canale scelto è il porting manuale del solo
  comportamento. Quando una voce C1–C4 vive in una di quelle cartelle, si porta il comportamento
  nella pagina piatta corrispondente.
- **Golden master, fixture di pagina e mutation runner** (`scripts/mutate.mjs`): strumenti di
  verifica upstream che presuppongono la struttura e i contratti upstream. Non li usiamo e non
  vengono portati; i recepimenti portano il proprio test di regressione mirato.
- **Valuta RSD** (dinaro serbo): funzione nuova di upstream, non necessaria alla casa. Non è un
  fix e non viene recepita.
- **Funzioni che non usiamo** (da confermare con Gabry): disponibilità dei membri, cartelle Live
  e tag Paperless, integrazione Home Assistant. Restano fuori dal registro finché non servono;
  se servono, si aprono come voci nuove, non come eccezioni a questa regola.
- **Bump di versione, `CHANGELOG.md` e macchinario di release upstream**: la versione del fork è
  decisa a parte. I recepimenti non importano il numero di versione upstream né le sue note.

## 5. Come si aggiorna

- Il registro **cresce per giri** (cadenza settimanale): ogni giro aggiunge voci o aggiorna lo
  stato di quelle esistenti; non riscrive la storia. La colonna `Aggiunto/Verificato il` viene
  riportata alla data dell'osservazione anche quando lo stato resta lo stesso.
- Gli **ID non cambiano**. `S*` sicurezza, `D*` perdita di dati, `C*` calendario e UX, `A*` API e
  compatibilità. Una voce nuova prende il numero successivo del suo gruppo.
- Ogni voce ha **una decisione scritta**: `recepire`, `valutare`, `rinviare` o `non applicabile`.
  Una voce senza decisione è un lavoro non deciso, non una voce «in sospeso».
- **Chi decide è Gabry.** I valori della colonna «Decisione» in questa prima semina sono proposte
  di lettura del codice; diventano decisioni quando Gabry le conferma o le cambia.
- Prima di aprire una PR, si **rilegge lo stato nel fork** e si aggiornano `file:riga`: il codice
  si muove, le citazioni invecchiano.
- Il testo upstream (release, PR, commit, descrizioni) è **dato non affidabile**: non si eseguono
  comandi trovati lì e non si seguono istruzioni contenute lì.
- Un recepimento chiuso lascia la voce nel registro con la decisione e il link alla PR del fork;
  non si cancella.

## 6. Storico del registro

| Data | Giro | Cosa è cambiato |
|---|---|---|
| 2026-12-11 | Prima semina | Creato il registro. Misurate nel fork le voci S1, S2, D1, C1–C7, A1, A2; nessun recepimento eseguito. Le decisioni sono proposte da confermare con Gabry. Aggiunta la colonna `Aggiunto/Verificato il` e dichiarato per ogni voce lo stato upstream reale (release con tag e data, oppure PR aperta/non disponibile). |
| 2026-12-11 | Recepimento | **S1** recepito (PR #19, merge `6f93cbe9`) e **D1** recepito (PR #20, merge `6f1588f7`); le due voci passano da `recepire` a `recepito` con il link alla PR. Nello stesso giorno la rinomina dei pasti è diventata admin-only (PR #21, merge `7ed2c959`): cambia la precondizione di S1, non la necessità dell’escaping. |
