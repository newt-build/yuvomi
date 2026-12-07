/**
 * Test: Der private Transport zum Logopedia-Empfang - nur Fixture, nie montiert
 *       (AG-52, item 42)
 *
 * Zweck: Qualifizieren des EINEN Wegs zwischen der privaten Boundary und dem
 *        Empfang (`logopedia-completion-intake.js`): ein Unix-Socket, genau
 *        eine Methode und ein Pfad, Bearer-Credential VOR dem Body, Groessen-
 *        grenze, redigierte Quittung. Kein TCP, kein Browser, keine Route im
 *        Server.
 *
 *        Geprueft wird:
 *          - Isolation: nur eine Socket-Datei (Modus 0660) in einem temporaeren
 *            Verzeichnis, kein TCP-Port, genau ein Pfad, nur POST;
 *          - Identitaet: fehlende/falsche Credential (auch Query/Cookie) -> 401,
 *            und zwar VOR dem Body (ungueltiges JSON und Riesen-Content-Length
 *            aendern daran nichts);
 *          - aus: ohne `enabled` wirft `start()`, und ein ausgeschalteter
 *            Empfang antwortet 503 ohne Wirkung;
 *          - 200 completed/Replay: genau ein Kredit, ein Verlaufseintrag mit
 *            `source=system` und opaker Referenz, genau ein Nachfolger; die
 *            Quittung traegt NUR status/reference;
 *          - manuell zuerst: 200 already_done, KEINE erfundene Referenz, der
 *            menschliche Eintrag bleibt unveraendert;
 *          - definitive Fehler: falscher Tag (422, nie 2xx), falscher Assignee,
 *            Mehrdeutigkeit, nicht abgeschlossen, fehlende Bindung (409),
 *            verbotene Felder (400) - jeweils ohne Wirkung;
 *          - Transportfehler: 415 Content-Type, 413 zu gross, 400 kein JSON;
 *          - voruebergehend/unbekannt: 502 ohne Halbzustand und Retry genau
 *            einmal; Verbindungsabbruch nach dem Senden und Body-Timeout ohne
 *            doppelten Kredit;
 *          - kein Browser: Cookie ohne Bearer ist 401, keine CORS-Kopfzeilen.
 *
 *        Nicht bewiesen: ein echter Cross-Container-Pfad, SELinux, eine echte
 *        Credential oder ein AgentOS-Sender. Der Socket liegt in der Fixture,
 *        die Datei verschwindet mit ihr; das Design steht in
 *        docs/family/logopedia-completion-transport.md.
 *
 * Ausfuehren: npm run test:logopedia-completion-transport
 */
// @ts-nocheck - Fixture-Suite.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { statSync, existsSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS } from '../server/db.js';
import { tempDir } from './tmp-dir.js';
import { todayKey } from '../server/utils/timezone.js';
import { completionFeed } from '../server/services/task-completions.js';
import { syncTaskRewards } from '../server/services/rewards.js';
import { syncTaskCompletion } from '../server/services/task-completions.js';
import { createLogopediaCompletionIntake } from '../server/services/logopedia-completion-intake.js';
import { createCompletionTransport } from '../server/services/logopedia-completion-transport.js';

const COMPLETION_PATH = '/v1/logopedia/completion';
const DEFAULT_MAX_BODY_BYTES = 8 * 1024;

const ZONE = 'Europe/Rome';
const NOW = new Date('2026-12-07T10:00:00Z');
const TODAY = todayKey({ prepare: () => ({ get: () => ({ value: ZONE }) }) }, NOW);
const YESTERDAY = '2026-12-06';
const TOMORROW = '2026-12-08';
const TOKEN = 'fixture-service-token-0123456789';
const EMITTER = 'agentos.logopedia';

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY, description TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`);
for (const migration of MIGRATIONS) {
  if (typeof migration.up === 'function') migration.up(db); else db.exec(migration.up);
  if (typeof migration.afterUp === 'function') migration.afterUp(db);
}
db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', ?)").run(ZONE);
const parent = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('p','P','x','admin')",
).run().lastInsertRowid);
const kid = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('k','Kid','x','member')",
).run().lastInsertRowid);
const other = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('o','Other','x','member')",
).run().lastInsertRowid);
for (const id of [parent, kid, other]) {
  db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(id);
}

let counter = 0;
function series({ assignees = [kid], due = TODAY } = {}) {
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
  for (const userId of assignees) {
    db.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(occurrence, userId);
  }
  bind(root, assignees[0] ?? kid);
  return { root, occurrence };
}

function bind(seriesTaskId, assigneeUserId) {
  db.prepare("INSERT OR REPLACE INTO sync_config (key, value) VALUES ('logopedia_completion', ?)")
    .run(JSON.stringify({ seriesTaskId, assigneeUserId }));
}

const intake = createLogopediaCompletionIntake({
  database: db, enabled: true, emitter: EMITTER,
  verifyCredential: (credential) => credential === TOKEN,
  now: () => NOW,
});

const observed = [];
let transport;
let socketPath;
const dir = tempDir('yuvomi-logopedia-transport-');

before(async () => {
  socketPath = path.join(dir, 'completion.sock');
  transport = createCompletionTransport({
    socketPath, intake, token: TOKEN, enabled: true,
    onResult: (result) => observed.push(result),
  });
  await transport.start();
});

after(async () => {
  await transport?.stop();
  db.close();
});

/**
 * Ein Dienst-Aufruf ueber den Unix-Socket. Bewusst node:http - kein Browser,
 * kein Cookie-Jar.
 */
function call({
  body = '', method = 'POST', url = COMPLETION_PATH, token = TOKEN,
  contentType = 'application/json', headers = {}, contentLength = undefined,
  socket = socketPath,
} = {}) {
  return new Promise((resolve, reject) => {
    const sent = typeof body === 'string' ? body : JSON.stringify(body);
    const request = http.request({
      socketPath: socket,
      path: url,
      method,
      agent: false,
      headers: {
        Connection: 'close',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(contentType ? { 'Content-Type': contentType } : {}),
        ...(contentLength != null ? { 'Content-Length': contentLength } : {}),
        ...headers,
      },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* leer/kein JSON */ }
        resolve({ status: response.statusCode, headers: response.headers, body: parsed, text });
      });
    });
    request.on('error', reject);
    request.end(sent);
  });
}

const event = (overrides = {}) => ({
  reference: 'sess-transport-1',
  occurredOn: TODAY,
  completed: true,
  ...overrides,
});

const taskOf = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const completionOf = (id) => db.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(id);
const earnCount = (id) => db.prepare(
  "SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ? AND type = 'earn' AND unit = 'points'",
).get(id).n;
const followups = (id) => db.prepare(
  'SELECT COUNT(*) AS n FROM tasks WHERE recurrence_origin_id = ? AND parent_task_id IS NULL',
).get(id).n;

// --------------------------------------------------------
// Isolation und Form
// --------------------------------------------------------
test('Isolation: eine Socket-Datei (0660) im Temp-Verzeichnis, kein TCP-Port', async () => {
  assert.ok(existsSync(socketPath), 'die Socket-Datei existiert');
  assert.equal(statSync(socketPath).isSocket(), true);
  assert.equal(statSync(socketPath).mode & 0o777, 0o660, 'nur Eigentuemer und Gruppe');
  assert.equal(path.dirname(socketPath), dir, 'kein Pfad ausserhalb des Fixture-Verzeichnisses');
  assert.equal(transport.listening, true);
});

test('Form: genau ein Pfad und nur POST', async () => {
  const wrongPath = await call({ url: '/v1/logopedia/completion/x', body: event() });
  assert.equal(wrongPath.status, 404);
  assert.equal(wrongPath.body.reason, 'unknown_path');

  const get = await call({ method: 'GET', body: '' });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, 'POST');

  const put = await call({ method: 'PUT', body: event() });
  assert.equal(put.status, 405);
});

// --------------------------------------------------------
// Identitaet VOR dem Body
// --------------------------------------------------------
test('Credential: fehlend, falsch, in der Query oder nur als Cookie -> 401 vor dem Body', async () => {
  const noToken = await call({ token: null, body: event() });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.body.reason, 'unauthenticated');

  const wrong = await call({ token: 'fixture-service-token-9999999999' });
  assert.equal(wrong.status, 401);

  const sameLengthWrong = await call({ token: 'X'.repeat(TOKEN.length) });
  assert.equal(sameLengthWrong.status, 401);

  const inQuery = await call({ token: null, url: `${COMPLETION_PATH}?token=${TOKEN}`, body: event() });
  assert.equal(inQuery.status, 404, 'die Query ist kein Pfad und keine Identitaet');

  const cookieOnly = await call({ token: null, headers: { Cookie: 'yuvomi.display=display-token' }, body: event() });
  assert.equal(cookieOnly.status, 401, 'ein Browser-Cookie oeffnet diesen Weg nicht');

  // Die Reihenfolge ist der Punkt: kaputtes JSON und eine Riesen-Ankuendigung
  // aendern nichts, weil der Body nicht gelesen wird.
  const invalidJson = await call({ token: null, body: '{not json' });
  assert.equal(invalidJson.status, 401);
  const huge = await call({ token: null, contentLength: 10_000_000, body: 'x' });
  assert.equal(huge.status, 401, 'auch die Groesse wird erst nach der Identitaet geprueft');
});

test('Aus: ohne enabled wirft start(), ein ausgeschalteter Empfang antwortet 503', async () => {
  const disabledTransport = createCompletionTransport({
    socketPath: path.join(dir, 'disabled.sock'), intake, token: TOKEN,
  });
  await assert.rejects(() => disabledTransport.start(), /disabled/);
  assert.equal(existsSync(path.join(dir, 'disabled.sock')), false);

  const disabledIntake = createLogopediaCompletionIntake({ database: db, now: () => NOW });
  const disabledIntakeTransport = createCompletionTransport({
    socketPath: path.join(dir, 'disabled-intake.sock'), intake: disabledIntake, token: TOKEN, enabled: true,
  });
  const started = await disabledIntakeTransport.start();
  try {
    const result = await call({ socket: started.socketPath, body: event() });
    assert.equal(result.status, 503);
    assert.equal(result.body.status, 'disabled');
    assert.equal(result.body.reason, 'intake_disabled');
  } finally {
    await started.stop();
  }
});

// --------------------------------------------------------
// Der Effekt
// --------------------------------------------------------
test('200 completed: ein Kredit, ein Systemeintrag, ein Nachfolger, redigierte Quittung', async () => {
  const { root, occurrence } = series();
  const result = await call({ body: event({ reference: 'sess-transport-ok' }) });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { status: 'completed', reference: 'logopedia:sess-transport-ok' });
  assert.deepEqual(Object.keys(result.body).sort(), ['reference', 'status'], 'keine taskId, kein Empfaenger im Quittung');

  const entry = completionOf(occurrence);
  assert.equal(entry.source, 'system');
  assert.equal(entry.user_id, kid);
  assert.equal(entry.done_by_user_id, null);
  assert.equal(entry.reference, 'logopedia:sess-transport-ok');
  assert.equal(entry.series_id, root);
  assert.equal(earnCount(occurrence), 1);
  assert.equal(followups(occurrence), 1);

  const feed = completionFeed(db, { me: parent, limit: 200 }).entries.find((row) => row.task_id === occurrence);
  assert.equal(feed.actor_kind, 'system');
  assert.equal(feed.beneficiary_user_id, kid);
  assert.equal(feed.person_user_id, null);
});

test('Replay: 200 already_done, keine zweite Gutschrift, keine erfundene Referenz', async () => {
  const { occurrence } = series();
  const first = await call({ body: event({ reference: 'sess-transport-replay' }) });
  assert.equal(first.status, 200);
  const second = await call({ body: event({ reference: 'sess-transport-replay' }) });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, { status: 'already_done' }, 'kein reference-Feld beim Replay');
  const third = await call({ body: event({ reference: 'sess-transport-other' }) });
  assert.deepEqual(third.body, { status: 'already_done' });

  assert.equal(earnCount(occurrence), 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(occurrence).n, 1);
  assert.equal(followups(occurrence), 1);
});

test('manuell zuerst: 200 already_done ohne Referenz, der menschliche Eintrag bleibt', async () => {
  const { occurrence } = series();
  db.transaction(() => {
    db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(occurrence);
    syncTaskRewards(db, occurrence, 'open', 'done', kid, null);
    syncTaskCompletion(db, occurrence, 'open', 'done', kid, null);
  })();
  const result = await call({ body: event({ reference: 'sess-transport-manual' }) });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { status: 'already_done' }, 'die Ursache wird nicht behauptet');
  const entry = completionOf(occurrence);
  assert.equal(entry.source, null);
  assert.equal(entry.reference, null);
  assert.equal(earnCount(occurrence), 1);
});

// --------------------------------------------------------
// Definitive Absagen: nie 2xx
// --------------------------------------------------------
test('falscher Tag, falscher Assignee, Mehrdeutigkeit, nicht abgeschlossen: 4xx ohne Wirkung', async () => {
  const wrongDay = series();
  for (const day of [YESTERDAY, TOMORROW]) {
    const result = await call({ body: event({ occurredOn: day }) });
    assert.equal(result.status, 422, `Tag ${day}: kein 2xx`);
    assert.equal(result.body.status, 'refused');
    assert.equal(result.body.reason, 'date_mismatch');
  }
  assert.equal(taskOf(wrongDay.occurrence).status, 'open');
  assert.equal(completionOf(wrongDay.occurrence), undefined);

  const wrongAssignee = series({ assignees: [other] });
  bind(wrongAssignee.root, kid);
  const assigned = await call({ body: event() });
  assert.equal(assigned.status, 422);
  assert.equal(assigned.body.reason, 'wrong_assignee');
  assert.ok(assigned.status >= 400 && assigned.status < 500);
  assert.equal(taskOf(wrongAssignee.occurrence).status, 'open');

  const ambiguous = series();
  db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility,
      recurrence_origin_id, recurrence_series_id)
    VALUES ('Zwilling', 'open', ?, ?, 1, 'FREQ=DAILY', 10, 'all', ?, ?)
  `).run(TODAY, parent, ambiguous.root, ambiguous.root);
  const twin = await call({ body: event() });
  assert.equal(twin.status, 422);
  assert.equal(twin.body.reason, 'ambiguous_occurrence');

  const notCompleted = await call({ body: event({ completed: false }) });
  assert.equal(notCompleted.status, 422);
  assert.equal(notCompleted.body.reason, 'not_completed');
  assert.ok(notCompleted.status !== 200);
});

test('Nutzlast und Transport: 400 verbotenes Feld, 409 ohne Bindung, 415, 413, 400 kein JSON', async () => {
  const forbidden = await call({ body: event({ assigneeUserId: kid }) });
  assert.equal(forbidden.status, 400);
  assert.equal(forbidden.body.reason, 'forbidden_field');

  const seriesRow = series();
  db.prepare("DELETE FROM sync_config WHERE key = 'logopedia_completion'").run();
  const noConfig = await call({ body: event() });
  assert.equal(noConfig.status, 409);
  assert.equal(noConfig.body.reason, 'no_config');
  assert.equal(taskOf(seriesRow.occurrence).status, 'open');
  bind(seriesRow.root, kid);

  const wrongType = await call({ contentType: 'text/plain', body: event() });
  assert.equal(wrongType.status, 415);

  const tooLarge = await call({ body: 'x'.repeat(DEFAULT_MAX_BODY_BYTES + 1) });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.reason, 'payload_too_large');

  const invalid = await call({ body: '{not json' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.reason, 'invalid_json');
});

// --------------------------------------------------------
// Voruebergehend und unbekannt: kein doppelter Kredit
// --------------------------------------------------------
test('502 ohne Halbzustand, Retry genau einmal; Abbruch nach dem Senden und Timeout ohne zweiten Kredit', async () => {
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
    verifyCredential: (credential) => credential === TOKEN, now: () => NOW,
  });
  const flakyTransport = createCompletionTransport({
    socketPath: path.join(dir, 'flaky.sock'), intake: flakyIntake, token: TOKEN, enabled: true,
  });
  const started = await flakyTransport.start();
  try {
    const failedAttempt = await call({ socket: started.socketPath, body: event({ reference: 'sess-transport-flaky' }) });
    assert.equal(failedAttempt.status, 502);
    assert.deepEqual(failedAttempt.body, { status: 'retry', reason: 'internal' });
    assert.equal(taskOf(occurrence).status, 'open', 'kein Halbzustand');
    assert.equal(completionOf(occurrence), undefined);
    assert.equal(earnCount(occurrence), 0);

    const retry = await call({ socket: started.socketPath, body: event({ reference: 'sess-transport-flaky' }) });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.status, 'completed');
    assert.equal(earnCount(occurrence), 1);
    assert.equal(followups(occurrence), 1);
  } finally {
    await started.stop();
  }
});

test('unbekannter Ausgang: Verbindung nach dem Senden abgebrochen, Replay bleibt already_done', async () => {
  const { occurrence } = series();
  await new Promise((resolve) => {
    const request = http.request({
      socketPath,
      path: COMPLETION_PATH,
      method: 'POST',
      agent: false,
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', Connection: 'close' },
    });
    request.on('error', () => resolve(undefined));
    // Der GANZE Body geht hinaus, dann faellt die Verbindung, bevor die Antwort
    // gelesen wird: der Empfang kann den Effekt schon geschrieben haben. Genau
    // dieser unbekannte Ausgang darf keinen zweiten Kredit erzeugen.
    request.end(JSON.stringify(event({ reference: 'sess-transport-lost' })));
    setTimeout(() => { request.destroy(); resolve(undefined); }, 5);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const replay = await call({ body: event({ reference: 'sess-transport-lost' }) });
  assert.equal(replay.status, 200);
  assert.ok(['completed', 'already_done'].includes(replay.body.status), JSON.stringify(replay.body));
  if (replay.body.status === 'already_done') assert.equal(replay.body.reference, undefined, 'keine erfundene Referenz');
  assert.equal(earnCount(occurrence), 1, 'kein doppelter Kredit nach unbekanntem Ausgang');
  assert.equal(followups(occurrence), 1);
});

test('Body-Timeout: keine HTTP-Antwort und kein Effekt', async () => {
  const shortIntake = createLogopediaCompletionIntake({
    database: db, enabled: true, emitter: EMITTER,
    verifyCredential: (credential) => credential === TOKEN, now: () => NOW,
  });
  const shortTransport = createCompletionTransport({
    socketPath: path.join(dir, 'timeout.sock'), intake: shortIntake, token: TOKEN, enabled: true, bodyTimeoutMs: 250,
  });
  const started = await shortTransport.start();
  const { occurrence } = series();
  try {
    const outcome = await new Promise((resolve) => {
      const request = http.request({
        socketPath: started.socketPath,
        path: COMPLETION_PATH,
        method: 'POST',
        agent: false,
        headers: {
          Connection: 'close',
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          'Content-Length': JSON.stringify(event()).length,
        },
      });
      request.on('response', (response) => resolve({ status: response.statusCode }));
      request.on('error', (error) => resolve({ error: error.code }));
      // Kopfzeilen flushen, dann den Body absichtlich NICHT senden: der Server
      // sieht die Anfrage und muss ohne HTTP-Antwort abbrechen.
      request.flushHeaders();
    });
    assert.ok(outcome.error || outcome.status === undefined, `Timeout ohne HTTP-Status, war ${JSON.stringify(outcome)}`);
    assert.equal(taskOf(occurrence).status, 'open');
    assert.equal(completionOf(occurrence), undefined);
    assert.equal(earnCount(occurrence), 0);
  } finally {
    await started.stop();
  }
});

// --------------------------------------------------------
// Kein Browser, keine Montage
// --------------------------------------------------------
test('kein Browser: kein CORS, kein Cookie-Weg, keine Route im Server', async () => {
  const result = await call({ token: null, headers: { Cookie: 'yuvomi.display=x', Origin: 'https://family.example' }, body: event() });
  assert.equal(result.status, 401);
  assert.equal(result.headers['access-control-allow-origin'], undefined, 'keine CORS-Freigabe');
  assert.equal(result.headers['set-cookie'], undefined);

  // Der Transport wird nirgends montiert: das Modul exportiert keinen Handler
  // und `start()` ist der einzige Weg zu einem Listener. Die Nicht-Montage des
  // Empfangs selbst haelt `test:logopedia-intake-unmounted` fest.
  const probe = createCompletionTransport({ socketPath: path.join(dir, 'probe.sock'), intake, token: TOKEN });
  assert.equal(probe.listening, false);
  assert.equal(existsSync(path.join(dir, 'probe.sock')), false, 'Import/Erzeugung oeffnet nichts');
});

test('Beobachtung: onResult sieht nur Status und Ergebnisklasse, nie Body oder Credential', () => {
  assert.ok(observed.length > 0);
  for (const entry of observed) {
    assert.deepEqual(Object.keys(entry).sort(), ['outcome', 'status']);
    assert.equal(typeof entry.outcome, 'string');
    assert.equal(JSON.stringify(entry).includes(TOKEN), false);
    assert.equal(JSON.stringify(entry).includes('sess-transport'), false);
  }
});
