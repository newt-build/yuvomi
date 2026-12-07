/**
 * Modul: Videogiochi - Routen (API)
 * Zweck: die Regeln der Route gegen den ECHTEN Server: Anlegen/Aendern/Loeschen
 *        nur fuer einen Administrator, die Wunschliste nur fuer ihn sichtbar,
 *        das eigene Votum fuer jedes Mitglied, die Validierung vor der
 *        Schreibung und 404/400 statt 500.
 * Ausfuehren: npm run test:videogames-routes
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer, cookieHeader } from './server-ready.js';

const { baseUrl: BASE } = await startTestServer({
  name: 'videogames-routes',
  env: { SESSION_SECRET: 'test-videogames-routes-secret-32c', RATE_LIMIT_MAX_ATTEMPTS: '60' },
});
await import('../server/db.js');

await fetch(`${BASE}/api/v1/auth/setup`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', display_name: 'Admin', password: 'adminpass123' }),
});

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const cookie = cookieHeader(res.headers.get('set-cookie'));
  const me = await (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Cookie: cookie } })).json();
  return { cookie, csrfToken: me.csrfToken };
}
const as = (session) => async (method, path, body) => {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
/** Ein Mitglied direkt in der Tabelle: die Suite misst die Videogiochi, nicht die Benutzerverwaltung. */
async function addMember(username, name) {
  const res = await admin('POST', '/auth/users', { username, display_name: name, password: 'memberpass123', family_role: 'child' });
  assert.equal(res.status, 201, `create ${username}: ${JSON.stringify(res.body)}`);
  return Number(res.body.user.id);
}

const admin = as(await login('admin', 'adminpass123'));
const LEA = await addMember('lea', 'Lea');
const lea = as(await login('lea', 'memberpass123'));

test('ein Administrator legt an, aendert, wunschlistet und loescht', async () => {
  const created = await admin('POST', '/videogames', { title: 'Catan', preset: '3-4', casual: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.data.id;
  assert.equal(created.body.data.players_min, 3);

  const active = await admin('POST', `/videogames/${id}/status`, { status: 'active' });
  assert.equal(active.status, 200);
  assert.equal(active.body.data.status, 'active');

  const edited = await admin('PATCH', `/videogames/${id}`, { title: 'Catan (2019)', notes: 'scatola rotta' });
  assert.equal(edited.body.data.title, 'Catan (2019)');

  const wished = await admin('PATCH', `/videogames/${id}`, { wishlist: true });
  assert.equal(wished.body.data.status, 'wished');

  const gone = await admin('DELETE', `/videogames/${id}`);
  assert.equal(gone.status, 200);
  assert.equal((await admin('GET', `/videogames/${id}`)).status, 404);
});

test('ein Mitglied verwaltet nichts: nur lesen und das eigene Votum', async () => {
  const created = await admin('POST', '/videogames', { title: 'Azul', preset: '2', casual: true });
  const id = created.body.data.id;
  for (const [method, path, body] of [
    ['POST', '/videogames', { title: 'Neu' }],
    ['PATCH', `/videogames/${id}`, { title: 'Anders' }],
    ['DELETE', `/videogames/${id}`, {}],
    ['PATCH', `/videogames/${id}`, { wishlist: true }],
  ]) {
    const res = await lea(method, path, body);
    assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
  }
  const rated = await lea('PUT', `/videogames/${id}/rating`, { score: 5, user_id: 999999 });
  assert.equal(rated.status, 200);
  assert.equal(rated.body.data.my_rating, 5, 'ein Mensch votiert fuer sich, nicht fuer das user_id im Rumpf');
  assert.equal(rated.body.data.ratings[0].user_id, LEA);
});

test('die Wunschliste sieht nur ein Administrator', async () => {
  await admin('POST', '/videogames', { title: 'Wunschspiel', wishlist: true });
  const mine = await lea('GET', '/videogames');
  const his = await admin('GET', '/videogames');
  assert.ok(!mine.body.data.some((game) => game.status === 'wished'), 'kein wished fuer ein Mitglied');
  assert.ok(his.body.data.some((game) => game.status === 'wished'), 'der Administrator pflegt sie');
  // Auch ein Filter darauf holt sie nicht fuer das Mitglied.
  const filtered = await lea('GET', '/videogames?status=wished');
  assert.deepEqual(filtered.body.data, []);
  assert.equal((await lea('GET', '/videogames?status=wished,wished')).body.data.length, 0);
});

test('Validierung kommt vor der Schreibung: 400 statt 500', async () => {
  const created = await admin('POST', '/videogames', { title: 'Codenames', casual: true });
  const id = created.body.data.id;
  const cases = [
    ['PUT', `/videogames/${id}/rating`, { score: 9 }],
    ['PUT', `/videogames/${id}/rating`, { score: '3' }],
    ['POST', `/videogames/${id}/status`, { status: 'wished' }],
    ['PATCH', `/videogames/${id}/players`, { preset: '7' }],
    ['PATCH', `/videogames/${id}/story-state`, { state: 'abandoned' }],
    ['POST', '/videogames', { title: '   ' }],
    ['POST', '/videogames', { title: 'Ohne Modus', status: 'active', preset: '2' }],
  ];
  for (const [method, path, body] of cases) {
    const res = await admin(method, path, body);
    assert.equal(res.status, 400, `${method} ${path}: ${JSON.stringify(res.body)}`);
  }
  assert.equal((await admin('PUT', `/videogames/${id}/rating`, { score: 9 })).body.reason, 'videogame_invalid');
  assert.equal((await admin('POST', '/videogames/999999/status', { status: 'paused' })).status, 404);
  assert.equal((await admin('GET', '/videogames/999999')).status, 404);
});

test('Spielerzahl und Modi sind die fuenf Kiosk-Knoepfe, nichts anderes', async () => {
  const created = await admin('POST', '/videogames', { title: 'Zug um Zug', casual: true });
  const id = created.body.data.id;
  const players = await admin('PATCH', `/videogames/${id}/players`, { preset: '5+' });
  assert.deepEqual([players.body.data.players_min, players.body.data.players_max], [5, 99]);
  const modes = await admin('PATCH', `/videogames/${id}/modes`, { casual: false, story: true });
  assert.equal(modes.body.data.casual, false);
  assert.equal(modes.body.data.story_state, 'not_started');
  assert.equal((await admin('PATCH', `/videogames/${id}/modes`, { casual: false, story: false })).status, 400);
});
