/**
 * Modul: Videogiochi - Import der alten CSV
 * Zweck: die Zuordnung der Alt-Zustaende, die Spielerzahl aus
 *        `local_players_max`, die drei Notiz-Zeilen und die Idempotenz - an
 *        einer ERFUNDENEN CSV (keine Familiendaten im Repository), plus ein
 *        trockener CLI-Lauf gegen eine temporaere Datei.
 * Ausfuehren: npm run test:videogames-import
 */
// server/db.js oeffnet beim Import; die Suite setzt den Pfad VOR allen Imports.
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { tempDir } from './tmp-dir.js';

const { parseCsv, playersFromLegacy, statusFromLegacy, notesFromLegacy, planImport } =
  await import('../scripts/import-videogames.mjs');

const CSV = [
  'title,owned,library_status,experience_status,genres,local_players_max,current_interest_score,current_family_fit_score,current_priority_score,family_notes,advisor_summary',
  // DER BEFUND VOM 2026-12-07: keep_core/installed MIT Spielerzahl. Der Import
  // setzt trotzdem `paused`; `active` verlangt eine Modalitaet, die er nicht
  // erfindet.
  'Catan,t,installed,played,Strategy,4,5,4,3,"Scatola rotta, Karten fehlen",Buon per la famiglia',
  'Zug um Zug,t,keep_core,played,Strategy,4,4,4,3,,',
  'Mystery,t,keep_core,,Adventure,,4,3,2,,',
  'Altes Party,t,archived,played,Party,8,2,2,1,,',
  'Wunsch,f,wishlist,never_tried,Puzzle,1,5,5,5,,',
  '"Spiel, mit Komma",t,remove,,Party,2,1,1,1,,',
].join('\n');

test('CSV: Anfuehrungszeichen, Kommas und doppelte Quotes', () => {
  const rows = parseCsv('a,b\n"x, y","sag ""hallo"""\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'sag "hallo"']]);
});

test('Spielerzahl kommt aus local_players_max, sonst keine Angabe', () => {
  assert.deepEqual(playersFromLegacy('4'), { min: 1, max: 4 });
  assert.deepEqual(playersFromLegacy(''), { min: null, max: null });
  assert.deepEqual(playersFromLegacy('0'), { min: null, max: null });
  assert.deepEqual(playersFromLegacy('500'), { min: 1, max: 99 });
});

test('die Alt-Zustaende werden gemappt, nie auf "in corso"', () => {
  // AUCH MIT SPIELERZAHL KEIN `active`: das ist der blockierende Befund.
  const installed = statusFromLegacy({ library_status: 'installed', local_players_max: '4' });
  assert.equal(installed.status, 'paused');
  assert.equal(installed.note, 'era installed');
  const core = statusFromLegacy({ library_status: 'keep_core', local_players_max: '2' });
  assert.equal(core.status, 'paused');
  assert.equal(core.note, 'era keep_core');
  for (const library of ['archived', 'remove', 'try_before_removing']) {
    assert.equal(statusFromLegacy({ library_status: library }).status, 'paused', library);
  }
  assert.equal(statusFromLegacy({ library_status: 'wishlist' }).status, 'wished');
  assert.equal(statusFromLegacy({ owned: 'f', library_status: 'installed' }).status, 'wished');
});

test('die Notizen tragen Familie, Legacy-Zahlen und den Berater', () => {
  const notes = notesFromLegacy({
    family_notes: 'Scatola rotta', current_interest_score: '5', current_family_fit_score: '4',
    current_priority_score: '3', experience_status: 'played', advisor_summary: 'Buono',
  }, 'era installed');
  assert.match(notes, /^Scatola rotta/);
  assert.match(notes, /Legacy \(svago\.videogames, ago 2026\): interesse 5\/5 · fit famiglia 4\/5 · priorità 3\/5 · stato played/);
  assert.match(notes, /Consulente: Buono/);
  assert.match(notes, /era installed/);
});

test('der Plan laesst Modalitaeten leer und setzt NIE "in corso"', () => {
  const plan = planImport(parseCsv(CSV));
  assert.equal(plan.length, 6);
  assert.deepEqual(plan.filter((entry) => entry.status === 'active'), [], 'keine Zeile wird aktiv importiert');
  const byTitle = Object.fromEntries(plan.map((entry) => [entry.title, entry]));
  assert.equal(byTitle.Catan.status, 'paused');
  assert.match(byTitle.Catan.notes, /era installed/);
  assert.deepEqual([byTitle.Catan.players_min, byTitle.Catan.players_max], [1, 4]);
  assert.equal(byTitle.Catan.casual, 0);
  assert.equal(byTitle.Catan.story, 0, 'keine Modalitaet wird geraten');
  assert.equal(byTitle['Zug um Zug'].status, 'paused', 'keep_core mit Spielerzahl bleibt pausiert');
  assert.match(byTitle['Zug um Zug'].notes, /era keep_core/);
  assert.equal(byTitle.Mystery.status, 'paused');
  assert.match(byTitle.Mystery.notes, /era keep_core/);
  assert.equal(byTitle['Altes Party'].status, 'paused');
  assert.equal(byTitle.Wunsch.status, 'wished');
  assert.equal(byTitle['Spiel, mit Komma'].status, 'paused');
});

/** Eine migrierte In-Memory-DB fuer den echten Schreibweg (wie test:videogames-store). */
async function migratedDatabase() {
  const { MIGRATIONS } = await import('../server/db.js');
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(`CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY, description TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
  );`);
  for (const migration of MIGRATIONS) {
    if (typeof migration.up === 'function') migration.up(database);
    else database.exec(migration.up);
    if (typeof migration.afterUp === 'function') migration.afterUp(database);
    database.prepare('INSERT INTO schema_migrations (version, description) VALUES (?, ?)')
      .run(migration.version, migration.description);
  }
  return database;
}

test('der ganze Plan laesst sich schreiben: keine Zeile faellt an der Modalitaet durch', async () => {
  // DIE EIGENTLICHE ZUSAGE DES FIXES: der Plan aus der echten Alt-CSV wird
  // Zeile fuer Zeile durch `createGame()` geschrieben - auch die
  // keep_core/installed-Zeilen MIT Spielerzahl, die vorher mit
  // `videogame_modes_required` abbrachen und die ganze Transaktion zurueckrollten.
  const { createGame } = await import('../server/services/videogames-store.js');
  const database = await migratedDatabase();
  const plan = planImport(parseCsv(CSV));
  for (const entry of plan) {
    const game = createGame(database, entry);
    assert.equal(game.status, entry.status, entry.title);
    assert.equal(game.casual, 0);
    assert.equal(game.story, 0);
    assert.equal(game.status === 'active', false, `${entry.title} ist nicht aktiv`);
  }
  const rows = database.prepare('SELECT title, status, players_min, players_max FROM videogames ORDER BY title').all();
  assert.equal(rows.length, plan.length);
  assert.deepEqual(rows.filter((row) => row.status === 'active'), []);
  const zug = rows.find((row) => row.title === 'Zug um Zug');
  assert.deepEqual([zug.status, zug.players_min, zug.players_max], ['paused', 1, 4]);
});

test('--dry-run schreibt nichts und meldet den Plan', () => {
  const dir = tempDir('videogames-import-');
  const file = join(dir, 'old.csv');
  writeFileSync(file, CSV);
  // Der Kindprozess ist ein PROGRAMM, kein Testlauf: NODE_TEST_CONTEXT aus der
  // Umgebung nehmen, sonst haelt das Skript sich fuer einen Import.
  const env = { ...process.env, DB_PATH: ':memory:' };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['scripts/import-videogames.mjs', '--file', file, '--dry-run'], {
    encoding: 'utf8', env,
  });
  assert.equal(run.status, 0, run.stderr);
  const from = run.stdout.indexOf('{');
  const summary = JSON.parse(run.stdout.slice(from, run.stdout.lastIndexOf('}') + 1));
  assert.equal(summary.total, 6);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.inserted, 0);
  assert.equal(summary.active, 0, 'der trockene Lauf meldet keine aktive Zeile');
  assert.match(run.stdout, /nichts geschrieben/);
});
