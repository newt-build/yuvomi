/**
 * Test: Die eine System-Transition fuer eine abgeschlossene Logopedia-Sitzung
 *       (AG-52, item 42)
 *
 * Zweck: Beweisen, was die Yuvomi-Seite allein beweisen kann - dass genau EINE
 *        Occurrence der konfigurierten Serie, genau am heutigen Tag und fuer
 *        genau den konfigurierten Assignee, ueber den NATIVEN Writer
 *        abgeschlossen wird, idempotent und ohne zweite Gutschrift. Alles ist
 *        synthetisch; es gibt keinen Aufruf an AgentOS und keine echten Daten.
 *
 * WAS HIER NICHT BEWIESEN WIRD: dass AgentOS den Abschluss kanonisch meldet und
 * wer den Event schickt. Diese Funktion ist absichtlich nicht exponiert (kein
 * Route, kein Emitter); der Vertrag nach oben steht in
 * docs/family/logopedia-system-completion.md.
 *
 * Ausfuehren: node --test test/test-logopedia-system-completion.js
 */
// @ts-nocheck - eine synthetische Suite: die SQL-Fixtures bauen Zeilen absichtlich dynamisch; der Produktionspfad traegt die Typen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS } from '../server/db.js';
import { tempDir } from './tmp-dir.js';
import { todayKey } from '../server/utils/timezone.js';
import { syncTaskRewards } from '../server/services/rewards.js';
import { syncTaskCompletion } from '../server/services/task-completions.js';
import { completionFeed, recordCompletion, seriesHistory } from '../server/services/task-completions.js';
import {
  applyLogopediaSystemCompletion, readLogopediaCompletionConfig,
  SYSTEM_COMPLETION_SOURCE, validateLogopediaCompletionConfig,
} from '../server/services/logopedia-system-completion.js';

const ZONE = 'Europe/Rome';
// 2026-03-28 23:30 UTC ist in Rom schon der 29. Maerz (DST beginnt um 01:00 UTC).
const NOW = new Date('2026-03-28T23:30:00Z');
const TODAY = '2026-03-29';
const YESTERDAY = '2026-03-28';
const TOMORROW = '2026-03-30';

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, description TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`);
  for (const m of MIGRATIONS) {
    if (typeof m.up === 'function') m.up(db); else db.exec(m.up);
    if (typeof m.afterUp === 'function') m.afterUp(db);
    db.prepare('INSERT INTO schema_migrations (version, description) VALUES (?, ?)').run(m.version, m.description);
  }
  db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', ?)").run(ZONE);
}

function buildDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

const db = buildDb();
assert.equal(todayKey(db, NOW), TODAY, 'die Haushaltszone rechnet den Testtag');

const parent = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('parent','Parent','x','admin')",
).run().lastInsertRowid);
const kid = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('kid','Kid','x','member')",
).run().lastInsertRowid);
const other = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('other','Other','x','member')",
).run().lastInsertRowid);
for (const id of [parent, kid, other]) {
  db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(id);
}

function insertTask({
  title, due, status = 'open', origin = null, series = null, assignees = [kid],
  points = 10, rule = 'FREQ=DAILY', recurring = 1, externalRule = null,
}) {
  const id = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule,
      points, visibility, recurrence_origin_id, recurrence_series_id, external_rrule)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'all', ?, ?, ?)
  `).run(title, status, due, parent, recurring, rule, points, origin, series, externalRule).lastInsertRowid);
  for (const uid of assignees) {
    db.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(id, uid);
  }
  return id;
}

/**
 * Eine Kette mit gestern (erledigt), heute (offen) und morgen (offen).
 * Die Wurzel ist die konfigurierte Serie; `seriesTaskId` zeigt auf sie.
 */
let counter = 0;
function series({ assignees = [kid], withTomorrow = true, todayDue = TODAY } = {}) {
  counter += 1;
  const root = insertTask({
    title: `Logopedia ${counter}`,
    due: YESTERDAY,
    status: 'done',
    assignees,
  });
  db.prepare('UPDATE tasks SET recurrence_series_id = ? WHERE id = ?').run(root, root);
  const todayTask = insertTask({
    title: `Logopedia ${counter}`,
    due: todayDue,
    origin: root,
    series: root,
    assignees,
  });
  const tomorrowTask = withTomorrow
    ? insertTask({ title: `Logopedia ${counter}`, due: TOMORROW, origin: todayTask, series: root, assignees })
    : null;
  return { root, todayTask, tomorrowTask };
}

const event = (overrides = {}) => ({
  sessionId: 'logopedia-session-abc',
  occurredOn: TODAY,
  completed: true,
  ...overrides,
});

const configFor = (root, assignee = kid) => ({ seriesTaskId: root, assigneeUserId: assignee });

function taskOf(id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}
function completionOf(id) {
  return db.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(id);
}
function earnsOf(id) {
  return db.prepare(
    "SELECT * FROM reward_ledger WHERE task_id = ? AND type = 'earn' AND unit = 'points'",
  ).all(id);
}

// --------------------------------------------------------
// Konfiguration und Ereignis
// --------------------------------------------------------
test('Konfiguration: Serie und Assignee sind Pflicht, der Tag optional aber geformt', () => {
  assert.equal(validateLogopediaCompletionConfig(null), null);
  assert.equal(validateLogopediaCompletionConfig({ seriesTaskId: 1 }), null);
  assert.equal(validateLogopediaCompletionConfig({ assigneeUserId: 1 }), null);
  assert.equal(validateLogopediaCompletionConfig({ seriesTaskId: 0, assigneeUserId: 1 }), null);
  assert.equal(validateLogopediaCompletionConfig({ seriesTaskId: 1, assigneeUserId: 1, date: '29.03.2026' }), null);
  assert.deepEqual(validateLogopediaCompletionConfig({ seriesTaskId: 1, assigneeUserId: 2 }),
    { seriesTaskId: 1, assigneeUserId: 2, date: null });
  assert.deepEqual(validateLogopediaCompletionConfig({ seriesTaskId: 1, assigneeUserId: 2, date: TODAY }),
    { seriesTaskId: 1, assigneeUserId: 2, date: TODAY });
});

test('Konfiguration: nur der serverseitige Schluessel zaehlt', () => {
  db.prepare("INSERT OR REPLACE INTO sync_config (key, value) VALUES ('logopedia_completion', ?)")
    .run(JSON.stringify({ seriesTaskId: 5, assigneeUserId: kid }));
  assert.deepEqual(readLogopediaCompletionConfig(db), { seriesTaskId: 5, assigneeUserId: kid, date: null });
  db.prepare("UPDATE sync_config SET value = 'kein json' WHERE key = 'logopedia_completion'").run();
  assert.equal(readLogopediaCompletionConfig(db), null);
  db.prepare("DELETE FROM sync_config WHERE key = 'logopedia_completion'").run();
  assert.equal(readLogopediaCompletionConfig(db), null);
});

test('Ereignis: ohne Abschluss, ohne Tag, mit falschem Tag oder kaputter ID kein Effekt', () => {
  const { root, todayTask } = series();
  const config = configFor(root);
  const noEffect = (ev) => {
    const before = taskOf(todayTask);
    const out = applyLogopediaSystemCompletion({ database: db, config, event: ev, now: NOW });
    assert.equal(out.ok, false, JSON.stringify(ev));
    assert.equal(taskOf(todayTask).status, before.status);
    assert.equal(completionOf(todayTask), undefined);
    assert.equal(earnsOf(todayTask).length, 0);
  };
  noEffect(event({ completed: false }));
  noEffect(event({ completed: 'true' }));
  noEffect(event({ occurredOn: YESTERDAY }));
  noEffect(event({ occurredOn: TOMORROW }));
  noEffect(event({ occurredOn: '' }));
  noEffect(event({ sessionId: 'x' }));
  noEffect(event({ sessionId: 'has spaces' }));
  noEffect(event({ sessionId: null }));
});

test('Konfiguration: ein fester Tag, der nicht heute ist, schaltet die Transition ab', () => {
  const { root, todayTask } = series();
  const out = applyLogopediaSystemCompletion({
    database: db,
    config: { ...configFor(root), date: YESTERDAY },
    event: event(),
    now: NOW,
  });
  assert.equal(out.reason, 'date_mismatch');
  assert.equal(taskOf(todayTask).status, 'open');
});

// --------------------------------------------------------
// Finden der Occurrence
// --------------------------------------------------------
test('Occurrence: keine heutige Zeile -> kein Effekt, auch nicht auf gestern/morgen', () => {
  const { root, todayTask, tomorrowTask } = series();
  db.prepare('UPDATE tasks SET due_date = ? WHERE id = ?').run(YESTERDAY, todayTask);
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.reason, 'no_occurrence');
  assert.equal(taskOf(todayTask).status, 'open');
  assert.equal(taskOf(tomorrowTask).status, 'open');
  assert.equal(completionOf(todayTask), undefined);
});

test('Occurrence: zwei Kandidaten am selben Tag -> Ambiguitaet, kein Effekt', () => {
  const { root, todayTask } = series();
  const twin = insertTask({ title: 'Zwilling', due: TODAY, origin: root, series: root });
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.reason, 'ambiguous_occurrence');
  assert.equal(taskOf(todayTask).status, 'open');
  assert.equal(taskOf(twin).status, 'open');
  assert.equal(completionOf(todayTask), undefined);
  assert.equal(completionOf(twin), undefined);
});

test('Occurrence: ein anderer Assignee als der konfigurierte -> kein Effekt', () => {
  const { root, todayTask } = series({ assignees: [other] });
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root, kid), event: event(), now: NOW,
  });
  assert.equal(out.reason, 'wrong_assignee');
  assert.equal(taskOf(todayTask).status, 'open');
  assert.equal(earnsOf(todayTask).length, 0);
});

test('Occurrence: eine Serie, deren Regel eine andere App fuehrt, wird nicht angefasst', () => {
  const root = insertTask({ title: 'Fremd', due: YESTERDAY, status: 'done', externalRule: 'FREQ=DAILY' });
  const todayTask = insertTask({ title: 'Fremd', due: TODAY, origin: root, series: root });
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.reason, 'foreign_series');
  assert.equal(taskOf(todayTask).status, 'open');
});

// --------------------------------------------------------
// Die Transition selbst
// --------------------------------------------------------
test('Erfolg: heute wird erledigt, der Verlauf nennt system und den Assignee, die Serie laeuft weiter', () => {
  const { root, todayTask } = series({ withTomorrow: false });
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.reason, 'completed');
  assert.equal(out.taskId, todayTask);
  assert.equal(out.beneficiaryUserId, kid);
  assert.equal(out.sessionId, 'logopedia-session-abc');
  assert.equal(out.reference, 'logopedia:logopedia-session-abc');

  const done = taskOf(todayTask);
  assert.equal(done.status, 'done');
  assert.equal(done.archived_at, null);

  const entry = completionOf(todayTask);
  assert.ok(entry, 'der Verlaufseintrag entsteht');
  assert.equal(entry.source, SYSTEM_COMPLETION_SOURCE);
  assert.equal(entry.user_id, kid, 'user_id ist der Beguenstigte (Gutschrift/Serie)');
  assert.equal(entry.done_by_user_id, null, 'kein Mensch hat gehandelt');
  assert.equal(entry.reference, 'logopedia:logopedia-session-abc');
  assert.equal(entry.series_id, root);

  const earns = earnsOf(todayTask);
  assert.equal(earns.length, 1, 'genau eine Gutschrift');
  assert.equal(earns[0].user_id, kid);
  assert.equal(earns[0].delta, 10);

  // Die Folgeoccurrence entsteht ueber den nativen Writer - morgen, offen, mit
  // derselben Zuweisung. Die vorab angelegte Zeile fuer morgen existiert in
  // diesem Fall nicht, also legt der Writer sie an.
  const followup = db.prepare(
    'SELECT * FROM tasks WHERE recurrence_origin_id = ? AND parent_task_id IS NULL',
  ).all(todayTask);
  assert.equal(followup.length, 1);
  assert.equal(followup[0].due_date, TOMORROW);
  assert.equal(followup[0].status, 'open');
  assert.deepEqual(
    db.prepare('SELECT user_id FROM task_assignments WHERE task_id = ?').all(followup[0].id).map((r) => r.user_id),
    [kid],
  );
});

test('Erfolg: eine bereits vorhandene Folgeoccurrence wird nicht verdoppelt', () => {
  const { root, todayTask, tomorrowTask } = series({ withTomorrow: true });
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.ok, true);
  const followups = db.prepare(
    'SELECT * FROM tasks WHERE recurrence_origin_id = ? AND parent_task_id IS NULL',
  ).all(todayTask);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].id, tomorrowTask);
  assert.equal(taskOf(tomorrowTask).status, 'open', 'die naechste Occurrence bleibt unberuehrt');
});

test('Replay: derselbe Event zweimal -> eine Gutschrift, ein Eintrag, keine zweite Folgeoccurrence', () => {
  const { root, todayTask } = series({ withTomorrow: false });
  const first = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(first.ok, true);
  const second = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already_done');
  assert.equal(earnsOf(todayTask).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(todayTask).n, 1);
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM tasks WHERE recurrence_origin_id = ? AND parent_task_id IS NULL',
  ).get(todayTask).n, 1);
});

test('Replay mit anderer Sitzungs-ID am selben Tag: kein zweiter Effekt', () => {
  const { root, todayTask } = series();
  assert.equal(applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  }).ok, true);
  const again = applyLogopediaSystemCompletion({
    database: db,
    config: configFor(root),
    event: event({ sessionId: 'logopedia-session-other' }),
    now: NOW,
  });
  assert.equal(again.reason, 'already_done');
  assert.equal(earnsOf(todayTask).length, 1);
});

test('manuell zuerst: der automatische Aufruf bucht nichts nach', () => {
  const { root, todayTask } = series();
  // Der menschliche Weg: Statuswechsel + Punkte + Verlauf, wie PATCH /:id/status.
  db.transaction(() => {
    db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(todayTask);
    syncTaskRewards(db, todayTask, 'open', 'done', kid, null);
    syncTaskCompletion(db, todayTask, 'open', 'done', kid, null);
  })();
  assert.equal(earnsOf(todayTask).length, 1);
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.reason, 'already_done');
  assert.equal(earnsOf(todayTask).length, 1);
  const entry = completionOf(todayTask);
  assert.equal(entry.user_id, kid, 'der menschliche Eintrag bleibt der menschliche');
  assert.equal(entry.source, null);
});

// --------------------------------------------------------
// Zwei Verbindungen auf derselben Datei: die Idempotenz steht in der DB
// --------------------------------------------------------
// Zwei VERBINDUNGEN auf derselben Datei: die Idempotenz haengt nicht an einer
// JS-Variablen, sondern an der Transaktion und dem bedingten UPDATE. Der
// Treiber ist synchron; echte Parallelitaet im selben Prozess gibt es nicht,
// und ein zweiter Prozess saehe dieselbe Zeile.
test('zwei Verbindungen: der zweite Schreiber sieht done und bucht nicht nach', () => {
  const dir = tempDir('yuvomi-logopedia-system-');
  const file = `${dir}/db.sqlite`;
  const a = new Database(file);
  a.pragma('foreign_keys = ON');
  migrate(a);
  const b = new Database(file);
  b.pragma('foreign_keys = ON');
  try {
    const parent2 = Number(a.prepare(
      "INSERT INTO users (username, display_name, password_hash, role) VALUES ('p2','P2','x','admin')",
    ).run().lastInsertRowid);
    const kid2 = Number(a.prepare(
      "INSERT INTO users (username, display_name, password_hash, role) VALUES ('k2','K2','x','member')",
    ).run().lastInsertRowid);
    a.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(kid2);
    const root = Number(a.prepare(`
      INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility)
      VALUES ('S', 'done', ?, ?, 1, 'FREQ=DAILY', 10, 'all')
    `).run(YESTERDAY, parent2).lastInsertRowid);
    a.prepare('UPDATE tasks SET recurrence_series_id = ? WHERE id = ?').run(root, root);
    const todayTask = Number(a.prepare(`
      INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility, recurrence_origin_id, recurrence_series_id)
      VALUES ('S', 'open', ?, ?, 1, 'FREQ=DAILY', 10, 'all', ?, ?)
    `).run(TODAY, parent2, root, root).lastInsertRowid);
    a.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(todayTask, kid2);

    const first = applyLogopediaSystemCompletion({
      database: a, config: { seriesTaskId: root, assigneeUserId: kid2 }, event: event(), now: NOW,
    });
    assert.equal(first.ok, true);
    const second = applyLogopediaSystemCompletion({
      database: b, config: { seriesTaskId: root, assigneeUserId: kid2 }, event: event(), now: NOW,
    });
    assert.equal(second.reason, 'already_done');
    assert.equal(b.prepare("SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?").get(todayTask).n, 1);
    assert.equal(b.prepare("SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ? AND type = 'earn'").get(todayTask).n, 1);
  } finally {
    a.close();
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------------
// Lieferausfall und Wiederaufnahme
// --------------------------------------------------------
test('Familie kurz nicht da: der erste (unvollstaendige) Zustellversuch laesst nichts zurueck, der zweite schliesst', () => {
  const { root, todayTask } = series();
  const incomplete = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event({ completed: false }), now: NOW,
  });
  assert.equal(incomplete.reason, 'not_completed');
  assert.equal(taskOf(todayTask).status, 'open');
  assert.equal(completionOf(todayTask), undefined);
  assert.equal(earnsOf(todayTask).length, 0);

  const recovered = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(recovered.ok, true);
  assert.equal(taskOf(todayTask).status, 'done');
  assert.equal(earnsOf(todayTask).length, 1);
});

// --------------------------------------------------------
// Der Verlauf, wie ihn das Control Center liest
// --------------------------------------------------------
test('Verlauf: Akteur ist system, Beneficiaer ist der Assignee, die Sitzung bleibt opak', () => {
  const { root, todayTask } = series();
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(root), event: event(), now: NOW,
  });
  assert.equal(out.ok, true);
  const { entries } = completionFeed(db, { me: kid, limit: 200 });
  const entry = entries.find((e) => e.task_id === todayTask);
  assert.ok(entry);
  assert.equal(entry.source, 'system');
  assert.equal(entry.actor_kind, 'system');
  assert.equal(entry.person_user_id, null, 'der Assignee ist nicht der Akteur');
  assert.equal(entry.person_name, null);
  assert.equal(entry.beneficiary_user_id, kid);
  assert.equal(entry.beneficiary_name, 'Kid');
  assert.equal(entry.user_id, kid);
  assert.equal(entry.done_by_user_id, null);
  assert.equal(entry.reference, 'logopedia:logopedia-session-abc');
  // Kein Sitzungsdatum, kein Sitzungsinhalt: der Verlauf kennt nur die Aufgabe
  // und eine opake Referenz.
  assert.deepEqual(Object.keys(entry).filter((k) => /session|clinical|word|stage/i.test(k)), []);
  assert.equal(out.sessionId.startsWith('logopedia-session'), true, 'die Sitzungs-ID bleibt opak');
  const seriesRows = seriesHistory(db, { me: kid, taskId: todayTask, limit: 20 });
  assert.equal(seriesRows.find((e) => e.task_id === todayTask)?.reference, 'logopedia:logopedia-session-abc');
});

test('menschlich und CalDAV: die neue Projektion laesst ihre Bedeutung unveraendert', () => {
  const human = insertTask({ title: 'Human', due: TODAY, assignees: [kid] });
  recordCompletion(db, human, other, null);
  const caldav = insertTask({ title: 'CalDAV', due: TODAY, assignees: [kid] });
  syncTaskCompletion(db, caldav, 'open', 'done', null, null, { source: 'caldav' });

  const { entries } = completionFeed(db, { me: parent, limit: 200 });
  const h = entries.find((e) => e.task_id === human);
  assert.equal(h.actor_kind, 'human');
  assert.equal(h.person_user_id, other);
  assert.equal(h.person_name, 'Other');
  assert.equal(h.beneficiary_user_id, null);
  assert.equal(h.reference, null);

  const c = entries.find((e) => e.task_id === caldav);
  assert.equal(c.actor_kind, 'sync');
  assert.equal(c.person_user_id, null);
  assert.equal(c.person_name, null);
  assert.equal(c.beneficiary_user_id, null);
  assert.equal(c.reference, null);
});

// --------------------------------------------------------
// Keine Nebenwirkungen an anderer Stelle
// --------------------------------------------------------
test('andere Occurrence: eine zweite Serie am selben Tag bleibt unberuehrt', () => {
  const a = series();
  const b = series();
  const out = applyLogopediaSystemCompletion({
    database: db, config: configFor(a.root), event: event(), now: NOW,
  });
  assert.equal(out.ok, true);
  assert.equal(taskOf(a.todayTask).status, 'done');
  assert.equal(taskOf(b.todayTask).status, 'open');
  assert.equal(completionOf(b.todayTask), undefined);
  assert.equal(earnsOf(b.todayTask).length, 0);
});

