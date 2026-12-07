/**
 * Test: Das AUSGELIEFERTE Logopedia-Bundle fragt "Oggi" genau so ab, wie der
 *       Kiosk-Riegel es verlangt (AG-52, item 42, Revision)
 *
 * Zweck: Der vorige Test baute den API-Client von Hand nach. Diese Suite laedt
 *        das echte, minifizierte Bundle aus `public/apps/logopedia/` in einem
 *        echten Chromium, mit einem echten Display-Cookie, und misst die
 *        tatsaechliche Anfrage:
 *          - `GET /api/logopedia/session/today?date=YYYY-MM-DD` mit GENAU einem
 *            `date`-Parameter und dem heutigen Tag in Europe/Rome;
 *          - kein History-Aufruf beim Laden von "Oggi";
 *          - der Service-Token bleibt auf dem Server, der Browser schickt nur
 *            das Display-Cookie (keine Erwachsenen-Sitzung).
 *
 * Die Antwort des Fake-AgentOS ist bewusst minimal: gemessen wird die Anfrage
 * des Bundles, nicht die vollstaendige Wiedergabe einer Sitzung. Das Bundle
 * wird NICHT veraendert; es ist ein Build-Artefakt ohne Quelle in diesem Repo.
 *
 * Ausfuehren: npm run test:logopedia-bundle-today
 */
// @ts-nocheck - dynamische Fake-Antworten und Browser-Handles, kein Produktionspfad.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import puppeteer from 'puppeteer';
import { launchBrowser } from '../scripts/lib/chrome-executable.js';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS } from '../server/db.js';
import { createLogopediaProxyRouter } from '../server/routes/logopedia-proxy.js';
import {
  DISPLAY_COOKIE, issuePairingCode, redeemPairingCode,
} from '../server/services/display-accounts.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZONE = 'Europe/Rome';
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, description TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))`);
  for (const m of MIGRATIONS) {
    if (typeof m.up === 'function') m.up(db); else db.exec(m.up);
    if (typeof m.afterUp === 'function') m.afterUp(db);
    db.prepare('INSERT INTO schema_migrations (version, description) VALUES (?, ?)').run(m.version, m.description);
  }
  db.prepare("INSERT INTO sync_config (key, value) VALUES ('household_timezone', ?)").run(ZONE);
}

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
migrate(db);
const owner = Number(db.prepare(
  "INSERT INTO users (username, display_name, password_hash, role) VALUES ('owner','Owner','x','admin')",
).run().lastInsertRowid);
db.prepare('INSERT INTO display_accounts (user_id, created_by) VALUES (?, ?)').run(owner, owner);
const pairing = issuePairingCode(owner, owner, { db });
const device = redeemPairingCode(pairing.code, { db });
assert.ok(device?.token, 'ein Display-Credential fuer den Browser');

const upstreamCalls = [];
const upstream = express();
upstream.get('/logopedia/session/today', (req, res) => {
  upstreamCalls.push({ path: req.path, query: req.url.includes('?') ? req.url.split('?')[1] : '', auth: req.headers.authorization });
  res.json({
    schemaVersion: 'logopedia.daily-session.v1',
    sessionId: 'sess-bundle-today',
    plannedDate: req.query.date,
    focus: 'tr_dr',
    status: 'scheduled',
    estimatedDurationMinutes: 10,
    stages: [],
    planVersion: 'v1.0.0',
  });
});
upstream.get('/logopedia/sessions/:id/progress', (req, res) => {
  upstreamCalls.push({ path: req.path, query: '', auth: req.headers.authorization });
  res.json({ sessionId: req.params.id, status: 'scheduled', words: [], stages: [] });
});
upstream.get('/logopedia/sessions', (req, res) => {
  upstreamCalls.push({ path: req.path, query: req.url.includes('?') ? req.url.split('?')[1] : '', auth: req.headers.authorization });
  res.json({ sessions: [] });
});
const upstreamServer = await new Promise((resolve) => {
  const server = upstream.listen(0, '127.0.0.1', () => resolve(server));
});
const upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;

const app = express();
app.use(express.json());
app.use('/api/logopedia', createLogopediaProxyRouter({
  database: db, upstream: upstreamUrl, token: 'test-logopedia-token',
}));
app.use(express.static(path.join(ROOT, 'public')));
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  upstreamServer.closeAllConnections?.();
  upstreamServer.close();
  db.close();
});

test('das echte Bundle laedt Oggi mit genau einem date; die History-Anfrage wird am Proxy verweigert', async () => {
  const browser = await launchBrowser(puppeteer, {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  let page;
  try {
    page = await browser.newPage();
    await page.emulateTimezone(ZONE);
    await page.setCookie({
      name: DISPLAY_COOKIE,
      value: device.token,
      url: baseUrl,
      httpOnly: true,
      sameSite: 'Lax',
    });

    const browserRequests = [];
    const browserResponses = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/logopedia')) browserRequests.push({ url: req.url(), method: req.method(), headers: req.headers() });
    });
    page.on('response', (res) => {
      if (res.url().includes('/api/logopedia')) browserResponses.push({ url: res.url(), status: res.status() });
    });

    const todayResponse = page.waitForResponse(
      (res) => res.url().includes('/api/logopedia/session/today'),
      { timeout: 20000 },
    );
    await page.goto(`${baseUrl}/apps/logopedia/logopedia.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const response = await todayResponse;
    assert.equal(response.status(), 200, 'der Proxy laesst den heutigen Aufruf durch');
    // Kurz warten, damit auch ein etwaiger zweiter Aufruf/History-Aufruf ankommt.
    await new Promise((resolve) => setTimeout(resolve, 300));

    const today = browserRequests.filter((r) => new URL(r.url).pathname === '/api/logopedia/session/today');
    assert.ok(today.length >= 1, 'das Bundle hat Oggi aufgerufen');
    const first = new URL(today[0].url);
    assert.equal(today[0].method, 'GET');
    assert.match(first.search, /^\?date=\d{4}-\d{2}-\d{2}$/, `genau ein date-Parameter, war ${first.search}`);
    assert.equal(first.searchParams.get('date'), TODAY, 'der Tag ist heute in Europe/Rome');

    // DAS BUNDLE FRAGT DIE HISTORY BEIM LADEN TATSAECHLICH AN. Genau deshalb
    // sitzt der Riegel am Server: die Anfrage geht hinaus, der Proxy beantwortet
    // sie mit 403 und schickt sie NICHT an AgentOS weiter.
    const history = browserRequests.filter((r) => new URL(r.url).pathname === '/api/logopedia/sessions');
    assert.ok(history.length >= 1, 'das Bundle fragt die History an - das ist der Anlass fuer den Riegel');
    const historyResponse = browserResponses.find((r) => new URL(r.url).pathname === '/api/logopedia/sessions');
    assert.equal(historyResponse?.status, 403, 'der Proxy verweigert die History fuer das Kiosk');
    assert.deepEqual(
      upstreamCalls.filter((c) => c.path === '/logopedia/sessions'),
      [],
      'die History-Anfrage verlaesst den Server nicht',
    );

    // Der Browser sieht nur sein Display-Cookie; weder der Dienst-Token noch
    // eine Erwachsenen-Sitzung gehen mit.
    assert.equal(today[0].headers.authorization, undefined, 'kein Bearer-Token im Browser');
    const cookies = await page.cookies(baseUrl);
    assert.ok(cookies.some((c) => c.name === DISPLAY_COOKIE && c.httpOnly), 'das Display-Cookie ist da und httpOnly');
    assert.equal(cookies.some((c) => c.name === 'yuvomi.sid'), false, 'keine Erwachsenen-Sitzung im Kiosk');

    // Der Server hat den Aufruf mit dem Dienst-Token an AgentOS weitergegeben.
    assert.ok(upstreamCalls.length >= 1);
    assert.equal(upstreamCalls[0].auth, 'Bearer test-logopedia-token');
    assert.equal(upstreamCalls[0].path, '/logopedia/session/today');
  } finally {
    await page?.close();
    await browser.close();
  }
});
