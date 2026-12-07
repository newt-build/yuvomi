/**
 * Modul: Der Writer der Wiederholungsserie
 * Zweck: Die Folgeinstanz einer wiederkehrenden Aufgabe anlegen und zuruecknehmen.
 *
 * ── WARUM DAS EIN DIENST IST UND KEINE ROUTEN-FUNKTION ─────────────────────
 *
 * Bis hierher stand dieser Writer in `routes/tasks.js`. Er ist aber keine
 * HTTP-Frage: er beschreibt, wie eine Serie in der Datenbank weiterlaeuft, und
 * diese Regel gilt fuer JEDEN Schreiber eines 'done' - die Checkbox, das
 * Bearbeiten-Formular, eine erledigt angelegte Aufgabe, den CalDAV-Sync und
 * (neu) die eine System-Transitionsstelle. Solange er in den Routen lag, konnte
 * ihn ein Dienst nicht aufrufen, ohne die Routen zu importieren; die
 * Alternative waere eine zweite, leicht abweichende Kopie gewesen. Genau die
 * soll es nicht geben.
 *
 * ── DIE INVARIANTEN, DIE HIER STEHEN ──────────────────────────────────────
 *
 * 1. DIE SERIE IST EINE KETTE, KEIN STERN. `recurrence_origin_id` zeigt auf den
 *    direkten Vorgaenger; die Folgeinstanz entsteht hoechstens einmal je
 *    Erledigung.
 * 2. DIE FOLGEINSTANZ ERBT, WAS ZUR AUFGABE GEHOERT: Zuweisungen, Tags,
 *    Unteraufgaben (mit zurueckgesetztem Status), Sync-Ziel, Sperre, Rotation,
 *    Serienkennung und Listenplatz. Nur der Status beginnt neu.
 * 3. ZURUECKNEHMEN WIRFT NUR UNANGETASTETE ARBEIT WEG. Hat jemand die
 *    Folgeinstanz bearbeitet oder selbst erledigt, bleibt sie stehen.
 *
 * Alle Funktionen nehmen die Verbindung als erstes Argument. Das ist derselbe
 * Vertrag wie in `task-completions.js` und macht sie ohne globalen `db.get()`
 * testbar.
 *
 * Abhaengigkeiten: recurrence.js (naechstes Datum), rewards.js
 *   (seriesOfTask), task-rotation.js (Rotation), caldav-todo-outbound.js
 *   (Sync-Ziel und fremde Serien), task-tags.js, task-completions.js.
 */

import { nextDueAfterCompletion } from './recurrence.js';
import { seriesOfTask } from './rewards.js';
import { pickRotationTarget, carryRotation } from './task-rotation.js';
import {
  queueTodoDeletion, recurrenceFollowupTarget, handOverForeignSeries, takeBackForeignSeries,
} from './caldav-todo-outbound.js';
import { loadTags, setTags } from '../utils/task-tags.js';
import { syncTaskCompletion } from './task-completions.js';
import { setAssignments } from '../utils/task-assignments.js';
import { todayKey, utcDateKey } from '../utils/timezone.js';

/**
 * Die Folgeinstanz, die beim Erledigen dieser Aufgabe entstanden ist (#650) -
 * oder null. Es gibt hoechstens eine: der Spawn legt nur an, wenn hier nichts
 * steht.
 *
 * `parent_task_id IS NULL` ist keine Beschleunigung, sondern die Bedingung
 * selbst: `recurrence_origin_id` traegt seit #742 zwei Bedeutungen. An einer
 * Wurzelaufgabe heisst es "ich bin der nächste Durchlauf von X", an einer
 * Unteraufgabe nur "ich bin die Kopie von Y in diesem Durchlauf". Ohne die
 * Einschränkung fand das Enthaken einer Unteraufgabe der erledigten Instanz
 * deren Kopie im neuen Durchlauf, hielt sie für die Folgeinstanz und löschte
 * sie - die nächste Instanz verlor lautlos eine Unteraufgabe (#924). Nur die
 * erste Bedeutung ist eine Folgeinstanz.
 */
/**
 * @param {any} d
 * @param {number|string} taskId
 * @returns {any}
 */
function recurrenceFollowupOf(d, taskId) {
  return d.prepare(
    `SELECT * FROM tasks
      WHERE recurrence_origin_id = ? AND parent_task_id IS NULL
      ORDER BY id LIMIT 1`
  ).get(taskId) ?? null;
}

/**
 * Das naechste Vorkommen hinter einer Aufgabe, das NOCH ANSTEHT, oder null
 * (#1603).
 *
 * DIE SERIE IST EINE KETTE, KEIN STERN: `recurrence_origin_id` zeigt auf den
 * direkten Vorgaenger (A <- B <- C), nicht auf eine Stammzeile. Das direkte
 * Kind allein beantwortet die Frage deshalb nicht. Wer A wieder oeffnet,
 * nachdem B schon erledigt wurde, behaelt B (discardRecurrenceFollowup wirft
 * erledigte Arbeit nicht weg) - und beim erneuten Abhaken von A ist das
 * naechste Mal C. Erledigte und abgelegte Glieder werden uebersprungen, das
 * erste, das noch ansteht, zaehlt.
 *
 * „STEHT NOCH AN" HEISST NICHT ERLEDIGT UND NICHT ABGELEGT - nicht: Status
 * genau 'open'. Gefragt wird ueber die eine Definition von erledigt, die auch
 * Spawn, Punkte und Verlauf benutzen (`status === 'done'`), statt ueber eine
 * zweite Liste der Status, die als offen gelten: eine begonnene Folgeinstanz
 * ('in_progress') ist das naechste Mal, und ein Status, der spaeter zu
 * REAL_STATUSES dazukommt, faellt hier nicht still durch.
 *
 * DIE SUCHE ENDET IMMER. Der Server baut keinen Kreis, eine wiederhergestellte
 * oder von Hand bearbeitete Datenbank kann einen tragen, und der Treiber ist
 * synchron: eine Schleife ohne Ende stuende fuer den ganzen Prozess. Dafuer
 * reicht die besuchte Menge - jede Zeile wird hoechstens einmal gelesen, die
 * Kette ist also so lang wie die Serie und nie laenger als die Tabelle.
 *
 * `mayRead` IST DIE SICHTBARKEIT DES AUFRUFERS. Eine Folgeinstanz erbt ihre
 * Sichtbarkeit, laesst sich danach aber einzeln umstellen. Wer das fruehere
 * Vorkommen abhakt, darf das Datum eines spaeteren, das er nicht sieht, nicht
 * ueber diese Antwort erfahren - dann gibt es fuer ihn kein „naechstes Mal".
 */
/**
 * @param {any} d
 * @param {number|string} taskId
 * @param {(task: any) => boolean} [mayRead]
 * @returns {any}
 */
export function nextPendingOccurrenceOf(d, taskId, mayRead = () => true) {
  const seen = new Set([Number(taskId)]);
  let current = recurrenceFollowupOf(d, taskId);
  while (current) {
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    if (current.status !== 'done' && !current.archived_at) return mayRead(current) ? current : null;
    current = recurrenceFollowupOf(d, current.id);
  }
  return null;
}

/**
 * Der Vorlauf gehört zum Durchlauf, nicht zum Kalender: beginnt eine Aufgabe
 * drei Tage vor ihrer Fälligkeit, tut sie das auch beim nächsten Mal.
 *
 * Ohne Start- oder Fälligkeitsdatum gibt es nichts zu verschieben (NULL). Der
 * zweite Fall ist erreichbar: eine erledigungsverankerte Serie (#658) läuft
 * auch ohne Fälligkeitsdatum weiter, und dann fehlt der Bezugspunkt, an dem ein
 * Vorlauf gemessen wäre.
 */
/**
 * @param {string|null} startDate
 * @param {string|null} dueDate
 * @param {string} nextDue
 * @returns {string|null}
 */
function shiftedStartDate(startDate, dueDate, nextDue) {
  if (!startDate || !dueDate) return null;
  const lead = Date.parse(`${dueDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`);
  if (!Number.isFinite(lead)) return null;
  return utcDateKey(new Date(Date.parse(`${nextDue}T00:00:00Z`) - lead));
}

/**
 * Prüft, ob Unteraufgaben einer Folgeinstanz durch den Benutzer verändert wurden
 * (editiert, erledigt, hinzugefügt oder gelöscht).
 */
/**
 * @param {any} d
 * @param {any} followup
 * @returns {boolean}
 */
function isFollowupSubtasksTouched(d, followup) {
  const originTaskId = followup.recurrence_origin_id;
  // Mit dem Master einer fremden Serie weitergezogene Unteraufgaben und ihre
  // Abbilder an der Vorgaengerin (#2506) sind kein Eingriff: sie stehen beim
  // Zuruecknehmen fuer sich (returnMirroredSubtasks), was die andere App an
  // ihnen geaendert hat, gehoert ihr.
  const carried = originTaskId ? carriedMirroredSubtasks(d, originTaskId, followup.id) : [];
  const skip = new Set(carried.flatMap((pair) => [pair.mirror_id, pair.copy_id]));
  /** @type {any[]} */
  const originSubtasks = originTaskId
    ? d.prepare('SELECT * FROM tasks WHERE parent_task_id = ?').all(originTaskId)
      .filter((/** @type {any} */ sub) => !skip.has(sub.id))
    : [];
  /** @type {any[]} */
  const currentSubtasks = d
    .prepare('SELECT * FROM tasks WHERE parent_task_id = ?')
    .all(followup.id)
    .filter((/** @type {any} */ sub) => !skip.has(sub.id));

  if (currentSubtasks.length !== originSubtasks.length) return true;

  const originDueDate = originTaskId
    ? d.prepare('SELECT due_date FROM tasks WHERE id = ?').get(originTaskId)?.due_date
    : null;

  for (const sub of currentSubtasks) {
    if (sub.status !== 'open' || !sub.recurrence_origin_id) return true;
    const origin = originSubtasks.find((/** @type {any} */ o) => o.id === sub.recurrence_origin_id);
    if (!origin) return true;

    if (
      sub.title !== origin.title ||
      (sub.description || '') !== (origin.description || '') ||
      sub.category !== origin.category ||
      sub.priority !== origin.priority ||
      sub.assigned_to !== origin.assigned_to ||
      sub.points !== origin.points ||
      sub.visibility !== origin.visibility ||
      sub.due_time !== origin.due_time
    ) {
      return true;
    }

    const subAnchorDate = originDueDate || origin.due_date;
    const expectedStart = shiftedStartDate(origin.start_date, subAnchorDate, followup.due_date) ?? origin.start_date;
    const expectedDue = origin.due_date
      ? (shiftedStartDate(origin.due_date, subAnchorDate, followup.due_date) ?? followup.due_date)
      : null;

    if (sub.start_date !== expectedStart || sub.due_date !== expectedDue) {
      return true;
    }
  }

  return false;
}

/**
 * Nimmt die Folgeinstanz zurück, wenn ein Abhaken rückgängig gemacht wird (#650).
 * Nur unangetastete Instanzen verschwinden: hat jemand sie selbst erledigt (und
 * damit die Serie weitergeschrieben) oder ihr Unteraufgaben gegeben/erledigt/bearbeitet, steckt dort
 * Arbeit, die ein Klick auf die Vorgängerin nicht wegwerfen darf.
 * Rückgabe: Anzahl vorgemerkter CalDAV-Löschungen.
 */
/**
 * @param {any} d
 * @param {number} taskId
 * @returns {number}
 */
export function discardRecurrenceFollowup(d, taskId) {
  const followup = recurrenceFollowupOf(d, taskId);
  if (!followup || followup.status !== 'open') return 0;

  if (isFollowupSubtasksTouched(d, followup) || recurrenceFollowupOf(d, followup.id)) return 0;

  // Haelt die Folgeinstanz den Master einer fremden Serie (#2506), geht er an
  // die wieder geoeffnete Zeile zurueck, statt geloescht zu werden: er ist das
  // Objekt der anderen App, nicht eins, das Yuvomi angelegt hat.
  const origin = d.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (takeBackForeignSeries(origin, followup)) {
    // Vor dem DELETE: die Folgeinstanz nimmt ihre Unteraufgaben mit (CASCADE).
    returnMirroredSubtasks(d, origin.id, followup.id);
    d.prepare('DELETE FROM tasks WHERE id = ?').run(followup.id);
    return 1;
  }

  // Vor dem DELETE vormerken, wie in DELETE /:id: danach sind UID und Objekt-URL
  // weg. Eine noch nicht hochgeladene Folgeinstanz ist kein Spiegel - auch nicht
  // mit geerbtem Ziel (#1515), das verschwindet mit der Zeile -, dann ist das ein
  // No-op. Ist sie schon oben, geht die Löschung wie jede andere hinaus.
  const queued = queueTodoDeletion('tasks', followup) ? 1 : 0;
  d.prepare('DELETE FROM tasks WHERE id = ?').run(followup.id);
  return queued;
}

/**
 * Eine gespiegelte Unteraufgabe geht mit dem Master einer fremden Serie an die
 * Folgeinstanz (#2506, Review auf #2543). Ihr VTODO zeigt per RELATED-TO auf
 * den Master, und den haelt ab jetzt die Folgeinstanz.
 *
 * Die erledigte Zeile behaelt ein Abbild: eine lokale Unteraufgabe mit Titel,
 * Status und Zuweisung, die nie hochgeht (Unteraufgaben gehen nie als eigenes
 * VTODO hinaus) und keine Punkte traegt - gutgeschrieben ist an der
 * gespiegelten Zeile, die weiterzieht. `recurrence_origin_id` des Abbilds
 * nennt die gespiegelte Zeile ("Kopie von Y", wie jede Teilaufgabenkopie), so
 * findet das Zuruecknehmen beide wieder (`returnMirroredSubtasks`).
 */
/**
 * @param {any} d
 * @param {any} sub
 * @param {number} doneId
 * @param {number} followupId
 * @returns {void}
 */
function carryMirroredSubtask(d, sub, doneId, followupId) {
  const copy = d.prepare(`
    INSERT INTO tasks (title, description, category, priority, status,
      start_date, due_date, due_time, assigned_to, created_by, parent_task_id,
      is_recurring, recurrence_rule, points, visibility, locked, recurrence_origin_id,
      recurrence_series_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, ?, ?)
  `).run(
    sub.title, sub.description, sub.category, sub.priority, sub.status,
    sub.start_date, sub.due_date, sub.due_time, sub.assigned_to, sub.created_by, doneId,
    sub.visibility, sub.locked ? 1 : 0, sub.id, seriesOfTask(d, sub),
  );
  // Der Status kommt mit; durch dieselbe Stelle wie jeder Schreiber (#1836).
  // Eine Teilaufgabe steht nie im Verlauf, der Aufruf bucht hier also nichts.
  syncTaskCompletion(d, Number(copy.lastInsertRowid), 'open', sub.status, null);
  setAssignments(d, copy.lastInsertRowid, /** @type {any[]} */ (d.prepare('SELECT user_id FROM task_assignments WHERE task_id = ?').all(sub.id))
    .map((r) => r.user_id));
  setTags(d, copy.lastInsertRowid, loadTags(d, sub.id));
  d.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ?').run(followupId, sub.id);
}

/**
 * Die gespiegelten Unteraufgaben, die `carryMirroredSubtask` an die
 * Folgeinstanz gegeben hat - je mit ihrem Abbild an der Vorgaengerin.
 * @returns {{mirror_id: number, copy_id: number}[]}
 */
/**
 * @param {any} d
 * @param {number} originId
 * @param {number} followupId
 * @returns {any[]}
 */
function carriedMirroredSubtasks(d, originId, followupId) {
  return d.prepare(`
    SELECT m.id AS mirror_id, c.id AS copy_id
      FROM tasks m JOIN tasks c ON c.recurrence_origin_id = m.id AND c.parent_task_id = ?
     WHERE m.parent_task_id = ? AND m.external_source = 'caldav'
  `).all(originId, followupId);
}

/** Der Rueckweg dazu: gespiegelte zurueck an `originId`, Abbilder fort. */
/**
 * @param {any} d
 * @param {number} originId
 * @param {number} followupId
 * @returns {void}
 */
function returnMirroredSubtasks(d, originId, followupId) {
  for (const { mirror_id: mirrorId, copy_id: copyId } of carriedMirroredSubtasks(d, originId, followupId)) {
    d.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ?').run(originId, mirrorId);
    d.prepare('DELETE FROM tasks WHERE id = ?').run(copyId);
  }
}

/**
 * Schreibt die Serie weiter: nächste Instanz anlegen, wenn eine wiederkehrende
 * Aufgabe erledigt wurde. Erwartet die bereits auf 'done' gesetzte Zeile.
 *
 * Beide Wege zum Haken müssen hier durch - die Checkbox (PATCH /:id/status) und
 * das Status-Dropdown im Bearbeiten-Dialog (PUT /:id). Lag der Spawn nur im
 * einen, beendete der andere die Serie lautlos.
 *
 * Die Folgeinstanz entsteht ohne external_uid/external_source: sie ist auf dem
 * Server ein neuer Eintrag, keine Kopie der Vorgängerin - mit deren UID
 * überschriebe der Upload das eben erledigte Vorkommen. Das Sync-Ziel dagegen
 * erbt sie (#1515): eine in eine Erinnerungsliste geschickte Serie blieb sonst
 * ab dem zweiten Vorkommen lokal. Die Ausnahme ist eine Serie, deren Regel
 * eine andere App fuehrt (#2506): dort uebernimmt die Folgeinstanz den Master,
 * und die erledigte Zeile geht als eigene Kopie hinauf (handOverForeignSeries).
 * Rückgabe: true, wenn die Folgeinstanz damit auf ihren Upload wartet und der
 * Aufrufer den Sofortversuch anstoßen soll.
 *
 * Beide Aufrufer halten bereits eine Transaktion, die eigene läuft darin als
 * Savepoint. Sie bleibt trotzdem stehen: sie hält Aufgabe, Zuweisungen und Tags
 * auch dann zusammen, wenn später jemand von außerhalb einer Transaktion ruft.
 */
/**
 * @param {any} d
 * @param {any} task
 * @param {{ now?: Date }} [opts]
 * @returns {boolean}
 */
export function spawnRecurrenceFollowup(d, task, { now = new Date() } = {}) {
  if (!task?.is_recurring || !task.recurrence_rule || task.parent_task_id) return false;
  // Höchstens eine Folgeinstanz je Erledigung - sonst legt doppeltes Abhaken nach.
  if (recurrenceFollowupOf(d, task.id)) return false;

  // Zwei Verankerungen, die Aufgabe entscheidet (#658): ab Fälligkeit
  // (Vorgabe, holt übersprungene Vorkommen auf, damit die nächste Instanz
  // nicht selbst überfällig entsteht) oder ab dem Tag des Abhakens.
  const completedOn = todayKey(d, now);
  const nextDate = nextDueAfterCompletion({
    anchorDate: task.due_date,
    rule: task.recurrence_rule,
    completedOn,
    fromCompletion: !!task.recurrence_from_completion,
  });
  if (!nextDate) return false;

  /** @type {any[]} */
  const existingAssignments = /** @type {any[]} */ (d
    .prepare('SELECT user_id FROM task_assignments WHERE task_id = ?')
    .all(task.id)).map((r) => r.user_id);
  // Die Tags gehören zur Aufgabe, nicht zum einzelnen Durchlauf (#586).
  // Ohne das Mitnehmen verlöre eine wöchentliche Aufgabe ihre Etiketten
  // beim ersten Abhaken - und zwar lautlos, weil die Folgeinstanz sonst
  // vollständig aussieht.
  const existingTags = loadTags(d, task.id);
  // Unteraufgaben gehören ebenfalls zur Aufgabenstruktur (#742).
  // Beim Folgedurchlauf werden sie mit zurückgesetztem Status ('open')
  // kopiert.
  const existingSubtasks = d
    .prepare('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY id ASC')
    .all(task.id);
  // Das Ziel erbt nur die Aufgabe selbst. Unteraufgaben gehen nie als eigenes
  // VTODO hinaus (pendingCreations), ihre Kopien unten nehmen keines mit.
  const syncTarget = recurrenceFollowupTarget(task);
  // Rotation (migration 277): eine Serie mit Pool verteilt die naechste
  // Instanz an das naechste Mitglied, statt dieselbe Person auf Dauer zu
  // belasten. Der Zeiger ist eine Position im Pool und ueberlebt Abgaenge
  // (task-rotation.js); deaktivierten Koepfen faellt nichts zu (#1381). Ohne
  // Modus ist das null und alles bleibt exakt beim heutigen Verhalten -
  // Assignment-Kopie wie zuvor. Wer abhakt, zaehlt nicht: der Zeiger folgt der
  // Serie.
  const rotation = pickRotationTarget(d, task);
  let handedOver = false;

  d.transaction(() => {
    const newTask = d.prepare(`
      INSERT INTO tasks (title, description, category, priority, status,
        start_date, due_date, due_time, assigned_to, created_by, is_recurring, recurrence_rule,
        points, visibility, recurrence_from_completion, countdown, locked, recurrence_origin_id,
        target_caldav_account_id, target_caldav_list_url, recurrence_series_id, sort_order)
      VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.title, task.description, task.category, task.priority,
      shiftedStartDate(task.start_date, task.due_date, nextDate),
      nextDate, task.due_time, rotation ? rotation.userId : task.assigned_to, task.created_by,
      task.recurrence_rule, task.points, task.visibility,
      // Ohne das Mitnehmen fiele die Serie ab der zweiten Instanz auf die
      // Fälligkeitsrechnung zurück - lautlos, weil die Folgeinstanz sonst
      // vollständig aussieht (wie bei den Tags oben).
      task.recurrence_from_completion ? 1 : 0,
      // Und aus demselben Grund die Countdown-Markierung (#647). Sie ist bei
      // dieser Sorte Aufgabe sogar der Anlass: „immer wieder N Jahre" (Führer-
      // schein) oder „N Tage ab Reinigung" (Luftfilter) ist eine Serie, die ab
      // Erledigung rechnet - der Countdown, der genau davon lebt, dürfte beim
      // ersten Zurücksetzen nicht verschwinden.
      task.countdown ? 1 : 0,
      // Und die Sperre (#1488). Sie ist an einer Serie gerade der Zweck: das
      // Kind hakt das erste Vorkommen ab, und genau dieses Abhaken legt das
      // zweite an. Fiel sie hier weg, war die Serie ab dem zweiten Vorkommen
      // wieder frei umschreib- und loeschbar - von der Person, für die sie
      // gesperrt wurde. created_by wandert oben mit, also bleiben Ersteller:in
      // und Admins auch an der Folgeinstanz berechtigt.
      task.locked ? 1 : 0,
      task.id,
      syncTarget?.accountId ?? null, syncTarget?.listUrl ?? null,
      // Die Serie reist als WERT mit, nicht als Verweis (#1603).
      // `recurrence_origin_id` daneben ist ON DELETE SET NULL: wird das eben
      // erledigte Vorkommen geloescht, weiss die Folgeinstanz nicht mehr, woher
      // sie kommt - und der Punkte-Deckel je Serie saehe in ihr eine neue
      // Aufgabe. Die Kennung ist die ID des ersten Vorkommens und ueberlebt es.
      seriesOfTask(d, task),
      // Die Folgeinstanz nimmt den Platz ihrer Vorgaengerin ein (Review an
      // #1646): sonst fiele eine Aufgabe, die jemand an eine Stelle der Liste
      // gesetzt hat, bei jedem Abhaken ans Ende. Gerade die wiederkehrenden
      // Aufgaben sind die, die man ordnet.
      task.sort_order ?? null
    );
    // Rotation: das neue Vorkommen traegt genau den einen Empfaenger, nicht die
    // kopierte Alt-Zuordnung - und der Zeiger wandert mit, damit round_robin
    // beim naechsten Abhaken an der richtigen Position weiterschaltet. Der
    // Pool reist samt seiner Positionen (carryRotation): der Zeiger zeigt auf
    // eine davon. Ohne Rotation: wie heute.
    setAssignments(d, newTask.lastInsertRowid, rotation ? [rotation.userId] : existingAssignments);
    carryRotation(d, task, newTask.lastInsertRowid);
    if (rotation !== null) {
      d.prepare('UPDATE tasks SET rotation_last_user = ?, rotation_last_position = ? WHERE id = ?')
        .run(rotation.userId, rotation.position, newTask.lastInsertRowid);
    }
    setTags(d, newTask.lastInsertRowid, existingTags);
    // Eine fremde Serie (#2506): die Folgeinstanz uebernimmt den Master, die
    // erledigte Zeile geht als eigene Kopie hinauf.
    handedOver = handOverForeignSeries(task, Number(newTask.lastInsertRowid));

    for (const sub of existingSubtasks) {
      // Eine gespiegelte Unteraufgabe einer fremden Serie haengt per RELATED-TO
      // am Master (Review auf #2543). Sie geht mit ihm, statt kopiert zu werden:
      // der naechste Abruf haengte sie ohnehin dorthin, und neben der Kopie
      // stuende sie doppelt. Die erledigte Zeile behaelt ein lokales Abbild.
      if (handedOver && sub.external_source === 'caldav') {
        carryMirroredSubtask(d, sub, task.id, Number(newTask.lastInsertRowid));
        continue;
      }
      /** @type {any[]} */
      const subAssignments = /** @type {any[]} */ (d
        .prepare('SELECT user_id FROM task_assignments WHERE task_id = ?')
        .all(sub.id)).map((r) => r.user_id);
      const subTags = loadTags(d, sub.id);

      const subAnchorDate = task.due_date || sub.due_date;

      const newSub = d.prepare(`
        INSERT INTO tasks (title, description, category, priority, status,
          start_date, due_date, due_time, assigned_to, created_by, parent_task_id,
          is_recurring, recurrence_rule, points, visibility, locked, recurrence_origin_id,
          recurrence_series_id)
        VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)
      `).run(
        sub.title, sub.description, sub.category, sub.priority,
        shiftedStartDate(sub.start_date, subAnchorDate, nextDate) ?? sub.start_date,
        sub.due_date ? (shiftedStartDate(sub.due_date, subAnchorDate, nextDate) ?? nextDate) : null,
        sub.due_time, sub.assigned_to, sub.created_by, newTask.lastInsertRowid,
        // Eine Unteraufgabe kann eine eigene Sperre tragen (POST nimmt `locked`
        // auch dort an) - die geerbte der Elternaufgabe kommt ueber
        // lockingTask(), die eigene muss mitkopiert werden (#1488).
        sub.points, sub.visibility, sub.locked ? 1 : 0, sub.id,
        // Auch die Teilaufgabe traegt ihre eigene Serie (#1603): sie hat
        // eigene Punkte, entsteht mit jeder Folgeinstanz neu und steht nicht
        // im Verlauf - ohne Kennung zahlte dieselbe Checklistenzeile mit jeder
        // Kopie am selben Tag noch einmal.
        seriesOfTask(d, sub)
      );
      setAssignments(d, newSub.lastInsertRowid, subAssignments);
      setTags(d, newSub.lastInsertRowid, subTags);
    }
  })();
  return !!syncTarget || handedOver;
}
