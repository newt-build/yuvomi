/**
 * Test: Taegliche Vorkommen und der Tag, der von selbst weitergeht (FAM-11 / Orca #85)
 *
 * Zweck: Der Server haelt den Kalendertag einer taeglichen Aufgabe selbst -
 *        (1) das Vorkommen von heute entsteht beim LESEN, idempotent, in der
 *            Zone des Haushalts (Europe/Rome in dieser Fixture), nicht als
 *            festes 24-Stunden-Intervall;
 *        (2) ein neuer Tag beginnt sauber, auch wenn gestern 0/3, 1/3, 2/3 oder
 *            3/3 stand; das alte Vorkommen bleibt als Zeile stehen und ist
 *            «non fatta» (nicht mehr in der Liste von heute);
 *        (3) bei einer taeglichen Aufgabe MIT Schritten zahlt nur der Vater,
 *            einmal, beim Stand n/n - die Schritte buchen nichts;
 *        (4) ein Undo eines Schritts rechnet NUR denselben Vater ab (Status
 *            zurueck, genau eine Gegenbuchung, kein zweiter Tag);
 *        (5) einmalige und nicht-taegliche Aufgaben bleiben unveraendert.
 *
 * WARUM DER ECHTE SERVER: der Rollover haengt an GET /tasks und GET /dashboard
 * (derselbe Leser, den Kiosk und Liste benutzen). Ein Test am Service allein
 * wuerde die Verdrahtung nicht belegen - und genau die ist der Punkt: kein
 * Client schreibt, der Server liest und legt an.
 *
 * Ausfuehren: node --test test/test-daily-occurrences.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './server-ready.js';

const { baseUrl: BASE } = await startTestServer({
  name: 'daily-occurrences',
  env: {
    SESSION_SECRET: 'test-daily-occurrences-secret-min32chars',
    TZ: 'Europe/Rome',
  },
});

const dbmod = await import('../server/db.js');
const db = dbmod.get();
const { todayKey, shiftDateKey } = await import('../server/utils/timezone.js');
const { materializeDailyOccurrences } = await import('../server/services/task-occurrences.js');
const { postingsBlockingReversal, reverseCompletionEarnings } = await import('../server/services/rewards.js');

await fetch(`${BASE}/api/v1/auth/setup`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', display_name: 'Admin', password: 'adminpass123' }),
});

/** @param {string} username @param {string} password */
async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const cookie = String(res.headers.get('set-cookie') || '').split(/,(?=\s*[^;,]+=)/)
    .map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
  const me = await (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Cookie: cookie } })).json();
  return { cookie, csrfToken: me.csrfToken };
}

const admin = await login('admin', 'adminpass123');
/** @param {{ cookie: string, csrfToken: any }} session */
function as(session) {
  const headers = { 'Content-Type': 'application/json', Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken };
  return async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body = undefined) => {
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}
const api = as(admin);

/** Ein Haushaltsmitglied, das am Punkteprogramm teilnimmt (#1207). */
/** @param {string} username @param {string} displayName */
function addMember(username, displayName) {
  const id = Number(db.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES (?, ?, 'x', 'member', 'child')
  `).run(username, displayName).lastInsertRowid);
  db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(id);
  return id;
}

const LEA = addMember('lea', 'Lea');

/**
 * Eine taegliche Aufgabe, die GESTERN faellig war - ohne Identitaet, wie eine
 * Zeile vor Migration 298. Der Rollover holt sie beim ersten Lesen nach.
 */
/**
 * @param {string} title
 * @param {{ dueDate: string, points?: number, steps?: number, stepPoints?: number, doneSteps?: number, parentStatus?: string }} opts
 */
function addDaily(title, { dueDate, points = 0, steps = 0, stepPoints = 0, doneSteps = 0, parentStatus = 'open' } = /** @type {any} */ ({})) {
  const id = Number(db.prepare(`
    INSERT INTO tasks (title, status, is_recurring, recurrence_rule, due_date, points, visibility, created_by)
    VALUES (?, ?, 1, 'FREQ=DAILY;INTERVAL=1', ?, ?, 'all', 1)
  `).run(title, parentStatus, dueDate, points).lastInsertRowid);
  const stepIds = [];
  for (let i = 0; i < steps; i += 1) {
    stepIds.push(Number(db.prepare(`
      INSERT INTO tasks (title, status, due_date, points, visibility, created_by, parent_task_id)
      VALUES (?, ?, ?, ?, 'all', 1, ?)
    `).run(`Schritt ${i + 1}`, i < doneSteps ? 'done' : 'open', dueDate, stepPoints, id).lastInsertRowid));
  }
  return { id, stepIds };
}

/** @param {any} seriesId */
const rowsFor = (seriesId) => db.prepare(`
  SELECT * FROM tasks
   WHERE occurrence_series_id = ? AND parent_task_id IS NULL
   ORDER BY occurrence_date ASC, id ASC
`).all(seriesId);

/** @param {any} parentId */
const stepsOf = (parentId) => db.prepare('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY id ASC').all(parentId);

/** @param {any} userId */
const points = (userId) => Number(db.prepare(
  "SELECT COALESCE(SUM(delta), 0) AS n FROM reward_ledger WHERE user_id = ? AND unit = 'points'",
).get(userId).n);

/** @param {any} taskId */
const ledgerRows = (taskId) => db.prepare('SELECT * FROM reward_ledger WHERE task_id = ? ORDER BY id ASC').all(taskId);

/** Der erste Lesezugriff, den ein Kiosk oder eine Liste nach Mitternacht macht. */
async function firstRead() {
  const res = await api('GET', '/tasks');
  assert.equal(res.status, 200, 'GET /tasks');
  return res.body.data;
}

const today = todayKey(db);
const yesterday = shiftDateKey(today, -1);

test('der neue Tag entsteht beim LESEN - gestern 0/3, 1/3, 2/3 und 3/3 ergeben heute je 0/3', async () => {
  const zero = addDaily('Ganz offen', { dueDate: yesterday, steps: 3, stepPoints: 0 });
  const partial = addDaily('Teilweise zwei', { dueDate: yesterday, steps: 3, doneSteps: 2 });
  const one = addDaily('Teilweise eins', { dueDate: yesterday, steps: 3, doneSteps: 1 });
  const complete = addDaily('Gestern fertig', { dueDate: yesterday, steps: 3, doneSteps: 3, parentStatus: 'done' });
  const noSteps = addDaily('Ohne Schritte', { dueDate: yesterday, points: 5 });
  const balanceBefore = points(LEA);

  const list = await firstRead();
  const listedIds = new Set(list.map((/** @type {any} */ t) => Number(t.id)));

  for (const [label, fixture] of Object.entries({ zero, partial, one, complete, noSteps })) {
    const rows = rowsFor(fixture.id);
    assert.equal(rows.length, 2, `${label}: gestern + heute, nicht mehr`);
    const [older, current] = rows;
    assert.equal(older.occurrence_date, yesterday, `${label}: die alte Zeile behaelt ihren Tag`);
    assert.equal(current.occurrence_date, today, `${label}: heute existiert`);
    assert.equal(current.due_date, today);
    assert.equal(current.status, 'open', `${label}: der neue Tag beginnt offen`);
    assert.equal(current.occurrence_series_id, fixture.id, `${label}: dieselbe Serie`);

    if (fixture.stepIds.length) {
      const fresh = stepsOf(current.id);
      assert.equal(fresh.length, fixture.stepIds.length, `${label}: die Schritte sind kopiert`);
      assert.equal(fresh.every((/** @type {any} */ s) => s.status === 'open'), true, `${label}: und alle offen (0/3)`);
    } else {
      assert.equal(stepsOf(current.id).length, 0);
    }

    // Der alte Tag ist «non fatta»: nicht mehr in der Liste von heute, aber als
    // Zeile (samt Fortschritt) unangetastet. Ein FERTIGES Vorkommen bleibt
    // sichtbar - es ist Geschichte, keine offene Arbeit.
    assert.equal(listedIds.has(older.id), label === 'complete',
      `${label}: nur das UNERLEDIGTE geschlossene Vorkommen verlaesst die Liste von heute`);
    assert.equal(listedIds.has(current.id), true, `${label}: das heutige steht darin`);
    assert.equal(older.status === 'done', label === 'complete', `${label}: der alte Stand bleibt stehen`);
    if (fixture.stepIds.length) {
      const oldDone = stepsOf(older.id).filter((/** @type {any} */ s) => s.status === 'done').length;
      const expected = { zero: 0, partial: 2, one: 1, complete: 3 }[label];
      assert.equal(oldDone, expected, `${label}: der Fortschritt von gestern ist intakt`);
    }
  }

  // Der neue Tag ist ein Vorkommen, kein Punktegeschenk.
  assert.equal(points(LEA), balanceBefore, 'der Rollover bucht keine Punkte');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reward_ledger WHERE type = 'earn'").get().n >= 0, true);
});

/** Ein gekoppeltes Wandtablett: eigene Credential-Cookie, eigene CSRF-Sitzung. */
async function pairedDisplay() {
  const created = await api('POST', '/displays', { display_name: 'Kueche FAM-11' });
  assert.ok(created.body?.data?.id, 'Display angelegt');
  const issued = await api('POST', `/displays/${created.body.data.id}/pairing-code`, {});
  const paired = await fetch(`${BASE}/api/v1/displays/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.body.data.code }),
  });
  const { DISPLAY_COOKIE } = await import('../server/services/display-accounts.js');
  const cookieMatch = String(paired.headers.get('set-cookie') || '').match(new RegExp(`${DISPLAY_COOKIE}=([^;]+)`));
  assert.ok(cookieMatch, 'das Koppeln setzt das Geraete-Cookie');
  const token = decodeURIComponent(cookieMatch[1]);
  const jar = new Map([[DISPLAY_COOKIE, token]]);
  /** @type {string|null} */
  let csrf = null;
  const send = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {any} */ body = undefined) => {
    const headers = {
      'Content-Type': 'application/json',
      Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    };
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const fresh = res.headers.get('x-csrf-token');
    if (fresh) csrf = fresh;
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  // Der Start der App holt die leere Sitzung samt Token (wie am echten Geraet).
  await send('GET', '/preferences');
  return send;
}

test('am Kiosk: Schritte buchen nichts, n/n zahlt den Vater - und ein Undo oeffnet ihn wieder', async () => {
  const fixture = addDaily('Kiosk-Zaehne', { dueDate: today, points: 10, steps: 2, stepPoints: 6 });
  for (const stepId of fixture.stepIds) {
    db.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(stepId, LEA);
  }
  db.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(fixture.id, LEA);
  await firstRead();
  const board = await pairedDisplay();
  const before = points(LEA);

  const first = await board('PATCH', `/tasks/${fixture.stepIds[0]}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(first.status, 200, '1/2 am Kiosk');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'open');
  assert.equal(points(LEA), before, 'der Schritt zahlt nicht');

  const second = await board('PATCH', `/tasks/${fixture.stepIds[1]}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(second.status, 200, '2/2 am Kiosk');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'done', 'der Vater schliesst');
  assert.equal(points(LEA) - before, 10, 'und zahlt einmal');
  const receipt = Number(second.body.data.completion_id);
  assert.ok(Number.isInteger(receipt), 'die Spunta nennt ihre Quittung');

  // DAS KIOSK NIMMT DEN SCHRITT ZURUECK - und rechnet den Vater ab.
  const undo = await board('PATCH', `/tasks/${fixture.stepIds[1]}/status`, {
    status: 'open', previous_status: 'open', done_by_user_id: LEA, previous_completion_id: receipt,
  });
  assert.equal(undo.status, 200, 'die Ruecknahme geht durch (nur die eigene Poste ist offen)');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'open',
    'der Vater ist wieder unvollstaendig');
  assert.equal(points(LEA), before, 'nur die Vater-Gutschrift ist storniert');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ? AND type = 'reversal'").get(fixture.id).n, 1,
    'genau eine Gegenbuchung');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(fixture.id).n, 0,
    'die Vater-Quittung ist entwertet');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.stepIds[1]).status, 'open');
});

test('idempotent: zweiter Zugriff, gleichzeitige Zugriffe und ein "Neustart" legen nichts doppelt an', async () => {
  const fixture = addDaily('Einmal am Tag', { dueDate: yesterday, steps: 2 });
  await firstRead();
  await firstRead();

  // "Neustart" heisst hier: der Prozess hat keinen Tageszustand - der Service
  // liest die Datenbank neu. Genau das wird direkt aufgerufen.
  const materialized = materializeDailyOccurrences(db);
  assert.equal(materialized.today, today);
  assert.equal(materialized.created, 0, 'nach dem ersten Zugriff gibt es nichts mehr anzulegen');

  const rows = rowsFor(fixture.id);
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((/** @type {any} */ r) => r.occurrence_date === today).length, 1);

  // Der partielle UNIQUE-Index ist das NETZ unter der Abfrage: eine zweite
  // Kopfzeile fuer dieselbe Serie und denselben Tag ist unmoeglich.
  assert.throws(() => {
    db.prepare(`
      INSERT INTO tasks (title, status, is_recurring, recurrence_rule, due_date, points, visibility,
                         created_by, occurrence_series_id, occurrence_date)
      VALUES ('Doppelt', 'open', 1, 'FREQ=DAILY', ?, 0, 'all', 1, ?, ?)
    `).run(today, fixture.id, today);
  }, /UNIQUE|constraint/i);
});

test('verspaetete Spunta und uebersprungene Tage: kein zweites Vorkommen fuer heute', async () => {
  const fixture = addDaily('Spaet abgehakt', { dueDate: yesterday, points: 4 });
  await firstRead();
  const todayRow = db.prepare(
    'SELECT * FROM tasks WHERE occurrence_series_id = ? AND occurrence_date = ? AND parent_task_id IS NULL',
  ).get(fixture.id, today);
  assert.ok(todayRow, 'der Tageswechsel hat heute angelegt');

  // JETZT wird GESTERN abgehakt (nach Mitternacht): die Spunta rechnet ihren
  // Nachfolger und findet das Vorkommen von heute - sie legt es nicht noch einmal an.
  const late = await api('PATCH', `/tasks/${fixture.id}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(late.status, 200, 'die verspaetete Spunta selbst ist erlaubt');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE occurrence_series_id = ?').get(fixture.id).n, 2,
    'genau zwei Zeilen: gestern und heute');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(todayRow.id).status, 'open',
    'und heute bleibt offen, nicht abgehakt');
  assert.equal(late.body.data.next_due_date, today, 'die Antwort nennt das bereits stehende Vorkommen');

  // UEBERSPRUNGENE TAGE: eine Serie, die seit drei Tagen offen stand, legt nur
  // HEUTE an - keine zwei Nachtraege, kein Berg ueberfaelliger Zeilen.
  const skipped = addDaily('Drei Tage liegen geblieben', { dueDate: shiftDateKey(today, -3) });
  await firstRead();
  const rows = rowsFor(skipped.id);
  assert.deepEqual(rows.map((/** @type {any} */ r) => r.occurrence_date), [shiftDateKey(today, -3), today]);
});

test('DST: der Tag kommt aus der Zone des Haushalts, nicht aus einem 24-Stunden-Takt', () => {
  const spring = addDaily('Fruehling', { dueDate: '2026-03-28', steps: 1 });
  const autumn = addDaily('Herbst', { dueDate: '2026-10-24', steps: 1 });

  // 00:30 Ortszeit am Tag der Umstellung (23:30 UTC des Vortags im Winter).
  const springRun = materializeDailyOccurrences(db, { now: new Date('2026-03-28T23:30:00Z') });
  assert.equal(springRun.today, '2026-03-29');
  const springRows = rowsFor(spring.id);
  assert.equal(springRows.at(-1).occurrence_date, '2026-03-29');
  assert.equal(springRows.at(-1).due_date, '2026-03-29');

  // 00:30 Ortszeit in der Nacht, in der die Uhr zurueckgeht (22:30 UTC).
  const autumnRun = materializeDailyOccurrences(db, { now: new Date('2026-10-24T22:30:00Z') });
  assert.equal(autumnRun.today, '2026-10-25');
  const autumnRows = rowsFor(autumn.id);
  assert.equal(autumnRows.at(-1).occurrence_date, '2026-10-25');
  assert.equal(autumnRows.at(-1).due_date, '2026-10-25');

  // Und KEIN zweiter Tag durch einen zweiten Lauf: derselbe Tag bleibt einer.
  assert.equal(materializeDailyOccurrences(db, { now: new Date('2026-03-29T10:00:00Z') }).created, 0);
});

test('nicht-taegliche Aufgaben bleiben unveraendert: einmalig und woechentlich', async () => {
  const once = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, visibility, created_by)
    VALUES ('Einmalig', 'open', ?, 'all', 1)
  `).run(yesterday).lastInsertRowid);
  const weekly = Number(db.prepare(`
    INSERT INTO tasks (title, status, is_recurring, recurrence_rule, due_date, visibility, created_by)
    VALUES ('Woechentlich', 'open', 1, 'FREQ=WEEKLY;BYDAY=MO', ?, 'all', 1)
  `).run(yesterday).lastInsertRowid);
  // TAEGLICH, ABER NICHT HEUTE FAELLIG: INTERVAL=2 ab gestern heisst morgen.
  const everyOtherDay = Number(db.prepare(`
    INSERT INTO tasks (title, status, is_recurring, recurrence_rule, due_date, visibility, created_by,
                       occurrence_series_id, occurrence_date)
    VALUES ('Alle zwei Tage', 'open', 1, 'FREQ=DAILY;INTERVAL=2', ?, 'all', 1, NULL, NULL)
  `).run(yesterday).lastInsertRowid);

  const list = await firstRead();
  const ids = new Set(list.map((/** @type {any} */ t) => Number(t.id)));
  assert.equal(ids.has(once), true, 'eine einmalige Aufgabe bleibt sichtbar');
  assert.equal(ids.has(weekly), true, 'eine offene woechentliche bleibt sichtbar (kein «missed»)');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE title IN (?, ?)').get('Einmalig', 'Woechentlich').n, 2,
    'und es entsteht keine zweite Zeile');
  assert.equal(ids.has(everyOtherDay), true, 'eine taegliche Serie mit INTERVAL=2 bleibt stehen');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE id = ? OR recurrence_origin_id = ?').get(everyOtherDay, everyOtherDay).n, 1,
    'und legt heute KEIN Vorkommen an (nicht in der Faelligkeit)');
  assert.equal(db.prepare('SELECT occurrence_date FROM tasks WHERE id = ?').get(weekly).occurrence_date, null,
    'nicht-taegliche Serien tragen keine Tagesidentitaet');
});

test('der Vater zahlt einmal bei n/n - die Schritte buchen nichts', async () => {
  const fixture = addDaily('Streichen', { dueDate: today, points: 10, steps: 3, stepPoints: 7 });
  // Der Tag ist heute: der Rollover legt nichts an, die Zeile IST das Vorkommen.
  await firstRead();
  const before = points(LEA);

  for (const [index, stepId] of fixture.stepIds.entries()) {
    const res = await api('PATCH', `/tasks/${stepId}/status`, { status: 'done', done_by_user_id: LEA });
    assert.equal(res.status, 200, `Schritt ${index + 1} abgehakt`);
    const parent = db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id);
    if (index < fixture.stepIds.length - 1) {
      assert.equal(parent.status, 'open', `nach ${index + 1}/3 ist der Vater offen`);
      assert.equal(points(LEA), before, `nach ${index + 1}/3 gibt es KEINE Punkte`);
      assert.equal(ledgerRows(stepId).length, 0, 'der Schritt selbst bucht nichts');
    }
  }

  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'done',
    '3/3 schliesst den Vater - serverseitig');
  assert.equal(points(LEA) - before, 10, 'genau der Punktwert des VATERS');
  assert.equal(ledgerRows(fixture.id).filter((/** @type {any} */ r) => r.type === 'earn').length, 1, 'eine Gutschrift am Vater');
  for (const stepId of fixture.stepIds) assert.equal(ledgerRows(stepId).length, 0, 'kein Schritt bucht');

  const parentReceipt = db.prepare(
    'SELECT id FROM task_completions WHERE task_id = ? AND revoked_at IS NULL',
  ).get(fixture.id);
  assert.ok(parentReceipt, 'der Vater hat seine Quittung');
  const earn = ledgerRows(fixture.id).find((/** @type {any} */ r) => r.type === 'earn');
  assert.equal(Number(earn.completion_id), Number(parentReceipt.id), 'und die Gutschrift nennt sie');

  // Ein weiterer Haken am Vater erzeugt keine zweite Gutschrift.
  const again = await api('PATCH', `/tasks/${fixture.id}/status`, { status: 'done' });
  assert.equal(again.status, 200, 'done -> done bleibt erlaubt');
  assert.equal(points(LEA) - before, 10, 'und zahlt nicht doppelt');
});

test('ein Undo eines Schritts rechnet NUR denselben Vater ab - und nicht den naechsten Tag', async () => {
  const fixture = addDaily('Zaehne', { dueDate: today, points: 8, steps: 2, stepPoints: 5 });
  await firstRead();
  const before = points(LEA);

  await api('PATCH', `/tasks/${fixture.stepIds[0]}/status`, { status: 'done', done_by_user_id: LEA });
  await api('PATCH', `/tasks/${fixture.stepIds[1]}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'done');
  assert.equal(points(LEA) - before, 8);
  const earn = ledgerRows(fixture.id).find((/** @type {any} */ r) => r.type === 'earn');

  // Das 2/2 legt ueber DENSELBEN Weg die naechste Instanz an (Serie). Ein Undo
  // heute darf sie NICHT mitnehmen (Mandat: «non cancella l'occorrenza
  // successiva o il suo storico»).
  const tomorrow = shiftDateKey(today, 1);
  const nextRow = db.prepare(
    'SELECT * FROM tasks WHERE occurrence_series_id = ? AND occurrence_date = ? AND parent_task_id IS NULL',
  ).get(fixture.id, tomorrow);
  assert.ok(nextRow, 'die naechste Instanz ist schon angelegt (Spunta des Vaters)');
  const nextId = Number(nextRow.id);

  const undo = await api('PATCH', `/tasks/${fixture.stepIds[1]}/status`, { status: 'open' });
  assert.equal(undo.status, 200, 'der Schritt geht zurueck');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'open',
    'der Vater ist wieder unvollstaendig');
  assert.equal(points(LEA), before, 'genau die eine Gutschrift ist storniert');
  const reversals = ledgerRows(fixture.id).filter((/** @type {any} */ r) => r.type === 'reversal');
  assert.equal(reversals.length, 1, 'eine Gegenbuchung, nicht zwei');
  assert.equal(Number(reversals[0].reverses_id), Number(earn.id));
  assert.equal(Number(reversals[0].completion_id), Number(earn.completion_id));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(fixture.id).n, 0,
    'die Quittung des Vaters ist entwertet');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(fixture.id).n, 1,
    'und bleibt als Spur stehen');

  // MORGEN steht unangetastet da.
  assert.ok(db.prepare('SELECT id FROM tasks WHERE id = ?').get(nextId), 'das Vorkommen von morgen existiert noch');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(nextId).status, 'open');

  // Ein neues 2/2 ist ein neues Ereignis mit eigener Quittung - der Saldo ist
  // korrekt, ohne Doppelbuchung.
  await api('PATCH', `/tasks/${fixture.stepIds[1]}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(fixture.id).status, 'done');
  assert.equal(points(LEA) - before, 8, 'wieder der einfache Betrag');
  assert.equal(ledgerRows(fixture.id).filter((/** @type {any} */ r) => r.type === 'earn').length, 2, 'zwei Ereignisse, zwei Gutschriften');
});

test('kausale Gegenbuchung: nur eigene Posten, genau einmal, Saldo darf negativ werden', () => {
  const SOLO = addMember('solo', 'Solo');
  const parent = addDaily('Negativ', { dueDate: today, points: 4 });
  const taskId = parent.id;
  const completionId = Number(db.prepare(`
    INSERT INTO task_completions (task_id, series_id, user_id)
    VALUES (?, ?, ?)
  `).run(taskId, taskId, SOLO).lastInsertRowid);
  db.prepare(`
    INSERT INTO reward_ledger (user_id, delta, type, reason, task_id, completion_id, unit)
    VALUES (?, 4, 'earn', 'Negativ', ?, ?, 'points')
  `).run(SOLO, taskId, completionId);
  // Ein BONUS ohne Bindung liegt auf derselben Zeile - er darf die Ruecknahme
  // blockieren, aber nie selbst storniert werden.
  db.prepare(`
    INSERT INTO reward_ledger (user_id, delta, type, reason, task_id, unit)
    VALUES (?, 3, 'bonus', 'Bonus', ?, 'points')
  `).run(SOLO, taskId);

  const blocked = postingsBlockingReversal(db, taskId, completionId);
  assert.equal(blocked.ok, true);
  assert.equal(blocked.blocking, 1, 'der Bonus ohne Bindung blockiert');
  assert.equal(blocked.linked, 1, 'die eigene Gutschrift ist erlaubt');

  // Die kausale Gegenbuchung selbst ruehrt den Bonus nicht an.
  const booked = reverseCompletionEarnings(db, completionId, SOLO);
  assert.equal(booked, 1);
  const rows = ledgerRows(taskId);
  assert.equal(rows.filter((/** @type {any} */ r) => r.type === 'bonus').length, 1, 'der Bonus bleibt stehen');
  assert.equal(rows.filter((/** @type {any} */ r) => r.type === 'reversal').length, 1);
  assert.equal(reverseCompletionEarnings(db, completionId, SOLO), 0, 'ein zweiter Lauf bucht nicht noch einmal');

  // NEGATIV IST ERLAUBT: die Gegenbuchung bucht, was gebucht wurde.
  db.prepare(`
    INSERT INTO reward_ledger (user_id, delta, type, reason, unit)
    VALUES (?, -20, 'redeem', 'Praemie', 'points')
  `).run(SOLO);
  assert.ok(points(SOLO) < 0, 'der Saldo steht im Minus, die Einloesung bleibt');
});

test('eine Reservierung ohne eigene Zeile bleibt beim Sync- und Altbestand: die #14-Guardia greift', async () => {
  // Eine Poste OHNE completion_id (Altbestand) blockiert die Ruecknahme einer
  // ANZEIGE-Spunta. Geprueft am Riegel selbst - dieselbe Funktion, die Gate und
  // Liste fragen.
  const fixture = addDaily('Altbestand', { dueDate: today, points: 0, steps: 1 });
  await firstRead();
  const stepId = fixture.stepIds[0];
  db.prepare(`
    INSERT INTO reward_ledger (user_id, delta, type, reason, task_id, unit)
    VALUES (?, 5, 'earn', 'Alt', ?, 'points')
  `).run(LEA, stepId);
  const verdict = postingsBlockingReversal(db, stepId, null);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.blocking, 1, 'ohne Quittung ist die Poste nicht zuzuordnen');
  assert.equal(verdict.linked, 0);
});
