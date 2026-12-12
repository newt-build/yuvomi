/**
 * Modul: Aufgaben-Erledigungen (Verlauf)
 * Zweck: Den Übergang einer Aufgabe nach 'done' als Ereignis festhalten und
 *        wieder abräumen, wenn er zurückgenommen wird - plus die beiden
 *        Lesepfade, die daraus einen Verlauf machen (#791).
 * Abhängigkeiten: better-sqlite3-Handle (synchron), wird vom Aufrufer übergeben;
 *        visibilityWhere aus services/visibility.js.
 *
 * WARUM DAS NEBEN rewards.js STEHT UND NICHT DARIN. Beide hängen am selben
 * Statuswechsel und sehen sich deshalb ähnlich, aber sie beantworten
 * verschiedene Fragen. Der Ledger bucht einen VERDIENST: er geht an die
 * Zuständigen, kann sich auf mehrere teilen, und er existiert nur, wenn die
 * Aufgabe Punkte trägt und das Modul an ist. Ein Verlaufseintrag hält einen
 * VORGANG fest: er passiert einmal, durch genau einen Klick, und er gilt für
 * jede Aufgabe. Eine gemeinsame Funktion müsste diese Unterschiede in Flags
 * ausdrücken, und das wäre die schlechtere Beschreibung von beidem.
 *
 * WAS HIER BEWUSST NICHT AUFGEZEICHNET WIRD: Teilaufgaben. Eine Unteraufgabe
 * ist ein Checklistenpunkt derselben Anweisung (siehe lockingTask in
 * routes/tasks.js) - "Zelt einpacken" neben "Bad geputzt" im selben Verlauf
 * würde die Frage aus #791 schlechter beantworten, nicht besser. Das Ereignis
 * der Serie ist das Abhaken der Hauptaufgabe.
 */

import { visibilityWhere } from './visibility.js';
import { personAvatarUrlSql } from './person-avatar.js';

/**
 * Die Wurzel der Wiederholungskette, in der diese Aufgabe steht - oder ihre
 * eigene ID, wenn sie keiner angehört.
 *
 * Eine wiederkehrende Aufgabe legt beim Abhaken eine Folgeinstanz an, die per
 * `recurrence_origin_id` auf ihren direkten Vorgänger zeigt (spawnRecurrenceFollowup
 * in routes/tasks.js). Die Kette wird also von hinten nach vorn gelesen. Sie
 * kann brechen: `recurrence_origin_id` ist ON DELETE SET NULL, ein gelöschtes
 * Zwischenglied macht seinen Nachfolger zum Anfang einer neuen Serie. Das ist
 * hingenommen und der Grund, warum das Ergebnis beim Schreiben festgehalten
 * wird statt bei jedem Lesen neu zu entstehen: schon geschriebene Einträge
 * bleiben zusammen, auch wenn die Kette später reißt.
 *
 * @param {object} d       better-sqlite3-Connection
 * @param {number} taskId
 * @returns {number} ID der Wurzel (= taskId, wenn die Aufgabe allein steht)
 */
const CHAIN_CTE = `
  WITH RECURSIVE chain(id, origin, depth) AS (
    SELECT id, recurrence_origin_id, 0 FROM tasks WHERE id = @task
    UNION ALL
    SELECT t.id, t.recurrence_origin_id, c.depth + 1
      FROM tasks t JOIN chain c ON t.id = c.origin
     WHERE c.depth < 1000
  )
`;

export function seriesRootOf(d, taskId) {
  const row = d.prepare(`${CHAIN_CTE} SELECT id FROM chain ORDER BY depth DESC LIMIT 1`)
    .get({ task: taskId });
  return row?.id ?? taskId;
}

/**
 * Erledigung festhalten. Idempotent über den UNIQUE-Index auf `task_id`: trifft
 * derselbe Statuswechsel zweimal ein, bleibt es bei einem Eintrag mit dem
 * ersten Zeitpunkt.
 *
 * ZWEI PERSONEN, WEIL ES ZWEI FRAGEN SIND (#1205). `user_id` ist weiter, wer
 * abgehakt hat; `done_by_user_id` ist, wer es getan hat, und ist NULL, wenn
 * niemand danach gefragt wurde. Der Normalfall bleibt damit unberührt: ohne
 * Angabe verhält sich der Eintrag exakt wie vorher.
 *
 * DIE IDEMPOTENZ GILT FÜR BEIDE SPALTEN. `INSERT OR IGNORE` lässt eine schon
 * vorhandene Zeile in Ruhe, also überschreibt ein zweiter Statuswechsel die
 * benannte Person nicht - genauso wenig, wie er den Zeitpunkt verschiebt. Wer
 * die Angabe korrigieren will, nimmt das Abhaken zurück und hakt neu ab; das
 * ist derselbe Weg, den auch die Punkte gehen (reverseTaskEarnings).
 *
 * @param {object}      d             better-sqlite3-Connection
 * @param {number}      taskId
 * @param {number|null} actingUserId  wer abgehakt hat
 * @param {number|null} [doneByUserId] wer es getan hat, falls benannt
 * @param {object}      [opts]
 * @param {string|null} [opts.source]       null = in Yuvomi abgehakt, 'caldav' = vom
 *                                          eingehenden Sync übernommen (#1836)
 * @param {string|null} [opts.completedAt]  ISO-Zeitpunkt (UTC, `...Z`), sonst jetzt
 */
/** Boot-time hook: the streak engine listens to completion changes without a service import cycle. */
let completionObserver = null;
export function setCompletionObserver(observer) { completionObserver = observer; }

/** @type {Array<[any, any, number[]]>|null} */
let observerQueue = null;

/**
 * Meldungen sammeln, bis die aeussere Transaktion committet hat (2026-12-09).
 *
 * DER BEOBACHTER IST EIN NEBENWIRKUNG, KEIN TEIL DER SCHREIBUNG (Streaks). Liefe
 * er INNERHALB der Transaktion, die Hierarchie und Beweis zusammen haelt, und
 * rollte diese danach zurueck, waere die Serie trotzdem fortgeschrieben - ein
 * Effekt auf einem Stand, den es nicht gibt. `withDeferredObservers(fn)`
 * sammelt deshalb waehrend `fn` und feuert erst danach (also nach dem Commit);
 * wirft `fn`, verfaellt die Sammlung.
 *
 * @param {() => any} fn
 * @returns {any}
 */
export function withDeferredObservers(fn) {
  if (observerQueue) return fn(); // verschachtelt: die aeussere Sammlung gilt
  /** @type {Array<[any, any, number[]]>} */
  const queue = [];
  observerQueue = queue;
  try {
    const result = fn();
    observerQueue = null;
    for (const [d, taskId, ids] of queue) notifyObserver(d, taskId, ids);
    return result;
  } catch (err) {
    observerQueue = null;
    throw err;
  }
}

function notifyObserver(d, taskId, userIds) {
  if (observerQueue) {
    observerQueue.push([d, taskId, userIds]);
    return;
  }
  if (!completionObserver) return;
  try { completionObserver(d, taskId, [...new Set(userIds.filter(id => Number.isSafeInteger(id)))]); }
  catch { /* a streak bookkeeping failure must not undo the task itself */ }
}

/**
 * @param {any} d
 * @param {any} taskId
 * @param {any} actingUserId
 * @param {any} [doneByUserId]
 * @param {{ source?: string|null, completedAt?: string|null }} [opts]
 */
export function recordCompletion(d, taskId, actingUserId, doneByUserId = null, { source = null, completedAt = null } = {}) {
  const task = d.prepare('SELECT id, parent_task_id, recurrence_origin_id FROM tasks WHERE id = ?').get(taskId);
  if (!task) return;
  // EINE UNTERAUFGABE BEKOMMT EINE ZEILE, ABER KEINEN VERLAUF (2026-12-09): die
  // Zeile ist der Beweis, WER sie abgehakt hat (der Kiosk-Gate der Ruecknahme
  // liest sie), und `completionHistoryCond()` haelt sie aus jedem Verlauf und
  // jeder Serie heraus. Der Beobachter (Streaks) wird fuer sie nicht gerufen -
  // eine Regel haengt am Ziel, nicht an einem Schritt.
  const isSubtask = task.parent_task_id != null;

  // Die Serie wird vom direkten Vorgänger GEERBT, wenn der schon einen Eintrag
  // hat - ein Index-Zugriff statt eines Kettenlaufs. Das ist der Normalfall
  // (eine laufende Serie hakt einen Nachfolger nach dem anderen ab), und er
  // darf nicht mit der Länge der Serie teurer werden: die rekursive Abfrage
  // deckelt bei 1000 Gliedern, und eine tägliche Aufgabe erreicht das nach gut
  // zweieinhalb Jahren. Ohne das Erben bekäme sie ab da eine andere series_id
  // und die Serie zerfiele still in zwei.
  const inherited = task.recurrence_origin_id
    ? d.prepare('SELECT series_id FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(task.recurrence_origin_id)
    : null;

  // COALESCE statt zweier Statements: ohne Zeitpunkt gilt derselbe Default wie
  // in der Spalte, der Normalfall (ein Klick in Yuvomi) bleibt unverändert.
  d.prepare(`
    INSERT OR IGNORE INTO task_completions (task_id, series_id, user_id, done_by_user_id, source, completed_at)
    VALUES (?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))
  `).run(
    taskId,
    inherited?.series_id ?? seriesRootOf(d, taskId),
    actingUserId || null,
    doneByUserId || null,
    source || null,
    completedAt || null,
  );
  if (!isSubtask) notifyObserver(d, taskId, [actingUserId, doneByUserId]);
  return activeCompletionId(d, taskId);
}

/**
 * Die Kennung der AKTIVEN Erledigungszeile einer Aufgabe - die Quittung, auf
 * die eine Ledger-Poste zeigt.
 * @param {any} d
 * @param {number|string} taskId
 * @returns {number|null}
 */
function activeCompletionId(d, taskId) {
  const row = d.prepare(`
    SELECT id FROM task_completions
     WHERE task_id = ? AND revoked_at IS NULL
     ORDER BY completed_at DESC, id DESC LIMIT 1
  `).get(taskId);
  return row?.id == null ? null : Number(row.id);
}

/** Die aktive Quittung als ganze Zeile (oder null).
 * @param {any} d
 * @param {number|string} taskId
 */
export function activeCompletion(d, taskId) {
  return d.prepare(`
    SELECT * FROM task_completions
     WHERE task_id = ? AND revoked_at IS NULL
     ORDER BY completed_at DESC, id DESC LIMIT 1
  `).get(taskId) ?? null;
}

/**
 * DIE FOLGEINSTANZ, DIE DIESE SPUNTA ANGELEGT HAT (Migration 298).
 * Ein Undo nimmt genau sie zurueck - und nie die Zeile, die der Tageswechsel
 * erzeugt hat, denn die nennt keine Quittung.
 * @param {any} d
 * @param {number|null} completionId
 * @param {number|null} followupTaskId
 */
export function setCompletionFollowup(d, completionId, followupTaskId) {
  if (completionId == null || followupTaskId == null) return;
  d.prepare('UPDATE task_completions SET followup_task_id = ? WHERE id = ?')
    .run(followupTaskId, completionId);
}

/**
 * SCHREIBT EIN KIOSK-HAKEN AN DIESER ZEILE EINEN BEWEIS? (2026-12-11)
 *
 * DIE ZEILE IST NUR DANN EINE RUECKNAHME WERT, wenn der Haken direkt aus `open`
 * kam. Fuer eine UNTERAUFGABE laesst sich das spaeter nicht mehr feststellen:
 * `tasks` kennt keine Statusgeschichte, und `task_completions` hat keine Spalte
 * fuer den Vorher-Stand (eine Migration ist ausgeschlossen). Der Haken selbst
 * weiss es aber - er hat die Zeile eben gelesen. Deshalb schreibt ein Geraet
 * den Beweis NUR fuer `open` -> `done`; aus `in_progress` bleibt die Zeile
 * ohne Beweis, und die Ruecknahme findet dort nichts, was sie behaupten
 * koennte. Der Haken selbst funktioniert unveraendert.
 *
 * EINE REGEL FUER SCHREIBER UND LESER: `kioskTickProof()` liest genau diese
 * Zeile, und `normalizeCompletionForHierarchy()` entwertet sie, sobald die
 * Zeile die Bedeutung wechselt.
 *
 * @param {{ parentTaskId: number|null, previousStatus: string }} ctx
 * @returns {boolean}
 */
export function displayTickKeepsProof({ parentTaskId, previousStatus }) {
  return parentTaskId == null || previousStatus === 'open';
}

/**
 * DIE LETZTE ZEILE EINER AUFGABE - der Beweis, auf den sich alles stuetzt.
 * @param {any} d
 * @param {number|string} taskId
 */
function lastCompletionRow(d, taskId) {
  return d.prepare(`
    SELECT tc.id, tc.user_id, tc.done_by_user_id, tc.completed_at, tc.source,
           t.parent_task_id
      FROM task_completions tc JOIN tasks t ON t.id = tc.task_id
     WHERE tc.task_id = ? AND tc.revoked_at IS NULL
     ORDER BY tc.completed_at DESC, tc.id DESC LIMIT 1
  `).get(taskId);
}

/**
 * DER BEWEIS EINER SPUNTA, DIE DIESES GERAET GESETZT HAT (2026-12-11).
 *
 * EIN KRITERIUM, STAERKER ALS `done_by_user_id IS NOT NULL`. Die benannte
 * Person sagt nur, FUER WEN gehandelt wurde - sie kann genauso gut in einem
 * Rumpf stehen, den ein Mensch geschickt hat. Wer die Zeile GESCHRIEBEN hat,
 * steht in `task_completions.user_id`: bei einem gekoppelten Geraet ist das
 * das Geraetekonto, bei einem Menschen dessen eigenes. Verlangt werden
 * deshalb BEIDE: die Zeile nennt eine Person, und geschrieben hat sie DIESES
 * Geraet (und das Konto ist wirklich ein Display). Der Vorher-Stand ist damit
 * `open` - nicht weil er irgendwo steht, sondern weil der Schreiber die Zeile
 * nur fuer diesen Uebergang angelegt hat (`displayTickKeepsProof`).
 *
 * Die Ruecknahme ist der EINZIGE Leser, der hier `ok` braucht; die Listen
 * fragen dieselbe Funktion fuer `done_undoable`, damit Anzeige und Route nicht
 * auseinanderlaufen.
 *
 * @param {any} d
 * @param {{ taskId: number|string, displayUserId: number|null, isDisplay?: boolean|null, personId?: number|null, receiptId?: number|null }} ctx
 * @returns {{ ok: true, id: number, personId: number, completedAt: string|null } | { ok: false, reason: string }}
 */
export function kioskTickProof(d, { taskId, displayUserId, isDisplay = null, personId = null, receiptId = null }) {
  const row = lastCompletionRow(d, taskId);
  const account = isDisplay == null
    ? (displayUserId == null ? null : d.prepare('SELECT 1 FROM display_accounts WHERE user_id = ?').get(displayUserId))
    : (isDisplay ? 1 : null);
  return tickProofVerdict(row, { displayUserId, isDisplay: !!account, personId, receiptId });
}

/**
 * Die Auswertung selbst - eine Stelle, zwei Aufrufer (Einzelbeweis und Liste).
 * @param {any} row
 * @param {{ displayUserId: number|null, isDisplay: boolean, personId?: number|null, receiptId?: number|null }} ctx
 * @returns {{ ok: true, id: number, personId: number, completedAt: string|null } | { ok: false, reason: 'missing'|'stale'|'not_kiosk'|'not_step'|'owner' }}
 */
function tickProofVerdict(row, { displayUserId, isDisplay, personId = null, receiptId = null }) {
  if (!row) return { ok: false, reason: 'missing' };
  // NUR EIN SCHRITT ist zuruecknehmbar: bei einer AUFGABE ist der Haken ein
  // Verlaufseintrag, und ihr Vorher-Stand ist nirgends festgehalten.
  if (row.parent_task_id == null) return { ok: false, reason: 'not_step' };
  if (receiptId != null && Number(receiptId) !== Number(row.id)) return { ok: false, reason: 'stale' };
  // Ein Eintrag des Syncs traegt seine Herkunft und keinen Absender; er ist
  // kein Haken dieses Geraets.
  if (row.source != null) return { ok: false, reason: 'not_kiosk' };
  if (displayUserId == null || row.user_id == null || Number(row.user_id) !== Number(displayUserId)) {
    return { ok: false, reason: 'not_kiosk' };
  }
  if (!isDisplay) return { ok: false, reason: 'not_kiosk' };
  if (row.done_by_user_id == null) return { ok: false, reason: 'not_kiosk' };
  if (personId != null && Number(row.done_by_user_id) !== Number(personId)) return { ok: false, reason: 'owner' };
  return { ok: true, id: Number(row.id), personId: Number(row.done_by_user_id), completedAt: row.completed_at ?? null };
}

/**
 * DASSELBE FUER EINE LISTE: welche erledigten Zeilen dieses Geraet zuruecknehmen
 * darf (`done_undoable` in GET /tasks und GET /tasks/{id}).
 *
 * EINE Abfrage fuer das Geraetekonto, eine je Zeile. Die Antwort ist genau
 * das, was der Gate der Ruecknahme prueft - die Anzeige ist die Abschrift, keine
 * zweite Regel.
 *
 * @param {any} d
 * @param {Array<number|string>} taskIds
 * @param {number|null} displayUserId
 * @returns {Map<number, boolean>}
 */
export function kioskUndoableTicks(d, taskIds, displayUserId) {
  /** @type {Map<number, boolean>} */
  const out = new Map();
  const ids = [...new Set((taskIds || []).map(Number).filter(Number.isSafeInteger))];
  if (!ids.length || displayUserId == null) return out;
  const isDisplay = !!d.prepare('SELECT 1 FROM display_accounts WHERE user_id = ?').get(displayUserId);
  for (const id of ids) {
    out.set(id, tickProofVerdict(lastCompletionRow(d, id), { displayUserId, isDisplay }).ok);
  }
  return out;
}

/**
 * DIE ZEILE NACH EINEM HIERARCHIE-WECHSEL (2026-12-09).
 *
 * Wird eine Aufgabe CalDAV-bedingt verschoben, aendert sich, WAS ihre Zeile
 * bedeutet: als Unteraufgabe ist sie ein BEWEIS (wer/wann, aus jeder Historie
 * herausgefiltert), als Aufgabe ein VERLAUFSEINTRAG. Beides in EINER
 * Transaktion mit dem Elternwechsel - sonst entstehen die drei Zustaende, die
 * die Review nannte: die Zeile bleibt unersetzt, sie traegt als Verlauf noch
 * Uhrzeit und Absender der Kinder-Zeit, oder sie ist weg, waehrend die Aufgabe
 * `done` bleibt.
 *
 * Der Aufrufer haelt die Transaktion (applySyncedCompletions).
 *
 * `wasSubtask` sagt, was die Zeile VOR dem Wechsel bedeutete. Es ist nicht
 * dieselbe Frage wie "ist sie jetzt eine Unteraufgabe": eine AUFGABE, die
 * untergeordnet wird, traegt einen VERLAUFSEINTRAG mit Absender, der als
 * Beweis einer Unteraufgabe gelesen wuerde - und ihr Haken kann aus einem
 * `in_progress` gekommen sein, das keine Spur hat. Ein solcher Eintrag wird
 * beim Unterordnen deshalb ENTWERTET (Absender weg), statt ihn umzudeuten.
 * Kind -> anderes Kind behaelt seinen Beweis: der Haken gehoerte zu dieser
 * Zeile und bleibt derselbe.
 *
 * @param {object} d
 * @param {number|string} taskId
 * @param {{ parentTaskId: number|null, done: boolean, wasSubtask?: boolean, completedAt?: string|null, source?: string }} ctx
 */
export function normalizeCompletionForHierarchy(d, taskId, { parentTaskId, done, wasSubtask = true, completedAt = null, source = 'caldav' }) {
  const db = /** @type {any} */ (d);
  if (!done) {
    // Wer nicht mehr erledigt ist, hat weder Beweis noch Verlauf - die Zeile
    // bleibt aber als REVOCATION stehen (Migration 298): eine Poste, die auf
    // ihre Kennung zeigt, verliert damit nie ihren Bezug.
    //
    // OHNE Beobachter, wie das frueher das DELETE: ein Hierarchiewechsel ist
    // keine Erledigung und keine Ruecknahme derselben (der Sync meldet seine
    // Uebergaenge selbst). `revokeCompletion` wuerde die Streak-Engine rufen.
    for (const row of db.prepare('SELECT id FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').all(taskId)) {
      revokeCompletionById(db, row.id);
    }
    return;
  }
  const rows = db.prepare('SELECT id FROM task_completions WHERE task_id = ? AND revoked_at IS NULL ORDER BY completed_at DESC, id DESC').all(taskId);
  // IMMER HOECHSTENS EINE (Anforderung der Review): ein Beweis, ein Eintrag.
  for (const row of rows.slice(1)) revokeCompletionById(db, row.id);
  const keep = rows[0];
  if (parentTaskId != null) {
    // Unteraufgabe: die Zeile BLEIBT als Beweis stehen (sie ist aus jeder
    // Historie herausgefiltert) - sie wird NICHT geloescht, denn sonst koennte
    // der Kiosk eine erledigte Zeile nicht mehr zuruecknehmen. FEHLT sie, wird
    // sie angelegt (2026-12-09): eine erledigte Zeile ohne Beweis waere am
    // Kiosk nicht zuruecknehmbar, und "erledigt ohne Beweis" ist genau der
    // Zustand, den die Ruecknahme nicht mehr aufloesen koennte.
    if (!keep) { recordCompletion(d, taskId, null, null, /** @type {any} */ ({ source, completedAt })); return; }
    if (!wasSubtask) {
      // HERUNTERGEORDNET: der Verlaufseintrag der AUFGABE wird nicht zum
      // Beweis einer Unteraufgabe. Sein Absender wird entwertet - die Ruecknahme
      // verlangt einen Haken, der nachweislich aus `open` kam, und das ist bei
      // einem Aufgaben-Haken nirgends festgehalten.
      db.prepare('UPDATE task_completions SET user_id = NULL, done_by_user_id = NULL, source = ?, completed_at = COALESCE(?, completed_at) WHERE id = ?')
        .run(source, completedAt, keep.id);
    }
    return;
  }
  if (!completedAt) {
    // Ohne COMPLETED waere der Zeitpunkt geraten: keine Verlaufszeile.
    if (keep) revokeCompletionById(db, keep.id);
    return;
  }
  if (keep) {
    // Ersetzt: Zeitpunkt und Herkunft der ERINNERUNG, kein Absender aus der
    // Kinder-Zeit (dort stand womoeglich das Kiosk-Konto).
    db.prepare('UPDATE task_completions SET completed_at = ?, user_id = NULL, done_by_user_id = NULL, source = ? WHERE id = ?')
      .run(completedAt, source, keep.id);
    return;
  }
  recordCompletion(d, taskId, null, null, /** @type {any} */ ({ source, completedAt }));
}

/**
 * Erledigung zurücknehmen: die Zeile wird ENTWERTET, nicht gelöscht
 * (`revoked_at`, Migration 298).
 *
 * WARUM NICHT MEHR GELÖSCHT: eine Ledger-Poste trägt seit #85 die Kennung der
 * Spunta, die sie erzeugt hat (`reward_ledger.completion_id`). Löschen hieße,
 * diesen Bezug zu kappen - dann wüsste weder eine Gegenbuchung noch die
 * Fehlerdiagnose, welche Zeile gemeint war. `revoked_at` ist die Spur der
 * Revocation; die aktive Quittung ist die Zeile OHNE `revoked_at` (partieller
 * UNIQUE-Index). Für den Verlauf und die Serie zählt nur die aktive, deshalb
 * filtern beide Lesepfade darauf.
 *
 * WER ZURÜCKNIMMT, STEHT WEITER IM LEDGER (unverändert seit #1607): der Ledger
 * bucht GEGEN, weil an einer Gutschrift ein SALDO hängt, den andere Buchungen
 * (eine Einlösung) schon verbraucht haben können. Die Verlaufszeile selbst
 * trägt keinen Saldo - sie wird nur entwertet.
 */
export function revokeCompletion(d, taskId) {
  const row = d.prepare(`
    SELECT id, user_id, done_by_user_id FROM task_completions
     WHERE task_id = ? AND revoked_at IS NULL
     ORDER BY completed_at DESC, id DESC LIMIT 1
  `).get(taskId);
  if (!row) return null;
  revokeCompletionById(d, row.id);
  // Dieselbe Grenze wie beim Schreiben: ein Schritt meldet keine Serie.
  const parent = d.prepare('SELECT parent_task_id FROM tasks WHERE id = ?').get(taskId);
  if (parent?.parent_task_id == null) notifyObserver(d, taskId, [row.user_id, row.done_by_user_id]);
  return Number(row.id);
}

/**
 * EINE Zeile zuruecknehmen, ohne sie zu loeschen: die Revocation ist die Spur,
 * auf die sich eine kausale Gegenbuchung beruft.
 * @param {any} d
 * @param {number|string} id
 * @returns {number|null}
 */
function revokeCompletionById(d, id) {
  const row = d.prepare('SELECT id FROM task_completions WHERE id = ? AND revoked_at IS NULL').get(id);
  if (!row) return null;
  d.prepare("UPDATE task_completions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?").run(id);
  return Number(id);
}

/**
 * Kopplung an den Aufgaben-Statuswechsel. Hält beim Übergang nach 'done' fest
 * und räumt beim Verlassen von 'done' ab; alles andere ist ein No-op.
 *
 * DER EINE WEG FÜR JEDEN SCHREIBER VON `status` (#1836). Jede Stelle, die eine
 * Aufgabe auf 'done' setzt oder von dort wegholt, ruft das hier mit dem alten
 * und dem neuen Status auf - im selben Zug wie das UPDATE. Heute sind das:
 *   - routes/tasks.js: POST, PUT /:id und PATCH /:id/status (neben
 *     syncTaskRewards, das nur dort steht);
 *   - routes/housekeeping.js: /pay und /unpay für die Zahlungsaufgabe. Wer die
 *     Zahlung markiert, steht als abhakende Person im Eintrag;
 *   - services/caldav-reminders-sync.js: der eingehende Sync, wenn eine
 *     gespiegelte Aufgabe in Apple Erinnerungen o. ä. abgehakt oder wieder
 *     geöffnet wurde.
 * test/test-task-completion-writers.js findet jede Anweisung, die `status` an
 * `tasks` schreibt, und schlägt fehl, wenn eine davon hier nicht vorbeikommt.
 *
 * DER SYNC HAT KEINE HANDELNDE PERSON. Er läuft mit den Zugangsdaten des
 * Haushalts, nicht denen eines Mitglieds, und wer auf dem Telefon abgehakt hat,
 * sagt das VTODO nicht. Der Eintrag trägt deshalb keine Person, aber
 * `source = 'caldav'` - die Oberfläche zeigt dafür "über die Synchronisierung"
 * statt "Nicht mehr im Haushalt", was für einen Eintrag ohne Person sonst die
 * Auskunft wäre. Zeitpunkt ist das COMPLETED des VTODO, wenn es eines trägt,
 * sonst der Lauf.
 *
 * Punkte bucht der Sync weiterhin nicht: ein Verdienst braucht eine Person, an
 * die er geht, und die Zuständigen als Empfänger wären eine eigene
 * Entscheidung. Der Ledger (syncTaskRewards) bleibt deshalb bei den beiden
 * Routen, an denen jemand abhakt.
 *
 * `opts.record === false` schreibt KEINEN Beweis (siehe displayTickKeepsProof);
 * `source`/`completedAt` reicht der CalDAV-Sync durch.
 *
 * @param {{ record?: boolean, source?: string|null, completedAt?: string|null }} [opts]
 */
export function syncTaskCompletion(d, taskId, oldStatus, newStatus, actingUserId, doneByUserId = null, opts = {}) {
  const wasDone = oldStatus === 'done';
  const isDone = newStatus === 'done';
  // `record: false` schreibt KEINEN Beweis, nimmt aber weiterhin einen zurueck:
  // ein Geraet, das aus `in_progress` abhakt, hinterlaesst keine Zeile, aus der
  // eine Ruecknahme den Vorher-Stand ableiten koennte (`displayTickKeepsProof`).
  //
  // RUECKGABE (Migration 298): die Kennung der Quittung, die dieser Uebergang
  // hinterlaesst (`completionId`) bzw. zuruecknimmt (`revokedId`). Der Aufrufer
  // bindet daran seine Ledger-Posten - ohne Kennung keine kausale Gegenbuchung.
  /** @type {{ completionId: number|null, revokedId: number|null }} */
  const result = { completionId: null, revokedId: null };
  if (isDone && !wasDone) {
    if (opts.record !== false) {
      result.completionId = recordCompletion(d, taskId, actingUserId, doneByUserId, { source: opts.source ?? null, completedAt: opts.completedAt ?? null }) ?? null;
    }
  } else if (wasDone && !isDone) {
    result.revokedId = revokeCompletion(d, taskId);
  }
  return result;
}

/**
 * Die Sichtbarkeitsregel für den Verlauf - dieselbe, die jede Aufgabenliste
 * anwendet, und deshalb dieselbe Funktion.
 *
 * Sie kommt LIVE aus der Aufgabe, nicht aus dem Eintrag: wer eine Aufgabe
 * nachträglich auf privat stellt, hat sie versteckt, und der Verlauf darf sie
 * danach nicht weiter zeigen. Genau dafür trägt `task_completions` keine eigene
 * Kopie der Stufe.
 */
const VISIBLE_SQL = visibilityWhere('t', 'task_assignments', 'task_id', '@me');

/**
 * Spalten, die beide Lesepfade teilen.
 *
 * `person_user_id` IST DIE EINE AUTORITÄT DAFÜR, WEN DER VERLAUF ZEIGT (#1205).
 * Sie ist die benannte erledigende Person, und ohne Angabe die abhakende - die
 * Rückfallregel steht damit genau einmal, im SQL, statt in jedem Renderer
 * einzeln. `user_id` daneben behält seine alte Bedeutung unverändert: wer
 * abgehakt hat. Beide Spalten gehen mit, weil die Oberfläche beides
 * unterscheiden können muss ("A hat für B abgehakt").
 */
const SELECT_SQL = `
  SELECT c.id, c.task_id, c.series_id, c.completed_at,
         c.user_id,
         u.display_name  AS user_name,
         u.family_role   AS user_family_role,
         u.avatar_color  AS user_color,
         ${personAvatarUrlSql('u')} AS user_avatar,
         c.done_by_user_id,
         c.source,
         COALESCE(c.done_by_user_id, c.user_id) AS person_user_id,
         p.display_name  AS person_name,
         p.family_role   AS person_family_role,
         p.avatar_color  AS person_color,
         ${personAvatarUrlSql('p')} AS person_avatar,
         t.title, t.category, t.points, t.is_recurring, t.visibility
    FROM task_completions c
    JOIN tasks t ON t.id = c.task_id
    LEFT JOIN users u ON u.id = c.user_id
    LEFT JOIN users p ON p.id = COALESCE(c.done_by_user_id, c.user_id)
`;

/**
 * Der Haushaltsverlauf, neueste zuerst.
 *
 * Geblättert wird über einen Zeit-Cursor statt über OFFSET: während jemand
 * blättert, kann vorn ein Eintrag dazukommen, und ein OFFSET würde dann eine
 * Zeile überspringen, die er nie gesehen hat. `(completed_at, id)` als Paar,
 * weil mehrere Erledigungen in derselben Sekunde landen können - eine
 * Sammelaktion tut genau das.
 *
 * Kein Datumsbereich: die Gruppierung nach Kalendertagen gehört in die
 * Anzeigezone (public/utils/timezone.js), und ein Server, der hier einen
 * `from`-Tag entgegennähme, müsste eine zweite Uhr dafür führen.
 *
 * @param {object} d
 * @param {object} opts
 * @param {number} opts.me       betrachtende Person (Sichtbarkeit)
 * @param {number} [opts.limit]  1..200
 * @param {number} [opts.userId] nur Erledigungen dieser Person
 * @param {string} [opts.beforeAt]  Cursor: `completed_at` des letzten Eintrags
 * @param {number} [opts.beforeId]  Cursor: `id` des letzten Eintrags
 */
export function completionFeed(d, { me, limit = 50, userId = null, beforeAt = null, beforeId = null }) {
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const where = [VISIBLE_SQL, completionHistoryCond('t'), 'c.revoked_at IS NULL'];
  const params = { me, size };

  // DER FILTER FOLGT DER ANZEIGE, NICHT DER SPALTE. Gefiltert wird über
  // dieselbe Rückfallregel, die auch `person_user_id` bildet: wer auf den Chip
  // einer Person tippt, erwartet die Einträge, die ihren Namen tragen. Würde
  // hier weiter `c.user_id` stehen, zeigte der Verlauf nach dem Filtern Namen,
  // die nicht der gefilterten Person gehören - dieselbe Art Widerspruch wie
  // zwischen einem Diagramm und der Liste darunter.
  if (userId != null) {
    where.push('COALESCE(c.done_by_user_id, c.user_id) = @user_id');
    params.user_id = userId;
  }
  if (beforeAt) {
    where.push('(c.completed_at < @before_at OR (c.completed_at = @before_at AND c.id < @before_id))');
    params.before_at = beforeAt;
    params.before_id = Number(beforeId) || 0;
  }

  // Eine Zeile mehr als angefragt: sie beantwortet "gibt es noch mehr", ohne
  // dafür ein zweites COUNT über dieselbe Bedingung zu fahren.
  const rows = d.prepare(`
    ${SELECT_SQL}
    WHERE ${where.join(' AND ')}
    ORDER BY c.completed_at DESC, c.id DESC
    LIMIT @size + 1
  `).all(params);

  const hasMore = rows.length > size;
  return { entries: hasMore ? rows.slice(0, size) : rows, hasMore };
}

/**
 * DIE EINE BEDINGUNG FUER DEN HAUSHALTSVERLAUF (2026-12-09).
 *
 * Eine Unteraufgabe traegt seit dem Kiosk-Zuruecknehmen eine eigene Zeile in
 * `task_completions` - sie ist die PROOF, wer sie abgehakt hat, und der Gate
 * der Ruecknahme liest sie. Sie ist aber KEIN Verlauf: der Verlauf haengt am
 * Vater (und die Serie auch), und das bleibt sichtbar genau so. Deshalb fragen
 * alle Leser, die den Haushalt zeigen, ueber DIESE eine Bedingung - nicht
 * jede Abfrage fuer sich ("die, an die ich mich erinnere" ist die zweite
 * Wahrheit, die morgen auseinanderlaeuft).
 *
 * Leser (Stand 2026-12-09): der Verlauf und die Serienansicht hier, die
 * Kacheln der Uebersicht (routes/dashboard.js) und die Serien der Missionen
 * (services/family-streaks.js). `services/rewards.js` liest diese Tabelle
 * nicht - es bucht nur in den Ledger - und ist deshalb nicht betroffen.
 *
 * @param {string} alias Tabellenname/-alias der `tasks`-Zeile im selben Join
 * @returns {string}
 */
export function completionHistoryCond(alias = 't') {
  return `${alias}.parent_task_id IS NULL`;
}

/**
 * Die Erledigungen einer Serie, neueste zuerst - "wann war das zuletzt dran"
 * für eine wiederkehrende Aufgabe.
 *
 * GEFRAGT WIRD ÜBER DIE KETTE, NICHT ÜBER EINEN NEU BERECHNETEN WURZELWERT.
 * Der Unterschied ist der ganze Punkt: `series_id` wird beim SCHREIBEN
 * eingefroren, eine Neuberechnung beim LESEN wären zwei Wahrheiten. Wird ein
 * altes Kettenglied gelöscht, verliert sein Nachfolger `recurrence_origin_id`
 * (SET NULL) - eine frisch berechnete Wurzel wäre ab dann eine andere als die,
 * die in den bereits geschriebenen Einträgen steht, und die Serienansicht fände
 * gar nichts mehr. Genau dieser Fall trat auf: zweimal erledigt, erste Instanz
 * gelöscht, "Zuletzt erledigt" antwortete "noch nie".
 *
 * Die Bedingung nimmt deshalb drei Wege auf dieselbe Serie:
 *   1. Einträge der Kettenglieder selbst (`task_id`),
 *   2. Einträge, deren Serie auf ein Kettenglied zeigt (`series_id`),
 *   3. Einträge, die dieselbe Serie tragen wie ein Kettenglied - das holt die
 *      Instanzen VOR einem Riss zurück, deren eigene Glieder nicht mehr in der
 *      Kette stehen.
 */
export function seriesHistory(d, { me, taskId, limit = 20 }) {
  const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
  return d.prepare(`
    ${CHAIN_CTE}
    ${SELECT_SQL}
    WHERE (
      c.task_id   IN (SELECT id FROM chain)
      OR c.series_id IN (SELECT id FROM chain)
      OR c.series_id IN (SELECT series_id FROM task_completions WHERE task_id IN (SELECT id FROM chain))
    ) AND ${VISIBLE_SQL} AND ${completionHistoryCond('t')} AND c.revoked_at IS NULL
    ORDER BY c.completed_at DESC, c.id DESC
    LIMIT @size
  `).all({ me, task: taskId, size });
}
