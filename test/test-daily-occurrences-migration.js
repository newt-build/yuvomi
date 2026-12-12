/**
 * Test: Migration 297 - Tagesidentitaet, kausale Quittung, Rueckkehr ohne Verlust
 *
 * Zweck: Die additiven Spalten und der partielle UNIQUE-Index aus FAM-11 werden
 *        gegen einen BESTAND geprueft, nicht gegen eine leere Datenbank:
 *          - eine taegliche Kopfzeile bekommt (Serie, Tag), eine woechentliche,
 *            eine an die Erledigung verankerte und eine ohne Datum NICHT;
 *          - doppelte (Serie, Tag) aus dem Bestand sprengen die Migration
 *            nicht: die aelteren Zeilen verlieren nur die Identitaet, keine
 *            Zeile wird geloescht oder umgeschrieben;
 *          - die neue Quittung ist STABIL (revoked_at), der partielle Index
 *            erlaubt nach einer Revocation genau eine aktive Zeile;
 *          - Bestandsbuchungen im Ledger bleiben unberuehrt (completion_id
 *            NULL) - keine erfundene Zuordnung, kein Backfill von Punkten;
 *          - der Schalter `tasks_daily_occurrence_rollover = '0'` haelt den
 *            Tageswechsel an, ohne Daten zu verlieren.
 *
 * Ausfuehren: node --test test/test-daily-occurrences-migration.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
// @ts-ignore -- der Treiber bringt keine Typdeklarationen mit (wie in den uebrigen Migrationstests)
import Database from 'better-sqlite3-multiple-ciphers';
import { tempDir } from './tmp-dir.js';
import { buildMigratedDatabase } from './helpers/migrated-database.js';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.DB_PATH = join(tempDir('yuvomi-occ297-'), 'unused.db');
const { MIGRATIONS, get } = await import('../server/db.js');
const { materializeDailyOccurrences } = await import('../server/services/task-occurrences.js');
test.after(() => get().close());

const M296 = MIGRATIONS.filter((m) => m.version <= 296);
/** @type {any} */
const M297 = MIGRATIONS.find((m) => m.version === 297);
if (!M297) throw new Error('Migration 297 fehlt in db.js');

/** @param {any} db @param {string} table @param {string} column */
const has = (db, table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some((/** @type {any} */ c) => c.name === column);

/** @param {any} db */
function seedLegacy(db) {
  const user = Number(db.prepare(`
    INSERT INTO users (username, display_name, password_hash) VALUES ('u', 'U', 'x')
  `).run().lastInsertRowid);
  /** @param {Record<string, any>} values */
  const addTask = (values) => {
    const columns = Object.keys(values).join(', ');
    const holes = Object.keys(values).map(() => '?').join(', ');
    return Number(db.prepare(`INSERT INTO tasks (${columns}) VALUES (${holes})`).run(...Object.values(values)).lastInsertRowid);
  };
  const daily = addTask({
    title: 'Taeglich', status: 'open', is_recurring: 1,
    recurrence_rule: 'FREQ=DAILY;INTERVAL=1', due_date: '2026-03-01', points: 0, visibility: 'all', created_by: user,
  });
  const weekly = addTask({
    title: 'Woechentlich', status: 'open', is_recurring: 1,
    recurrence_rule: 'FREQ=WEEKLY;BYDAY=MO', due_date: '2026-03-01', visibility: 'all', created_by: user,
  });
  const fromCompletion = addTask({
    title: 'Ab Erledigung', status: 'open', is_recurring: 1,
    recurrence_rule: 'FREQ=DAILY', recurrence_from_completion: 1, due_date: '2026-03-01',
    visibility: 'all', created_by: user,
  });
  const undated = addTask({
    title: 'Ohne Datum', status: 'open', is_recurring: 1, recurrence_rule: 'FREQ=DAILY',
    visibility: 'all', created_by: user,
  });
  const foreign = addTask({
    title: 'Fremde Serie', status: 'open', is_recurring: 1, recurrence_rule: 'FREQ=DAILY',
    external_rrule: 'FREQ=DAILY', due_date: '2026-03-01', visibility: 'all', created_by: user,
  });
  // DOPPELT: zwei Kopfzeilen derselben Serie am selben Tag (Altbestand).
  const dupOld = addTask({
    title: 'Doppelt alt', status: 'open', is_recurring: 1, recurrence_series_id: 100,
    recurrence_rule: 'FREQ=DAILY', due_date: '2026-03-01', visibility: 'all', created_by: user,
  });
  const dupNew = addTask({
    title: 'Doppelt neu', status: 'open', is_recurring: 1, recurrence_series_id: 100,
    recurrence_rule: 'FREQ=DAILY', due_date: '2026-03-01', visibility: 'all', created_by: user,
  });
  // Bestandsquittung + Bestandsbuchung ohne Bindung.
  db.prepare('INSERT INTO task_completions (task_id, series_id, user_id) VALUES (?, ?, ?)').run(daily, daily, user);
  db.prepare(`INSERT INTO reward_ledger (user_id, delta, type, reason, task_id, unit)
    VALUES (?, 5, 'earn', 'Alt', ?, 'points')`).run(user, daily);
  return { user, daily, weekly, fromCompletion, undated, foreign, dupOld, dupNew };
}

test('Migration 297 auf einem 296-Bestand: Identitaet nur fuer taegliche, faelligkeitsverankerte Kopfzeilen', () => {
  const db = buildMigratedDatabase(Database, M296);
  const ids = seedLegacy(db);
  assert.equal(has(db, 'tasks', 'occurrence_series_id'), false, 'Vorbedingung: 296 kennt die Spalte nicht');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 7);

  M297.up(db);
  db.prepare('INSERT INTO schema_migrations (version, description) VALUES (?, ?)')
    .run(M297.version, M297.description);

  /** @param {any} id */
  const identity = (id) => db.prepare(
    'SELECT occurrence_series_id AS series, occurrence_date AS day FROM tasks WHERE id = ?',
  ).get(id);

  assert.deepEqual(identity(ids.daily), { series: ids.daily, day: '2026-03-01' });
  assert.deepEqual(identity(ids.weekly), { series: null, day: null }, 'woechentlich: keine Tagesidentitaet');
  assert.deepEqual(identity(ids.fromCompletion), { series: null, day: null }, 'ab Erledigung: keine');
  assert.deepEqual(identity(ids.undated), { series: null, day: null }, 'ohne Datum: keine');
  assert.deepEqual(identity(ids.foreign), { series: null, day: null }, 'fremde Serie: keine');

  // DOPPELT: keine Zeile verschwindet, die aeltere verliert nur die Identitaet.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE recurrence_series_id = 100').get().n, 2);
  assert.deepEqual(identity(ids.dupNew), { series: 100, day: '2026-03-01' }, 'die neueste behaelt sie');
  assert.deepEqual(identity(ids.dupOld), { series: null, day: null }, 'die aeltere bleibt sichtbar, ohne Identitaet');

  // UND DER INDEX HAELT: eine zweite Kopfzeile fuer dieselbe Serie und denselben
  // Tag ist unmoeglich - das ist das Idempotenz-Netz des Tageswechsels.
  assert.throws(() => db.prepare(`
    INSERT INTO tasks (title, status, is_recurring, recurrence_rule, due_date, visibility, created_by,
                       occurrence_series_id, occurrence_date)
    VALUES ('Nochmal', 'open', 1, 'FREQ=DAILY', '2026-03-01', 'all', ?, ?, '2026-03-01')
  `).run(ids.user, ids.daily), /UNIQUE|constraint/i);
});

test('Migration 297: Quittung bleibt stabil, Bestandsbuchungen bleiben unberuehrt', () => {
  const db = buildMigratedDatabase(Database, M296);
  const ids = seedLegacy(db);
  M297.up(db);

  // Bestand: keine erfundene Zuordnung, keine Punkte-Neubewertung.
  const legacy = db.prepare('SELECT * FROM reward_ledger WHERE task_id = ?').get(ids.daily);
  assert.equal(legacy.completion_id, null, 'Altbestand bleibt ohne kausale Bindung');
  assert.equal(legacy.delta, 5, 'und ohne neuen Betrag');

  const receipt = db.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(ids.daily);
  assert.equal(receipt.revoked_at, null, 'aktive Bestandsquittung');
  assert.equal(receipt.followup_task_id, null, 'sie nennt keine Folgeinstanz');

  // Revocation: die Zeile bleibt, der partielle Index erlaubt genau eine NEUE.
  db.prepare("UPDATE task_completions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?").run(receipt.id);
  const second = Number(db.prepare('INSERT INTO task_completions (task_id, series_id, user_id) VALUES (?, ?, ?)')
    .run(ids.daily, ids.daily, ids.user).lastInsertRowid);
  assert.notEqual(second, receipt.id, 'eine neue Spunta ist ein neues Ereignis');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(ids.daily).n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(ids.daily).n, 1);
  assert.throws(() => db.prepare('INSERT INTO task_completions (task_id, series_id, user_id) VALUES (?, ?, ?)')
    .run(ids.daily, ids.daily, ids.user), /UNIQUE|constraint/i, 'zwei AKTIVE Zeilen gibt es nicht');

  // Idempotenz der Migration selbst: ein zweiter Lauf aendert nichts und wirft nicht.
  const before = db.prepare('SELECT id, occurrence_series_id, occurrence_date FROM tasks ORDER BY id').all();
  M297.up(db);
  assert.deepEqual(db.prepare('SELECT id, occurrence_series_id, occurrence_date FROM tasks ORDER BY id').all(), before);
});

test('der Schalter haelt den Tageswechsel an, ohne etwas zu verlieren', async () => {
  const db = buildMigratedDatabase(Database, M296);
  const ids = seedLegacy(db);
  M297.up(db);
  // Der Tageswechsel braucht einen registrierten Spawner; fuer diese Probe
  // genuegt ein Zaehler, der die Zeile selbst anlegt.
  const { setOccurrenceSpawner } = await import('../server/services/task-occurrences.js');

  let spawned = 0;
  setOccurrenceSpawner((/** @type {any} */ task, /** @type {string} */ dateKey) => {
    db.prepare(`INSERT INTO tasks (title, status, is_recurring, recurrence_rule, due_date, visibility,
                                   created_by, occurrence_series_id, occurrence_date)
      VALUES (?, 'open', 1, ?, ?, 'all', ?, ?, ?)`)
      .run(task.title, task.recurrence_rule, dateKey, task.created_by, task.occurrence_series_id, dateKey);
    spawned += 1;
    return true;
  });
  test.after(() => setOccurrenceSpawner(null));

  db.prepare("INSERT INTO sync_config (key, value) VALUES ('tasks_daily_occurrence_rollover', '0')").run();
  const off = materializeDailyOccurrences(db, { now: new Date('2026-03-02T10:00:00Z') });
  assert.equal(off.enabled, false);
  assert.equal(off.created, 0);
  assert.equal(spawned, 0, 'kein Schreibzugriff');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 7, 'nichts verloren, nichts entstanden');

  db.prepare("DELETE FROM sync_config WHERE key = 'tasks_daily_occurrence_rollover'").run();
  const on = materializeDailyOccurrences(db, { now: new Date('2026-03-02T10:00:00Z') });
  assert.equal(on.enabled, true);
  // ZWEI Serien sind faellig: die taegliche Zeile und die (ehemals doppelte)
  // zweite Serie 100. Die uebergangene Doppelzeile selbst legt nichts an - sie
  // hat keine Identitaet.
  assert.equal(on.created, 2, 'jede faellige Serie genau einmal');
  const today = db.prepare("SELECT * FROM tasks WHERE occurrence_series_id = ? AND occurrence_date = '2026-03-02'").get(ids.daily);
  assert.ok(today, 'das Vorkommen von heute steht');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE occurrence_date = '2026-03-02'").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE occurrence_date = '2026-03-02' AND occurrence_series_id = 100").get().n, 1,
    'die doppelte Serie bekommt genau ein Vorkommen, nicht zwei');

  // Und die 296-Zeilen sind alle noch da.
  for (const id of [ids.daily, ids.weekly, ids.fromCompletion, ids.undated, ids.foreign, ids.dupOld, ids.dupNew]) {
    assert.ok(db.prepare('SELECT id FROM tasks WHERE id = ?').get(id), `Zeile ${id} bleibt`);
  }
});
