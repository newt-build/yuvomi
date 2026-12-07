/**
 * Modul: Beweis-Nachzügler für die Agenten-Rolle (Family #49)
 * Zweck: Drei Schutzstellen aus PR #6 waren im Code richtig, aber keine Suite
 *        hielt sie fest - die Mutation blieb grün. Diese Suite schreibt genau
 *        die fehlenden Beweise, ohne Verhalten zu ändern:
 *
 *          1. Der Capability-Standard eines Agenten ist auf BEIDEN Seiten
 *             `none`: der Server (`resolvePermissions`) und die Matrix, die
 *             der Admin für dieselbe Rolle sieht, in EINEM Test. Eine
 *             spaetere UI-Abweichung macht ihn rot.
 *          2. Ein alter Betreuungs-Verweis auf einen Agenten erzeugt keine
 *             Vorteile: weder Fasten-Einsicht noch Medikamenten-Erinnerung
 *             noch Vorsorge-Zeile. Geprueft wird das Verhalten der Funktionen,
 *             nicht das Vorhandensein einer SQL-Zeile.
 *          3. Eine korrupte Zeile `role='admin'` + `family_role='agent'` ist
 *             auch ueber eine SITZUNG kein Admin: HTTP-POST auf /auth/users
 *             mit Session (kein Token) endet 403.
 *
 *        Alle Fixtures sind synthetisch (`agent-probe`, `Probe`), die DB ist
 *        in-memory.
 * Ausführen: npm run test:agent-role-coverage
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'agent-role-coverage-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
// @ts-expect-error the driver's package exports do not resolve its .d.ts (TS7016)
import Database from 'better-sqlite3-multiple-ciphers';

const dbmod = await import('../server/db.js');
const { MIGRATIONS, migrate } = dbmod;
const { resolvePermissions, permissionCatalog, PERMISSION_CAPABILITIES } = await import('../server/permissions.js');
const { getFastingState } = await import('../server/services/fasting.js');
const { processDueMedications } = await import('../server/services/medication-scheduler.js');
const { syncPreventionRemindersForSubject } = await import('../server/services/prevention-reminders.js');
const { router: authRouter, sessionMiddleware } = await import('../server/auth.js');

/** Frische migrierte In-Memory-DB je Test; keine geteilte Fixture. */
function freshDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  return db;
}

/** @param {Database} db @param {string} username @param {string} familyRole */
function seedUser(db, username, familyRole) {
  return Number(db.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES (?, ?, 'x', 'member', ?)
  `).run(username, username, familyRole).lastInsertRowid);
}

/** @param {Database} db @param {string} subjectType @param {string} subjectId @param {string} type @param {string} key @param {string} access */
function grant(db, subjectType, subjectId, type, key, access) {
  db.prepare(`
    INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
    VALUES (?, ?, ?, ?, ?)
  `).run(subjectType, subjectId, type, key, access);
}

// ---------------------------------------------------------------------------
// Minimales Blatt fuer render(): jede gefragte Flaeche schreibt Markup mit.
// (Dieselbe Bauart wie test-permission-sheet-ui.js, hier bewusst klein.)
// ---------------------------------------------------------------------------
function fakeSheet() {
  /** @type {Map<string, any>} */
  const parts = new Map();
  /** @param {string} sel */
  const part = (sel) => {
    if (!parts.has(sel)) {
      parts.set(sel, {
        html: '', nodes: [], disabled: false, hidden: false,
        /** @param {...any} nodes */
        replaceChildren(...nodes) { this.html = ''; this.nodes = nodes; },
        /** @param {string} _pos @param {string} markup */
        insertAdjacentHTML(_pos, markup) { this.html += markup; },
        addEventListener() {},
        /** @param {string} inner */
        querySelector: (inner) => part(inner),
        querySelectorAll: () => [],
      });
    }
    return parts.get(sel);
  };
  return {
    parts,
    replaceChildren() {},
    insertAdjacentHTML() {},
    /** @param {string} sel */
    querySelector: (sel) => (sel.startsWith('#') ? part(sel) : null),
    querySelectorAll: () => [],
  };
}

// ---------------------------------------------------------------------------
// 1. Capability-Standard: Server und Admin-Matrix in einem Test
// ---------------------------------------------------------------------------
test('agent capability default is none on the server and in the admin matrix for the same role', async () => {
  const db = freshDb();
  const agent = seedUser(db, 'agent-probe', 'agent');

  const resolved = resolvePermissions(db, { id: agent, role: 'member', family_role: 'agent' });
  assert.equal(resolved.admin, false, 'ein Agent ist kein Admin');
  for (const item of PERMISSION_CAPABILITIES) {
    assert.equal(resolved.capabilities[item.key], 'none', `Server-Capability ${item.key}`);
  }

  // Dieselbe Identitaet in der Verwaltung: Rolle 'agent' steht vorne und wird
  // beim Rendern geladen. Der Katalog kommt vom Server, nicht aus dem Test.
  const catalog = /** @type {any} */ (permissionCatalog());
  catalog.roles = ['agent', ...catalog.roles.filter((/** @type {string} */ role) => role !== 'agent')];
  catalog.members = [];
  /** @type {string[]} */
  const asked = [];
  /** @type {any} */ (globalThis).__apiStub = {
    /** @param {string} url */
    get: async (url) => {
      asked.push(url);
      if (url === '/permissions/catalog') return { data: catalog };
      return { data: { modules: {}, widgets: {}, capabilities: {} } };
    },
  };
  const g = /** @type {any} */ (globalThis);
  const hadWindow = 'window' in g;
  const prevWindow = g.window;
  g.window ??= {};
  try {
    const { render } = await import('../public/settings/pages/admin-permissions.js');
    const sheet = fakeSheet();
    await render(sheet, { user: { role: 'admin' } });
    assert.ok(asked.includes('/permissions/role/agent'), 'die Matrix laedt die Rolle agent');

    const html = sheet.parts.get('#perm-matrix')?.html ?? '';
    for (const item of PERMISSION_CAPABILITIES) {
      const row = html.match(new RegExp(`data-group="capability:${item.key}"[\\s\\S]*?<option value="([^"]+)" selected>`));
      assert.ok(row, `UI-Zeile fuer ${item.key} fehlt`);
      assert.equal(row[1], resolved.capabilities[item.key],
        `UI und Server muessen fuer ${item.key} denselben Standard zeigen`);
    }
  } finally {
    delete g.__apiStub;
    if (hadWindow) g.window = prevWindow; else delete g.window;
  }
  db.close();
});

// ---------------------------------------------------------------------------
// 2a. Fasten: ein alter Grant mit Agent auf einer Seite zaehlt nicht
// ---------------------------------------------------------------------------
test('legacy fasting grant with an agent on either side grants no managed-person view', () => {
  const db = freshDb();
  const human = seedUser(db, 'probe-human', 'parent');
  const agent = seedUser(db, 'agent-probe', 'agent');
  // Ausdrueckliche Freigaben (Profil, kein Standard): Agent darf Health
  // sehen und Fasten nutzen. Der Grant ist der alte, direkte DB-Verweis.
  grant(db, 'role', 'agent', 'module', 'health', 'read');
  grant(db, 'role', 'agent', 'capability', 'health_use_fasting', 'allow');

  const addPrivateFast = (/** @type {number} */ userId) => db.prepare(`
    INSERT INTO health_fasts (user_id, start_at, end_at, start_tzid, visibility)
    VALUES (?, '2026-06-14T20:00:00Z', '2026-06-15T12:00:00Z', 'UTC', 'private')
  `).run(userId);
  addPrivateFast(human);
  addPrivateFast(agent);

  db.prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(human, agent);
  db.prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(agent, human);

  const asCaregiver = getFastingState(db, { id: agent }, human);
  assert.equal(asCaregiver.history.length, 0,
    'ein Agent als Betreuer sieht kein privates Fasten des Menschen');

  const asSubject = getFastingState(db, { id: human }, agent);
  assert.equal(asSubject.history.length, 0,
    'ein Mensch als Betreuer sieht kein privates Fasten des Agenten');
  db.close();
});

// ---------------------------------------------------------------------------
// 2b. Medikamente: ein Agent als Betreuer bekommt keine Erinnerung
// ---------------------------------------------------------------------------
test('medication reminders go to the owner, never to a legacy agent caregiver', async () => {
  const db = freshDb();
  const owner = seedUser(db, 'probe-human', 'parent');
  const agent = seedUser(db, 'agent-probe', 'agent');
  grant(db, 'role', 'agent', 'module', 'health', 'read');
  db.prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(owner, agent);

  const medication = Number(db.prepare(`
    INSERT INTO medications (user_id, name, active, visibility) VALUES (?, 'Probe', 1, 'private')
  `).run(owner).lastInsertRowid);
  db.prepare(`
    INSERT INTO medication_schedules (medication_id, time_of_day, days_mask, dose_qty, start_date, end_date, active)
    VALUES (?, '08:00', NULL, 1, NULL, NULL, 1)
  `).run(medication);

  /** @type {number[]} */
  const pushed = [];
  /** @type {number[]} */
  const channelAsked = [];
  await processDueMedications({
    database: db,
    now: new Date(2026, 5, 15, 9, 0, 0),
    pushService: { async sendPushToUser(/** @type {number} */ userId) { pushed.push(userId); return 1; } },
    channelStore: { listEnabledChannelsForUser(/** @type {number} */ userId) { channelAsked.push(userId); return []; } },
    providers: {},
  });

  assert.deepEqual(pushed, [owner], 'nur die betroffene Person, kein Agent als Betreuer');
  assert.ok(!channelAsked.includes(agent), 'auch kein eigener Kanal des Agenten');
  db.close();
});

// ---------------------------------------------------------------------------
// 2c. Vorsorge: ein Agent als Betreuer bekommt keine geerbte Zeile
// ---------------------------------------------------------------------------
test('prevention reminders create no inherited row for a legacy agent caregiver', () => {
  const db = freshDb();
  const subject = seedUser(db, 'probe-human', 'parent');
  const agent = seedUser(db, 'agent-probe', 'agent');
  grant(db, 'role', 'agent', 'module', 'health', 'read');
  db.prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(subject, agent);
  db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', 'UTC') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  db.prepare("INSERT INTO sync_config (key, value) VALUES (?, '1')").run(`health_prevention_notify_caregivers:user:${subject}`);

  const type = Number(db.prepare(`
    INSERT INTO health_prevention_types (name, kind, default_interval_months, icon)
    VALUES ('Probe', 'vaccination', 1, 'syringe')
  `).run().lastInsertRowid);
  const record = Number(db.prepare(`
    INSERT INTO health_prevention_records
      (user_id, type_id, given_on, interval_months, next_due_on, reminder_offset_days, visibility, created_by)
    VALUES (?, ?, '2026-01-31', NULL, NULL, 0, 'private', ?)
  `).run(subject, type, subject).lastInsertRowid);

  syncPreventionRemindersForSubject(db, subject, new Date('2026-06-15T12:00:00Z'));

  const rows = db.prepare(`
    SELECT created_by FROM reminders WHERE entity_type = 'health_prevention_due' AND entity_id = ?
  `).all(record);
  assert.equal(rows.length, 1, 'nur die Person selbst, keine Agenten-Zeile');
  assert.notEqual(rows[0].created_by, agent);
  db.close();
});

// ---------------------------------------------------------------------------
// 3. Ramo sessione: korrupte Agent+Admin-Zeile ueber Session bleibt member
// ---------------------------------------------------------------------------
test('a corrupted agent+admin row cannot act as admin through a session (HTTP)', async () => {
  const db = dbmod.get();
  db.pragma('ignore_check_constraints = ON');
  const corrupt = Number(db.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES ('agent-probe-admin', 'Probe', 'x', 'admin', 'agent')
  `).run().lastInsertRowid);
  db.pragma('ignore_check_constraints = OFF');

  const CSRF = 'c'.repeat(64);
  const app = express();
  app.use(express.json());
  app.use(sessionMiddleware);
  app.use((/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ next) => {
    // Eine echte Sitzung dieses Kontos: die Sitzungszeile traegt die Rolle,
    // die beim Anlegen galt. requireAuth muss sie an der users-Zeile messen.
    req.session.userId = corrupt;
    req.session.role = 'admin';
    req.session.csrfToken = CSRF;
    next();
  });
  app.use('/auth', authRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => /** @type {any} */ (server).listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/auth/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF },
      body: JSON.stringify({
        username: 'probe-created',
        display_name: 'Probe Created',
        password: 'probe-password',
        family_role: 'other',
      }),
    });
    assert.equal(res.status, 403, 'die Sitzung eines Agenten ist nie Admin');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'probe-created'").get().n, 0,
      'es wurde kein Konto angelegt');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
