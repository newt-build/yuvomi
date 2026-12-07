/**
 * Modul: Videogiochi am gekoppelten Display
 * Zweck: die fuenf Schreibwege des Kiosks und die eine Zusage, die nicht
 *        verhandelbar ist: eine Wunschliste existiert fuer ein Tablet NICHT,
 *        auch nicht ueber die API. Dazu: ohne gewaehlte Person keine
 *        Schreibung, eine Person ohne `videogames:write` bekommt 403, ein
 *        `wished`-Spiel bleibt unantastbar, und der Katalog ist nicht
 *        schreibbar (kein Anlegen, kein Loeschen).
 * Ausfuehren: npm run test:videogames-display
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer, cookieHeader } from './server-ready.js';

const { baseUrl: BASE } = await startTestServer({
  name: 'videogames-display',
  env: {
    SESSION_SECRET: 'test-videogames-display-secret-32c',
    RATE_LIMIT_MAX_ATTEMPTS: '80',
    RATE_LIMIT_WINDOW_MS: '60000',
  },
});
const dbmod = await import('../server/db.js');
const db = dbmod.get();
const { DISPLAY_COOKIE } = await import('../server/services/display-accounts.js');

await fetch(`${BASE}/api/v1/auth/setup`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', display_name: 'Admin', password: 'adminpass123' }),
});

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const cookie = cookieHeader(res.headers.get('set-cookie'));
  const me = await (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Cookie: cookie } })).json();
  return { cookie, csrfToken: me.csrfToken };
}

function as(session) {
  const headers = { 'Content-Type': 'application/json', Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken };
  return async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

/**
 * Ein Request, wie ihn das Tablett stellt - und zwar wie ein BROWSER ihn stellt.
 *
 * WARUM HIER EIN COOKIE-GLAS STEHT UND NICHT NUR DAS GERAETE-COOKIE. Ein
 * Display hat keine Sitzung: `requireAuth` erkennt es am Credential und kehrt
 * zurueck, und das Koppeln zerstoert eine vorhandene Sitzung ausdruecklich.
 * Der CSRF-Schutz haengt aber genau daran - `csrfMiddleware` legt seinen Token
 * in `req.session` ab (server/middleware/csrf.js:33-35) und laesst nur
 * `api_method === 'api_token'` daran vorbei. Fuer ein Display heisst das: der
 * erste Request erzeugt eine leere Sitzung NUR fuer den Token, der Server
 * schickt `yuvomi.sid` und `X-CSRF-Token` mit, und der Browser fuehrt beides
 * ab da mit. Ohne dieses Mitfuehren bekommt jeder Request eine neue Sitzung mit
 * neuem Token, und jeder Schreibversuch endet in 403.
 *
 * DAS IST KEINE TESTKULISSE, SONDERN DER ECHTE WEG. Bis #1208 fiel es nicht
 * auf, weil ein Display nur GET stellte und `csrfMiddleware` sichere Methoden
 * durchwinkt. #1209 ist der erste Schreibpfad eines Tabletts, und er laeuft
 * ueber diese leere Sitzung. Ein Test, der den Token von Hand daneben legt,
 * haette die Abhaengigkeit verdeckt statt sie zu belegen - deshalb steht sie
 * hier nachgebaut, mit einem eigenen Test darauf.
 */
function asDisplay(token) {
  const jar = new Map([[DISPLAY_COOKIE, token]]);
  let csrf = null;
  const send = async (method, path, body) => {
    const headers = {
      'Content-Type': 'application/json',
      Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const fresh = res.headers.get('x-csrf-token');
    if (fresh) csrf = fresh;
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  // DER VORLAUF-GET IST DER START DER APP, nicht eine Bequemlichkeit des Tests.
  // Ein Tablett laedt seine Seite, und dabei faellt die leere Sitzung samt
  // Token an. Erst danach kann jemand etwas antippen. Ohne diesen Schritt
  // haette der erste Schreibversuch je Test 403 gemessen, und welcher Test das
  // trifft, haenge an der Reihenfolge der Tests: genau die versteckte Kopplung,
  // die eine Suite spaeter zufaellig gruen oder rot macht.
  //
  // UND ER GEHT NICHT AUF `/auth/me`, SO NAHELIEGEND DAS WAERE. Der Auth-Router
  // ist auf `/api/v1/auth` montiert und haengt damit VOR den globalen Gates und
  // vor `csrfMiddleware` - eine Antwort von dort traegt weder Token noch
  // Sitzungs-Cookie. Der erste Anlauf hier tat genau das und mass 403, waehrend
  // jeder andere Test gruen war, weil der erste von ihnen den Token zufaellig
  // schon geholt hatte. `/preferences` liegt hinter den Gates und ist
  // ohnehin einer der drei Pfade, die ein Display beim Start liest.
  return async (method, path, body) => {
    if (!csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) await send('GET', '/preferences');
    return send(method, path, body);
  };
}


const admin = as(await login('admin', 'adminpass123'));

// Der Haushalt: ein Tablet und zwei Kinder (eines ohne Spielrecht).
const createdDisplay = await admin('POST', '/displays', { display_name: 'Salotto' });
const displayId = createdDisplay.body.data.id;
const issued = await admin('POST', `/displays/${displayId}/pairing-code`, {});
const paired = await fetch(`${BASE}/api/v1/displays/pair`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ code: issued.body.data.code }),
});
const displayToken = decodeURIComponent(
  String(paired.headers.get('set-cookie') || '').match(new RegExp(`${DISPLAY_COOKIE}=([^;]+)`))[1],
);
const display = asDisplay(displayToken);

async function addMember(username, name) {
  const res = await admin('POST', '/auth/users', {
    username, display_name: name, password: 'memberpass123', family_role: 'child',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return Number(res.body.user.id);
}
const LEA = await addMember('lea', 'Lea');
const MAX = await addMember('max', 'Max');

function addGame(title, body = {}) {
  const result = db.prepare(`
    INSERT INTO videogames (title, status, players_min, players_max, casual, story, story_state)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id
  `).get(title, body.status ?? 'paused', body.players_min ?? null, body.players_max ?? null,
    body.casual ?? 0, body.story ?? 0, body.story_state ?? null);
  return Number(result.id);
}

test('das Tablet sieht nur eigene Spiele: keine Wunschliste, auch nicht ueber den Filter', async () => {
  const owned = addGame('Catan', { status: 'active', players_min: 3, players_max: 4, casual: 1 });
  const wished = addGame('Wunschspiel', { status: 'wished' });
  const all = await display('GET', '/videogames');
  assert.equal(all.status, 200);
  assert.ok(all.body.data.some((game) => game.id === owned));
  assert.ok(!all.body.data.some((game) => game.id === wished), 'keine wished-Zeile in der Antwort');
  for (const path of ['/videogames?status=wished', '/videogames?status=paused,wished', `/videogames/${wished}`]) {
    const res = await display('GET', path);
    if (path.startsWith('/videogames/')) assert.equal(res.status, 404, path);
    else assert.ok(!res.body.data.some((game) => game.id === wished), path);
  }
});

test('ohne gewaehlte Person schreibt das Tablet nichts', async () => {
  const id = addGame('Azul', { casual: 1 });
  for (const [method, path, body] of [
    ['PUT', `/videogames/${id}/rating`, { score: 5 }],
    ['POST', `/videogames/${id}/status`, { status: 'paused' }],
    ['PATCH', `/videogames/${id}/modes`, { casual: true, story: false }],
    ['PATCH', `/videogames/${id}/players`, { preset: '2' }],
  ]) {
    const res = await display(method, path, body);
    assert.equal(res.status, 400, `${method} ${path}: ${JSON.stringify(res.body)}`);
  }
  assert.equal(db.prepare('SELECT status FROM videogames WHERE id = ?').get(id).status, 'paused');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM videogame_ratings WHERE game_id = ?').get(id).n, 0);
});

test('eine unbekannte Person und eine Person ohne Spielrecht werden abgewiesen', async () => {
  const id = addGame('Codenames', { casual: 1 });
  assert.equal((await display('PUT', `/videogames/${id}/rating`, { score: 4, user_id: 999999 })).status, 400);
  assert.equal((await display('PUT', `/videogames/${id}/rating`, { score: 4, user_id: displayId })).status, 400,
    'das Tablet selbst ist kein Haushaltsmitglied');
  db.prepare(`
    INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('user', ?, 'module', 'videogames', 'read')
  `).run(String(MAX));
  try {
    const res = await display('PUT', `/videogames/${id}/rating`, { score: 4, user_id: MAX });
    assert.equal(res.status, 403);
    assert.equal(res.body.reason, 'acting_person_no_access');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM videogame_ratings WHERE game_id = ?').get(id).n, 0);
  } finally {
    db.prepare("DELETE FROM access_permissions WHERE subject_id = ? AND resource_key = 'videogames'").run(String(MAX));
  }
});

test('die fuenf Handlungen gehen fuer die gewaehlte Person durch', async () => {
  const id = addGame('Zug um Zug', { casual: 1 });
  const rated = await display('PUT', `/videogames/${id}/rating`, { score: 5, user_id: LEA });
  assert.equal(rated.status, 200);
  assert.equal(rated.body.data.rating_count, 1);
  assert.equal(db.prepare('SELECT user_id, score FROM videogame_ratings WHERE game_id = ?').get(id).user_id, LEA);

  const players = await display('PATCH', `/videogames/${id}/players`, { preset: '2', user_id: LEA });
  assert.deepEqual([players.body.data.players_min, players.body.data.players_max], [2, 2]);

  const modes = await display('PATCH', `/videogames/${id}/modes`, { casual: false, story: true, user_id: LEA });
  assert.equal(modes.body.data.story_state, 'not_started');

  const story = await display('PATCH', `/videogames/${id}/story-state`, { state: 'playing', user_id: LEA });
  assert.equal(story.body.data.story_state, 'playing');

  const active = await display('POST', `/videogames/${id}/status`, { status: 'active', user_id: LEA });
  assert.equal(active.status, 200);
  assert.equal(active.body.data.status, 'active');

  // "Abbandonato" und zurueck: das Tablet darf beides, die Oberflaeche fragt nach.
  assert.equal((await display('POST', `/videogames/${id}/status`, { status: 'abandoned', user_id: LEA })).status, 200);
  assert.equal((await display('POST', `/videogames/${id}/status`, { status: 'paused', user_id: LEA })).status, 200);
});

test('ein Wunschspiel bleibt fuer das Tablet unantastbar', async () => {
  const wished = addGame('Wunsch', { status: 'wished' });
  for (const [method, path, body] of [
    ['PUT', `/videogames/${wished}/rating`, { score: 5, user_id: LEA }],
    ['POST', `/videogames/${wished}/status`, { status: 'paused', user_id: LEA }],
    ['PATCH', `/videogames/${wished}/modes`, { casual: true, user_id: LEA }],
    ['PATCH', `/videogames/${wished}/players`, { preset: '1', user_id: LEA }],
    ['PATCH', `/videogames/${wished}/story-state`, { state: 'playing', user_id: LEA }],
  ]) {
    const res = await display(method, path, body);
    assert.equal(res.status, 400, `${method} ${path}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.reason, 'videogame_wished');
  }
  assert.equal(db.prepare('SELECT status FROM videogames WHERE id = ?').get(wished).status, 'wished');
});

test('der Katalog bleibt zu: kein Anlegen, kein Aendern, kein Loeschen', async () => {
  const id = addGame('Katalogspiel', { casual: 1 });
  assert.equal((await display('POST', '/videogames', { title: 'Neu', user_id: LEA })).status, 403);
  assert.equal((await display('PATCH', `/videogames/${id}`, { title: 'Anders', user_id: LEA })).status, 403);
  assert.equal((await display('DELETE', `/videogames/${id}`, { user_id: LEA })).status, 403);
  assert.equal(db.prepare('SELECT title FROM videogames WHERE id = ?').get(id).title, 'Katalogspiel');
});

test('die Personenliste des Tablets traegt can_rate, additiv', async () => {
  const people = await display('GET', '/displays/people');
  assert.equal(people.status, 200);
  const lea = people.body.data.find((person) => person.id === LEA);
  assert.equal(lea.can_rate, true);
  // Ein alter Client sieht dieselben Felder wie vorher plus eines - nichts umbenannt.
  for (const key of ['id', 'display_name', 'avatar_color', 'avatar_data', 'can_tick_off', 'can_redeem', 'can_rate']) {
    assert.ok(key in lea, key);
  }
});
