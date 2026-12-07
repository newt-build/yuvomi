/**
 * Test: Der Empfang des autoritativen Abschlusses - Stub-Emitter, keine Route
 *       (AG-52, item 42)
 *
 * Zweck: Qualifizieren, was die Yuvomi-Seite OHNE den echten AgentOS-Emitter
 *        beweisen kann. Ein erklaerter Stub spielt den dienstlichen Emitter
 *        (eigene Identitaet, eigene Credential); der Browser kommt nicht vor.
 *
 *        Geprueft wird:
 *          - standardmaessig AUS: jede Anfrage 503, kein Schreibzugriff;
 *          - falscher Emitter / falsche Credential: 401, kein Effekt;
 *          - Nutzlast: NUR opake Referenz, kanonischer Tag, `completed: true`.
 *            Assignee/Task/Titel/Punkte/Progress/unknown fields -> 400,
 *            `completed: false` -> 422, jeweils ohne Effekt;
 *          - bestaetigter Abschluss (CC zu, kein Browser): genau EINE
 *            Occurrence, eine Gutschrift, ein Verlaufseintrag mit
 *            `source=system`/`actor_kind=system`, Beneficiaer getrennt,
 *            `reference` gespeichert, genau ein Nachfolger;
 *          - falscher Tag (auch Mitternacht/DST), falscher Assignee, falsche
 *            Serie, mehrdeutig, nicht abgeschlossen: 422 ohne Effekt - und ein
 *            Retry nach dem Tageswechsel schliesst NICHT den naechsten Tag
 *            (kein Backfill);
 *          - Replay/doppelte Zustellung: 200 `already_done`, kein zweiter
 *            Effekt; manueller Haken zuerst gewinnt; ungewisser Ausgang (502)
 *            laesst keinen Halbzustand und der Retry schliesst genau einmal;
 *          - statischer Waechter: keine Route importiert die Aufnahme, und
 *            `server/index.js` mountet sie nicht.
 *
 * WAS HIER NICHT BEWIESEN WIRD: dass AgentOS den Abschluss tatsaechlich
 * persistiert und den Event schickt. Das ist der fehlende End-to-End-Teil; die
 * Fixture ersetzt ihn durch einen Stub und sagt das.
 *
 * Ausfuehren: npm run test:logopedia-completion-intake
 */
// @ts-nocheck - synthetische Fixture-Suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3-multiple-ciphers';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIGRATIONS } from '../server/db.js';
import { todayKey } from '../server/utils/timezone.js';
import { completionFeed } from '../server/services/task-completions.js';
import { syncTaskRewards } from '../server/services/rewards.js';
import { syncTaskCompletion } from '../server/services/task-completions.js';
import {
  createLogopediaCompletionIntake, validateCompletionEvent,
} from '../server/services/logopedia-completion-intake.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ZONE = 'Europe/Rome';
const EMITTER = 'agentos.logopedia';
const SECRET = 'fixture-service-credential';

function buildDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, description TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`);
  for (const m of MIGRATIONS) {
    if (typeof m.up === 'function') m.up(db); else db.exec(m.up);
    if (typeof m.afterUp === 'function') m.afterUp(db);
  }
  db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', ?)").run(ZONE);
  return db;
}

const db = buildDb();
const zoneDb = { prepare: () => ({ get: () => ({ value: ZONE }) }) };
// 2026-03-28 23:30 UTC ist in Rom schon der 29. Maerz (Sommerzeit beginnt 01:00 UTC).
const NOW = new Date('2026-03-28T23:30:00Z');
const TODAY = todayKey(zoneDb, NOW);
assert.equal(TODAY, '2026-03-29');
const YESTERDAY = '2026-03-28';
const TOMORROW = '2026-03-30';

const parent = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('parent','Parent','x','admin')",
).run().lastInsertRowid);
const kid = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('kid','Kid','x','member')",
).run().lastInsertRowid);
const other = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('other','Other','x','member')",
).run().lastInsertRowid);
// Ein Agente-Profil (main 296) ist ausdruecklich KEIN Akteur: es darf nie als
// Erlediger auftauchen, auch nicht als Beneficiaer.
const yoshi = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('yoshi','Yoshi','x','member','agent')",
).run().lastInsertRowid);
for (const id of [parent, kid, other, yoshi]) {
  db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(id);
}
db.prepare("INSERT OR REPLACE INTO sync_config (key, value) VALUES ('logopedia_completion', ?)")
  .run(JSON.stringify({ seriesTaskId: 1, assigneeUserId: kid }));

let counter = 0;
function series({ assignees = [kid], due = TODAY, withTomorrow = false } = {}) {
  counter += 1;
  const root = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility)
    VALUES (?, 'done', ?, ?, 1, 'FREQ=DAILY', 10, 'all')
  `).run(`Logopedia ${counter}`, YESTERDAY, parent).lastInsertRowid);
  db.prepare('UPDATE tasks SET recurrence_series_id = ? WHERE id = ?').run(root, root);
  const occurrence = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility,
      recurrence_origin_id, recurrence_series_id)
    VALUES (?, 'open', ?, ?, 1, 'FREQ=DAILY', 10, 'all', ?, ?)
  `).run(`Logopedia ${counter}`, due, parent, root, root).lastInsertRowid);
  for (const uid of assignees) {
    db.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(occurrence, uid);
  }
  const tomorrow = withTomorrow
    ? Number(db.prepare(`
      INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility,
        recurrence_origin_id, recurrence_series_id)
      VALUES (?, 'open', ?, ?, 1, 'FREQ=DAILY', 10, 'all', ?, ?)
    `).run(`Logopedia ${counter}`, TOMORROW, parent, occurrence, root).lastInsertRowid)
    : null;
  db.prepare("UPDATE sync_config SET value = ? WHERE key = 'logopedia_completion'")
    .run(JSON.stringify({ seriesTaskId: root, assigneeUserId: kid }));
  return { root, occurrence, tomorrow };
}

const intake = createLogopediaCompletionIntake({
  database: db,
  enabled: true,
  emitter: EMITTER,
  verifyCredential: (credential) => credential === SECRET,
  now: () => NOW,
});
const call = (event, overrides = {}) => intake.receive({
  emitter: EMITTER, credential: SECRET, event, ...overrides,
});

const event = (overrides = {}) => ({
  schemaVersion: 'logopedia.completion.v1',
  reference: 'sess-intake-1',
  occurredOn: TODAY,
  completed: true,
  ...overrides,
});

const taskOf = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const completionOf = (id) => db.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(id);
const earnsOf = (id) => db.prepare(
  "SELECT * FROM reward_ledger WHERE task_id = ? AND type = 'earn' AND unit = 'points'",
).all(id);
const followupsOf = (id) => db.prepare(
  'SELECT * FROM tasks WHERE recurrence_origin_id = ? AND parent_task_id IS NULL',
).all(id);

// --------------------------------------------------------
// Standard: aus
// --------------------------------------------------------
test('standardmaessig AUS: 503 und kein Schreibzugriff, auch mit gueltigem Ereignis', () => {
  const { occurrence } = series();
  const disabled = createLogopediaCompletionIntake({ database: db, now: () => NOW });
  const result = disabled.receive({ emitter: EMITTER, credential: SECRET, event: event() });
  assert.equal(result.status, 503);
  assert.equal(result.body.reason, 'intake_disabled');
  assert.equal(taskOf(occurrence).status, 'open');
  assert.equal(completionOf(occurrence), undefined);
  assert.equal(earnsOf(occurrence).length, 0);

  // Auch ein aktiviertes Objekt ohne Emitter/Credential bleibt zu.
  const noEmitter = createLogopediaCompletionIntake({ database: db, enabled: true, now: () => NOW });
  assert.equal(noEmitter.receive({ emitter: EMITTER, credential: SECRET, event: event() }).status, 401);
});

test('falscher Emitter oder falsche Credential: 401, kein Effekt', () => {
  const { occurrence } = series();
  assert.equal(call(event(), { emitter: 'kiosk.browser' }).status, 401);
  assert.equal(call(event(), { credential: 'wrong' }).status, 401);
  assert.equal(call(event(), { credential: undefined }).status, 401);
  assert.equal(taskOf(occurrence).status, 'open');
  assert.equal(completionOf(occurrence), undefined);
});

// --------------------------------------------------------
// Die Nutzlast
// --------------------------------------------------------
test('Nutzlast: nur Referenz, Tag und completed - alles andere ist 400/422 ohne Effekt', () => {
  const { occurrence } = series();
  for (const forbidden of ['assigneeUserId', 'seriesTaskId', 'taskId', 'title', 'points', 'progress', 'parent', 'story']) {
    const result = call(event({ [forbidden]: forbidden === 'parent' ? 'mamma' : 1 }));
    assert.equal(result.status, 400, forbidden);
    assert.equal(result.body.reason, 'forbidden_field', forbidden);
  }
  assert.equal(call(event({ unknownField: 1 })).status, 400);
  assert.equal(call(event({ reference: 'x' })).status, 400, 'zu kurze Referenz');
  assert.equal(call(event({ reference: 'has spaces' })).status, 400);
  assert.equal(call(event({ occurredOn: '29.03.2026' })).status, 400);
  assert.equal(call(event({ occurredOn: '2026-02-30' })).status, 400);

  const notCompleted = call(event({ completed: false }));
  assert.equal(notCompleted.status, 422);
  assert.equal(notCompleted.body.reason, 'not_completed');

  assert.equal(taskOf(occurrence).status, 'open', 'kein Effekt aus einer ungueltigen Nutzlast');
  assert.equal(completionOf(occurrence), undefined);
  assert.equal(earnsOf(occurrence).length, 0);
});

test('validateCompletionEvent nimmt nur die drei Felder und completed === true', () => {
  assert.equal(validateCompletionEvent(event()).ok, true);
  assert.equal(validateCompletionEvent({ reference: 'sess-1', occurredOn: TODAY, completed: true }).ok, true);
  assert.equal(validateCompletionEvent({ reference: 'sess-1', occurredOn: TODAY, completed: 'true' }).ok, false);
  assert.equal(validateCompletionEvent(null).ok, false);
});

// --------------------------------------------------------
// Der bestaetigte Abschluss
// --------------------------------------------------------
test('bestaetigter Abschluss ohne Browser: genau eine Occurrence, Kredit, Verlauf, Nachfolger', () => {
  const { root, occurrence } = series();
  const result = call(event({ reference: 'sess-intake-ok' }));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, 'completed');
  assert.equal(result.body.reference, 'logopedia:sess-intake-ok');
  assert.equal(result.body.beneficiaryUserId, kid);

  assert.equal(taskOf(occurrence).status, 'done');
  assert.equal(taskOf(occurrence).archived_at, null);

  const entry = completionOf(occurrence);
  assert.equal(entry.source, 'system');
  assert.equal(entry.user_id, kid, 'Beguenstigter bekommt die Gutschrift');
  assert.equal(entry.done_by_user_id, null, 'kein Mensch, erst recht kein Agente, ist der Akteur');
  assert.equal(entry.reference, 'logopedia:sess-intake-ok');
  assert.equal(entry.series_id, root);

  const earns = earnsOf(occurrence);
  assert.equal(earns.length, 1);
  assert.equal(earns[0].user_id, kid);
  assert.equal(earns[0].delta, 10);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reward_ledger WHERE user_id = ?").get(yoshi).n, 0, 'ein Agente-Profil ist nie Empfaenger');

  const followups = followupsOf(occurrence);
  assert.equal(followups.length, 1, 'genau ein Nachfolger');
  assert.equal(followups[0].due_date, TOMORROW);
  assert.equal(followups[0].status, 'open');

  // Der Verlauf zeigt Kausalitaet und Beneficiaer, nicht den Akteur.
  const { entries } = completionFeed(db, { me: parent, limit: 200 });
  const feedEntry = entries.find((row) => row.task_id === occurrence);
  assert.equal(feedEntry.actor_kind, 'system');
  assert.equal(feedEntry.person_user_id, null);
  assert.equal(feedEntry.beneficiary_user_id, kid);
  assert.equal(feedEntry.beneficiary_name, 'Kid');
  assert.equal(feedEntry.reference, 'logopedia:sess-intake-ok');
});

// --------------------------------------------------------
// Ohne Wirkung: Tag, Assignee, Serie, Mehrdeutigkeit
// --------------------------------------------------------
test('falscher Tag: 422 date_mismatch, kein Effekt - auch an Mitternacht/DST', () => {
  const { occurrence } = series();
  for (const day of [YESTERDAY, TOMORROW]) {
    const result = call(event({ occurredOn: day }));
    assert.equal(result.status, 422, day);
    assert.equal(result.body.reason, 'date_mismatch', day);
  }
  assert.equal(taskOf(occurrence).status, 'open');

  // DER RETRY NACH DEM TAGESWECHSEL. Die gestrige Occurrence blieb offen, die
  // heutige steht bereit; der Event nennt den gestrigen Tag. Er darf WEDER die
  // gestrige (Backfill) NOCH die heutige (falscher Tag) schliessen. Der Grund
  // geht als 422 zurueck und muss vom Emitter gemeldet werden - Yuvomi
  // schreibt nichts, es gibt keinen Nachtrag.
  const { root: lateRoot, occurrence: yesterdayOccurrence, tomorrow: todayOccurrence } = series({ due: YESTERDAY, withTomorrow: true });
  db.prepare("UPDATE sync_config SET value = ? WHERE key = 'logopedia_completion'")
    .run(JSON.stringify({ seriesTaskId: lateRoot, assigneeUserId: kid }));
  const late = call(event({ occurredOn: YESTERDAY, reference: 'sess-intake-late' }));
  assert.equal(late.status, 422);
  assert.equal(late.body.reason, 'date_mismatch', 'der Event von gestern trifft den heutigen Tag nicht');
  assert.equal(taskOf(yesterdayOccurrence).status, 'open', 'kein Backfill der gestrigen Occurrence');
  assert.equal(taskOf(todayOccurrence).status, 'open', 'keine fremde Occurrence geschlossen');
  assert.equal(completionOf(yesterdayOccurrence), undefined);
  assert.equal(completionOf(todayOccurrence), undefined);
});

test('Mitterternacht/DST: 22:30 UTC im Oktober ist der naechste Tag in Rom', () => {
  const octoberNow = new Date('2026-10-24T22:30:00Z');
  const octoberToday = todayKey(zoneDb, octoberNow);
  assert.equal(octoberToday, '2026-10-25');
  const { occurrence } = series({ due: octoberToday });
  const octoberIntake = createLogopediaCompletionIntake({
    database: db, enabled: true, emitter: EMITTER,
    verifyCredential: (credential) => credential === SECRET,
    now: () => octoberNow,
  });
  assert.equal(octoberIntake.receive({
    emitter: EMITTER, credential: SECRET,
    event: { reference: 'sess-dst-1', occurredOn: '2026-10-24', completed: true },
  }).body.reason, 'date_mismatch');
  assert.equal(taskOf(occurrence).status, 'open');
  assert.equal(octoberIntake.receive({
    emitter: EMITTER, credential: SECRET,
    event: { reference: 'sess-dst-1', occurredOn: octoberToday, completed: true },
  }).status, 200);
  assert.equal(taskOf(occurrence).status, 'done');
});

test('falscher Assignee, unbekannte Serie, mehrdeutige Occurrence: 422 ohne Effekt', () => {
  const wrongAssignee = series({ assignees: [other] });
  const assigned = call(event({ reference: 'sess-wrong-assignee' }));
  assert.equal(assigned.status, 422);
  assert.equal(assigned.body.reason, 'wrong_assignee');
  assert.equal(taskOf(wrongAssignee.occurrence).status, 'open');

  const unknown = series();
  db.prepare("UPDATE sync_config SET value = ? WHERE key = 'logopedia_completion'")
    .run(JSON.stringify({ seriesTaskId: 999999, assigneeUserId: kid }));
  const noSeries = call(event({ reference: 'sess-no-series' }));
  assert.equal(noSeries.status, 422);
  assert.equal(noSeries.body.reason, 'no_series');
  assert.equal(taskOf(unknown.occurrence).status, 'open');

  const ambiguous = series();
  db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility,
      recurrence_origin_id, recurrence_series_id)
    VALUES ('Zwilling', 'open', ?, ?, 1, 'FREQ=DAILY', 10, 'all', ?, ?)
  `).run(TODAY, parent, ambiguous.root, ambiguous.root);
  const twin = call(event({ reference: 'sess-ambiguous' }));
  assert.equal(twin.status, 422);
  assert.equal(twin.body.reason, 'ambiguous_occurrence');
  assert.equal(taskOf(ambiguous.occurrence).status, 'open');
});

// --------------------------------------------------------
// Replay, Race, ungewisser Ausgang
// --------------------------------------------------------
test('Replay: zweite Zustellung 200 already_done - eine Gutschrift, ein Eintrag, ein Nachfolger', () => {
  const { occurrence } = series();
  const first = call(event({ reference: 'sess-replay' }));
  assert.equal(first.status, 200);
  const second = call(event({ reference: 'sess-replay' }));
  assert.equal(second.status, 200);
  assert.equal(second.body.status, 'already_done');
  const third = call(event({ reference: 'sess-replay-other' }));
  assert.equal(third.body.status, 'already_done', 'eine andere Referenz am selben Tag bucht nicht nach');

  assert.equal(earnsOf(occurrence).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(occurrence).n, 1);
  assert.equal(followupsOf(occurrence).length, 1);
});

test('manueller Haken zuerst: die Systemzustellung bucht nichts nach', () => {
  const { occurrence } = series();
  db.transaction(() => {
    db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(occurrence);
    syncTaskRewards(db, occurrence, 'open', 'done', kid, null);
    syncTaskCompletion(db, occurrence, 'open', 'done', kid, null);
  })();
  const result = call(event({ reference: 'sess-manual-first' }));
  assert.equal(result.status, 200);
  assert.equal(result.body.status, 'already_done');
  assert.equal(earnsOf(occurrence).length, 1);
  const entry = completionOf(occurrence);
  assert.equal(entry.source, null, 'der menschliche Eintrag bleibt der menschliche');
  assert.equal(entry.reference, null);
});

test('ungewisser Ausgang: 502 ohne Halbzustand, der Retry schliesst genau einmal', () => {
  const { occurrence } = series();
  let failed = false;
  const flaky = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql) => {
          if (!failed && sql.includes('UPDATE tasks') && sql.includes("status = 'done'")) {
            failed = true;
            throw new Error('synthetic write failure');
          }
          return target.prepare(sql);
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const flakyIntake = createLogopediaCompletionIntake({
    database: flaky, enabled: true, emitter: EMITTER,
    verifyCredential: (credential) => credential === SECRET,
    now: () => NOW,
  });
  const failedAttempt = flakyIntake.receive({
    emitter: EMITTER, credential: SECRET, event: event({ reference: 'sess-uncertain' }),
  });
  assert.equal(failedAttempt.status, 502);
  assert.equal(failedAttempt.body.status, 'retry');
  assert.equal(taskOf(occurrence).status, 'open', 'die Transaktion ist zurueckgerollt');
  assert.equal(completionOf(occurrence), undefined);
  assert.equal(earnsOf(occurrence).length, 0);

  const retry = call(event({ reference: 'sess-uncertain' }));
  assert.equal(retry.status, 200);
  assert.equal(retry.body.status, 'completed');
  assert.equal(earnsOf(occurrence).length, 1);
  assert.equal(followupsOf(occurrence).length, 1);
});

// --------------------------------------------------------
// Waerter: keine Route, kein Mount
// --------------------------------------------------------
const serverFiles = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return serverFiles(path);
  return name.endsWith('.js') ? [path] : [];
});

test('Waechter: keine Route importiert die Aufnahme, server/index.js mountet sie nicht', () => {
  const importers = serverFiles(join(ROOT, 'server'))
    .filter((file) => !/logopedia-completion-intake\.js$/.test(file))
    .filter((file) => readFileSync(file, 'utf8').includes('logopedia-completion-intake'))
    .map((file) => relative(ROOT, file));
  assert.deepEqual(importers, [], 'die Aufnahme ist in keinem Serverpfad verdrahtet');
});
