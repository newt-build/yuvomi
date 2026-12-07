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
const { peopleRouter } = await import('../server/routes/displays.js');
const { createVideogamesRouter } = await import('../server/routes/videogames.js');
const { displayActingPerson } = await import('../server/services/display-acting.js');
const {
  agentAccountSql, householdMemberSql, isAgentAccount, isHouseholdMember, newNonMembers,
} = await import('../server/services/household-members.js');
const { resolvePermissions } = await import('../server/permissions.js');
const { AGENT_FAMILY_ROLE, HUMAN_FAMILY_ROLES, MEMBER_FAMILY_ROLES, agentActorLabel } = await import('../public/utils/agent-role.js');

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

test('the role adds no implicit module and no admin: an agent starts at none', () => {
  const resolved = resolvePermissions(db, { id: LEO, role: 'member', family_role: 'agent' });
  assert.equal(resolved.admin, false);
  for (const [key, access] of Object.entries(resolved.modules)) {
    assert.equal(access, key === 'tasks' ? 'write' : 'none', `Agent module ${key}`);
  }
  const human = resolvePermissions(db, { id: BEN, role: 'member', family_role: 'child' });
  assert.equal(human.modules.budget, 'write', 'Menschen behalten ihren Standard');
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
