/**
 * Test: Der Kiosk sieht von Logopedia nur den HEUTIGEN Tag (AG-52, item 42)
 *
 * Zweck: Der Riegel liegt am Proxy, nicht im vorgebauten Bundle. Diese Suite
 *        misst beide Seiten:
 *          - die reine Entscheidung (Pfad, Methode, rohe Query, Cache je Tag)
 *            inklusive der Varianten, die einen Parser austricksen sollen;
 *          - den echten Server mit einem Fake-AgentOS: das Display erreicht
 *            heute, aber keine History und keine fremde Sitzungs-ID; ein
 *            angemeldeter Mensch behaelt den vollen Blick.
 *
 * Die Sitzung wird SYNTHETISCH erzeugt. Es gibt keinen Zugriff auf die echte
 * AgentOS-API, keine echten Daten und kein Token aus der Umgebung.
 *
 * Ausfuehren: node --test test/test-logopedia-kiosk-today.js
 */
// @ts-nocheck - eine synthetische Suite: die dynamischen Fake-Upstream-Antworten und die SQL-Fixtures sind absichtlich ungetypt; der Produktionspfad traegt die Typen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3-multiple-ciphers';
import { todayKey, utcDateKey } from '../server/utils/timezone.js';
import {
  classifyLogopediaKioskRequest, createTodaySessionCache, LOGOPEDIA_SESSION_ID, rawQueryOf,
} from '../server/services/logopedia-kiosk-scope.js';
import { startTestServer, cookieHeader } from './server-ready.js';

const ZONE = 'Europe/Rome';

// Nur die eine Tabelle, die `todayKey` liest. `server/db.js` wird hier
// ABSICHTLICH nicht importiert: der Import verbindet die Datenbank, bevor
// `startTestServer` seine frische Datei setzen kann.
function buildDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sync_config (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', ?)").run(ZONE);
  return db;
}

const db = buildDb();

// --------------------------------------------------------
// Reine Entscheidung
// --------------------------------------------------------
test('heute: genau der heutige Tag mit genau einem date-Parameter ist erlaubt', () => {
  const day = '2026-12-07';
  for (const today of [day]) {
    const decision = classifyLogopediaKioskRequest({
      method: 'GET', path: '/session/today', originalUrl: `/api/logopedia/session/today?date=${today}`, today,
    });
    assert.deepEqual(decision, { allowed: true, kind: 'today', date: today });
  }
});

test('heute: ein anderer Tag, ein fehlender Tag und jede Query-Variante fallen durch', () => {
  const today = '2026-12-07';
  const denied = (query, status, reason) => {
    const decision = classifyLogopediaKioskRequest({
      method: 'GET', path: '/session/today', originalUrl: `/api/logopedia/session/today?${query}`, today,
    });
    assert.equal(decision.allowed, false, query);
    assert.equal(decision.status, status, query);
    assert.equal(decision.reason, reason, query);
  };
  denied('date=2026-12-06', 404, 'not_today');
  denied('date=2026-12-08', 404, 'not_today');
  denied('', 400, 'invalid_query');
  denied('date=2026-12-07&date=2026-12-06', 400, 'invalid_query');
  denied('date[]=2026-12-07', 400, 'invalid_query');
  denied('date=2026-12-07&other=1', 400, 'invalid_query');
  denied('date=2026-12-7', 400, 'invalid_query');
  denied('date=2026-13-01', 400, 'invalid_query');
  denied('%64ate=2026-12-07', 400, 'invalid_query');
  // Die rohe Query ist die einzige Quelle; ein bereits geparster Wert hilft nicht.
  const decision = classifyLogopediaKioskRequest({
    method: 'GET', path: '/session/today', originalUrl: '/api/logopedia/session/today?date=2026-12-07&date=2026-12-06', today,
  });
  assert.equal(decision.allowed, false);
});

test('heute: /session/today ist nur GET', () => {
  const decision = classifyLogopediaKioskRequest({
    method: 'POST', path: '/session/today', originalUrl: '/api/logopedia/session/today?date=2026-12-07', today: '2026-12-07',
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 405);
});

test('Sitzung: lesen, Fortschritt und Abschluss tragen ihre Methode, die ID ihre Form', () => {
  const day = '2026-12-07';
  const allowed = (method, path, action) => {
    const decision = classifyLogopediaKioskRequest({ method, path, originalUrl: `/api/logopedia${path}`, today: day });
    assert.equal(decision.allowed, true, `${method} ${path}`);
    assert.equal(decision.kind, 'session');
    assert.equal(decision.sessionId, 'sess-1');
    assert.equal(decision.action, action);
  };
  allowed('GET', '/sessions/sess-1', 'read');
  allowed('GET', '/sessions/sess-1/progress', 'progress');
  allowed('POST', '/sessions/sess-1/progress', 'progress');
  allowed('POST', '/sessions/sess-1/complete', 'complete');

  const refused = (method, path, status, reason) => {
    const decision = classifyLogopediaKioskRequest({ method, path, originalUrl: `/api/logopedia${path}`, today: day });
    assert.equal(decision.allowed, false, `${method} ${path}`);
    assert.equal(decision.status, status, `${method} ${path}`);
    if (reason) assert.equal(decision.reason, reason, `${method} ${path}`);
  };
  refused('POST', '/sessions/sess-1', 405, 'method');
  refused('GET', '/sessions/sess-1/complete', 405, 'method');
  refused('DELETE', '/sessions/sess-1/progress', 405, 'method');
  refused('GET', '/sessions/../sess-1', 404);
  refused('GET', '/sessions/sess-1/', 403, 'history');
  refused('GET', '/sessions/sess-1/progress/x', 403, 'history');
  refused('GET', '/sessions/%2e%2e%2fsess-1', 404);
  assert.equal(LOGOPEDIA_SESSION_ID.test('a'), false);
  assert.equal(LOGOPEDIA_SESSION_ID.test('sess-1'), true);
});

test('History: die Sammlung ist fuer ein Kiosk gesperrt, nicht nur gefiltert', () => {
  const decision = classifyLogopediaKioskRequest({
    method: 'GET', path: '/sessions',
    originalUrl: '/api/logopedia/sessions?from=2026-12-01&to=2026-12-07', today: '2026-12-07',
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.status, 403);
  assert.equal(decision.reason, 'history');
});

test('Cache: die ID von gestern ist morgen keine Erlaubnis', () => {
  const cache = createTodaySessionCache();
  cache.remember('2026-12-07', 'sess-1');
  assert.equal(cache.matches('2026-12-07', 'sess-1'), true);
  assert.equal(cache.matches('2026-12-08', 'sess-1'), false);
  assert.equal(cache.get('2026-12-08'), null);
  cache.remember('2026-12-08', 'sess-2');
  assert.equal(cache.matches('2026-12-08', 'sess-2'), true);
  cache.remember('2026-12-07', 'not a session id!');
  assert.equal(cache.matches('2026-12-07', 'not a session id!'), false);
});

test('rawQueryOf: nur die Bytes hinter dem ersten Fragezeichen', () => {
  assert.equal(rawQueryOf('/api/logopedia/session/today?date=2026-12-07'), 'date=2026-12-07');
  assert.equal(rawQueryOf('/api/logopedia/sessions'), '');
  assert.equal(rawQueryOf('/api/logopedia/sessions?from=a?b=c'), 'from=a?b=c');
});

// --------------------------------------------------------
// Heute um Mitternacht und ueber die DST-Grenze (Haushaltszone Europe/Rome)
// --------------------------------------------------------
test('todayKey: 23:30 UTC ist in Rom schon der naechste Tag (Sommerzeit)', () => {
  // 2026-03-28 23:30 UTC = 2026-03-29 00:30 CET (DST beginnt erst um 01:00 UTC).
  assert.equal(todayKey(db, new Date('2026-03-28T23:30:00Z')), '2026-03-29');
  assert.equal(todayKey(db, new Date('2026-03-28T22:59:59Z')), '2026-03-28');
});

test('todayKey: 22:30 UTC ist in Rom schon der naechste Tag (Winterzeit)', () => {
  // 2026-10-24 22:30 UTC = 2026-10-25 00:30 CEST; die Rueckstellung ist um 01:00 UTC.
  assert.equal(todayKey(db, new Date('2026-10-24T22:30:00Z')), '2026-10-25');
  assert.equal(todayKey(db, new Date('2026-10-25T23:30:00Z')), '2026-10-26');
});

// --------------------------------------------------------
// Der echte Proxy gegen ein Fake-AgentOS
// --------------------------------------------------------
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
const YESTERDAY = utcDateKey(new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86400000));
const TODAY_ID = 'sess-today-1';
const YESTERDAY_ID = 'sess-yesterday-1';

const upstreamCalls = [];
const upstream = express();
upstream.use(express.json());
upstream.use((req, res, next) => {
  upstreamCalls.push(`${req.method} ${req.path}${req.url.includes('?') ? `?${req.url.split('?')[1]}` : ''}`);
  if (req.headers.authorization !== 'Bearer test-logopedia-token') {
    return res.status(401).json({ error: 'no token' });
  }
  next();
});
const todaySession = {
  schemaVersion: 'logopedia.daily-session.v1',
  sessionId: TODAY_ID,
  plannedDate: TODAY,
  status: 'scheduled',
};
upstream.get('/logopedia/session/today', (req, res) => {
  if (req.query.date !== TODAY) return res.status(404).json({ error: 'not found' });
  res.json(todaySession);
});
upstream.get('/logopedia/sessions', (_req, res) => {
  res.json({ sessions: [
    { ...todaySession },
    { schemaVersion: 'logopedia.daily-session.v1', sessionId: YESTERDAY_ID, plannedDate: YESTERDAY, status: 'completed' },
  ] });
});
upstream.get('/logopedia/sessions/:id', (req, res) => {
  if (req.params.id === TODAY_ID) return res.json(todaySession);
  res.json({ schemaVersion: 'logopedia.daily-session.v1', sessionId: YESTERDAY_ID, plannedDate: YESTERDAY, status: 'completed' });
});
upstream.get('/logopedia/sessions/:id/progress', (req, res) => {
  res.json({ sessionId: req.params.id, status: 'active', words: [], stages: [] });
});
upstream.post('/logopedia/sessions/:id/progress', (req, res) => {
  res.json({ sessionId: req.params.id, status: 'active', words: [], stages: [] });
});
upstream.post('/logopedia/sessions/:id/complete', (req, res) => {
  if (req.params.id !== TODAY_ID) return res.status(404).json({ error: 'not today' });
  res.json({ sessionId: TODAY_ID, status: 'completed' });
});
const upstreamServer = await new Promise((resolve) => {
  const server = upstream.listen(0, '127.0.0.1', () => resolve(server));
});
const upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;

const { baseUrl: BASE } = await startTestServer({
  name: 'logopedia-kiosk-today',
  env: {
    SESSION_SECRET: 'test-logopedia-kiosk-today-min32chars',
    FAMILY_LOGOPEDIA_API: upstreamUrl,
    FAMILY_LOGOPEDIA_TOKEN: 'test-logopedia-token',
    RATE_LIMIT_MAX_ATTEMPTS: '200',
    RATE_LIMIT_WINDOW_MS: '60000',
    TZ: ZONE,
    // Ohne gebautes dist/ startet der Server nicht; die API-Suite braucht die
    // Shell nicht.
    YUVOMI_DEV_FRONTEND: 'vite',
  },
});

test.after(() => {
  upstreamServer.closeAllConnections?.();
  upstreamServer.close();
});

const dbmod = await import('../server/db.js');
const serverDb = dbmod.get();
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

function asHuman(session) {
  return async (method, path) => {
    const res = await fetch(`${BASE}/api/logopedia${path}`, {
      method,
      headers: { Cookie: session.cookie },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

function asKiosk(token) {
  return async (method, path, body) => {
    const res = await fetch(`${BASE}/api/logopedia${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: `${DISPLAY_COOKIE}=${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

const admin = await login('admin', 'adminpass123');

async function pairDisplay() {
  const json = { 'Content-Type': 'application/json', Cookie: admin.cookie, 'X-CSRF-Token': admin.csrfToken };
  const created = await fetch(`${BASE}/api/v1/displays`, {
    method: 'POST', headers: json, body: JSON.stringify({ display_name: 'Kueche' }),
  });
  assert.equal(created.status, 201);
  const { id } = (await created.json()).data;
  const issued = await fetch(`${BASE}/api/v1/displays/${id}/pairing-code`, { method: 'POST', headers: json, body: '{}' });
  assert.equal(issued.status, 201);
  const { code } = (await issued.json()).data;
  const paired = await fetch(`${BASE}/api/v1/displays/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  });
  assert.equal(paired.status, 201);
  const match = String(paired.headers.get('set-cookie') || '').match(new RegExp(`${DISPLAY_COOKIE}=([^;]+)`));
  assert.ok(match, 'das Credential kommt als Cookie');
  return decodeURIComponent(match[1]);
}

const displayToken = await pairDisplay();
const kiosk = asKiosk(displayToken);
const human = asHuman(admin);

// ERSTER Kiosk-Aufruf ist absichtlich ein Fortschritt, bevor je /session/today
// gelesen wurde: ein frisch gestarteter Server hat keinen Cache, und der Riegel
// muss die heutige Sitzung trotzdem autoritativ holen.
test('Kiosk: ein Fortschritt ohne vorherigen Heute-Aufruf holt die Sitzung autoritativ', async () => {
  upstreamCalls.length = 0;
  const res = await kiosk('GET', `/sessions/${TODAY_ID}/progress`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(upstreamCalls.some((c) => c.startsWith('GET /logopedia/session/today')), 'die heutige Sitzung wurde geholt');
});

test('Kiosk: die heutige Sitzung ist erlaubt', async () => {
  const res = await kiosk('GET', `/session/today?date=${TODAY}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.sessionId, TODAY_ID);
});

test('Kiosk: die History-Liste wird am Proxy abgewiesen, ohne AgentOS zu fragen', async () => {
  upstreamCalls.length = 0;
  const res = await kiosk('GET', `/sessions?from=${YESTERDAY}&to=${TODAY}`);
  assert.equal(res.status, 403);
  assert.equal(res.body.reason, 'history');
  assert.equal(upstreamCalls.length, 0, 'die History-Anfrage verlaesst den Server nicht');
});

test('Kiosk: die ID eines anderen Tages wird abgewiesen, ohne AgentOS zu fragen', async () => {
  upstreamCalls.length = 0;
  const res = await kiosk('GET', `/sessions/${YESTERDAY_ID}`);
  assert.equal(res.status, 404);
  assert.equal(res.body.reason, 'not_today');
  assert.equal(upstreamCalls.length, 0, 'eine fremde ID wird nicht einmal nachgeschlagen');
});

test('Kiosk: Fortschritt und Abschluss der heutigen Sitzung bleiben bedienbar', async () => {
  const g = await kiosk('GET', `/sessions/${TODAY_ID}/progress`);
  assert.equal(g.status, 200);
  const p = await kiosk('POST', `/sessions/${TODAY_ID}/progress`, { cursor: 1 });
  assert.equal(p.status, 200);
  const c = await kiosk('POST', `/sessions/${TODAY_ID}/complete`, { status: 'completed' });
  assert.equal(c.status, 200);
  assert.equal(c.body.status, 'completed');
});

test('Kiosk: /session/today mit einem anderen Tag ist nicht die heutige Sitzung', async () => {
  const res = await kiosk('GET', `/session/today?date=${YESTERDAY}`);
  assert.equal(res.status, 404);
  assert.equal(res.body.reason, 'not_today');
});

test('Kiosk: Query-Varianten kommen nicht durch', async () => {
  for (const query of [
    `date=${TODAY}&date=${YESTERDAY}`,
    `date[]=${TODAY}`,
    `date=${TODAY}&x=1`,
    '',
  ]) {
    const res = await kiosk('GET', `/session/today?${query}`);
    assert.equal(res.status, 400, query);
  }
});

test('Kiosk: die Methoden der Sitzung bleiben eng', async () => {
  assert.equal((await kiosk('POST', `/sessions/${TODAY_ID}`, {})).status, 405);
  assert.equal((await kiosk('GET', `/sessions/${TODAY_ID}/complete`)).status, 405);
  assert.equal((await kiosk('DELETE', `/sessions/${TODAY_ID}/progress`)).status, 405);
});

test('Gast: ein angemeldeter Split-Ausgaben-Gast sieht die Familien-History nicht', async () => {
  const created = await fetch(`${BASE}/api/v1/auth/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'X-CSRF-Token': admin.csrfToken },
    body: JSON.stringify({ username: 'guest', display_name: 'Guest', password: 'guestpass12345', role: 'member' }),
  });
  assert.equal(created.status, 201, JSON.stringify(await created.clone().json().catch(() => null)));
  const guestId = (await created.json()).user.id;
  const guest = await login('guest', 'guestpass12345');
  // Erst das Konto, dann die Gast-Markierung: die Sitzung bleibt bestehen, der
  // Haushaltsbegriff aendert sich - dieselbe Frage, die der Proxy stellt.
  serverDb.prepare('INSERT INTO split_expense_guest_users (user_id) VALUES (?)').run(guestId);
  const res = await asHuman(guest)('GET', `/sessions?from=${YESTERDAY}&to=${TODAY}`);
  assert.equal(res.status, 403, 'ein Gast ist kein Haushaltsmitglied');
});

test('Mensch: das Control Center behaelt die History und jede Sitzungs-ID', async () => {
  upstreamCalls.length = 0;
  const history = await human('GET', `/sessions?from=${YESTERDAY}&to=${TODAY}`);
  assert.equal(history.status, 200);
  assert.equal(history.body.sessions.length, 2);

  const other = await human('GET', `/sessions/${YESTERDAY_ID}`);
  assert.equal(other.status, 200);
  assert.equal(other.body.sessionId, YESTERDAY_ID);
});

test('ohne Credential: der Proxy antwortet 401, auch fuer heute', async () => {
  const res = await fetch(`${BASE}/api/logopedia/session/today?date=${TODAY}`);
  assert.equal(res.status, 401);
});

test('ohne konfigurierten Token: 503, nicht "irgendwie durch"', async () => {
  // Der Server dieser Suite hat einen Token. Geprueft wird die Gegenprobe am
  // Router selbst: eine Instanz ohne Token antwortet 503, bevor sie irgendetwas
  // weiterreicht. (Der echte Server wird dafuer nicht neu gestartet.)
  const { createLogopediaProxyRouter } = await import('../server/routes/logopedia-proxy.js');
  const router = createLogopediaProxyRouter({ database: serverDb, upstream: upstreamUrl, token: '' });
  const app = express();
  app.use('/api/logopedia', router);
  const probe = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  try {
    const url = `http://127.0.0.1:${probe.address().port}/api/logopedia/session/today?date=${TODAY}`;
    const res = await fetch(url, { headers: { Cookie: `${DISPLAY_COOKIE}=${displayToken}` } });
    assert.equal(res.status, 503);
  } finally {
    probe.closeAllConnections?.();
    probe.close();
  }
});
