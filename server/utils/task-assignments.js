/**
 * Modul: Zuweisungen einer Aufgabe schreiben
 * Zweck: Die eine Stelle, die `task_assignments` fuer eine Aufgabe ersetzt.
 *
 * WARUM DAS HIER STEHT: der Wiederholungs-Writer (`task-recurrence-writer.js`)
 * legt Folgeinstanzen mit denselben Zuweisungen an wie die Vorgaengerin, und die
 * Aufgaben-Routen tun dasselbe beim Anlegen und Bearbeiten. Zwei Kopien dieser
 * drei Zeilen waeren zwei Regeln fuer dieselbe Tabelle - die zweite faellt beim
 * naechsten Umbau hinten runter.
 *
 * Der Aufrufer haelt die Aufgabe, deren Liste ersetzt wird: `DELETE` und
 * `INSERT` gehoeren in dieselbe Transaktion wie die Zeile, zu der sie gehoeren.
 * Die Funktion oeffnet deshalb keine eigene.
 *
 * @param {object} d       better-sqlite3-Verbindung
 * @param {number} taskId
 * @param {number[]} userIds  die vollstaendige neue Liste
 */
/**
 * @param {any} d
 * @param {number} taskId
 * @param {number[]} userIds
 * @returns {void}
 */
export function setAssignments(d, taskId, userIds) {
  d.prepare('DELETE FROM task_assignments WHERE task_id = ?').run(taskId);
  const ins = d.prepare('INSERT OR IGNORE INTO task_assignments (task_id, user_id) VALUES (?, ?)');
  for (const uid of userIds) ins.run(taskId, uid);
}
