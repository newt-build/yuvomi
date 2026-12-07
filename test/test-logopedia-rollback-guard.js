/**
 * Test: Der Start-Riegel der VORIGEN Revision gegen ein neueres Schema
 *       (AG-52, item 42 - Rollback-Qualifikation)
 *
 * Zweck: Die Rollback-Aussage im Runbook haengt an einer Tatsache, die nicht im
 *        Schema-Test steht: startet die vorige Revision (main 5483bb1f, kennt
 *        bis 296) auf einer Datenbank, die 297 traegt? Der echte Startpfad sagt
 *        NEIN - `init()` in server/db.js liest `schema_migrations` und bricht
 *        ab, wenn eine Migration unbekannt ist. Diese Suite prueft den Riegel
 *        am LAUFENDEN Code (der bis 297 kennt) mit einer synthetischen 298:
 *
 *          1. eine regulaere Datenbank (hier 297) wird gestartet;
 *          2. eine Datenbank mit einer unbekannten Migration (298) wird mit
 *             `[DB] This database was written by a newer Yuvomi ...` abgelehnt,
 *             der Prozess endet mit Code 1;
 *          3. DB_ALLOW_NEWER_SCHEMA=1 ist der ausdrueckliche Notfallschalter: er
 *             startet, protokolliert aber die Warnung;
 *          4. ein Backup mit unbekannter Migration wird von `checkBackupFile()`
 *             mit `backup_newer_version` abgelehnt, ein regulaeres angenommen.
 *
 *        Dass die VORIGE Revision (5483bb1f) sich genauso verhaelt, wurde
 *        zusaetzlich von Hand mit IHRER Quelle und ihrem echten server/index.js
 *        gemessen (siehe docs/family/logopedia-system-completion.md, Abschnitt
 *        Rollback): 296 startet, 297/298 werden mit exit 1 abgelehnt, 297 nur
 *        mit DB_ALLOW_NEWER_SCHEMA=1 und Warnung, ein 297-Backup wird als
 *        `backup_newer_version` abgelehnt. Diese Suite kann die alte Quelle
 *        nicht mitbringen (CI klont flach), deshalb prueft sie denselben
 *        Riegel am laufenden Code und die Dokumentation haelt den Lauf fest.
 *
 * Ausfuehren: npm run test:logopedia-rollback-guard
 */
// @ts-nocheck - Fixture-Suite mit Kindprozessen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, migrate } from '../server/db.js';
import { tempDir } from './tmp-dir.js';

const ENTRY = path.join(process.cwd(), 'server/db.js');

function buildDatabase(file, { futureMigration = null } = {}) {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  db.prepare("INSERT INTO users (username, display_name, password_hash, role) VALUES ('p','P','x','admin')").run();
  db.exec("INSERT INTO tasks (title, status, created_by) VALUES ('T','done',1)");
  db.exec('INSERT INTO task_completions (task_id, series_id, user_id) VALUES (1, 1, 1)');
  if (futureMigration !== null) {
    db.prepare('INSERT INTO schema_migrations (version, description) VALUES (?, ?)')
      .run(futureMigration, 'synthetic future migration (fixture)');
  }
  db.close();
}

function runChild(script, env = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      DB_ENCRYPTION_AUTO_KEY: 'false',
      SESSION_SECRET: 'rollback-guard-fixture-secret-32chars',
      ...env,
    },
  });
}

const INIT = `
const m = await import(${JSON.stringify(ENTRY)});
try {
  const db = m.init();
  console.log('INIT_OK schema ' + m.currentVersion());
  db.close();
} catch (error) {
  console.error('INIT_REFUSED ' + error.message);
  process.exit(1);
}
`;

const CHECK_BACKUP = `
const m = await import(${JSON.stringify(ENTRY)});
try {
  console.log('BACKUP_ACCEPTED ' + m.checkBackupFile(process.argv[1]));
} catch (error) {
  console.log('BACKUP_REFUSED ' + (error.reason || '-') + ' ' + error.message);
}
`;

test('Start: eine regulaere Datenbank startet, eine unbekannte Migration nicht', () => {
  const dir = tempDir('yuvomi-logopedia-rollback-');
  const current = path.join(dir, 'db-current.sqlite');
  const future = path.join(dir, 'db-future.sqlite');
  buildDatabase(current);
  buildDatabase(future, { futureMigration: 298 });

  const ok = runChild(INIT, { DB_PATH: current });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /INIT_OK schema \d+/);

  const refused = runChild(INIT, { DB_PATH: future });
  assert.equal(refused.status, 1, 'die aeltere/neuere Revision startet auf einem unbekannten Schema NICHT');
  assert.match(refused.stderr, /written by a newer Yuvomi/);
  assert.match(refused.stderr, /not supported/);
  assert.match(refused.stderr, /restore the backup taken before that update/);
});

test('Notfallschalter: DB_ALLOW_NEWER_SCHEMA=1 startet nur mit ausdruecklicher Warnung', () => {
  const dir = tempDir('yuvomi-logopedia-rollback-allow-');
  const future = path.join(dir, 'db-future.sqlite');
  buildDatabase(future, { futureMigration: 298 });

  const allowed = runChild(INIT, { DB_PATH: future, DB_ALLOW_NEWER_SCHEMA: '1' });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stderr, /Started anyway because DB_ALLOW_NEWER_SCHEMA is set/);
  assert.match(allowed.stderr, /can be lost on the next update/);
  assert.match(allowed.stdout, /INIT_OK schema/);
});

test('Backup: ein neueres Backup wird abgelehnt, ein regulaeres angenommen', () => {
  const dir = tempDir('yuvomi-logopedia-rollback-backup-');
  const current = path.join(dir, 'backup-current.sqlite');
  const future = path.join(dir, 'backup-future.sqlite');
  buildDatabase(current);
  buildDatabase(future, { futureMigration: 298 });

  const accept = runCheckBackup(current);
  assert.match(accept.stdout, /BACKUP_ACCEPTED \d+/, accept.stdout + accept.stderr);

  const refuse = runCheckBackup(future);
  assert.match(refuse.stdout, /BACKUP_REFUSED backup_newer_version/, refuse.stdout + refuse.stderr);
  assert.match(refuse.stdout, /written by a newer Yuvomi/, refuse.stdout);
});

function runCheckBackup(file) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', CHECK_BACKUP, file], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      DB_PATH: ':memory:',
      DB_ENCRYPTION_AUTO_KEY: 'false',
      SESSION_SECRET: 'rollback-guard-fixture-secret-32chars',
    },
  });
}
