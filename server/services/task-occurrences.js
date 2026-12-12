/**
 * Modul: Taegliche Vorkommen (FAM-11 / Orca #85)
 * Zweck: Der Server haelt den Kalendertag einer taeglichen Aufgabe selbst -
 *        EINE Stelle, die entscheidet, welches Vorkommen heute gilt, und EIN
 *        Weg, der das fehlende anlegt.
 * Abhaengigkeiten: better-sqlite3-Handle (synchron), wird vom Aufrufer
 *        uebergeben; die reine Serienrechnung aus services/recurrence.js.
 *
 * WARUM DER TAG HIER ENTSTEHT UND NICHT IM CLIENT. Bis #85 legte nur die
 * Erledigung die naechste Instanz an (spawnRecurrenceFollowup). Damit gab es
 * den neuen Tag nur, wenn jemand die Aufgabe abgehakt hatte: eine offene,
 * eine halb erledigte und eine vollstaendige, aber offen gelassene taegliche
 * Aufgabe standen am Morgen danach unveraendert da - mit dem Datum von gestern.
 * Kiosk und Aufgabenliste zeigten beide denselben alten Stand, weil keiner von
 * ihnen schreiben darf. Der Tag ist eine Aussage des Servers; die Oberflaeche
 * liest sie nur.
 *
 * DIE IDENTITAET IST (SERIE, KALENDERTAG), NICHT DIE ZEILE. `tasks` ist die
 * Zeile des Vorkommens, `occurrence_series_id`/`occurrence_date` sind seine
 * Identitaet (Migration 297). `due_date` bleibt die Anzeige und darf sich
 * bewegen; `occurrence_date` sagt, fuer welchen Tag die Zeile angelegt wurde,
 * und wird nicht umgeschrieben. Der partielle UNIQUE-Index
 * `ux_tasks_occurrence` ist das Netz: hoechstens eine Kopfzeile je Serie und
 * Tag, auch nach Neustart, parallelem Zugriff oder spaeter Spunta.
 *
 * NUR TAEGLICH, NUR YUVOMIS EIGENE SERIE, NUR AN DER FAELLIGKEIT VERANKERT.
 *   - `recurrence_from_completion = 1`: die Serie rechnet ab dem Tag der
 *     Handlung („N Tage nach dem Filterwechsel"). Ein Vorkommen am Morgen
 *     danach zu erzeugen hiesse, den Tag zu erfinden, an dem jemand abgehakt
 *     haette. Diese Serie bleibt beim Spawn.
 *   - `external_rrule`: die Regel gehoert einer anderen App (#2506); Yuvomi
 *     legt dafuer keine Zeile an.
 *   - Serien ohne gueltiges `due_date` werden uebersprungen, statt einen Tag
 *     zu raten.
 *   - `INTERVAL > 1` bzw. „naechstes Vorkommen nicht heute": nichts anlegen.
 *     „Nicht in der Fälligkeit" bleibt unveraendert.
 *
 * DER SCHREIBER IST EINER. Diese Datei entscheidet WELCHE Serie an WELCHEM Tag
 * gehoert und ruft dann den registrierten Spawner - im Betrieb genau
 * `spawnRecurrenceFollowup` aus routes/tasks.js, also derselbe Code, der die
 * Folgeinstanz beim Abhaken anlegt (Rotation, Tags, Teilaufgaben, CalDAV-Ziel
 * inklusive). Kein zweiter INSERT-Pfad, keine zweite Fassung der Kopierregeln.
 * Der Rollover wird lazy ausgeloest (GET /tasks, GET /dashboard), damit nach
 * Inaktivitaet, Neustart oder Zeitumstellung der ERSTE Zugriff den richtigen
 * Tag sieht - ohne zweiten Scheduler.
 */

import { parseRRule, nextOccurrenceAfter } from './recurrence.js';
import { todayKey } from '../utils/timezone.js';
import { syncTaskCompletion } from './task-completions.js';

/** Die eine Aussage „das ist eine taegliche Serie" - an einer Stelle.
 * @param {any} rule
 */
export function isDailyRule(rule) {
  return parseRRule(rule)?.freq === 'DAILY';
}

/**
 * Der Schalter zum Anhalten (Ruecknahme ohne Datenverlust): fehlt er, laeuft
 * der Rollover. `0` haelt ihn an; bereits angelegte Vorkommen und Quittungen
 * bleiben unangetastet.
 * @param {any} d
 */
export function occurrenceRolloverEnabled(d) {
  try {
    const row = d.prepare("SELECT value FROM sync_config WHERE key = 'tasks_daily_occurrence_rollover'").get();
    return row == null || String(row.value) !== '0';
  } catch {
    // Fail-closed: ohne lesbare Konfiguration wird nichts geschrieben.
    return false;
  }
}

/**
 * Der registrierte Spawner. Rueckgabe: true, wenn eine Zeile entstanden ist.
 * @type {null | ((task: any, dateKey: string) => boolean)}
 */
let occurrenceSpawner = null;

/**
 * Einmal beim Laden der Aufgaben-Routen gesetzt. Der Spawner liegt dort, wo
 * Rotation, Tags, Teilaufgaben und das CalDAV-Ziel schon zu Hause sind; dieses
 * Modul kennt ihn nur als Funktion, damit kein Importkreis entsteht.
 * @param {((task: any, dateKey: string) => boolean)|null} spawner
 */
export function setOccurrenceSpawner(spawner) {
  occurrenceSpawner = typeof spawner === 'function' ? spawner : null;
}

/** Gibt es dieses Vorkommen schon? (Der Index ist das Netz, das ist der Weg.) */
/**
 * @param {any} d
 * @param {any} seriesId
 * @param {any} dateKey
 */
export function occurrenceExists(d, seriesId, dateKey) {
  if (seriesId == null || !dateKey) return false;
  return !!d.prepare(`
    SELECT 1 FROM tasks
     WHERE occurrence_series_id = ? AND occurrence_date = ? AND parent_task_id IS NULL
     LIMIT 1
  `).get(seriesId, dateKey);
}

/**
 * Holt die Identitaet fuer eine Kopfzeile nach, die noch keine traegt (eine
 * gerade angelegte oder umgestellte taegliche Aufgabe). Aendert NICHTS an
 * anderen Zeilen; kann der Index nicht stehen (die Identitaet ist schon
 * vergeben), bleibt die Zeile ohne - der Rollover legt dann auch nichts an.
 * @returns {number|null} die Serienkennung oder null
 */
/**
 * @param {any} d
 * @param {any} row
 * @returns {number|null}
 */
function adoptOccurrenceIdentity(d, row) {
  const date = String(row.due_date ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const seriesId = Number(row.recurrence_series_id ?? row.id);
  try {
    d.prepare(`
      UPDATE tasks
         SET occurrence_series_id = ?, occurrence_date = ?
       WHERE id = ? AND occurrence_series_id IS NULL
    `).run(seriesId, date, row.id);
  } catch {
    return null;
  }
  return seriesId;
}

/**
 * DIE EINE STELLE, DIE DEN TAG HERSTELLT.
 *
 * Liest die taeglichen Kopfzeilen, nimmt je Serie das spaeteste Vorkommen und
 * legt genau dann eines fuer HEUTE an, wenn die Serie heute faellig ist und es
 * das Vorkommen noch nicht gibt. Transaktional und idempotent: ein zweiter
 * Aufruf am selben Tag findet die Zeile und schreibt nichts.
 *
 * @param {any} d
 * @param {{ now?: Date }} [opts]
 * @returns {{ today: string, created: number, enabled: boolean }}
 */
export function materializeDailyOccurrences(d, { now = new Date() } = {}) {
  const today = todayKey(d, now);
  if (!occurrenceRolloverEnabled(d)) return { today, created: 0, enabled: false };
  if (!occurrenceSpawner) return { today, created: 0, enabled: true };
  const spawner = occurrenceSpawner;

  const rows = d.prepare(`
    SELECT *
      FROM tasks
     WHERE parent_task_id IS NULL
       AND archived_at IS NULL
       AND is_recurring = 1
       AND recurrence_rule IS NOT NULL
       AND COALESCE(recurrence_from_completion, 0) = 0
       AND (external_rrule IS NULL OR external_rrule = '')
       AND due_date IS NOT NULL
       AND length(due_date) >= 10
  `).all().filter((/** @type {any} */ row) => isDailyRule(row.recurrence_rule));

  // Je Serie das spaeteste Vorkommen: danach wird gerechnet, nicht nach der
  // Zeile mit der groessten ID - eine vorgezogene Zeile kann spaeter angelegt
  // worden sein und trotzdem frueher faellig sein.
  /** @type {Map<number, any>} */
  const latest = new Map();
  for (const row of rows) {
    const key = Number(row.occurrence_series_id ?? row.recurrence_series_id ?? row.id);
    const current = latest.get(key);
    const due = String(row.due_date).slice(0, 10);
    if (!current || due > String(current.due_date).slice(0, 10)
      || (due === String(current.due_date).slice(0, 10) && Number(row.id) > Number(current.id))) {
      latest.set(key, row);
    }
  }

  let created = 0;
  d.transaction(() => {
    for (const row of latest.values()) {
      const due = String(row.due_date).slice(0, 10);
      // Heute (oder spaeter) schon gedeckt - auch eine vom Menschen auf morgen
      // verschobene Zeile deckt den Tag, an dem sie jetzt steht.
      if (due >= today) continue;
      const next = nextOccurrenceAfter(due, row.recurrence_rule, today);
      if (next !== today) continue;
      const seriesId = row.occurrence_series_id ?? adoptOccurrenceIdentity(d, row);
      if (seriesId == null) continue;
      if (occurrenceExists(d, seriesId, today)) continue;
      // Der Spawner meldet, ob er eine CalDAV-Ausgabe vormerken muss - nicht ob
      // er angelegt hat. Gezaehlt wird deshalb am Ergebnis, nicht am Rueckgabewert.
      spawner(row, today);
      if (occurrenceExists(d, seriesId, today)) created += 1;
    }
  })();
  return { today, created, enabled: true };
}

/**
 * NUR DIE TAGESREGEL, NICHT JEDE VERGANGENHEIT: ein taegliches Vorkommen, das
 * vor heute faellig war und nicht erledigt ist, ist «non fatta» - der Tag ist
 * geschlossen, Punkte gab es dafuer nie. `occurrence_date IS NOT NULL` ist die
 * Marke der taeglichen Serie (Migration 297); eine woechentliche offene Zeile
 * bleibt unveraendert ueberfaellig und sichtbar.
 *
 * Bewusst eine HERGELEITETE Aussage: es gibt keine Statuszeile «verpasst» und
 * keinen Nachtrag, der Geschichte umschreibt. Was gestern nicht erledigt wurde,
 * bleibt als Zeile stehen (samt Teilaufgaben) - es ist nur nicht mehr das
 * Vorkommen, um das es heute geht.
 *
 * @param {string} alias
 * @param {string} bind Platzhalter des Tagesschluessels ('?' oder '@today')
 */
export function missedDailyWhere(alias, bind = '?') {
  return `NOT (${alias}.occurrence_date IS NOT NULL`
    + ` AND ${alias}.due_date IS NOT NULL`
    + ` AND ${alias}.due_date < ${bind}`
    + ` AND ${alias}.status <> 'done')`;
}

/**
 * Der Zustand, den Kiosk und Liste gleich lesen. `null` fuer alles, was kein
 * taegliches Vorkommen ist.
 * @param {any} row eine Zeile aus GET /tasks oder /dashboard (mit subtask_-Zaehlern)
 * @param {string} today
 * @returns {'open'|'partial'|'done'|'missed'|null}
 */
export function occurrenceState(row, today) {
  if (row?.occurrence_date == null) return null;
  if (row.status === 'done') return 'done';
  if (row.due_date != null && String(row.due_date).slice(0, 10) < today) return 'missed';
  // Zwei Formen derselben Zahl: die Liste bringt die Zaehler mit, die
  // Detailansicht ihre `subtasks` (GET /tasks/{id} hat keine Zaehler).
  const steps = Array.isArray(row.subtasks) ? row.subtasks : null;
  const total = Number(row.subtask_total ?? steps?.length ?? 0);
  const done = Number(row.subtask_done ?? steps?.filter((/** @type {any} */ step) => step.status === 'done').length ?? 0);
  if (total > 0 && done > 0) return 'partial';
  return 'open';
}

/**
 * DIE KOPFZEILE, ZU DER EINE ZEILE GEHOERT - wenn sie ein TAEGLICHES,
 * faelligkeitsverankertes Vorkommen ist (FAM-11). Sonst null.
 *
 * `task` darf die Kopfzeile selbst sein oder einer ihrer Schritte. Dieselbe
 * Grenze wie der Tageswechsel: keine fremde Serie (#2506), keine an die
 * Erledigung verankerte Serie (deren Tag ist die Handlung), keine einmalige
 * Aufgabe. Eine Zeile ohne `occurrence_date` (noch nie identifiziert) ist
 * KEIN geschlossener Tag - sie kann erst gar nicht als "gestern" erkannt
 * werden, und eine neu angelegte Aufgabe mit altem Datum bleibt damit ein
 * normaler Vorgang.
 *
 * @param {any} d
 * @param {any} task
 * @returns {any|null}
 */
/**
 * Die Kopfzeile einer TAEGLICHEN Aufgabe (auch `recurrence_from_completion`),
 * mit denselben Grenzen wie der Tageswechsel: keine fremde Serie (#2506), keine
 * einmalige Aufgabe. `task` darf die Kopfzeile selbst oder ein Schritt sein.
 * @param {any} d
 * @param {any} task
 * @returns {any|null}
 */
export function dailyParentHead(d, task) {
  if (!task) return null;
  const head = task.parent_task_id != null
    ? d.prepare('SELECT * FROM tasks WHERE id = ?').get(task.parent_task_id)
    : task;
  if (!head || head.parent_task_id != null) return null;
  if (!head.is_recurring || !head.recurrence_rule) return null;
  if (head.external_rrule) return null;
  if (!isDailyRule(head.recurrence_rule)) return null;
  return head;
}

/**
 * Wie `dailyParentHead`, aber NUR fuer Vorkommen mit einem festen Kalendertag:
 * eine `recurrence_from_completion`-Serie rechnet ab der Handlung, ihr Tag ist
 * die Handlung - sie kennt keinen "geschlossenen Tag" (und keinen Tageswechsel).
 * Fuer die n/n-Regel des Vaters gilt weiterhin `dailyParentHead`.
 *
 * @param {any} d
 * @param {any} task
 * @returns {any|null}
 */
function dailyOccurrenceHead(d, task) {
  const head = dailyParentHead(d, task);
  if (!head) return null;
  if (Number(head.recurrence_from_completion) === 1) return null;
  return head;
}

/**
 * DER GESCHLOSSENE TAG EINES VORKOMMENS - oder null (FAM-11).
 *
 * Geschlossen heisst: die Kopfzeile ist eine taegliche Serie, ihre Faelligkeit
 * steht VOR heute (`due_date`), und ihre Identitaet widerspricht dem nicht
 * (`occurrence_date` ist NULL - vor dem ersten lesenden Zugriff - oder liegt
 * ebenfalls vor heute). Eine auf morgen verschobene Zeile ist damit NICHT
 * geschlossen - sie ist das Vorkommen von morgen.
 *
 * Dieselbe Grenze liest der Tageswechsel (`missedDailyWhere`) und der Zustand
 * (`occurrenceState`): was die Liste als «non fatta» ausblendet, kann hier
 * nicht mehr abgehakt werden.
 *
 * @param {any} d
 * @param {any} task
 * @param {{ now?: Date }} [opts]
 * @returns {any|null} die Kopfzeile, wenn der Tag geschlossen ist
 */
export function closedOccurrence(d, task, { now = new Date() } = {}) {
  const head = dailyOccurrenceHead(d, task);
  if (!head || head.due_date == null) return null;
  const today = todayKey(d, now);
  const day = String(head.due_date).slice(0, 10);
  if (day >= today) return null;
  // VOR DEM ERSTEN LESENDEN ZUGRIFF hat der Rollover die Identitaet noch nicht
  // nachgetragen (`occurrence_date` ist NULL): die Zeile gehoert trotzdem zu
  // einem vergangenen Tag, denn `due_date` steht davor. Erst wenn die
  // Identitaet ausdruecklich HEUTE oder spaeter nennt (eine rueckwaerts
  // verschobene Zeile, die der Tageswechsel als heutige liest), ist sie nicht
  // geschlossen.
  if (head.occurrence_date != null && String(head.occurrence_date).slice(0, 10) >= today) return null;
  return head;
}

/**
 * Wie weit die Schritte eines Vaters stehen (FAM-11: die eine Messung, an der
 * "0/n, teilweise, n/n" haengt - Serverentscheidung, nicht Anzeige).
 * @param {any} d
 * @param {any} parentId
 * @returns {{ total: number, done: number, allDone: boolean }}
 */
export function subtaskProgress(d, parentId) {
  const row = d.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done
      FROM tasks WHERE parent_task_id = ?
  `).get(parentId);
  const total = Number(row?.total ?? 0);
  const done = Number(row?.done ?? 0);
  return { total, done, allDone: total > 0 && done === total };
}

/**
 * DER STATUS DES VATERS NACH EINEM KIND-WECHSEL - OHNE PUNKTE (FAM-11).
 *
 * Der einkommende CalDAV-Sync ist ein Schreiber von Kind-Status (und von
 * Hierarchie): aendert sich ein Schritt dort, muss der Vater genauso
 * nachrechnen wie nach einer Spunta am Kiosk. Er vergibt aber KEINE Punkte
 * (dieselbe Grenze wie ueberall im Sync) - deshalb setzt diese Fassung nur
 * Status und Quittung, ohne Ledger, ohne Spawn und ohne Outbound-Vormerkung.
 * Der Mensch/Kiosk-Weg (`settleDailyParent` in routes/tasks.js) nimmt fuer
 * dieselbe Entscheidung `subtaskProgress()` und bucht zusaetzlich.
 *
 * @param {any} d
 * @param {any} parent die Kopfzeile
 * @param {{ source?: string|null, completedAt?: string|null }} [opts]
 * @returns {{ status: 'done'|'open', receiptId: number|null }|null}
 */
export function recalculateDailyParentStatus(d, parent, { source = null, completedAt = null } = {}) {
  const progress = subtaskProgress(d, parent.id);
  if (progress.total === 0) return null;
  if (progress.allDone && parent.status !== 'done') {
    d.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(parent.id);
    const receipt = syncTaskCompletion(d, parent.id, parent.status, 'done', null, null, { source, completedAt });
    return { status: 'done', receiptId: receipt.completionId };
  }
  if (!progress.allDone && parent.status === 'done') {
    d.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(parent.id);
    syncTaskCompletion(d, parent.id, 'done', 'open', null, null);
    return { status: 'open', receiptId: null };
  }
  return null;
}
