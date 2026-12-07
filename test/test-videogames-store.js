/**
 * Modul: Videogiochi - Store (Migration 295)
 * Zweck: die Regeln der Tabelle ohne HTTP: Zustaende, Presets, Gradimento
 *        (UPSERT, letzter gewinnt), die Ableitung "Storia abbandonata", das
 *        Filterverhalten inklusive Wunschliste und die Badge-Regel.
 * Ausfuehren: npm run test:videogames-store
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3-multiple-ciphers';

// server/db.js OEFFNET beim Import die Datenbank; die Suite braucht nur die
// MIGRATIONS-Liste. Ohne diese Zeile legte der Import eine Datei im Repo an.
process.env.DB_PATH = ':memory:';

import { randomUUID } from 'node:crypto';

const { MIGRATIONS } = await import('../server/db.js');
const store = await import('../server/services/videogames-store.js');

function migrated() {
  const database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY, description TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );
  `);
  for (const migration of MIGRATIONS) {
    if (typeof migration.up === 'function') migration.up(database);
    else database.exec(migration.up);
    if (typeof migration.afterUp === 'function') migration.afterUp(database);
    database.prepare('INSERT INTO schema_migrations (version, description) VALUES (?, ?)')
      .run(migration.version, migration.description);
  }
  const person = (name) => Number(database.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES (?, ?, 'x', 'member', 'child') RETURNING id
  `).get(`vg-${name}-${randomUUID()}`, name).id);
  return { database, lea: person('Lea'), max: person('Max') };
}

test('ein Spiel kommt pausiert ohne Angaben an und ist "da completare"', () => {
  const { database } = migrated();
  const game = store.createGame(database, { title: 'Catan' });
  assert.equal(game.status, 'paused');
  assert.equal(game.casual, 0);
  assert.equal(game.story, 0);
  assert.equal(store.needsDetails(game), true);
  assert.equal(store.listGames(database)[0].needs_details, true);
});

test('ein Spiel in corso verlangt Spieler UND eine Modalitaet', () => {
  const { database } = migrated();
  assert.throws(() => store.createGame(database, { title: 'Catan', status: 'active' }), /giocatori/i);
  assert.throws(() => store.createGame(database, { title: 'Catan', status: 'active', preset: '2' }), /modalita/i);
  const game = store.createGame(database, { title: 'Catan', status: 'active', preset: '3-4', casual: true });
  assert.equal(game.players_min, 3);
  assert.equal(game.players_max, 4);
  assert.equal(game.status, 'active');
});

test('die Presets der Kiosk-Spalte sind die vier der Spec', () => {
  assert.deepEqual(store.presetKeys(), ['1', '2', '3-4', '5+']);
  assert.deepEqual(store.playersOf({ preset: '5+' }), { min: 5, max: 99 });
  assert.throws(() => store.playersOf({ preset: '7' }), /giocatori/i);
});

test('Gradimento: UPSERT je Person, der letzte gewinnt, Durchschnitt in der Liste', () => {
  const { database, lea, max } = migrated();
  const game = store.createGame(database, { title: 'Catan', casual: true });
  store.rate(database, game.id, lea, 4);
  const afterMax = store.rate(database, game.id, max, 2);
  assert.equal(afterMax.rating_count, 2);
  assert.equal(afterMax.rating_average, 3);
  store.rate(database, game.id, lea, 5);
  const list = store.listGames(database, { viewerId: lea });
  assert.equal(list[0].rating_count, 2, 'kein zweites Votum fuer dieselbe Person');
  assert.equal(list[0].rating_average, 3.5);
  assert.equal(list[0].my_rating, 5);
  assert.throws(() => store.rate(database, game.id, lea, 6), /1 a 5/i);
  assert.throws(() => store.rate(database, game.id, lea, 0), /1 a 5/i);
});

test('"Storia abbandonata" beendet ein reines Story-Spiel, nicht ein Casual-Spiel', () => {
  const { database } = migrated();
  const storyGame = store.createGame(database, { title: 'Mystery', story: true, preset: '2' });
  assert.equal(storyGame.story_state, 'not_started');
  const ended = store.setStoryState(database, storyGame.id, 'abandoned');
  assert.equal(ended.status, 'abandoned');
  const casualGame = store.createGame(database, { title: 'Party', casual: true, story: true, preset: '2' });
  assert.equal(store.setStoryState(database, casualGame.id, 'abandoned').status, 'paused');
});

test('Modi und Spieler bleiben symmetrisch', () => {
  const { database } = migrated();
  const game = store.createGame(database, { title: 'Catan', casual: true });
  const both = store.setModes(database, game.id, { casual: true, story: true });
  assert.equal(both.story_state, 'not_started');
  const players = store.setPlayers(database, game.id, { preset: '2' });
  assert.deepEqual([players.players_min, players.players_max], [2, 2]);
  // Eine Story-Bestaetigung ohne Story raeumt den Zustand ab.
  const noStory = store.setModes(database, game.id, { story: false });
  assert.equal(noStory.story_state, null);
});

test('die Wunschliste faellt aus jeder Liste, ausser der Admin fragt danach', () => {
  const { database } = migrated();
  const owned = store.createGame(database, { title: 'Catan', casual: true });
  const wished = store.createGame(database, { title: 'Wunsch', wishlist: true });
  const visible = store.listGames(database).map((game) => game.id);
  assert.deepEqual(visible, [owned.id]);
  const withWishlist = store.listGames(database, { includeWishlist: true }).map((game) => game.id);
  assert.deepEqual(withWishlist.sort(), [owned.id, wished.id].sort());
});

test('der Kiosk darf ein Wunschspiel nicht anfassen', () => {
  const { database } = migrated();
  const wished = store.createGame(database, { title: 'Wunsch', wishlist: true });
  for (const action of [
    () => store.setStatus(database, wished.id, 'paused'),
    () => store.setModes(database, wished.id, { casual: true }),
    () => store.setPlayers(database, wished.id, { preset: '1' }),
    () => store.rate(database, wished.id, 1, 5),
  ]) {
    assert.throws(action, /wishlist/i);
  }
});

test('Filter: status mehrfach, Modalitaet, Spielerzahl und Suche', () => {
  const { database } = migrated();
  store.createGame(database, { title: 'Catan', status: 'active', preset: '3-4', casual: true });
  store.createGame(database, { title: 'Mystery', status: 'paused', preset: '2', story: true });
  store.createGame(database, { title: 'Alte Party', status: 'abandoned', preset: '5+', casual: true });
  assert.deepEqual(store.listGames(database, { statuses: ['active'] }).map((g) => g.title), ['Catan']);
  assert.deepEqual(store.listGames(database, { mode: 'story' }).map((g) => g.title), ['Mystery']);
  assert.deepEqual(store.listGames(database, { players: '5+' }).map((g) => g.title), ['Alte Party']);
  assert.deepEqual(store.listGames(database, { q: 'part' }).map((g) => g.title), ['Alte Party']);
});

test('Loeschen nimmt die Gradimenti mit (Fremdschluessel, ON DELETE CASCADE)', () => {
  const { database, lea } = migrated();
  const game = store.createGame(database, { title: 'Catan', casual: true });
  store.rate(database, game.id, lea, 5);
  store.deleteGame(database, game.id);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM videogame_ratings WHERE game_id = ?').get(game.id).n, 0);
});
