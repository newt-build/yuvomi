/**
 * Test: Der Weg von 295 ueber 296 nach 297 - und von 296 nach 297 (AG-52, item 42)
 *
 * Zweck: Die Logopedia-Migration 297 (`task_completions.reference`) liegt auf
 *        einem `main`, das bereits Videogames (#3, 295) und Agente (#6, 296)
 *        traegt. Diese Suite misst den UPGRADE, nicht nur das Endschema:
 *
 *          1. eine Datenbank auf 295 (Videogames-Stand) mit echten Zeilen
 *             (Nutzer, Spiele, Bewertungen, Aufgaben, Verlauf, Ledger) wandert
 *             durch 296 (users-Rebuild fuer `family_role = 'agent'`) und 297;
 *          2. eine Datenbank, die schon auf 296 steht, bekommt nur noch 297;
 *          3. danach: der alte Verlauf bleibt lesbar (Reference NULL), der
 *             Systemeintrag schreibt die Reference, Videogames/Agente-Daten
 *             und Fremdschluessel sind unveraendert;
 *          4. ZURUECK: eine Dateikopie (Backup) oeffnet auf 297 ohne erneuten
 *             Migrationslauf, altes Schreibmuster ohne `reference` funktioniert
 *             weiter, und eine Wiederherstellung der Kopie fuehrt keine
 *             Migration erneut aus. Das ist die Fixture-Qualifikation fuer
 *             "alte Image-Version auf neuer Datenbank" - kein Docker, kein live.
 *
 *        Alles synthetisch: keine echten Daten, keine Verbindung zu AgentOS.
 *
 * Ausfuehren: npm run test:logopedia-schema-upgrade
 */
// @ts-nocheck - Fixture-Suite: dynamische SQL-Zeilen, kein Produktionspfad.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, migrate } from '../server/db.js';
import { tempDir } from './tmp-dir.js';
import { todayKey } from '../server/utils/timezone.js';
import {
  applyLogopediaSystemCompletion,
} from '../server/services/logopedia-system-completion.js';

const ZONE = 'Europe/Rome';
const NOW = new Date('2026-12-07T10:00:00Z');
const TODAY = todayKey({ prepare: () => ({ get: () => ({ value: ZONE }) }) }, NOW);

const upTo = (version) => MIGRATIONS.filter((migration) => migration.version <= version);

function freshDatabase(version) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, upTo(version));
  return db;
}

function schemaVersions(db) {
  return db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
}

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}

/** Daten, die es auf beiden Seiten gibt und die keine Migration verlieren darf. */
function seed(db) {
  const parent = Number(db.prepare(
    "INSERT INTO users (username, display_name, password_hash, role) VALUES ('parent','Parent','x','admin')",
  ).run().lastInsertRowid);
  const kid = Number(db.prepare(
    "INSERT INTO users (username, display_name, password_hash, role) VALUES ('kid','Kid','x','member')",
  ).run().lastInsertRowid);
  db.prepare("INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)").run(kid);

  const game = Number(db.prepare(
    "INSERT INTO videogames (title, status, casual, story) VALUES ('Sintetico','paused',1,0)",
  ).run().lastInsertRowid);
  db.prepare('INSERT INTO videogame_ratings (game_id, user_id, score, updated_at) VALUES (?, ?, 4, ?)')
    .run(game, kid, '2026-12-07T09:00:00Z');

  // Eine erledigte Aufgabe mit Verlaufseintrag im ALTEN Format (ohne reference).
  const doneTask = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility)
    VALUES ('Alter Haken', 'done', ?, ?, 0, NULL, 5, 'all')
  `).run(TODAY, parent).lastInsertRowid);
  db.prepare('INSERT INTO task_completions (task_id, series_id, user_id, source) VALUES (?, ?, ?, NULL)')
    .run(doneTask, doneTask, kid);
  db.prepare("INSERT INTO reward_ledger (user_id, delta, type, task_id, created_at) VALUES (?, 5, 'earn', ?, ?)")
    .run(kid, doneTask, '2026-12-07T09:00:00Z');

  // Eine offene Serie, deren heutige Occurrence die System-Transition schliessen darf.
  const root = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility)
    VALUES ('Logopedia', 'done', ?, ?, 1, 'FREQ=DAILY', 10, 'all')
  `).run('2026-12-06', parent).lastInsertRowid);
  db.prepare('UPDATE tasks SET recurrence_series_id = ? WHERE id = ?').run(root, root);
  const occurrence = Number(db.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility,
      recurrence_origin_id, recurrence_series_id)
    VALUES ('Logopedia', 'open', ?, ?, 1, 'FREQ=DAILY', 10, 'all', ?, ?)
  `).run(TODAY, parent, root, root).lastInsertRowid);
  db.prepare('INSERT INTO task_assignments (task_id, user_id) VALUES (?, ?)').run(occurrence, kid);

  return { parent, kid, game, doneTask, root, occurrence };
}

test('295 -> 296 -> 297: Videogames- und Agente-Daten ueberleben, Reference kommt dazu', () => {
  const db = freshDatabase(295);
  assert.deepEqual(schemaVersions(db).slice(-1), [295], 'die Fixture startet auf dem Videogames-Stand');
  assert.equal(columns(db, 'task_completions').includes('reference'), false, '295 kennt die Spalte nicht');
  const ids = seed(db);

  migrate(db);

  assert.deepEqual(schemaVersions(db).slice(-3), [295, 296, 297], '296 und 297 sind gelaufen');
  assert.equal(columns(db, 'task_completions').includes('reference'), true);

  // Videogames: Zeile und Bewertung unveraendert, Fremdschluessel heil.
  assert.equal(db.prepare('SELECT title FROM videogames WHERE id = ?').get(ids.game).title, 'Sintetico');
  assert.equal(db.prepare('SELECT score FROM videogame_ratings WHERE game_id = ? AND user_id = ?').get(ids.game, ids.kid).score, 4);
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  // Agente: die neue Rolle ist erlaubt, bestehende Rollen sind unveraendert.
  assert.equal(db.prepare('SELECT family_role FROM users WHERE id = ?').get(ids.kid).family_role, 'other');
  const agent = Number(db.prepare(
    "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('yoshi','Yoshi','x','member','agent')",
  ).run().lastInsertRowid);
  assert.equal(db.prepare('SELECT family_role FROM users WHERE id = ?').get(agent).family_role, 'agent');

  // Der alte Verlaufseintrag bleibt lesbar und traegt keine Reference.
  const old = db.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(ids.doneTask);
  assert.ok(old);
  assert.equal(old.reference, null);
  assert.equal(old.source, null);

  // Die System-Transition schreibt die opake Reference auf 297.
  const out = applyLogopediaSystemCompletion({
    database: db,
    config: { seriesTaskId: ids.root, assigneeUserId: ids.kid },
    event: { sessionId: 'sess-upgrade-1', occurredOn: TODAY, completed: true },
    now: NOW,
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.reference, 'logopedia:sess-upgrade-1');
  const system = db.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(ids.occurrence);
  assert.equal(system.source, 'system');
  assert.equal(system.user_id, ids.kid);
  assert.equal(system.done_by_user_id, null);
  assert.equal(system.reference, 'logopedia:sess-upgrade-1');
  db.close();
});

test('296 -> 297: eine bereits initialisierte Datenbank bekommt nur noch 297', () => {
  const db = freshDatabase(296);
  const ids = seed(db);
  const before = db.prepare('SELECT version, applied_at FROM schema_migrations WHERE version IN (295, 296) ORDER BY version').all();

  migrate(db);

  assert.deepEqual(schemaVersions(db).slice(-2), [296, 297], 'nur 297 kommt dazu');
  assert.deepEqual(
    db.prepare('SELECT version, applied_at FROM schema_migrations WHERE version IN (295, 296) ORDER BY version').all(),
    before,
    '295/296 werden nicht erneut angewendet',
  );
  assert.equal(columns(db, 'task_completions').includes('reference'), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM videogame_ratings').get().n, 1);
  assert.equal(db.prepare('SELECT family_role FROM users WHERE id = ?').get(ids.kid).family_role, 'other');
  db.close();
});

test('ZURUECK: Backup-Kopie auf 297, altes Schreibmuster und Wiederherstellung ohne neuen Lauf (nicht: Start der alten Version)', () => {
  const dir = tempDir('yuvomi-logopedia-upgrade-');
  const file = path.join(dir, 'yuvomi.db');
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  migrate(db);
  const ids = seed(db);
  applyLogopediaSystemCompletion({
    database: db,
    config: { seriesTaskId: ids.root, assigneeUserId: ids.kid },
    event: { sessionId: 'sess-backup-1', occurredOn: TODAY, completed: true },
    now: NOW,
  });
  db.close();

  // "Backup": eine Dateikopie, wie sie vor einem Imagewechsel liegt.
  const backup = path.join(dir, 'backup.db');
  fs.copyFileSync(file, backup);

  // 1) Ein SCHREIBER, der `reference` nicht kennt (das alte Muster), liest und
  //    schreibt weiter. Das ist eine Aussage ueber das SCHEMA, nicht ueber den
  //    Start der alten Version: die vorige Revision verweigert den Start auf
  //    297 (siehe test:logopedia-rollback-guard und den Runbook-Abschnitt).
  const old = new Database(file);
  old.pragma('foreign_keys = ON');
  assert.deepEqual(old.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get(), { version: 297 });
  const legacyTask = Number(old.prepare(`
    INSERT INTO tasks (title, status, due_date, created_by, is_recurring, recurrence_rule, points, visibility)
    VALUES ('Legacy-Schreiber', 'done', ?, ?, 0, NULL, 1, 'all')
  `).run(TODAY, ids.parent).lastInsertRowid);
  old.prepare('INSERT INTO task_completions (task_id, series_id, user_id, source, completed_at) VALUES (?, ?, ?, NULL, ?)')
    .run(legacyTask, legacyTask, ids.kid, '2026-12-07T09:10:00Z');
  const legacyRow = old.prepare('SELECT * FROM task_completions WHERE task_id = ?').get(legacyTask);
  assert.ok(legacyRow, 'das alte Insert-Muster funktioniert auf 297');
  assert.equal(legacyRow.reference, null);
  // Und die Projektion mit actor_kind liest auch den alten Eintrag.
  const feed = old.prepare("SELECT CASE WHEN source = 'system' THEN 'system' WHEN source = 'caldav' THEN 'sync' ELSE 'human' END AS kind FROM task_completions WHERE task_id = ?").get(legacyTask);
  assert.equal(feed.kind, 'human');
  old.close();

  // 2) Wiederherstellung der Kopie: keine Migration laeuft erneut, Daten sind da.
  const restored = new Database(backup);
  restored.pragma('foreign_keys = ON');
  const applied = restored.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version);
  const beforeCount = applied.length;
  // `migrate` mit dem vollen Lauf darf nichts anwenden - dieselbe Bedingung, die
  // der Server beim Start stellt.
  migrate(restored);
  assert.equal(restored.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((row) => row.version).length, beforeCount);
  assert.equal(restored.prepare('SELECT reference FROM task_completions WHERE task_id = ?').get(ids.occurrence).reference, 'logopedia:sess-backup-1');
  assert.deepEqual(restored.pragma('foreign_key_check'), []);
  restored.close();
});
