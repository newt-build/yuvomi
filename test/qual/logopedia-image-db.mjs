// @ts-nocheck - Qualifikations-Harness: synthetische Fixtures und HTTP-Handles, kein Produktionspfad.
/**
 * Modul: Synthetische Datenbanken fuer die Image-Qualifikation (AG-52, item 42)
 * Zweck: Zwei Kopien bauen, an denen die Runtime-Stage des Images den
 *        Upgrade-Pfad zeigen muss:
 *
 *          - `296`: der Stand VOR dieser PR (Videogames 295, Agente 296), mit
 *            einem Agente-Profil (family_role = 'agent'), einem Spiel, einer
 *            Bewertung, einer Aufgabe und einem Verlaufseintrag OHNE
 *            `reference`;
 *          - `297`: derselbe Inhalt nach 297, der Verlaufseintrag traegt die
 *            opake Referenz.
 *
 *        KEINE echten Daten: Nutzernamen, Titel und IDs sind synthetisch, das
 *        Ergebnis liegt in einem temporaeren Verzeichnis des Runners.
 *
 * Benutzung: `node test/qual/logopedia-image-db.mjs <zielverzeichnis> <296|297>`
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';

const [outDir, mode] = process.argv.slice(2);
if (!outDir || !['296', '297'].includes(mode)) {
  console.error('usage: logopedia-image-db.mjs <dir> <296|297>');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

// Die Migrationen kommen aus dem GEPRUEFTEN Checkout (dieses Repo); die DB
// selbst ist synthetisch und liegt ausserhalb des Repos. `:memory:` verhindert,
// dass der Import von db.js eine echte yuvomi.db im Repo anlegt.
process.env.DB_PATH = ':memory:';
const { MIGRATIONS, migrate } = await import(pathToFileURL(path.resolve('server/db.js')).href);
const file = path.join(outDir, 'yuvomi.db');
const db = new Database(file);
db.pragma('foreign_keys = ON');
const cap = Number(mode);
migrate(db, MIGRATIONS.filter((migration) => migration.version <= cap));
db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', 'Europe/Rome')").run();
const parent = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('qualparent','Qual Parent','x','admin')",
).run().lastInsertRowid);
const kid = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('qualkid','Qual Kid','x','member','child')",
).run().lastInsertRowid);
const agent = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role, family_role) VALUES ('qualyoshi','Qual Yoshi','x','member','agent')",
).run().lastInsertRowid);
db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(kid);
db.exec("INSERT INTO videogames (title, status, casual, story) VALUES ('Qual Game','paused',1,0)");
db.exec("INSERT INTO videogame_ratings (game_id, user_id, score, updated_at) VALUES (1, 1, 4, '2026-12-07T09:00:00Z')");
const task = Number(db.prepare(`
  INSERT INTO tasks (title, status, due_date, created_by, points, visibility)
  VALUES ('Qual Task', 'done', '2026-12-07', ?, 5, 'all')
`).run(parent).lastInsertRowid);
db.prepare('INSERT INTO task_completions (task_id, series_id, user_id) VALUES (?, ?, ?)').run(task, task, kid);
if (mode === '297') {
  db.prepare('UPDATE task_completions SET reference = ? WHERE task_id = ?').run('logopedia:sess-qual-db', task);
}

const summary = {
  mode,
  file,
  version: db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v,
  users: { parent, kid, agent },
  task,
  reference: mode === '297'
    ? db.prepare('SELECT reference FROM task_completions WHERE task_id = ?').get(task).reference
    : null,
};
db.close();
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
