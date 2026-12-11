/**
 * Modul: Wen ein Wandtablett fuer eine Aufgabe anbieten (und annehmen) darf
 * Zweck: DIE EINE Regel fuer den Personen-Waehler am Kiosk (#1209). Sie steht
 *        hier, weil sie an zwei Stellen gelesen wird - der Liste
 *        (`pages/tasks.js`) und dem Detailblatt (`components/task-detail.js`) -,
 *        und weil der Server dieselbe Reihenfolge prueft
 *        (`displayAssigneeIds()` in `server/services/display-acting.js`). Zwei
 *        Kopien derselben Reihenfolge liefen sonst genau dann auseinander,
 *        wenn eine davon angefasst wird: die Anzeige boete eine Person an, die
 *        Route antwortet mit 403, und „Alle abhaken" braeche mitten im Lauf ab.
 *
 * DIE REIHENFOLGE (Entscheidung des Eigentuemers, 2026-12-08):
 *
 *   1. Zugewiesene des VATERS - wer die grosse Aufgabe fuer Francesco
 *      abschliessen darf, darf auch ihre Schritte abhaken.
 *   2. Hat der Vater keine, die der ZEILE.
 *   3. Hat keiner von beiden welche: leere Liste. Das heisst „niemand
 *      zustaendig", und die Aufrufer lassen dann alle waehlbaren Menschen zu
 *      (Aufgabe ohne Zustaendige gehoert allen) - Verhalten wie bisher.
 *
 * NICHT WEITER: hat die Quelle Zugewiesene, aber keiner davon darf am Geraet
 * schreiben (`displayPeople` kommt vom Server schon auf `tasks: write`
 * gefiltert), bleibt die Liste LEER. Dann steht der Zustand als Zeichen da
 * statt eines Knopfes, der in eine 403 fuehrt.
 *
 * Abhaengigkeiten: keine (reine Funktionen, ohne DOM und ohne Zustand).
 */

/**
 * Die Zugewiesenen einer Zeile, in den beiden Formen, die die API liefert:
 * `assigned_users` (Objekte, Aufgaben) und `assigned_user_ids` (nur IDs,
 * Unteraufgaben).
 * @param {any} entry
 * @returns {number[]}
 */
function assigneeIdsOf(entry) {
  if (Array.isArray(entry?.assigned_users)) return entry.assigned_users.map((/** @type {any} */ person) => person.id);
  if (Array.isArray(entry?.assigned_user_ids)) return entry.assigned_user_ids;
  return [];
}

/**
 * Die Zugewiesenen-IDs, die fuer diese Zeile zaehlen: Vater -> Zeile -> leer.
 * @param {any} entry die Zeile (Aufgabe oder Unteraufgabe)
 * @param {any} [parent] die Elternaufgabe, wenn `entry` eine Zeile ist
 * @returns {number[]} leer = keine Zustaendigen (Aufrufer: alle zulassen)
 */
function displayAssigneeIds(entry, parent = null) {
  const own = assigneeIdsOf(entry);
  const fromParent = parent ? assigneeIdsOf(parent) : [];
  return fromParent.length ? fromParent : own;
}

/**
 * Wer diese Zeile abgehakt hat - und deshalb als Einziger zuruecknehmen darf
 * (2026-12-09). Die Antwort ist die `done_by_user_id` der letzten Zeile aus der
 * Spunta; der Server prueft dieselbe Zeile im Gate (`display_undo_owner`).
 * @param {any} entry
 * @returns {number|null}
 */
function tickedBy(entry) {
  const raw = entry?.done_by_user_id;
  const id = raw == null ? null : Number(raw);
  return Number.isInteger(id) ? id : null;
}

/**
 * Die Menschen, die das Geraet fuer diese Zeile anbieten darf.
 * @param {any[]} people `displayPeople` des Servers (`can_tick_off` gefiltert)
 * @param {any} entry
 * @param {any} [parent]
 * @returns {any[]} leer, wenn die Zustaendigen am Geraet nicht schreiben duerfen
 */
export function eligibleDisplayDoers(people, entry, parent = null) {
  const ids = displayAssigneeIds(entry, parent);
  const waehlbar = (people ?? []).filter((/** @type {any} */ person) => person && person.id != null);
  return ids.length ? waehlbar.filter((/** @type {any} */ person) => ids.includes(person.id)) : waehlbar;
}

/**
 * Wen das Geraet fuer das ZURUECKNEHMEN anbieten darf (2026-12-09, verschaerft
 * 2026-12-11): nur die Person, fuer die die Zeile abgehakt wurde, und nur wenn
 * der SERVER die Zeile fuer ruecknehmbar erklaert.
 *
 * `done_undoable` ist die Abschrift des Gates, nicht eine zweite Regel: der
 * Server setzt es, wenn die Zeile DIESES Geraet geschrieben hat, ihr Haken aus
 * `open` kam UND auf der Aufgabe keine offene Ledger-Poste liegt (der Kiosk
 * storniert nichts, Review-NO-GO 2026-12-11). Ohne diese Angabe bleibt der Ring
 * ein Zustandszeichen - der Knopf boete sonst eine Handlung an, die die Route
 * mit 409 `display_undo_not_kiosk` oder `display_undo_mixed` abweist.
 * `done_by_user_id` sagt zusaetzlich, WEM angeboten wird (der Server prueft
 * dieselbe Person).
 * @param {any[]} people
 * @param {any} entry
 * @returns {any[]}
 */
export function eligibleDisplayUndoers(people, entry) {
  const actor = tickedBy(entry);
  // OHNE RECHNUNG KEINE RUECKNAHME: die Kennung der Spunta ist Pflicht, sonst
  // antwortet der Server 400. Was der Knopf nicht belegen kann, bietet er nicht an.
  if (actor == null || entry?.done_completion_id == null) return [];
  if (entry?.done_undoable !== true) return [];
  return (people ?? []).filter((/** @type {any} */ person) => person && Number(person.id) === actor);
}
