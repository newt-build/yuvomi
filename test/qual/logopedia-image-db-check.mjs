// @ts-nocheck - laeuft IM Image gegen die dort installierte SQLite-Bindung.
/**
 * Modul: Prueft eine gemountete Datenbank INNERHALB des Images (AG-52, item 42)
 * Zweck: Nach dem Start der Runtime-Stage belegen, dass das Bild die Daten und
 *        die Migrationen richtig behandelt hat:
 *
 *          - hoechste Migrationsversion ist 297 (kein zurueck, keine Luecke);
 *          - 295/296/297 stehen GENAU einmal in `schema_migrations`;
 *          - das Agente-Profil (`family_role = 'agent'`) der synthetischen DB
 *            ist unveraendert vorhanden (Agente #6 bleibt erhalten);
 *          - das Videospiel und seine personenbezogene Bewertung sind da;
 *          - `task_completions.reference` existiert; im 297-Fall traegt der
 *            Eintrag die opake Referenz, im 296-Fall bleibt sie NULL;
 *          - `PRAGMA foreign_key_check` ist leer.
 *
 * Wird per `docker exec ... node --input-type=module -e "$(cat …)"` gefahren und
 * druckt ein JSON. Kein Netz, keine echten Daten.
 */
import { createRequire } from 'node:module';

// Aus dem Image, nicht aus dem Checkout: geprueft wird, was die Runtime-Stage
// mitbringt.
const appDir = process.env.QUAL_APP_DIR || '/app';
const require = createRequire(`${appDir}/`);
const Database = require('better-sqlite3-multiple-ciphers');

const file = process.env.DB_PATH || '/data/yuvomi.db';
const db = new Database(file, { readonly: true, fileMustExist: true });
const one = (sql, ...params) => db.prepare(sql).get(...params);
const all = (sql, ...params) => db.prepare(sql).all(...params);

const version = one('SELECT MAX(version) AS v FROM schema_migrations').v;
const migrations = all('SELECT version FROM schema_migrations WHERE version >= 295 ORDER BY version').map((row) => row.version);
const duplicateMigrations = migrations.filter((value, index) => migrations.indexOf(value) !== index);
const columns = all("SELECT name FROM pragma_table_info('task_completions')").map((row) => row.name);
const agent = one("SELECT username, family_role FROM users WHERE family_role = 'agent'");
const game = one('SELECT title FROM videogames LIMIT 1');
const rating = one('SELECT score FROM videogame_ratings LIMIT 1');
const hasReferenceColumn = columns.includes('reference');
const completion = hasReferenceColumn
  ? one('SELECT task_id, reference FROM task_completions ORDER BY id LIMIT 1')
  : one('SELECT task_id FROM task_completions ORDER BY id LIMIT 1');
const violations = all('PRAGMA foreign_key_check');

// Der 296-Fall wird beim Start auf 297 gehoben; sein ALTER Verlaufseintrag darf
// KEINE Referenz bekommen (kein Backfill). Der 297-Fall traegt sie schon.
const expectedReference = process.env.QUAL_EXPECT_REFERENCE ?? 'logopedia:sess-qual-db';
const result = {
  file,
  version,
  migrations,
  duplicateMigrations,
  hasReferenceColumn,
  agent: agent ?? null,
  game: game ?? null,
  rating: rating ?? null,
  completion: completion ?? null,
  expectedReference,
  foreignKeyViolations: violations.length,
};
db.close();

const problems = [];
if (version !== 297) problems.push(`version ${version} statt 297`);
if (JSON.stringify(migrations) !== JSON.stringify([295, 296, 297])) problems.push(`Migrationen ${migrations.join(',')}`);
if (duplicateMigrations.length) problems.push(`doppelt: ${duplicateMigrations.join(',')}`);
if (!result.hasReferenceColumn) problems.push('task_completions.reference fehlt');
if (!agent || agent.family_role !== 'agent') problems.push('Agente-Profil fehlt');
if (!game || !rating) problems.push('Videospiel/Bewertung fehlt');
if (violations.length) problems.push(`${violations.length} Fremdschluesselverletzungen`);
const actualReference = result.completion?.reference ?? null;
if (expectedReference === '') {
  if (actualReference !== null) problems.push(`Bestandszeile traegt unerwartet eine Referenz (${actualReference})`);
} else if (actualReference !== expectedReference) {
  problems.push(`Referenz des Verlaufseintrags ist ${String(actualReference)} statt ${expectedReference}`);
}

process.stdout.write(`${JSON.stringify({ ...result, problems }, null, 2)}\n`);
if (problems.length) process.exitCode = 1;
