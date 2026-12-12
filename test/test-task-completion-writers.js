/**
 * Modul: Jeder Weg, eine Aufgabe zu erledigen, schreibt den Erledigungseintrag (#1836)
 * Zweck: "Erledigt, wann, von wem" stand bisher nur fuer Aufgaben fest, die in
 *        Yuvomi abgehakt wurden. Der eingehende CalDAV-Sync und die
 *        Zahlungsaufgabe der Haushaltshilfe setzten `status` direkt und liessen
 *        `task_completions` leer: eine auf dem Telefon abgehakte Aufgabe fehlte
 *        im Verlauf und verschwand an der Wand, statt ihren Haken zu bekommen.
 *
 *        Geprueft wird:
 *          - der Parser liefert COMPLETED als Zeitpunkt (nur in UTC-Form);
 *          - der Sync schreibt fuer eine gespiegelte Aufgabe den Eintrag beim
 *            Abhaken (mit dem Zeitpunkt aus COMPLETED, ohne Person, Quelle
 *            'caldav') und raeumt ihn beim Wiedereroeffnen ab;
 *          - der erste Abruf einer schon erledigten Erinnerung erfindet keinen
 *            Eintrag (kein Nachtrag, #1836 "Not part of this");
 *            (die Wand, #1825, liest "heute erledigt" aus genau diesem Eintrag);
 *          - der Verlauf traegt die Quelle aus;
 *          - aendert ein Lauf nur RELATED-TO, folgt der Eintrag der Regel
 *            "Teilaufgaben nie im Verlauf": untergeordnet -> weg,
 *            herausgeloest -> mit COMPLETED, ohne COMPLETED keiner (#2078);
 *          - ein Waechter findet JEDE Anweisung, die `status` an `tasks`
 *            schreibt, und schlaegt fehl, wenn eine davon nicht ueber
 *            syncTaskCompletion laeuft.
 *        Die Zahlungsaufgabe pruefen /pay und /unpay in
 *        test/test-housekeeping-routes.js an der echten Route.
 *
 * Ausfuehren: npm run test:task-completion-writers
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dbmod = await import('../server/db.js');
const db = dbmod.get();
const { upsertTask } = await import('../server/services/caldav-reminders-sync.js');
const { parseVTODO } = await import('../server/services/ics-parser.js');
const { completionFeed, syncTaskCompletion, kioskTickProof, kioskUndoableTicks } = await import('../server/services/task-completions.js');

const ADMIN = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('admin','Admin','x','admin')",
).run().lastInsertRowid);
const ACCOUNT = Number(db.prepare(
  "INSERT INTO caldav_accounts (name, caldav_url, username, password) VALUES ('Fake', 'https://dav.example/', 'u', 'p')",
).run().lastInsertRowid);
// EIN GEKUPPELTES WANDTABLETT (2026-12-11): die Ruecknahme am Kiosk verlangt
// einen SCHREIBER, der ein Display ist - ein Mensch mit derselben benannten
// Person ist kein Beweis.
const DAV_DISPLAY = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('kueche','Kueche','x','member')",
).run().lastInsertRowid);
db.prepare('INSERT INTO display_accounts (user_id, created_by) VALUES (?, ?)').run(DAV_DISPLAY, ADMIN);

function vtodo(uid, { completed = null, status = 'NEEDS-ACTION', due = null } = {}) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//EN',
    'BEGIN:VTODO', `UID:${uid}`, 'DTSTAMP:20260101T090000Z', `SUMMARY:Aufgabe ${uid}`,
    `STATUS:${status}`,
    ...(completed ? [`COMPLETED:${completed}`] : []),
    ...(due ? [`DUE;VALUE=DATE:${due}`] : []),
    'END:VTODO', 'END:VCALENDAR',
  ].join('\r\n');
}

const todoOf = (uid, opts) => parseVTODO(vtodo(uid, opts))[0];
// FAM-11 (Migration 297): ZURUECKNEHMEN ENT WERTET, ES LOESCHT NICHT MEHR.
// Diese Leser fragen deshalb die AKTIVE Zeile - die entwertete bleibt als Spur
// stehen (`revoked_at`), ist aber kein Eintrag mehr.
const completionOf = (taskId) => db.prepare(
  'SELECT * FROM task_completions WHERE task_id = ? AND revoked_at IS NULL',
).get(taskId);
// SEIT 2026-12-09 traegt auch eine Teilaufgabe eine Zeile (sie ist der Beweis,
// wer sie abgehakt hat); DER VERLAUF bleibt beim Vater. Was "im Verlauf" heisst,
// entscheidet `completionHistoryCond()` - hier dieselbe Bedingung.
/** @param {number} taskId */
const historyOf = (taskId) => db.prepare(`SELECT c.* FROM task_completions c JOIN tasks t ON t.id = c.task_id
  WHERE c.task_id = ? AND t.parent_task_id IS NULL AND c.revoked_at IS NULL`).get(taskId);
const taskOf = (taskId) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);

// --------------------------------------------------------
// Parser
// --------------------------------------------------------
test('Parser: COMPLETED in UTC wird zum ISO-Zeitpunkt', () => {
  const todo = todoOf('p1', { status: 'COMPLETED', completed: '20261017T081500Z' });
  assert.equal(todo.completed, true);
  assert.equal(todo.completedAt, '2026-10-17T08:15:00Z');
});

test('Parser: COMPLETED ohne Zone oder ganz ohne Wert ergibt keinen Zeitpunkt', () => {
  assert.equal(todoOf('p2', { status: 'COMPLETED', completed: '20261017T081500' }).completedAt, null,
    'eine Wanduhrzeit ohne Zone waere geraten');
  assert.equal(todoOf('p3', { status: 'COMPLETED' }).completedAt, null);
  assert.equal(todoOf('p4').completedAt, null);
});

test('Parser: ein unmoegliches COMPLETED wird nicht per Ueberlauf zu einem anderen Tag (Review)', () => {
  // Date.parse rechnet den 30. Februar in den 2. Maerz um; gespeichert wuerde
  // aber der Rohtext, und SQL sortiert ihn vor den 1. Maerz.
  for (const raw of ['20260230T080000Z', '20261332T080000Z', '20261017T240000Z', '20261017T086000Z']) {
    assert.equal(todoOf(`o-${raw}`, { status: 'COMPLETED', completed: raw }).completedAt, null, raw);
  }
  assert.equal(todoOf('o-leap', { status: 'COMPLETED', completed: '20280229T120000Z' }).completedAt,
    '2028-02-29T12:00:00Z', 'ein echter Schalttag bleibt');
});

// --------------------------------------------------------
// CalDAV-Sync
// --------------------------------------------------------
test('Sync: auf dem Telefon abgehakt -> Erledigungseintrag mit COMPLETED, ohne Person, Quelle caldav', () => {
  const id = Number(upsertTask(todoOf('s1'), ACCOUNT, ADMIN, '/l/s1.ics'));
  assert.equal(taskOf(id).status, 'open');
  assert.equal(completionOf(id), undefined, 'eine offene Aufgabe hat keinen Eintrag');

  upsertTask(todoOf('s1', { status: 'COMPLETED', completed: '20261017T081500Z' }), ACCOUNT, ADMIN, '/l/s1.ics');
  assert.equal(taskOf(id).status, 'done');
  const c = completionOf(id);
  assert.ok(c, 'der Sync schreibt denselben Eintrag wie ein Haken in Yuvomi');
  assert.equal(c.completed_at, '2026-10-17T08:15:00Z', 'Zeitpunkt aus COMPLETED');
  assert.equal(c.user_id, null, 'der Sync kennt keine abhakende Person');
  assert.equal(c.done_by_user_id, null);
  assert.equal(c.source, 'caldav');
});

test('Sync: ein zweiter Lauf mit demselben Stand laesst den Eintrag in Ruhe', () => {
  const id = Number(upsertTask(todoOf('s2'), ACCOUNT, ADMIN));
  upsertTask(todoOf('s2', { status: 'COMPLETED', completed: '20261017T081500Z' }), ACCOUNT, ADMIN);
  const first = completionOf(id);
  upsertTask(todoOf('s2', { status: 'COMPLETED', completed: '20261017T091500Z' }), ACCOUNT, ADMIN);
  const again = completionOf(id);
  assert.equal(again.id, first.id);
  assert.equal(again.completed_at, first.completed_at, 'kein Statuswechsel, kein neuer Zeitpunkt');
});

test('Sync: auf dem Telefon wieder geoeffnet -> der Eintrag geht', () => {
  const id = Number(upsertTask(todoOf('s3'), ACCOUNT, ADMIN));
  upsertTask(todoOf('s3', { status: 'COMPLETED', completed: '20261017T081500Z' }), ACCOUNT, ADMIN);
  assert.ok(completionOf(id));
  upsertTask(todoOf('s3'), ACCOUNT, ADMIN);
  assert.equal(taskOf(id).status, 'open');
  assert.equal(completionOf(id), undefined, 'eine wieder offene Aufgabe sagt nicht weiter, sie sei erledigt');
});

test('Sync: in Yuvomi erledigt, auf dem Telefon geoeffnet -> auch dieser Eintrag geht', () => {
  const id = Number(upsertTask(todoOf('s4'), ACCOUNT, ADMIN));
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
  db.prepare('INSERT INTO task_completions (task_id, series_id, user_id) VALUES (?, ?, ?)').run(id, id, ADMIN);
  upsertTask(todoOf('s4'), ACCOUNT, ADMIN);
  assert.equal(completionOf(id), undefined);
});

test('Sync: ohne COMPLETED gilt der Zeitpunkt des Laufs, ein COMPLETED aus der Zukunft ebenso', () => {
  const before = new Date(Date.now() - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const a = Number(upsertTask(todoOf('s5'), ACCOUNT, ADMIN));
  upsertTask(todoOf('s5', { status: 'COMPLETED' }), ACCOUNT, ADMIN);
  assert.ok(completionOf(a).completed_at >= before, 'ohne COMPLETED: jetzt');

  const b = Number(upsertTask(todoOf('s6'), ACCOUNT, ADMIN));
  upsertTask(todoOf('s6', { status: 'COMPLETED', completed: '20991231T235959Z' }), ACCOUNT, ADMIN);
  const at = completionOf(b).completed_at;
  assert.notEqual(at, '2099-12-31T23:59:59Z', 'ein Haken, der erst noch passiert, ist keiner');
  assert.ok(at >= before);
});

test('Sync: der erste Abruf einer schon erledigten Erinnerung erfindet keinen Eintrag', () => {
  const id = Number(upsertTask(todoOf('s7', { status: 'COMPLETED', completed: '20250101T080000Z' }), ACCOUNT, ADMIN));
  assert.equal(taskOf(id).status, 'done');
  assert.equal(completionOf(id), undefined,
    'sonst braechte das Einbinden einer Liste jede je abgehakte Erinnerung auf einmal in den Verlauf');
});

test('Verlauf: ein Eintrag aus dem Sync traegt seine Quelle aus', () => {
  const id = Number(upsertTask(todoOf('s8'), ACCOUNT, ADMIN));
  upsertTask(todoOf('s8', { status: 'COMPLETED', completed: '20261017T081500Z' }), ACCOUNT, ADMIN);
  const { entries } = completionFeed(db, { me: ADMIN, limit: 200 });
  const entry = entries.find((e) => e.task_id === id);
  assert.ok(entry, 'die auf dem Telefon erledigte Aufgabe steht im Verlauf');
  assert.equal(entry.source, 'caldav');
  assert.equal(entry.person_user_id, null);
});

// --------------------------------------------------------
// Voller Lauf: die Hierarchie steht, bevor der Eintrag entsteht (Review)
// --------------------------------------------------------
// Ein Lauf kann STATUS und RELATED-TO zugleich aendern. Teilaufgaben bekommen
// keinen Eintrag (task-completions.js), und ob eine Zeile eine ist, entscheidet
// erst applyTaskRelations nach allen Listen. Ueber den echten sync() gegen den
// Fake-Server, weil nur er die Reihenfolge zeigt, in der der Lauf schreibt.
const { startFakeDavServer } = await import('./caldav-fake-server.js');
const remindersSync = await import('../server/services/caldav-reminders-sync.js');
const dav = await startFakeDavServer();
test.after(() => dav.close());

function davTodo(uid, { done = false, parent = null, completed = '20261017T081500Z' } = {}) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//EN',
    'BEGIN:VTODO', `UID:${uid}`, 'DTSTAMP:20260101T090000Z', `SUMMARY:${uid}`,
    `STATUS:${done ? 'COMPLETED' : 'NEEDS-ACTION'}`,
    ...(done && completed ? [`COMPLETED:${completed}`] : []),
    ...(parent ? [`RELATED-TO:${parent}`] : []),
    'END:VTODO', 'END:VCALENDAR',
  ].join('\r\n');
}

const mirroredId = (uid) => db.prepare(
  "SELECT id FROM tasks WHERE external_uid = ? AND external_source = 'caldav'",
).get(uid)?.id;

let listUrl;
test('voller Lauf: Vorbereitung gegen den Fake-Server', async () => {
  db.prepare('UPDATE caldav_accounts SET caldav_url = ? WHERE id = ?').run(dav.url, ACCOUNT);
  listUrl = dav.addCollection('todo', { name: 'Erinnerungen', components: ['VTODO'] });
  db.prepare(`
    INSERT INTO caldav_reminder_selection (account_id, list_url, list_name, target_module, enabled)
    VALUES (?, ?, 'Erinnerungen', 'tasks', 1)
  `).run(ACCOUNT, listUrl);
  dav.putObject(listUrl, 'parent.ics', davTodo('h-parent'));
  dav.putObject(listUrl, 'child.ics', davTodo('h-child'));
  dav.putObject(listUrl, 'sub.ics', davTodo('h-sub', { parent: 'h-parent' }));
  await remindersSync.sync();
  assert.ok(mirroredId('h-parent') && mirroredId('h-child') && mirroredId('h-sub'), 'alle drei gespiegelt');
  assert.equal(taskOf(mirroredId('h-sub')).parent_task_id, mirroredId('h-parent'));
  assert.equal(taskOf(mirroredId('h-child')).parent_task_id, null);
});

test('voller Lauf: im selben Lauf untergeordnet und abgehakt -> Zeile ja, Verlauf nein', async () => {
  dav.putObject(listUrl, 'child.ics', davTodo('h-child', { done: true, parent: 'h-parent' }));
  await remindersSync.sync();
  const id = mirroredId('h-child');
  assert.equal(taskOf(id).parent_task_id, mirroredId('h-parent'), 'jetzt eine Teilaufgabe');
  assert.equal(taskOf(id).status, 'done');
  // Die Zeile IST da (Beweis fuer den Kiosk-Gate), aber nicht im Verlauf.
  assert.ok(completionOf(id), 'die Spunta-Zeile existiert');
  assert.equal(historyOf(id), undefined, 'Teilaufgaben stehen nie im Verlauf');
});

test('voller Lauf: im selben Lauf herausgeloest und abgehakt -> der Eintrag entsteht', async () => {
  dav.putObject(listUrl, 'sub.ics', davTodo('h-sub', { done: true }));
  await remindersSync.sync();
  const id = mirroredId('h-sub');
  assert.equal(taskOf(id).parent_task_id, null, 'jetzt eine eigene Aufgabe');
  const c = completionOf(id);
  assert.ok(c, 'eine eigene, erledigte Aufgabe gehoert in den Verlauf');
  assert.equal(c.source, 'caldav');
  assert.equal(c.completed_at, '2026-10-17T08:15:00Z');
});

// Ein Lauf, der NUR RELATED-TO aendert, ist kein Statuswechsel - und doch
// aendert er, ob die Aufgabe in den Verlauf gehoert (#2078). Die Regel aus
// task-completions.js gilt durchgehend: Teilaufgaben stehen nie im Verlauf,
// eine herausgeloeste erledigte Aufgabe bekommt ihren Eintrag mit dem COMPLETED
// der Erinnerung, ohne COMPLETED keinen (kein Nachtrag mit der Laufzeit, #1836).
test('voller Lauf: eine erledigte Aufgabe wird nur untergeordnet -> ihr Eintrag geht (#2078)', async () => {
  dav.putObject(listUrl, 'top.ics', davTodo('r-top'));
  await remindersSync.sync();
  dav.putObject(listUrl, 'top.ics', davTodo('r-top', { done: true }));
  await remindersSync.sync();
  const id = mirroredId('r-top');
  assert.ok(completionOf(id), 'als eigene Aufgabe abgehakt: im Verlauf');

  dav.putObject(listUrl, 'top.ics', davTodo('r-top', { done: true, parent: 'h-parent' }));
  await remindersSync.sync();
  assert.equal(taskOf(id).parent_task_id, mirroredId('h-parent'), 'jetzt eine Teilaufgabe');
  assert.equal(taskOf(id).status, 'done');
  assert.equal(historyOf(id), undefined, 'Teilaufgaben stehen nie im Verlauf');
});

test('voller Lauf: eine erledigte Teilaufgabe wird nur herausgeloest -> Eintrag mit ihrem COMPLETED (#2078)', async () => {
  dav.putObject(listUrl, 'low.ics', davTodo('r-low', { parent: 'h-parent' }));
  await remindersSync.sync();
  dav.putObject(listUrl, 'low.ics', davTodo('r-low', { done: true, parent: 'h-parent', completed: '20261016T070000Z' }));
  await remindersSync.sync();
  const id = mirroredId('r-low');
  assert.equal(taskOf(id).status, 'done');
  assert.equal(historyOf(id), undefined, 'als Teilaufgabe abgehakt: kein Verlaufseintrag');

  dav.putObject(listUrl, 'low.ics', davTodo('r-low', { done: true, completed: '20261017T081500Z' }));
  await remindersSync.sync();
  assert.equal(taskOf(id).parent_task_id, null, 'jetzt eine eigene Aufgabe');
  const c = completionOf(id);
  assert.ok(c, 'eine eigene, erledigte Aufgabe gehoert in den Verlauf');
  assert.equal(c.completed_at, '2026-10-17T08:15:00Z', 'Zeitpunkt aus dem COMPLETED der Erinnerung');
  assert.equal(c.source, 'caldav');
  assert.equal(c.user_id, null);
  assert.equal(c.done_by_user_id, null);

  // Ein weiterer Lauf mit demselben Stand aendert nichts mehr.
  await remindersSync.sync();
  assert.equal(completionOf(id).id, c.id);
});

test('voller Lauf: herausgeloest ohne COMPLETED -> kein Eintrag (#2078)', async () => {
  dav.putObject(listUrl, 'bare.ics', davTodo('r-bare', { parent: 'h-parent' }));
  await remindersSync.sync();
  dav.putObject(listUrl, 'bare.ics', davTodo('r-bare', { done: true, parent: 'h-parent', completed: null }));
  await remindersSync.sync();
  const id = mirroredId('r-bare');
  dav.putObject(listUrl, 'bare.ics', davTodo('r-bare', { done: true, completed: null }));
  await remindersSync.sync();
  assert.equal(taskOf(id).parent_task_id, null);
  assert.equal(taskOf(id).status, 'done');
  assert.equal(completionOf(id), undefined, 'ohne COMPLETED waere der Zeitpunkt geraten');
});

test('voller Lauf: herausgeloest, aber in Yuvomi bearbeitet -> der Sync traegt nichts ein (#2078)', async () => {
  dav.putObject(listUrl, 'busy.ics', davTodo('r-busy', { done: true, parent: 'h-parent' }));
  await remindersSync.sync();
  const id = mirroredId('r-busy');
  const queued = new Map();
  upsertTask(parseVTODO(davTodo('r-busy', { done: true }))[0], ACCOUNT, ADMIN, null, { completions: queued });
  db.prepare('UPDATE tasks SET parent_task_id = NULL WHERE id = ?').run(id);
  db.prepare("UPDATE tasks SET status = 'open', outbound_dirty = 1 WHERE id = ?").run(id);
  remindersSync.applySyncedCompletions(db, queued, new Map([[id, true]]));
  assert.equal(completionOf(id), undefined, 'die lokale Aenderung gewinnt bis zu ihrem Push');
  db.prepare("UPDATE tasks SET status = 'done', outbound_dirty = 0 WHERE id = ?").run(id);
});

// Ein Lauf schreibt den Upsert jeder Liste sofort, den Uebergang aber erst
// nach allen Listen (applySyncedCompletions). Bricht er dazwischen ab - der
// Prozess endet, ein spaeterer Abruf wirft -, darf der Status nicht schon
// geschrieben sein: der naechste Lauf saehe "unveraendert" und der Eintrag
// fehlte fuer immer (Review zu #1836). Nachgestellt wird der Abbruch, indem der
// Upsert mit der Warteschlange des Laufs laeuft und die Warteschlange verfaellt.
test('voller Lauf: Abbruch nach dem Upsert, danach ein neuer Lauf -> Status und Eintrag passen zusammen', async () => {
  dav.putObject(listUrl, 'crash.ics', davTodo('h-crash'));
  await remindersSync.sync();
  const id = mirroredId('h-crash');
  assert.equal(taskOf(id).status, 'open');

  const abandoned = new Map();
  upsertTask(parseVTODO(davTodo('h-crash', { done: true }))[0], ACCOUNT, ADMIN, null, { completions: abandoned });
  assert.equal(abandoned.size, 1, 'der Uebergang wartet auf den Abschluss des Laufs');
  const midway = taskOf(id).status;
  const midwayEntry = completionOf(id);
  assert.ok(midway === 'open' ? midwayEntry === undefined : midwayEntry !== undefined,
    `nach dem Abbruch: Status ${midway} und Eintrag ${midwayEntry ? 'da' : 'fehlt'} passen nicht zusammen`);

  dav.putObject(listUrl, 'crash.ics', davTodo('h-crash', { done: true }));
  await remindersSync.sync();
  assert.equal(taskOf(id).status, 'done');
  const c = completionOf(id);
  assert.ok(c, 'der naechste Lauf holt den Uebergang nach');
  assert.equal(c.source, 'caldav');
});

// Dieselbe UID in zwei Listen eines Kontos ist erlaubt, und vor der
// Warteschlange gewann das zuletzt gelesene Objekt in allem, auch im Status.
// Mit ihr las jeder Upsert den unveraenderten Status aus der Zeile, und ein
// frueheres "erledigt" ueberlebte ein spaeteres "offen" (Review zu #1836).
let secondListUrl;
test('voller Lauf: dieselbe UID in zwei Listen -> das zuletzt gelesene Objekt bestimmt den Status', async () => {
  secondListUrl = dav.addCollection('todo2', { name: 'Zweite', components: ['VTODO'] });
  db.prepare(`
    INSERT INTO caldav_reminder_selection (account_id, list_url, list_name, target_module, enabled)
    VALUES (?, ?, 'Zweite', 'tasks', 1)
  `).run(ACCOUNT, secondListUrl);
  dav.putObject(listUrl, 'dup.ics', davTodo('h-dup'));
  await remindersSync.sync();
  const id = mirroredId('h-dup');
  assert.equal(taskOf(id).status, 'open');

  // Erst erledigt, dann offen: offen gewinnt, kein Eintrag.
  dav.putObject(listUrl, 'dup.ics', davTodo('h-dup', { done: true }));
  dav.putObject(secondListUrl, 'dup.ics', davTodo('h-dup'));
  await remindersSync.sync();
  assert.equal(taskOf(id).status, 'open', 'das spaetere offene Objekt gewinnt wie Titel und Tags');
  assert.equal(completionOf(id), undefined);

  // Erst offen, dann erledigt: erledigt gewinnt, mit Eintrag.
  dav.putObject(listUrl, 'dup.ics', davTodo('h-dup'));
  dav.putObject(secondListUrl, 'dup.ics', davTodo('h-dup', { done: true }));
  await remindersSync.sync();
  assert.equal(taskOf(id).status, 'done');
  assert.ok(completionOf(id), 'und mit ihm sein Eintrag');
});

test('voller Lauf: in Yuvomi bearbeitet, bevor der Lauf abschliesst -> der Status vom Server wartet', () => {
  const id = Number(upsertTask(todoOf('h-dirty'), ACCOUNT, ADMIN));
  const queued = new Map();
  upsertTask(todoOf('h-dirty', { status: 'COMPLETED', completed: '20261017T081500Z' }), ACCOUNT, ADMIN, null, { completions: queued });
  // Zwischen Upsert und Abschluss: lokale Bearbeitung, die auf ihren Push wartet.
  db.prepare("UPDATE tasks SET status = 'in_progress', outbound_dirty = 1 WHERE id = ?").run(id);
  remindersSync.applySyncedCompletions(db, queued);
  assert.equal(taskOf(id).status, 'in_progress', 'die lokale Aenderung gewinnt bis zu ihrem Push');
  assert.equal(completionOf(id), undefined);
});

// --------------------------------------------------------
// Waechter: jede Anweisung, die `status` an `tasks` schreibt
// --------------------------------------------------------
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function serverFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...serverFiles(p));
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

/**
 * Findet SQL-Anweisungen, die `tasks.status` setzen: ein UPDATE mit `status =`
 * vor dem WHERE, oder ein INSERT, dessen Spaltenliste `status` nennt und der
 * nicht fest 'open' einsetzt. Liefert die Zeilennummern.
 */
function statusWriters(source) {
  const hits = [];
  const literal = /`[^`]*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g;
  let m;
  while ((m = literal.exec(source)) !== null) {
    const sql = m[0];
    const line = source.slice(0, m.index).split('\n').length;
    const update = /\bUPDATE\s+tasks\b(?!_)\s+(?:AS\s+\w+\s+)?SET\b([\s\S]*?)(?:\bWHERE\b|$)/i.exec(sql);
    if (update && /\bstatus\s*=/i.test(update[1])) { hits.push({ line, sql }); continue; }
    const insert = /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+tasks\b(?!_)\s*\(([^)]*)\)([\s\S]*)/i.exec(sql);
    if (insert && /\bstatus\b/i.test(insert[1])) {
      // Wer fest 'open' einsetzt, legt nie eine erledigte Aufgabe an.
      const columns = insert[1].split(',').map((c) => c.trim().toLowerCase());
      const values = /VALUES\s*\(([\s\S]*)\)/i.exec(insert[2]);
      const valueList = values ? values[1].split(',').map((v) => v.trim()) : [];
      if (valueList[columns.indexOf('status')] === "'open'") continue;
      hits.push({ line, sql });
    }
  }
  return hits;
}

// Wie weit nach der Anweisung der Aufruf stehen darf. Grosszuegig genug fuer
// die Routen (PUT /:id: 33 Zeilen), eng genug, dass ein Aufruf in einer
// Nachbarfunktion nicht fuer eine fremde Anweisung buergt.
const WINDOW = 50;

// Wer den Aufruf buendelt, zaehlt mit - solange er selbst syncTaskCompletion
// ruft (letzter Test). applySyncedCompletions schiebt die Uebergaenge des Syncs
// hinter die Hierarchie (Review zu #1836).
const WRAPPERS = {
  applySyncedCompletions: 'server/services/caldav-reminders-sync.js',
  // FAM-11: der Statuswechsel der Aufgaben-Routen steht seit dem Tagesvorkommen
  // EINMAL in `applyStatusSideEffects` (PATCH, PUT und POST rufen ihn). Der
  // Waechter zaehlt den Buendler mit - und der Test darunter beweist, dass er
  // selbst `syncTaskCompletion` ruft.
  applyStatusSideEffects: 'server/routes/tasks.js',
};
const COMPLETION_CALL = new RegExp(`\\b(?:syncTaskCompletion|${Object.keys(WRAPPERS).join('|')})\\s*\\(`);

test('Waechter: der Detektor erkennt Schreiber und laesst Leser in Ruhe', () => {
  const sample = [
    "db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', id);",
    "db.prepare(\"UPDATE tasks SET title = ? WHERE status = 'done'\").run(t);",
    "db.prepare('UPDATE tasks_new SET status = ?').run(s);",
    'db.prepare(`INSERT INTO tasks (title, status) VALUES (?, ?)`).run(t, s);',
    "db.prepare(`INSERT INTO tasks (title, status) VALUES (?, 'open')`).run(t);",
    "db.prepare(`SELECT status FROM tasks WHERE id = ?`).get(id);",
  ].join('\n');
  assert.deepEqual(statusWriters(sample).map((h) => h.line), [1, 4]);
});

test('Waechter: jede Anweisung, die tasks.status schreibt, laeuft ueber syncTaskCompletion (#1836)', () => {
  // db.js ist ausgenommen: dort stehen nur Migrationen, die eingefroren sind und
  // einmal laufen (eine Migration bucht bewusst keinen Verlauf nach).
  const files = serverFiles(join(ROOT, 'server'))
    .filter((p) => !/server[\\/](db|db-schema-test)\.js$/.test(p));
  const bypass = [];
  let found = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const lines = source.split('\n');
    for (const hit of statusWriters(source)) {
      found++;
      const after = lines.slice(hit.line - 1, hit.line - 1 + WINDOW + hit.sql.split('\n').length).join('\n');
      if (!COMPLETION_CALL.test(after)) bypass.push(`${relative(ROOT, file)}:${hit.line}`);
    }
  }
  // Ein Waechter, der nichts findet, beweist nichts: die bekannten Schreiber
  // (Routen POST/PUT/PATCH, /pay, /unpay, Sync UPDATE + INSERT) muessen da sein.
  assert.ok(found >= 7, `erwartet mindestens 7 Schreiber, gefunden ${found}`);
  assert.deepEqual(bypass, [], `Diese Stellen setzen tasks.status ohne syncTaskCompletion:\n${bypass.join('\n')}`);
});

test('Waechter: jeder Buendler ruft selbst syncTaskCompletion', () => {
  for (const [name, file] of Object.entries(WRAPPERS)) {
    const source = readFileSync(join(ROOT, file), 'utf8');
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} fehlt in ${file}`);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    assert.match(body, /\bsyncTaskCompletion\s*\(/, `${name} muss syncTaskCompletion rufen`);
  }
});

// --------------------------------------------------------
// Hierarchie-Wechsel: Beweis und Verlauf in EINER Transaktion (Review 2026-12-09)
//
// Eine CalDAV-Verschiebung aendert, was die Zeile bedeutet: als Unteraufgabe
// ein BEWEIS (wer/wann, aus jeder Historie gefiltert), als Aufgabe ein
// Verlaufseintrag. Nach dem Wechsel gibt es genau EINE Zeile, und beim
// Hochziehen gilt der COMPLETED der Erinnerung - nie Uhrzeit oder Absender aus
// der Kinder-Zeit.
// --------------------------------------------------------

/** Alle Spunta-Zeilen einer Aufgabe (die Review will GENAU eine). */
/** @param {any} taskId @returns {any[]} */
const completionRows = (taskId) => /** @type {any} */ (db).prepare(
  'SELECT * FROM task_completions WHERE task_id = ? ORDER BY id',
).all(taskId);

/** Die untypisierte Test-Fassade (der Fake-DAV-Server ist ein Objekt). */
const davAny = /** @type {any} */ (dav);
/** Der Listenpfad des Fake-Servers, einmal typisiert (sonst zaehlt jeder Aufruf). */
const LIST = /** @type {any} */ (listUrl);
/** Die VTODO-Fabrik, einmal typisiert (sonst zaehlt jeder Aufruf). */
const TODO = /** @type {any} */ (davTodo);

test('herausgeloest: genau EINE Zeile, mit dem COMPLETED der Erinnerung - auch nach einer Kiosk-Spunta als Schritt', async () => {
  // Der Schritt wird ZUERST als Unteraufgabe erledigt (Kiosk: Person benannt,
  // Zeile als Beweis) und im naechsten Lauf hochgezogen.
  davAny.putObject(LIST, 'k.ics', TODO('h-k', { parent: 'h-parent' }));
  await remindersSync.sync();
  const id = mirroredId('h-k');
  assert.equal(/** @type {any} */ (taskOf(id)).parent_task_id, mirroredId('h-parent'));
  /** @type {any} */ (syncTaskCompletion)(db, id, 'open', 'done', null, ADMIN);
  assert.equal(completionRows(id).length, 1, 'die Spunta-Zeile als Schritt');

  davAny.putObject(LIST, 'k.ics', TODO('h-k', { done: true, completed: '20261017T081500Z' }));
  await remindersSync.sync();
  assert.equal(/** @type {any} */ (taskOf(id)).parent_task_id, null, 'jetzt eine eigene Aufgabe');
  const rows = completionRows(id);
  assert.equal(rows.length, 1, 'genau eine Zeile nach der Promozione');
  assert.equal(rows[0].completed_at, '2026-10-17T08:15:00Z', 'der COMPLETED der Erinnerung');
  assert.equal(rows[0].user_id, null, 'kein Absender aus der Kinder-Zeit');
  assert.equal(rows[0].done_by_user_id, null, 'und keine erfundene Person');
  assert.equal(rows[0].source, 'caldav');
});

test('Kind zu Kind: die Zeile bleibt EIN Beweis und taucht in keinem Verlauf auf', async () => {
  // Zwei Eltern, das Kind wandert in einem Lauf von A nach B. Es bleibt eine
  // Unteraufgabe - also genau eine Zeile, und die gehoert keinem Verlauf.
  // DER BEWEIS BLEIBT DABEI GUELTIG (2026-12-11): der Haken gehoert zu DIESER
  // Zeile, und ein neuer Vater aendert daran nichts.
  davAny.putObject(LIST, 'a.ics', TODO('h-a'));
  davAny.putObject(LIST, 'b.ics', TODO('h-b'));
  davAny.putObject(LIST, 'm.ics', TODO('h-m', { parent: 'h-a' }));
  await remindersSync.sync();
  const id = mirroredId('h-m');
  assert.equal(/** @type {any} */ (taskOf(id)).parent_task_id, mirroredId('h-a'));
  /** @type {any} */ (syncTaskCompletion)(db, id, 'open', 'done', DAV_DISPLAY, ADMIN);
  assert.equal(completionRows(id).length, 1);
  const receipt = completionRows(id)[0].id;
  assert.equal(kioskTickProof(db, { taskId: id, displayUserId: DAV_DISPLAY, personId: ADMIN, receiptId: receipt }).ok, true,
    'Vorbedingung: der Kiosk-Beweis steht');

  davAny.putObject(LIST, 'm.ics', TODO('h-m', { parent: 'h-b', done: true, completed: '20261016T070000Z' }));
  await remindersSync.sync();
  assert.equal(/** @type {any} */ (taskOf(id)).parent_task_id, mirroredId('h-b'), 'jetzt unter dem anderen Vater');
  assert.equal(completionRows(id).length, 1, 'weiterhin genau eine Zeile');
  assert.equal(historyOf(id), undefined, 'und kein Verlaufseintrag');
  assert.equal(kioskTickProof(db, { taskId: id, displayUserId: DAV_DISPLAY, personId: ADMIN, receiptId: receipt }).ok, true,
    'Kind zu Kind: der Beweis ueberlebt den Umzug');
});

test('ein heruntergeordneter Haken wird KEIN Kiosk-Beweis (Absender entwertet)', async () => {
  // DIE UMKEHRUNG IST DIE GEFAHR (2026-12-11): wurde die Zeile als AUFGABE
  // abgehakt, kann dieser Haken aus `in_progress` gekommen sein - nirgends
  // festgehalten. Als Unteraufgabe wuerde die Zeile aber wie ein Beweis
  // aussehen. Deshalb entwertet die Normalisierung den Absender; die
  // Ruecknahme am Kiosk findet danach nichts mehr.
  davAny.putObject(LIST, 'w.ics', TODO('h-w'));
  await remindersSync.sync();
  const id = mirroredId('h-w');
  /** @type {any} */ (syncTaskCompletion)(db, id, 'open', 'done', DAV_DISPLAY, ADMIN);
  const receipt = completionRows(id)[0].id;
  // Als AUFGABE traegt die Zeile den Absender (Verlauf) - zuruecknehmbar ist sie
  // trotzdem nicht: der Kiosk korrigiert Schritte, keine Aufgaben.
  assert.equal(kioskTickProof(db, { taskId: id, displayUserId: DAV_DISPLAY, personId: ADMIN }).ok, false,
    'eine Aufgabe ist kein Kiosk-Beweis');
  assert.equal(kioskUndoableTicks(db, [id], DAV_DISPLAY).get(Number(id)), false,
    'und die Anzeige bietet es nicht an');

  davAny.putObject(LIST, 'w.ics', TODO('h-w', { done: true, parent: 'h-parent', completed: '20261017T081500Z' }));
  await remindersSync.sync();
  assert.equal(/** @type {any} */ (taskOf(id)).parent_task_id, mirroredId('h-parent'), 'jetzt ein Schritt');
  const row = completionRows(id)[0];
  assert.equal(row.user_id, null, 'kein Absender aus der Aufgaben-Zeit');
  assert.equal(row.done_by_user_id, null, 'und keine Person');
  assert.equal(row.source, 'caldav');
  assert.equal(kioskTickProof(db, { taskId: id, displayUserId: DAV_DISPLAY, personId: ADMIN, receiptId: receipt }).ok, false,
    'der Beweis ist entwertet');
  assert.equal(kioskUndoableTicks(db, [id], DAV_DISPLAY).get(Number(id)), false,
    'und die Anzeige bietet nichts an');
});

test('zurueck zum Schritt: die erledigte Zeile bleibt als Beweis stehen (nicht geloescht)', async () => {
  // Erst eine Aufgabe mit Verlaufseintrag, dann wieder Kind: der Eintrag wird
  // zum Beweis - er darf NICHT verschwinden, waehrend die Aufgabe `done` bleibt
  // (sonst koennte der Kiosk die Zeile nicht mehr zuruecknehmen).
  davAny.putObject(LIST, 'z.ics', TODO('h-z'));
  await remindersSync.sync();
  const id = mirroredId('h-z');
  davAny.putObject(LIST, 'z.ics', TODO('h-z', { done: true, completed: '20261017T081500Z' }));
  await remindersSync.sync();
  assert.equal(historyOf(id)?.completed_at, '2026-10-17T08:15:00Z', 'als Aufgabe im Verlauf');

  davAny.putObject(LIST, 'z.ics', TODO('h-z', { done: true, parent: 'h-parent', completed: '20261017T081500Z' }));
  await remindersSync.sync();
  assert.equal(/** @type {any} */ (taskOf(id)).parent_task_id, mirroredId('h-parent'));
  const rows = completionRows(id);
  assert.equal(rows.length, 1, 'eine Zeile bleibt');
  assert.equal(historyOf(id), undefined, 'sie ist jetzt Beweis, kein Verlauf');
});

// --------------------------------------------------------
// Promotion atomica (Review 2026-12-09, Entscheidung C ohne Migration)
//
// Die Hierarchie darf eine wartende lokale Bearbeitung nicht ueberholen
// (`outbound_dirty`), und Beweis + Elternteil bewegen sich in EINER
// Transaktion: schlaegt die Normalisierung fehl, steht KEINE der beiden
// Haelften schief (frueher blieb der Elternteil verschoben, der Fehler wurde
// verschluckt).
// --------------------------------------------------------

test('Promotion mit outbound_dirty: NICHTS bewegt sich (Elternteil und Beweis bleiben)', async () => {
  // Ein Kind, das als offen gespiegelt und dann abgehakt wird - dabei entsteht
  // die Beweiszeile.
  davAny.putObject(LIST, 'v4.ics', TODO('v4', { parent: 'h-parent' }));
  await remindersSync.sync();
  const id = mirroredId('v4');
  davAny.putObject(LIST, 'v4.ics', TODO('v4', { parent: 'h-parent', done: true, completed: '20261017T081500Z' }));
  await remindersSync.sync();
  const proofBefore = completionRows(id);
  assert.equal(proofBefore.length, 1, 'Vorbedingung: die Beweiszeile steht');
  const parentBefore = taskOf(id).parent_task_id;
  assert.equal(parentBefore, mirroredId('h-parent'));

  // Eine lokale Bearbeitung wartet auf ihren Push.
  db.prepare('UPDATE tasks SET outbound_dirty = 1 WHERE id = ?').run(id);
  // Der Server zieht die Zeile inzwischen hoch.
  davAny.putObject(LIST, 'v4.ics', TODO('v4', { done: true, completed: '20261018T090000Z' }));
  await remindersSync.sync();

  assert.equal(taskOf(id).parent_task_id, parentBefore, 'dirty: der Elternteil bleibt');
  const after = completionRows(id);
  assert.equal(after.length, 1);
  assert.equal(after[0].id, proofBefore[0].id, 'und die Beweiszeile ist dieselbe');
  assert.equal(after[0].completed_at, proofBefore[0].completed_at, 'mit demselben COMPLETED');

  // UND AUCH DIREKT AM SQL-RIEGEL: `applyTaskRelations` meldet keine Aenderung.
  // (Der Lauf oben hat den Push gefahren und `outbound_dirty` dabei geleert -
  // fuer den Riegel wird die wartende Bearbeitung erneut gesetzt.)
  db.prepare('UPDATE tasks SET outbound_dirty = 1 WHERE id = ?').run(id);
  const changed = remindersSync.applyTaskRelations(new Map([
    ['v4', { taskId: id, parentUid: null, childUids: [] }],
  ]));
  assert.equal(changed.size, 0, 'eine dirty Zeile wird nicht verschoben');
  assert.equal(taskOf(id).parent_task_id, parentBefore);
  assert.equal(completionRows(id).length, 1);
  db.prepare('UPDATE tasks SET outbound_dirty = 0 WHERE id = ?').run(id);
});

test('Promotion im Fehler: Elternteil und Beweis gehen GEMEINSAM zurueck, eine Zeile bleibt', async () => {
  davAny.putObject(LIST, 'v5.ics', TODO('v5', { parent: 'h-parent' }));
  await remindersSync.sync();
  const id = mirroredId('v5');
  davAny.putObject(LIST, 'v5.ics', TODO('v5', { parent: 'h-parent', done: true, completed: '20261017T081500Z' }));
  await remindersSync.sync();
  const parentBefore = taskOf(id).parent_task_id;
  const proofBefore = completionRows(id);
  assert.equal(proofBefore.length, 1, 'Vorbedingung: eine Beweiszeile');
  assert.equal(proofBefore[0].completed_at, '2026-10-17T08:15:00Z');

  // Die Normalisierung scheitert (ein Trigger, der genau diese Zeile blockt).
  db.exec(`CREATE TRIGGER v5_block BEFORE UPDATE ON task_completions
    WHEN NEW.task_id = ${Number(id)}
    BEGIN SELECT RAISE(ABORT, 'blocked for the test'); END`);

  davAny.putObject(LIST, 'v5.ics', TODO('v5', { done: true, completed: '20261018T090000Z' }));
  await remindersSync.sync();

  // Der Fehler ist EINMAL protokolliert und hat ALLES zurueckgerollt: der
  // Elternteil steht, wo er war, und die Beweiszeile ist die alte.
  assert.equal(taskOf(id).parent_task_id, parentBefore, 'der Elternteil ist zurueckgerollt');
  const after = completionRows(id);
  assert.equal(after.length, 1, 'genau eine Beweiszeile');
  assert.equal(after[0].id, proofBefore[0].id);
  assert.equal(after[0].completed_at, '2026-10-17T08:15:00Z', 'mit dem alten COMPLETED');

  // Ohne den Fehler geht dieselbe Promotion durch - mit dem COMPLETED der
  // Erinnerung und weiterhin genau einer Zeile.
  db.exec('DROP TRIGGER v5_block');
  await remindersSync.sync();
  assert.equal(taskOf(id).parent_task_id, null, 'jetzt hochgezogen');
  const promoted = completionRows(id);
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].completed_at, '2026-10-18T09:00:00Z');
});
