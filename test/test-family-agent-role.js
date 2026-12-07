/**
 * Modul: Familienrolle „Agente" - nicht-menschliche Mitglieder (Family #49)
 * Zweck: Der eine Vertrag, den Server, Kiosk und Verwaltung teilen.
 *
 *        Ein Agent ist ein PROFIL, kein Recht: die Rolle 'agent' gibt weder
 *        Admin noch ein Modul (Standard 'none'), sie macht niemanden zum
 *        Menschen und niemanden zum Empfaenger einer Zuweisung. Das Praedikat
 *        `householdMemberSql()` nimmt Agenten aus JEDER Personenliste, und weil
 *        die Schreibrouten denselben Ausdruck pruefen (`newNonMembers`), wird
 *        auch eine direkt uebermittelte Agenten-ID abgewiesen. Die Verwaltung
 *        sieht Agenten weiter ueber `/auth/users` (Admin), ein bereits
 *        gespeicherter Verweis bleibt speicherbar.
 *
 *        Geprueft wird am echten Router (HTTP) und an der echten Migration:
 *          - 296 laeuft auf einem Stand mit Videogames (295); alte Rollen und
 *            ein vorhandener Verweis bleiben unveraendert, 'agent' wird additiv
 *            erlaubt, Indizes/Trigger stehen danach wieder;
 *          - Rolle setzen/aendern nur im Admin-Benutzerweg, Einladung und
 *            Gastprofil lehnen sie ab, Agent + Systemadmin ebenso;
 *          - /family/members, /auth/users, Aufgaben-Optionen, /displays/people,
 *            acting person, Zuweisung/Unteraufgabe, Termin, Belohnungen und
 *            Gradimento: Mensch ja, Agent nein;
 *          - ein Leo-Token schreibt als Leo (ID + Name „Leo · Agente"), nicht
 *            als Yoshi; eine benannte menschliche erledigende Person bleibt
 *            Empfaenger, nicht Akteur; ein Agent kann sich nicht zum Admin
 *            machen;
 *          - die Client-Fassung (`public/utils/agent-role.js`) bietet Agenten
 *            nur in der Mitgliederverwaltung an, nicht in der Einladung, und
 *            beschriftet einen Aktor mit der Rolle.
 * Ausfuehren: npm run test:family-agent-role
 */

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'family-agent-role-test-secret';
process.env.DB_PATH = ':memory:';

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
// @ts-expect-error express 5 ships no type declarations (TS7016); new code type-checks clean
import express from 'express';
// @ts-expect-error the driver's package exports do not resolve its .d.ts (TS7016)
import Database from 'better-sqlite3-multiple-ciphers';

const dbmod = await import('../server/db.js');
const { MIGRATIONS, migrate } = dbmod;
const { router: authRouter, sessionMiddleware, requireAuth } = await import('../server/auth.js');
const { default: familyRouter } = await import('../server/routes/family.js');
const { default: tasksRouter } = await import('../server/routes/tasks.js');
const { default: calendarRouter } = await import('../server/routes/calendar.js');
const { default: rewardsRouter } = await import('../server/routes/rewards.js');
const { default: permissionsRouter } = await import('../server/routes/permissions.js');
const { default: healthRouter } = await import('../server/routes/health.js');
const { peopleRouter } = await import('../server/routes/displays.js');
const { createVideogamesRouter } = await import('../server/routes/videogames.js');
const { displayActingPerson } = await import('../server/services/display-acting.js');
const {
  agentAccountSql, householdMemberSql, isAgentAccount, isHouseholdMember, newNonMembers,
} = await import('../server/services/household-members.js');
const { resolvePermissions, PERMISSION_CAPABILITIES } = await import('../server/permissions.js');
const { effectiveCapabilityAccess, isPermissionDeviation } = await import('../public/utils/permission-group.js');
const { canWriteFor } = await import('../server/routes/health/helpers.js');
const { AGENT_FAMILY_ROLE, HUMAN_FAMILY_ROLES, MEMBER_FAMILY_ROLES, agentActorLabel } = await import('../public/utils/agent-role.js');
const { DISABLED_AGENT_PASSWORD_SENTINEL } = await import('../server/services/disabled-agent.js');

const db = dbmod.get();
const PASSWORD_HASH = 'x';

// --------------------------------------------------------------------------
// Migration 296 auf dem Stand mit Videogames (295)
// --------------------------------------------------------------------------
test('migration 296 runs on a Videogames schema, keeps history and permits agent additively', () => {
  const old = new Database(':memory:');
  old.pragma('foreign_keys = ON');
  migrate(old, MIGRATIONS.filter((m) => m.version <= 295));

  const human = Number(old.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES ('anna-old', 'Anna', 'x', 'admin', 'parent')
  `).run().lastInsertRowid);
  const child = Number(old.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES ('ben-old', 'Ben', 'x', 'member', 'child')
  `).run().lastInsertRowid);
  const task = Number(old.prepare(`
    INSERT INTO tasks (title, created_by, assigned_to) VALUES ('alt', ?, ?)
  `).run(human, child).lastInsertRowid);

  migrate(old, MIGRATIONS.filter((m) => m.version === 296));

  assert.equal(old.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v, 296);
  assert.deepEqual(
    old.prepare('SELECT id, family_role FROM users ORDER BY id').all(),
    [{ id: human, family_role: 'parent' }, { id: child, family_role: 'child' }],
    'keine Bestandsrolle wird umgeschrieben',
  );
  assert.equal(old.prepare('SELECT assigned_to FROM tasks WHERE id = ?').get(task).assigned_to, child,
    'der vorhandene Verweis ueberlebt den users-Rebuild');
  assert.equal(old.prepare('PRAGMA foreign_key_check').all().length, 0, 'keine Fremdschluessel-Waisen');

  const agent = Number(old.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES ('leo-old', 'Leo', 'x', 'member', 'agent')
  `).run().lastInsertRowid);
  assert.equal(old.prepare('SELECT family_role FROM users WHERE id = ?').get(agent).family_role, 'agent');
  assert.throws(() => old.prepare(`
    INSERT INTO users (username, display_name, password_hash, family_role)
    VALUES ('nope', 'Nope', 'x', 'unknown-role')
  `).run(), /CHECK constraint failed/);
  assert.throws(() => old.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES ('bad-agent-admin', 'Bad', 'x', 'admin', 'agent')
  `).run(), /CHECK constraint failed/, 'INSERT agent+admin rifiutato dallo schema');
  assert.throws(() => old.prepare("UPDATE users SET family_role = 'agent' WHERE id = ?").run(human),
    /CHECK constraint failed/, 'UPDATE admin umano a agent rifiutato dallo schema');
  assert.throws(() => old.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(agent),
    /CHECK constraint failed/, 'UPDATE agent a admin rifiutato dallo schema');

  const indexes = /** @type {any[]} */ (old.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users'").all()).map((r) => r.name);
  for (const name of ['idx_users_family_role', 'idx_users_oidc_sub', 'idx_users_calendar_feed_token',
    'idx_users_birthday_feed_token', 'idx_users_waste_feed_token']) {
    assert.ok(indexes.includes(name), `Index ${name} fehlt nach dem Rebuild`);
  }
  const triggers = /** @type {any[]} */ (old.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'users'").all()).map((r) => r.name);
  for (const name of ['trg_users_updated_at', 'trg_users_avatar_key_update', 'trg_users_avatar_key_insert']) {
    assert.ok(triggers.includes(name), `Trigger ${name} fehlt nach dem Rebuild`);
  }
  old.close();
});

// --------------------------------------------------------------------------
// Fixtures: zwei Menschen, zwei Agenten
// --------------------------------------------------------------------------
const ANNA = addUser('anna', 'Anna', 'admin', 'parent');
const BEN = addUser('ben', 'Ben', 'member', 'child');
const LEO = addUser('leo', 'Leo', 'member', 'agent');
const YOSHI = addUser('yoshi', 'Yoshi', 'member', 'agent');

/**
 * @param {string} username
 * @param {string} displayName
 * @param {string} role
 * @param {string} familyRole
 * @returns {number}
 */
function addUser(username, displayName, role, familyRole) {
  return Number(db.prepare(`
    INSERT INTO users (username, display_name, password_hash, role, family_role)
    VALUES (?, ?, ?, ?, ?)
  `).run(username, displayName, PASSWORD_HASH, role, familyRole).lastInsertRowid);
}

// Der Agent darf Aufgaben schreiben, sonst nichts: die Freigabe steht als
// ausdrueckliche Zeile da, nicht als Standard.
db.prepare(`
  INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
  VALUES ('role', 'agent', 'module', 'tasks', 'write')
`).run();

const ROLE = { [ANNA]: 'admin', [BEN]: 'member', [LEO]: 'member', [YOSHI]: 'member' };

// --------------------------------------------------------------------------
// App: echte Sitzung / echter Token, echte Router
// --------------------------------------------------------------------------
let actor = ANNA;
const app = express();
app.use(express.json());
app.use(sessionMiddleware);
const CSRF = 'c'.repeat(64);
/** @type {(req: any, _res: any, next: any) => void} */
const sessionActor = (req, _res, next) => {
  // Ein Bearer-Token authentifiziert sich selbst; nur ohne Authorization
  // setzt der Test die Sitzung (wie im echten Browser).
  if (!req.headers.authorization && actor) {
    req.session.userId = actor;
    req.session.role = ROLE[actor];
    req.session.csrfToken = CSRF;
  }
  next();
};
app.use(sessionActor);
app.use('/auth', authRouter);
app.use('/family', requireAuth, familyRouter);
app.use('/tasks', requireAuth, tasksRouter);
app.use('/calendar', requireAuth, calendarRouter);
app.use('/rewards', requireAuth, rewardsRouter);
app.use('/permissions', requireAuth, permissionsRouter);
app.use('/health', requireAuth, healthRouter);
app.use('/videogames', requireAuth, createVideogamesRouter({ database: db }));
// Nur fuer den Test: ein gekoppeltes Display, ohne Pairing-Credential.
/** @type {(req: any, _res: any, next: any) => void} */
const displayActor = (req, _res, next) => { req.authMethod = 'display'; req.authUserId = null; next(); };
app.use('/displays', displayActor, peopleRouter);

const server = http.createServer(app);
await new Promise((resolve) => /** @type {any} */ (server).listen(0, '127.0.0.1', () => resolve(undefined)));
const address = /** @type {import('node:net').AddressInfo} */ (server.address());
const base = `http://127.0.0.1:${address.port}`;
test.after(() => server.close());

/**
 * @param {string} method
 * @param {string} path
 * @param {{ as?: number, body?: unknown, token?: string, headers?: Record<string, string> }} [options]
 */
async function call(method, path, { as = ANNA, body, token, headers = {} } = {}) {
  actor = as;
  /** @type {Record<string, string>} */
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (!token && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') h['x-csrf-token'] = CSRF;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/**
 * @param {string} label
 * @param {number} subject
 * @returns {string}
 */
function mintToken(label, subject) {
  const token = `yuvomi_${label}_${crypto.randomBytes(8).toString('hex')}`;
  db.prepare(`
    INSERT INTO api_tokens (name, token_hash, token_prefix, created_by, subject_user_id, kind, scopes)
    VALUES (?, ?, ?, ?, ?, 'integration', NULL)
  `).run(`token-${label}`, crypto.createHash('sha256').update(token).digest('hex'), token.slice(0, 12), ANNA, subject);
  return token;
}

/** @param {any[]} rows @param {string} [key] @returns {any[]} */
const idsOf = (rows, key = 'id') => rows.map((row) => row[key]);
/** @param {number[]} ids @returns {number[]} */
const byId = (ids) => [...ids].sort((a, b) => a - b);

// --------------------------------------------------------------------------
// Das Praedikat und die Rolle
// --------------------------------------------------------------------------
test('the predicate excludes agents from people lists and its SQL is the same one everywhere', () => {
  assert.match(householdMemberSql('u'), /family_role/);
  assert.match(agentAccountSql('u'), /family_role = 'agent'/);
  assert.equal(isHouseholdMember(BEN, { db }), true);
  assert.equal(isHouseholdMember(LEO, { db }), false);
  assert.equal(isAgentAccount(LEO, { db }), true);
  assert.equal(isAgentAccount(BEN, { db }), false);
  assert.deepEqual(newNonMembers([BEN, LEO, YOSHI], { db }), [LEO, YOSHI]);
});

test('an agent gets no implicit module, widget or capability; human defaults and explicit grants stay distinct', async () => {
  const resolved = resolvePermissions(db, { id: LEO, role: 'member', family_role: 'agent' });
  assert.equal(resolved.admin, false);
  for (const [key, access] of Object.entries(resolved.modules)) {
    assert.equal(access, key === 'tasks' ? 'write' : 'none', `Agent module ${key}`);
  }
  for (const [key, access] of Object.entries(resolved.widgets)) assert.equal(access, 'none', `Agent widget ${key}`);
  for (const capability of PERMISSION_CAPABILITIES) {
    assert.equal(resolved.capabilities[capability.key], 'none', `Agent capability ${capability.key}`);
  }

  const human = resolvePermissions(db, { id: BEN, role: 'member', family_role: 'child' });
  assert.equal(human.modules.budget, 'write', 'Menschen behalten ihren Modul-Standard');
  for (const capability of PERMISSION_CAPABILITIES) {
    assert.equal(human.capabilities[capability.key], capability.default, `Human capability ${capability.key}`);
  }
  assert.equal(resolvePermissions(db, { id: ANNA, role: 'admin', family_role: 'parent' }).admin, true,
    'admin umano invariato');

  const fasting = PERMISSION_CAPABILITIES.find((item) => item.key === 'health_use_fasting') || { key: 'health_use_fasting', default: 'allow' };
  assert.equal(effectiveCapabilityAccess(fasting, { mode: 'role', roleDefault: 'none' }), 'none');
  assert.equal(isPermissionDeviation(fasting, 'none', 'none'), false, 'nessun chip di deviazione falso');
  assert.equal(effectiveCapabilityAccess(fasting, { mode: 'role' }), fasting.default, 'default umano');

  // Dieselbe Sicht wie im Client: /auth/me projiziert die aufgeloesten Rechte.
  const meAgent = await call('GET', '/auth/me', { as: LEO });
  assert.equal(meAgent.status, 200, JSON.stringify(meAgent.body));
  for (const capability of PERMISSION_CAPABILITIES) {
    assert.equal(meAgent.body.permissions.capabilities[capability.key], 'none',
      `auth/me Agent capability ${capability.key}`);
  }
  const meHuman = await call('GET', '/auth/me', { as: BEN });
  assert.equal(meHuman.status, 200);
  for (const capability of PERMISSION_CAPABILITIES) {
    assert.equal(meHuman.body.permissions.capabilities[capability.key], capability.default,
      `auth/me Human capability ${capability.key}`);
  }

  const saved = await call('PUT', '/permissions/role/agent', {
    body: { modules: {}, widgets: {}, capabilities: { health_use_fasting: 'allow' } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const granted = resolvePermissions(db, { id: LEO, role: 'member', family_role: 'agent' });
  assert.equal(granted.capabilities.health_use_fasting, 'allow');
  for (const item of PERMISSION_CAPABILITIES.filter((entry) => entry.key !== 'health_use_fasting')) {
    assert.equal(granted.capabilities[item.key], 'none', `no implicit escalation: ${item.key}`);
  }
  db.prepare("DELETE FROM access_permissions WHERE subject_type = 'role' AND subject_id = 'agent' AND resource_type = 'capability'").run();
});

test('a corrupted agent-admin row fails closed in resolver and request admin gates', async () => {
  const prior = db.pragma('ignore_check_constraints', { simple: true });
  db.pragma('ignore_check_constraints = ON');
  const badAgent = addUser('badagent', 'Bad Agent', 'admin', 'agent');
  db.pragma(`ignore_check_constraints = ${prior ? 'ON' : 'OFF'}`);
  const resolved = resolvePermissions(db, { id: badAgent, role: 'admin', family_role: 'agent' });
  assert.equal(resolved.admin, false);
  assert.equal(resolved.modules.budget, 'none', 'kein Admin-Bypass auf einem anderen Modul');
  assert.ok(Object.values(resolved.capabilities).every((x) => x === 'none'));
  const token = mintToken('bad-agent-admin', badAgent);
  const denied = await call('POST', '/auth/users', {
    token,
    body: { username: 'badpivot', display_name: 'Bad Pivot', password: 'badpivot-pass-123' },
  });
  assert.equal(denied.status, 403, 'un token su dati corrotti non eredita requireAdmin');
});

test('the agent role is written only through the admin user path, never an invite, and never with admin', async () => {
  const created = await call('POST', '/auth/users', {
    body: { username: 'agent-leo', display_name: 'Agent Leo', password: 'agent-pass-123', family_role: 'agent' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.user.family_role, 'agent');
  assert.equal(created.body.user.role, 'member');
  const createdId = created.body.user.id;
  assert.equal(db.prepare('SELECT 1 FROM contacts WHERE family_user_id = ?').get(createdId), undefined,
    'ein Agent legt keinen Adressbuch-Kontakt an');
  assert.equal(db.prepare('SELECT 1 FROM birthdays WHERE family_user_id = ?').get(createdId), undefined,
    'ein Agent legt keinen Geburtstag an');

  const asAdmin = await call('POST', '/auth/users', {
    body: { username: 'agent-admin', display_name: 'Agent Admin', password: 'agent-pass-123', family_role: 'agent', system_admin: true },
  });
  assert.equal(asAdmin.status, 400);
  assert.equal(asAdmin.body.reason, 'agent_not_admin');

  const invite = await call('POST', '/auth/invites', {
    body: { display_name: 'Eingeladen', family_role: 'agent' },
  });
  assert.equal(invite.status, 400);
  assert.match(String(invite.body.error), /family role/i);

  const listed = await call('GET', '/auth/users');
  assert.equal(listed.status, 200);
  const row = listed.body.data.find((/** @type {any} */ u) => u.username === 'agent-leo');
  assert.equal(row.family_role, 'agent');
  assert.equal(row.is_household_member, false, 'Agent ist kein Haushaltsmitglied');
  assert.ok(idsOf(listed.body.data).includes(LEO), 'die Verwaltung sieht Agenten');

  const promoted = await call('PATCH', `/auth/users/${LEO}`, { body: { system_admin: true } });
  assert.equal(promoted.status, 400);
  assert.equal(promoted.body.reason, 'agent_not_admin');
});

test('admin role management persists an agent and can turn it back into a human', async () => {
  const made = await call('PATCH', `/auth/users/${YOSHI}`, { body: { family_role: 'relative' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(db.prepare('SELECT family_role FROM users WHERE id = ?').get(YOSHI).family_role, 'relative');
  const back = await call('PATCH', `/auth/users/${YOSHI}`, { body: { family_role: 'agent' } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(db.prepare('SELECT family_role FROM users WHERE id = ?').get(YOSHI).family_role, 'agent');
});

// --------------------------------------------------------------------------
// Listen und Kiosk
// --------------------------------------------------------------------------
test('GET /family/members and the task picker list humans only', async () => {
  const family = await call('GET', '/family/members');
  assert.equal(family.status, 200);
  assert.deepEqual(byId(idsOf(family.body.data)), byId([ANNA, BEN]));

  const options = await call('GET', '/tasks/meta/options');
  assert.equal(options.status, 200);
  assert.deepEqual(byId(idsOf(options.body.users)), byId([ANNA, BEN]));
});

test('the display people picker lists humans only', async () => {
  const people = await call('GET', '/displays/people');
  assert.equal(people.status, 200);
  assert.deepEqual(byId(idsOf(people.body.data)), byId([ANNA, BEN]));
});

test('a direct agent id is refused by the display acting-person path', () => {
  const req = { authMethod: 'display' };
  for (const id of [LEO, YOSHI]) {
    const res = displayActingPerson(req, id, 'tasks', { db });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
  }
  assert.equal(displayActingPerson(req, BEN, 'tasks', { db }).ok, true);
});

// --------------------------------------------------------------------------
// Schreibwege: Mensch ja, Agent nein (auch mit direkter ID)
// --------------------------------------------------------------------------
test('tasks and subtasks accept a human assignee and refuse an agent id', async () => {
  const ok = await call('POST', '/tasks', { body: { title: 'Mensch', assigned_to: [BEN] } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const parent = ok.body.data.id;

  for (const path of [
    () => call('POST', '/tasks', { body: { title: 'Agent', assigned_to: [LEO] } }),
    () => call('POST', '/tasks', { body: { title: 'Unteraufgabe', parent_task_id: parent, assigned_to: [LEO] } }),
    () => call('PUT', `/tasks/${parent}`, { body: { assigned_to: [LEO] } }),
  ]) {
    const res = await path();
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.match(String(res.body.error), /household member/i);
  }
  assert.equal(db.prepare('SELECT assigned_to FROM tasks WHERE id = ?').get(parent).assigned_to, BEN,
    'die vorhandene menschliche Zuweisung bleibt');
});

test('calendar events accept a human attendee and refuse an agent id', async () => {
  const ok = await call('POST', '/calendar', { body: { title: 'Arzt', start_datetime: '2030-03-01T10:00:00', assigned_to: [BEN] } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const refused = await call('POST', '/calendar', { body: { title: 'Agent', start_datetime: '2030-03-01T11:00:00', assigned_to: [LEO] } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /household member/i);
});

test('rewards participants and video-game ratings are human-only', async () => {
  const enrolled = await call('PUT', `/rewards/participants/${LEO}`, { body: { enabled: true } });
  assert.equal(enrolled.status, 400, JSON.stringify(enrolled.body));
  assert.match(String(enrolled.body.error), /household member/i);

  const game = await call('POST', '/videogames', { body: { title: 'Catan', casual: true } });
  assert.equal(game.status, 200, JSON.stringify(game.body));
  const rated = await call('PUT', `/videogames/${game.body.data.id}/rating`, { as: LEO, body: { score: 5 } });
  assert.equal(rated.status, 403, JSON.stringify(rated.body));
  assert.equal(rated.body.reason, 'videogame_person_only');
  // Eine alte Agenten-Stimme bleibt in der Tabelle, erscheint aber nicht in der Liste.
  db.prepare('INSERT INTO videogame_ratings (game_id, user_id, score, updated_at) VALUES (?, ?, 4, ?)')
    .run(game.body.data.id, LEO, new Date().toISOString());
  const listed = await call('GET', `/videogames/${game.body.data.id}`);
  assert.deepEqual(listed.body.data.ratings, [], 'Agenten sind keine Stimmen in der Anzeige');
});

test('health caregiver rejects agents on either side and filters legacy agent grants from reads', async () => {
  const subjectAgent = await call('PUT', `/health/caregivers/${LEO}`, { body: { caregiver_ids: [ANNA] } });
  assert.equal(subjectAgent.status, 400, JSON.stringify(subjectAgent.body));
  assert.equal(subjectAgent.body.reason, 'agent_not_person');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM health_care_grants WHERE subject_id = ? OR caregiver_id = ?')
    .get(LEO, LEO).n, 0, 'nessuna relazione per agent come soggetto');

  const caregiverAgent = await call('PUT', `/health/caregivers/${BEN}`, { body: { caregiver_ids: [LEO] } });
  assert.equal(caregiverAgent.status, 400, JSON.stringify(caregiverAgent.body));
  assert.equal(caregiverAgent.body.reason, 'agent_not_person');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM health_care_grants WHERE subject_id = ?').get(BEN).n, 0);

  const humanGrant = await call('PUT', `/health/caregivers/${BEN}`, { body: { caregiver_ids: [ANNA] } });
  assert.equal(humanGrant.status, 200);
  db.prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(YOSHI, ANNA);
  db.prepare('INSERT INTO health_care_grants (subject_id, caregiver_id) VALUES (?, ?)').run(BEN, YOSHI);

  const adminList = await call('GET', '/health/caregivers');
  assert.equal(adminList.status, 200);
  assert.deepEqual(adminList.body.data, { [BEN]: [ANNA] });
  const annaOwn = await call('GET', '/health/caregivers/me', { as: ANNA });
  assert.equal(annaOwn.status, 200);
  assert.deepEqual(annaOwn.body.data, [BEN]);
  const leoOwn = await call('GET', '/health/caregivers/me', { as: LEO });
  assert.equal(leoOwn.status, 200);
  assert.deepEqual(leoOwn.body.data, []);
  // Auch die direkte Grant-Frage (Fasten/Health-Schreibpfade) sieht die
  // synthetische Agenten-Zeile nicht, waehrend die menschliche gilt.
  assert.equal(canWriteFor(YOSHI, BEN), false, 'Agent ist kein Betreuer');
  assert.equal(canWriteFor(ANNA, BEN), true, 'menschliche Betreuung bleibt');

  // L'attore resta distinto dall'identita' sulla quale si scrive: senza grant
  // Leo puo' scrivere solo il proprio dato, non per un umano o un altro agent.
  const data = await call('POST', '/health/vitals', {
    as: LEO,
    body: { type: 'weight', value_num: 70, unit: 'kg', measured_at: '2030-01-01T10:00:00' },
  });
  assert.equal(data.status, 201, JSON.stringify(data.body));
  assert.equal(db.prepare('SELECT user_id FROM health_vitals WHERE id = ?').get(data.body.data.id).user_id, LEO);
});

// --------------------------------------------------------------------------
// Identitaet: Leo schreibt als Leo, nicht als Yoshi oder Mensch
// --------------------------------------------------------------------------
test('a Leo token acts as Leo, credits a named human, and cannot name Yoshi as the doer', async () => {
  const token = mintToken('leo', LEO);
  const task = await call('POST', '/tasks', { body: { title: 'Abhaken', assigned_to: [BEN] } });
  assert.equal(task.status, 201);

  const done = await call('PATCH', `/tasks/${task.body.data.id}/status`, {
    token,
    body: { status: 'done', done_by_user_id: BEN },
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));

  const completion = db.prepare('SELECT user_id, done_by_user_id FROM task_completions WHERE task_id = ?')
    .get(task.body.data.id);
  assert.equal(completion.user_id, LEO, 'der Akteur ist die authentifizierte Agenten-Identitaet');
  assert.equal(completion.done_by_user_id, BEN, 'die menschliche erledigende Person bleibt Empfaenger');

  const feed = await call('GET', `/tasks/completions?user_id=${BEN}`);
  assert.equal(feed.status, 200);
  const entry = feed.body.data.find((/** @type {any} */ row) => row.task_id === task.body.data.id);
  assert.equal(entry.person_user_id, BEN);
  assert.equal(entry.user_id, LEO);
  assert.equal(entry.user_family_role, 'agent');
  assert.equal(agentActorLabel(entry.user_name, entry.user_family_role, (/** @type {string} */ key) => key === 'settings.familyRoleAgent' ? 'Agente' : key), 'Leo · Agente');

  const other = await call('POST', '/tasks', { body: { title: 'Yoshi', assigned_to: [BEN] } });
  const refused = await call('PATCH', `/tasks/${other.body.data.id}/status`, {
    token,
    body: { status: 'done', done_by_user_id: YOSHI },
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(String(refused.body.error), /household member/i);
});

test('a Leo token cannot use the admin path or make itself an assignee', async () => {
  const token = mintToken('leo-admin', LEO);
  const users = await call('POST', '/auth/users', {
    token,
    body: { username: 'pivot', display_name: 'Pivot', password: 'pivot-pass-123', family_role: 'agent' },
  });
  assert.equal(users.status, 403, 'die Benutzerverwaltung bleibt Admin');
  const directory = await call('GET', '/auth/users', { token });
  assert.equal(directory.status, 200);
  assert.equal(directory.body.data.some((/** @type {any} */ u) => u.family_role === 'agent'), false,
    'ein gewoehnlicher Aufrufer bekommt die Agenten-Verwaltung nicht');
  const assign = await call('POST', '/tasks', { token, body: { title: 'Selbst', assigned_to: [LEO] } });
  assert.equal(assign.status, 400, JSON.stringify(assign.body));
});

// --------------------------------------------------------------------------
// Die Client-Fassung derselben Grenze
// --------------------------------------------------------------------------
test('the client keeps one list: agent only in member administration, never in an invitation, and labels an actor', () => {
  assert.equal(HUMAN_FAMILY_ROLES.includes('agent'), false, 'die Einladung/Gastliste bleibt menschlich');
  assert.equal(MEMBER_FAMILY_ROLES.includes('agent'), true, 'die Mitgliederverwaltung bietet den Agenten an');
  assert.deepEqual(MEMBER_FAMILY_ROLES.slice(0, -1), [...HUMAN_FAMILY_ROLES]);
  assert.equal(MEMBER_FAMILY_ROLES.at(-1), 'agent');
  assert.equal(AGENT_FAMILY_ROLE, 'agent');
  /** @param {string} key @returns {string} */
  const t = (key) => (key === 'settings.familyRoleAgent' ? 'Agente' : key);
  assert.equal(agentActorLabel('Leo', 'agent', t), 'Leo · Agente');
  assert.equal(agentActorLabel('Ben', 'child', t), 'Ben');
  assert.equal(agentActorLabel('', 'agent', t), '');
});

// --------------------------------------------------------------------------
// Vorbereitete, disabilitierte Agenten-Identitaet (Follow-up Family #49)
// --------------------------------------------------------------------------
test('admin provisions two distinct disabled agent identities without any access material', async () => {
  // Rolle/Agent traegt im Haushalt bewusst ein EXPLIZITES Modul-Grant (tasks
  // write). Das ist legitim und bleibt bestehen; der Test setzt es fuer diesen
  // Lauf deterministisch und stellt den vorherigen Stand danach wieder her.
  // So haengt er weder davon ab, dass eine fruehere Suite das Grant entfernt
  // hat, noch behauptet er "null Module" als Invariante.
  const roleRows = db.prepare(`
    SELECT resource_type, resource_key, access
      FROM access_permissions WHERE subject_type = 'role' AND subject_id = 'agent'
  `).all();
  const restoreRole = () => {
    db.prepare("DELETE FROM access_permissions WHERE subject_type = 'role' AND subject_id = 'agent'").run();
    const ins = db.prepare(`
      INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
      VALUES ('role', 'agent', ?, ?, ?)
    `);
    for (const row of roleRows) ins.run(row.resource_type, row.resource_key, row.access);
  };
  db.prepare("DELETE FROM access_permissions WHERE subject_type = 'role' AND subject_id = 'agent'").run();
  db.prepare(`
    INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('role', 'agent', 'module', 'tasks', 'write')
  `).run();

  try {
    const first = await call('POST', '/auth/users', {
      body: { username: 'prov-leo', display_name: 'Prov Leo', family_role: 'agent', provision: 'disabled-agent' },
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await call('POST', '/auth/users', {
      body: { username: 'prov-yoshi', display_name: 'Prov Yoshi', family_role: 'agent', provision: 'disabled-agent' },
    });
    assert.equal(second.status, 201, JSON.stringify(second.body));

    const ids = [first.body.user.id, second.body.user.id];
    assert.notEqual(ids[0], ids[1], 'zwei eigene Identitaeten, keine Wiederverwendung');
    for (const [index, res] of [first, second].entries()) {
      const id = ids[index];
      assert.equal(res.body.user.family_role, 'agent');
      assert.equal(res.body.user.role, 'member');
      assert.equal(res.body.user.sso_only, false, 'kein SSO-Platzhalter');
      assert.ok(res.body.user.deactivated_at, 'die Zeile ist von Anfang an deaktiviert');
      assert.equal(res.body.user.email, null);
      const row = db.prepare('SELECT password_hash, deactivated_at, role, family_role FROM users WHERE id = ?').get(id);
      assert.equal(row.password_hash, DISABLED_AGENT_PASSWORD_SENTINEL, 'kein Passwort, kein SSO-Platzhalter');
      assert.equal(row.role, 'member');
      assert.equal(row.family_role, 'agent');
      assert.ok(row.deactivated_at);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE family_user_id = ?').get(id).n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM birthdays WHERE family_user_id = ?').get(id).n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM access_permissions WHERE subject_type = 'user' AND subject_id = ?").get(String(id)).n, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE subject_user_id = ?').get(id).n, 0);
      assert.equal(isHouseholdMember(id, { db }), false);
      const resolved = resolvePermissions(db, { id, role: 'member', family_role: 'agent' });
      assert.equal(resolved.admin, false);
      assert.equal(resolved.modules.tasks, 'write', 'das ausdrueckliche Rollen-Grant bleibt gueltig');
      // Ein Rollen-Grant gibt dem deaktivierten Konto keinen Zugang; die
      // Sitzungs-/Token-Sperre steht in den Tests weiter unten.
    }

    const adminList = await call('GET', '/auth/users');
    for (const id of ids) {
      const row = adminList.body.data.find((/** @type {any} */ u) => u.id === id);
      assert.ok(row, 'Admin sieht die vorbereitete Identitaet');
      assert.equal(row.family_role, 'agent');
      assert.ok(row.deactivated_at);
      assert.equal(row.is_household_member, false);
    }
    const memberList = await call('GET', '/auth/users', { as: BEN });
    for (const id of ids) assert.equal(memberList.body.data.some((/** @type {any} */ u) => u.id === id), false);

    for (const path of ['/family/members']) {
      const list = await call('GET', path);
      assert.equal(list.status, 200);
      for (const id of ids) assert.equal(list.body.data.some((/** @type {any} */ u) => u.id === id), false);
    }
    const options = await call('GET', '/tasks/meta/options');
    for (const id of ids) assert.equal(options.body.users.some((/** @type {any} */ u) => u.id === id), false);
    const people = await call('GET', '/displays/people');
    for (const id of ids) assert.equal(people.body.data.some((/** @type {any} */ u) => u.id === id), false);
  } finally {
    restoreRole();
  }
});

test('the disabled-agent branch refuses people, credentials, contacts and every privilege', async () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const cases = [
    [{ username: 'prov-bad-1', display_name: 'Prov Bad 1', family_role: 'agent', provision: 'not-a-mode' }, 'agent_provision_invalid'],
    [{ username: 'prov-bad-2', display_name: 'Prov Bad 2', family_role: 'relative', provision: 'disabled-agent' }, 'agent_provision_role_required'],
    [{ username: 'prov-bad-3', display_name: 'Prov Bad 3', family_role: 'agent', provision: 'disabled-agent', password: 'a-long-password' }, 'agent_provision_credential'],
    [{ username: 'prov-bad-4', display_name: 'Prov Bad 4', family_role: 'agent', provision: 'disabled-agent', sso_only: true }, 'agent_provision_credential'],
    [{ username: 'prov-bad-5', display_name: 'Prov Bad 5', family_role: 'agent', provision: 'disabled-agent', email: 'not-real@example.org' }, 'agent_provision_contact'],
    [{ username: 'prov-bad-6', display_name: 'Prov Bad 6', family_role: 'agent', provision: 'disabled-agent', phone: '000' }, 'agent_provision_contact'],
    [{ username: 'prov-bad-7', display_name: 'Prov Bad 7', family_role: 'agent', provision: 'disabled-agent', birth_date: '2000-01-01' }, 'agent_provision_contact'],
    [{ username: 'prov-bad-8', display_name: 'Prov Bad 8', family_role: 'agent', provision: 'disabled-agent', system_admin: true }, 'agent_provision_privilege'],
    [{ username: 'prov-bad-9', display_name: 'Prov Bad 9', family_role: 'agent', provision: 'disabled-agent', role: 'admin' }, 'agent_provision_privilege'],
  ];
  for (const [body, reason] of cases) {
    const res = await call('POST', '/auth/users', { body });
    assert.equal(res.status, 400, JSON.stringify(body) + ' ' + JSON.stringify(res.body));
    assert.equal(res.body.reason, reason, JSON.stringify(body));
  }
  const denied = await call('POST', '/auth/users', {
    as: BEN,
    body: { username: 'prov-nonadmin', display_name: 'Prov Nonadmin', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(denied.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, before, 'kein Konto aus einem abgewiesenen Versuch');
});

test('a disabled agent cannot sign in, start a session/SSO link or get a token', async () => {
  const created = await call('POST', '/auth/users', {
    body: { username: 'prov-auth', display_name: 'Prov Auth', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.user.id;
  const login = await call('POST', '/auth/login', {
    body: { username: 'prov-auth', password: 'anything-at-all' },
  });
  assert.equal(login.status, 401, 'kein Passwort-Login; der Platzhalter ist kein bcrypt-Hash');
  const me = await call('GET', '/auth/me', { as: id });
  assert.equal(me.status, 401, 'keine Sitzung fuer ein deaktiviertes Konto');

  const token = await call('POST', '/auth/api-tokens', {
    body: { name: 'agent-token', subject_user_id: id },
  });
  assert.equal(token.status, 400, JSON.stringify(token.body));
  assert.equal(token.body.reason, 'account_deactivated');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE subject_user_id = ?').get(id).n, 0);

  const invite = await call('POST', '/auth/invites', {
    body: { display_name: 'Agent invite', family_role: 'agent' },
  });
  assert.equal(invite.status, 400);
  const row = db.prepare('SELECT oidc_sub, email FROM users u LEFT JOIN contacts c ON c.family_user_id = u.id WHERE u.id = ?').get(id);
  assert.equal(row.oidc_sub, null);
  assert.equal(row.email, null, 'kein SSO-Link und keine Adresse');
});

test('duplicate usernames/display names and repetition stop without creating a second row', async () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const first = await call('POST', '/auth/users', {
    body: { username: 'prov-unique', display_name: 'Prov Unique', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(first.status, 201);
  const sameName = await call('POST', '/auth/users', {
    body: { username: 'prov-unique', display_name: 'Prov Other', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(sameName.status, 409);
  assert.equal(sameName.body.reason, 'members_username_taken');
  const sameDisplay = await call('POST', '/auth/users', {
    body: { username: 'prov-other', display_name: 'prov unique', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(sameDisplay.status, 409);
  assert.equal(sameDisplay.body.reason, 'agent_identity_conflict');
  const humanName = await call('POST', '/auth/users', {
    body: { username: 'prov-other-2', display_name: 'Ben', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(humanName.status, 409);
  assert.equal(humanName.body.reason, 'agent_identity_conflict');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, before + 1, 'keine Duplikate');
});

test('an error during deactivation rolls the insertion back and leaves no active account', async () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  db.exec(`CREATE TRIGGER test_agent_deactivate_abort
    BEFORE UPDATE OF deactivated_at ON users
    BEGIN SELECT RAISE(ABORT, 'deactivation blocked'); END`);
  try {
    const res = await call('POST', '/auth/users', {
      body: { username: 'prov-atomic', display_name: 'Prov Atomic', family_role: 'agent', provision: 'disabled-agent' },
    });
    assert.equal(res.status, 500, JSON.stringify(res.body));
  } finally {
    db.exec('DROP TRIGGER test_agent_deactivate_abort');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, before, 'die Transaktion hat die Zeile zurueckgerollt');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'prov-atomic'").get().n, 0);
});

test('an admin PATCH with a password cannot make a disabled agent signable or open a session', async () => {
  const created = await call('POST', '/auth/users', {
    body: { username: 'prov-patch', display_name: 'Prov Patch', family_role: 'agent', provision: 'disabled-agent' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.user.id;
  const patched = await call('PATCH', `/auth/users/${id}`, {
    body: { password: 'fixture-patch-pass-123' },
  });
  // Das bestehende PATCH-Verhalten darf die Passwortspalte fuellen; es darf
  // aber den Account nicht aktivieren. Ein spaeteres Verbot waere ebenso
  // vertragskonform - beide Ausgaenge werden hier akzeptiert.
  assert.ok([200, 400].includes(patched.status), JSON.stringify(patched.body));
  const row = db.prepare('SELECT deactivated_at, role, family_role FROM users WHERE id = ?').get(id);
  assert.ok(row.deactivated_at, 'PATCH hebt die Deaktivierung nicht auf');
  assert.equal(row.role, 'member');
  assert.equal(row.family_role, 'agent');

  const login = await call('POST', '/auth/login', {
    body: { username: 'prov-patch', password: 'fixture-patch-pass-123' },
  });
  assert.notEqual(login.status, 200, 'auch nach PATCH kein Login');
  assert.ok([401, 403].includes(login.status), JSON.stringify(login.body));
  const me = await call('GET', '/auth/me', { as: id });
  assert.equal(me.status, 401, 'keine Sitzung nach PATCH');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE subject_user_id = ?').get(id).n, 0);
});

test('human creation and password login stay unchanged next to the disabled-agent branch', async () => {
  const human = await call('POST', '/auth/users', {
    body: { username: 'prov-human', display_name: 'Prov Human', password: 'human-pass-123', family_role: 'relative' },
  });
  assert.equal(human.status, 201, JSON.stringify(human.body));
  assert.equal(human.body.user.deactivated_at, null);
  const login = await call('POST', '/auth/login', {
    body: { username: 'prov-human', password: 'human-pass-123' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.family_role, 'relative');
});
