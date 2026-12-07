/**
 * Modul: Die eine System-Transition fuer eine autoritativ abgeschlossene
 *        Logopedia-Sitzung (AG-52, item 42)
 * Zweck: Wenn die Sitzung des TAGES im Logopedia-Domoin (AgentOS) kanonisch
 *        abgeschlossen wurde, schliesst Yuvomi die heutige Occurrence der
 *        dafuer vorgesehenen Serie - ohne einen zweiten Klick, auch wenn
 *        Browser und Control Center geschlossen sind.
 *
 * ── DIE ROLLENTEILUNG ────────────────────────────────────────────────────
 *
 * Logopedia/AgentOS ist die Quelle der Wahrheit fuer die SITZUNG. Yuvomi ist
 * die Quelle der Wahrheit fuer AUFGABE und ZUWEISUNG. Diese Datei schreibt
 * deshalb keinen Sitzungsfortschritt und legt kein zweites Archiv an: sie
 * liest genau eine Tatsache (heute abgeschlossen), findet genau eine
 * Occurrence in der konfigurierten Serie und wendet auf sie denselben Writer
 * an wie ein menschlicher Haken.
 *
 * ── DER VERTRAG NACH OBEN ────────────────────────────────────────────────
 *
 * Ein Aufruf braucht ZWEI Dinge, und keines davon darf der Aufrufer frei
 * erfinden:
 *
 * 1. `config` - die geschuetzte Bindung. Sie nennt die Serie (`seriesTaskId`)
 *    und den beguenstigten Assignee (`assigneeUserId`); optional einen
 *    bestimmten Tag. Sie kommt aus der Serverkonfiguration
 *    (`sync_config.logopedia_completion`), nicht aus dem Request. Titel,
 *    Punkte und Assignee des Ziels werden NICHT vom Ereignis uebernommen.
 *
 * 2. `event` - die autoritative Abschlussmeldung. Sie traegt nur eine opake
 *    Sitzungs-ID, den Tag und `completed: true`. Fehlt der Tag, ist er ein
 *    anderer als der heutige (Haushaltszone), ist der Abschluss nicht
 *    kanonisch oder passt die Sitzungs-ID nicht zur Form, gibt es KEINEN
 *    Effekt.
 *
 * Ein Browser des Kiosks kann diese Funktion nicht ausloesen: es gibt (noch)
 * keine Route dafuer. Der spaetere Emitter ist eine Backend-zu-Backend-
 * Verbindung mit einer Dienst-Credential; der Vertrag steht in
 * `docs/family/logopedia-system-completion.md`. Solange AgentOS keinen
 * kanonischen Abschluss-Event liefert, bleibt die Funktion unexponiert - die
 * Tests bauen den Aufruf mit Fixtures nach.
 *
 * ── IDEMPOTENZ UND NEBENWIRKUNGEN ────────────────────────────────────────
 *
 * Die Occurrence wird ueber die Kette der Serie und `due_date = heute`
 * gefunden. Genau eine Kandidatin ist Pflicht: keine oder mehrere -> kein
 * Effekt. Der Statuswechsel ist ein bedingtes UPDATE (`status != 'done'`);
 * ein Replay, ein zweiter Aufruf oder ein gleichzeitiger manueller Haken
 * findet danach `already_done` und bucht nichts nach. Punkte und Serien-
 * Deckel sind die des bestehenden Writers (`syncTaskRewards`), der Verlauf
 * traegt `source = 'system'` und den beguenstigten Assignee als erledigende
 * Person - nie einen erfundenen Akteur. Es gibt keine Zahlung, keinen neuen
 * Preis und keine zusaetzliche Benachrichtigung.
 *
 * Abhaengigkeiten: task-completions (Verlauf), rewards (Punkte/Serie),
 *   task-recurrence-writer (Folgeoccurrence), timezone (heute).
 */

import { syncTaskCompletion } from './task-completions.js';
import { syncTaskRewards } from './rewards.js';
import { spawnRecurrenceFollowup } from './task-recurrence-writer.js';
import { todayKey } from '../utils/timezone.js';

/** Die Quelle, die der Verlauf fuer diese Transition ausweist. */
export const SYSTEM_COMPLETION_SOURCE = 'system';

/** Praefix der opaken Referenz; die Sitzungs-ID folgt nach dem Doppelpunkt. */
const SYSTEM_COMPLETION_REFERENCE_PREFIX = 'logopedia';

const SESSION_ID = /^[a-z0-9][a-z0-9._:-]{1,96}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** @param {string} reason @returns {{ok: false, reason: string}} */
function failure(reason) {
  return { ok: false, reason };
}

/** @param {unknown} value @returns {number|null} */
function positiveId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Die geschuetzte Bindung validieren.
 *
 * `date` ist optional: fehlt sie, bindet der Server den heutigen Tag. Steht
 * sie da, muss sie mit dem Ereignis UND mit dem heutigen Tag uebereinstimmen -
 * ein Konfigurationsrest von gestern kann so nicht die heutige Occurrence
 * schliessen.
 *
 * @param {unknown} raw
 * @returns {{seriesTaskId: number, assigneeUserId: number, date: string|null}|null}
 */
/**
 * @param {any} raw
 * @returns {{seriesTaskId: number, assigneeUserId: number, date: string|null}|null}
 */
export function validateLogopediaCompletionConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const seriesTaskId = positiveId(raw.seriesTaskId);
  const assigneeUserId = positiveId(raw.assigneeUserId);
  if (!seriesTaskId || !assigneeUserId) return null;
  const date = raw.date == null || raw.date === '' ? null : String(raw.date);
  if (date !== null && !DATE.test(date)) return null;
  return { seriesTaskId, assigneeUserId, date };
}

/**
 * Die Bindung aus der Serverkonfiguration lesen.
 *
 * WARUM `sync_config`: dort liegen die haushaltweiten, serverseitigen
 * Einstellungen, und die Tabelle ist nicht ueber einen Display-Schreibpfad
 * erreichbar. Ein Schluessel `logopedia_completion` mit
 * `{"seriesTaskId": 42, "assigneeUserId": 7}` genuegt; Titel oder Punkte
 * stehen bewusst nicht darin, weil sie aus der Aufgabe kommen.
 *
 * @param {object} database
 * @returns {{seriesTaskId: number, assigneeUserId: number, date: string|null}|null}
 */
/**
 * @param {any} database
 * @returns {{seriesTaskId: number, assigneeUserId: number, date: string|null}|null}
 */
export function readLogopediaCompletionConfig(database) {
  let raw;
  try {
    raw = database.prepare("SELECT value FROM sync_config WHERE key = 'logopedia_completion'").get()?.value;
  } catch {
    return null;
  }
  if (!raw) return null;
  try { return validateLogopediaCompletionConfig(JSON.parse(raw)); } catch { return null; }
}

/**
 * Die heutige Occurrence der konfigurierten Serie - genau eine oder keine.
 *
 * DIE KETTE IST DIE SERIE. `recurrence_origin_id` zeigt auf den direkten
 * Vorgaenger; die Wurzel kann laengst erledigt sein. Gesucht wird deshalb in
 * beiden Richtungen: die konfigurierte Zeile selbst und alles, was aus ihr
 * hervorgegangen ist. `parent_task_id IS NULL` haelt die Kopien von
 * Unteraufgaben heraus, die dieselbe Spalte fuer eine andere Bedeutung
 * benutzen (#742/#924).
 *
 * Ein Datum ist die harte Grenze: `due_date = heute`. Eine Occurrence ohne
 * Faelligkeitsdatum ist fuer diese Transition keine Kandidatin - ohne Datum
 * gibt es keinen Tag, an dem sie „heute" waere.
 *
 * @returns {{task: object|null, candidates: number}}
 */
/**
 * @param {any} d
 * @param {number} seriesTaskId
 * @param {string} day
 * @returns {{task: any|null, candidates: number}}
 */
function todayOccurrenceOf(d, seriesTaskId, day) {
  const rows = d.prepare(`
    WITH RECURSIVE chain(id, depth) AS (
      SELECT id, 0 FROM tasks WHERE id = @root
      UNION ALL
      SELECT t.id, c.depth + 1
        FROM tasks t JOIN chain c ON t.recurrence_origin_id = c.id
       WHERE t.parent_task_id IS NULL AND c.depth < 1000
    )
    SELECT t.*
      FROM tasks t LEFT JOIN chain c ON c.id = t.id
     WHERE t.parent_task_id IS NULL
       AND t.archived_at IS NULL
       AND t.due_date = @day
       AND (c.id IS NOT NULL OR t.recurrence_series_id = @root)
     ORDER BY t.id
  `).all({ root: seriesTaskId, day });
  return { task: rows.length === 1 ? rows[0] : null, candidates: rows.length };
}

/**
 * @param {any} d
 * @param {number} taskId
 * @param {number} userId
 * @returns {boolean}
 */
function assigneeOf(d, taskId, userId) {
  return Boolean(d.prepare(
    'SELECT 1 FROM task_assignments WHERE task_id = ? AND user_id = ?',
  ).get(taskId, userId));
}

/**
 * Die Transition. Sie ist absichtlich EINE Transaktion: Status, Punkte,
 * Verlauf und Folgeoccurrence gehoeren zusammen. Scheitert das Nachlegen,
 * bleibt die Aufgabe nicht „done" ohne Serie zurueck.
 *
 * @param {object} input
 * @param {object} input.database  better-sqlite3-Verbindung
 * @param {object} input.config    geschuetzte Bindung (siehe oben)
 * @param {object} input.event     { sessionId, occurredOn, completed }
 * @param {Date}   [input.now]     ersetzbar fuer Tests; auch der gebuchte Tag
 * @returns {{ok: true, reason: 'completed', taskId: number, seriesId: number,
 *            beneficiaryUserId: number, sessionId: string}
 *          |{ok: false, reason: string}}
 */
/**
 * @param {{database: any, config: any, event: any, now?: Date}} input
 * @returns {{ok: true, reason: 'completed', taskId: number, seriesId: number,
 *            beneficiaryUserId: number, sessionId: string}
 *          |{ok: false, reason: string}}
 *          completed: taskId, seriesId, beneficiaryUserId, sessionId, reference
 */
export function applyLogopediaSystemCompletion({ database, config, event, now = new Date() }) {
  const d = database;
  const binding = validateLogopediaCompletionConfig(config);
  if (!binding) return failure('no_config');
  if (!event || typeof event !== 'object') return failure('invalid_event');
  if (event.completed !== true) return failure('not_completed');

  const sessionId = String(event.sessionId ?? '');
  if (!SESSION_ID.test(sessionId)) return failure('invalid_session');

  const day = todayKey(d, now);
  const occurredOn = String(event.occurredOn ?? '');
  if (!DATE.test(occurredOn) || occurredOn !== day) return failure('date_mismatch');
  if (binding.date !== null && binding.date !== day) return failure('date_mismatch');

  const root = d.prepare('SELECT * FROM tasks WHERE id = ?').get(binding.seriesTaskId);
  if (!root || root.parent_task_id != null) return failure('no_series');
  if (!root.is_recurring || !root.recurrence_rule) return failure('not_a_series');
  // Eine Serie, deren Regel eine andere App fuehrt, gehoert nicht hierher:
  // Yuvomi schreibt sie nicht von sich aus weiter (#2506). Dasselbe gilt fuer
  // eine gespiegelte Serie: ihr Statuswechsel gehoert in den Outbound-Pfad der
  // Route, nicht in eine Transition, die ohne Push antwortet.
  if (root.external_rrule || (root.external_source && root.external_source !== 'local')) return failure('foreign_series');

  const { task, candidates } = todayOccurrenceOf(d, binding.seriesTaskId, day);
  if (candidates > 1) return failure('ambiguous_occurrence');
  if (!task) return failure('no_occurrence');
  if (!assigneeOf(d, task.id, binding.assigneeUserId)) return failure('wrong_assignee');

  // Der Verlaufseintrag traegt den Serverzeitpunkt, nicht einen vom Aufrufer
  // behaupteten: der Tag ist bereits autoritativ geprueft, und eine genaue Uhr
  // aus einem nicht vertrauenswuerdigen Feld waere eine zweite Behauptung.
  const completedAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');

  return d.transaction(() => {
    const current = d.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
    if (!current) return failure('no_occurrence');
    if (current.status === 'done') return failure('already_done');

    // Bedingtes UPDATE: der eine Uebergang, und nur einmal. Der Treiber ist
    // synchron, und diese Zeile steht in derselben Transaktion wie Punkte,
    // Verlauf und Folgeoccurrence - ein zweiter Aufruf sieht 'done' und bucht
    // nichts.
    const changed = d.prepare("UPDATE tasks SET status = 'done' WHERE id = ? AND status != 'done'").run(current.id);
    if (changed.changes !== 1) return failure('already_done');

    // Punkte und Serien-Deckel bleiben beim bestehenden Writer. Der Assignee
    // ist der benannte Erlediger; actingUserId ist null, weil kein Mensch
    // gehandelt hat.
    syncTaskRewards(d, current.id, current.status, 'done', null, /** @type {any} */ (binding.assigneeUserId), { now });
    // Der Verlauf unterscheidet die Transition von einem Haken: source
    // 'system', `user_id` = beguenstigter Assignee, `done_by_user_id` = NULL.
    // Der Assignee ist der Empfaenger der Gutschrift/Serie, NICHT der Akteur:
    // kein Mensch hat hier abgehakt. `reference` bewahrt die opake Sitzungs-ID
    // als dauerhafte Spur auf, ohne Sitzungsinhalte zu speichern.
    syncTaskCompletion(d, current.id, current.status, 'done', /** @type {any} */ (binding.assigneeUserId), null, {
      source: SYSTEM_COMPLETION_SOURCE,
      completedAt,
      reference: `${SYSTEM_COMPLETION_REFERENCE_PREFIX}:${sessionId}`,
    });

    const updated = d.prepare('SELECT * FROM tasks WHERE id = ?').get(current.id);
    spawnRecurrenceFollowup(d, updated, { now });

    return {
      ok: true,
      reason: 'completed',
      taskId: current.id,
      seriesId: updated.recurrence_series_id ?? binding.seriesTaskId,
      beneficiaryUserId: binding.assigneeUserId,
      sessionId,
      reference: `${SYSTEM_COMPLETION_REFERENCE_PREFIX}:${sessionId}`,
    };
  })();
}
