/**
 * Test: Das AUSGELIEFERTE Logopedia-Bundle rendert "Oggi" mit einer
 *       Uebungszeile, nachdem der Proxy die History mit 403 abgewiesen hat
 *       (AG-52, item 42, Revision)
 *
 * Zweck: Der vorige Test baute den API-Client von Hand nach und mass nur die
 *        Anfrage. Diese Suite laedt das echte, minifizierte Bundle aus
 *        `public/apps/logopedia/` in Chromium, mit einem echten Display-Cookie
 *        und einem synthetischen AgentOS:
 *          - `GET /session/today?date=YYYY-MM-DD` mit GENAU einem date-Parameter
 *            und dem heutigen Tag in Europe/Rome;
 *          - die History-Anfrage des Bundles wird vom Proxy mit 403 beantwortet
 *            und erreicht AgentOS nicht;
 *          - danach rendert das Bundle wirklich "Oggi", die Ueberschrift
 *            "Un passo alla volta" und eine Uebungszeile aus der Sitzung;
 *          - der Browser hat nur das Display-Cookie, keinen Dienst-Token und
 *            keine Erwachsenen-Sitzung.
 *
 * Die Sitzung und der Fortschritt sind synthetisch und entsprechen dem
 * veroeffentlichten Logopedia-Vertrag (`logopedia.daily-session.v1`,
 * `logopedia.session-progress.v1`); es gibt keine echten Daten. Das Bundle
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
const SESSION_ID = 'sess-bundle-today';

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

// ── Synthetische, vertragsgueltige Sitzung (aus dem AgentOS-Engine-Fixture) ──
const TR_DR_WORDS = [
  'treno', 'drago', 'trucco', 'trono', 'tromba', 'tratta', 'drupa', 'drappo', 'tribù', 'truciolo',
  'dritto', 'trifoglio', 'trave', 'dromedario', 'tram', 'dritta', 'trota', 'drone', 'truppa', 'trivella',
];
const normalizeWord = (text) => text
  .trim().normalize('NFKC').toLowerCase().normalize('NFD')
  .replace(/\p{M}/gu, '').replace(/[^a-z']/g, '');

function word(index) {
  return {
    id: `word.${String(index).padStart(2, '0')}`,
    text: TR_DR_WORDS[index],
    normalization: normalizeWord(TR_DR_WORDS[index]),
    focus: 'tr_dr',
    subgroup: 'gruppo_consonantico',
    difficulty: 'easy',
    ageRange: { min: 5, max: 9 },
    reviewState: 'approved',
    origin: 'seed.catalog.v1',
    version: 'v1',
  };
}

function exercise(overrides = {}) {
  return {
    id: 'exercise.warmup.comandi',
    phase: 1,
    name: 'Lista di Comandi',
    description: 'Segui i comandi uno alla volta.',
    instruction: 'Tocca il naso, poi applaudi.',
    mode: 'instruction',
    targetSeconds: 180,
    recommendedRepetitions: 5,
    safetyConstraints: 'Nessun oggetto in bocca.',
    active: true,
    catalogVersion: 'v1',
    ...overrides,
  };
}

function story() {
  return {
    schemaVersion: 'road-games.story.v1',
    storyId: 'story.leo.stella',
    version: 'v1',
    title: 'Leo e la stella',
    language: 'it',
    ageRange: { min: 6, max: 8 },
    rightsClass: 'product_safe_original',
    lifecycle: 'published',
    origin: 'curated',
    estimatedSeconds: 240,
    segments: [
      { number: 1, title: 'La partenza', text: 'Leo il gattino esce di casa.', estimatedSeconds: 90, requiredFocus: 'tr_dr' },
      { number: 2, title: 'La stella', text: 'Leo trova la sua stella.', estimatedSeconds: 70, requiredFocus: 'tr_dr' },
    ],
    questions: [
      {
        id: 'story.q1', order: 1, prompt: 'Cosa cerca Leo?', type: 'comprehension', segmentNumber: 1,
        options: ['La palla', 'La stella', 'La luna'],
        feedbackPerOption: ['Non questa volta.', 'Sì, la stella!', 'Quasi!'],
        preferredOptionIndexes: [1],
      },
      {
        id: 'story.q2', order: 2, prompt: 'Come si sente Leo?', type: 'empathy', segmentNumber: 2,
        options: ['Triste', 'Contento', 'Assonnato'],
        feedbackPerOption: ['Non credo.', 'Sì, è contento!', 'Forse più tardi.'],
        preferredOptionIndexes: [1],
      },
      {
        id: 'story.q3', order: 3, prompt: 'Cosa farai domani?', type: 'autonomy',
        options: ['Guardare la stella', 'Non so', 'Riposo'],
        feedbackPerOption: ['Che bella idea!', 'Va bene anche così.', 'Anche riposare è giusto.'],
        preferredOptionIndexes: [0],
      },
    ],
    topics: [],
  };
}

function session(plannedDate) {
  return {
    schemaVersion: 'logopedia.daily-session.v1',
    sessionId: SESSION_ID,
    plannedDate,
    focus: 'tr_dr',
    status: 'scheduled',
    estimatedDurationMinutes: 15,
    stages: [
      { kind: 'instruction', phase: 1, title: 'Riscaldamento', instruction: 'Segui i comandi.', estimatedSeconds: 180, exercise: exercise() },
      { kind: 'timer', phase: 2, title: 'Vibrazione', instruction: 'Ripeti le sillabe.', estimatedSeconds: 180, exercise: exercise({ id: 'exercise.phase2.motore', phase: 2, name: 'Suono del Motore', mode: 'timer' }) },
      { kind: 'word_list', phase: 3, title: 'Precisione', instruction: 'Ripeti ogni parola 3-5 volte con attenzione.', estimatedSeconds: 300, words: Array.from({ length: 20 }, (_, index) => word(index)) },
      { kind: 'story', phase: 5, title: 'La storia del giorno', instruction: 'Leggi e rispondi.', estimatedSeconds: 240, targetFocus: 'tr_dr', story: story() },
    ],
    planVersion: 'v1',
  };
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
upstream.use(express.json());
upstream.get('/logopedia/session/today', (req, res) => {
  upstreamCalls.push({ path: req.path, query: req.url.includes('?') ? req.url.split('?')[1] : '', auth: req.headers.authorization });
  res.json(session(req.query.date));
});
// Kein gespeicherter Fortschritt: die UI zeigt die echte Elternwahl. Der
// Klick darauf erzeugt den Fortschritt ueber den ausgelieferten Engine-Pfad,
// nicht ueber ein handgebautes JSON.
upstream.get('/logopedia/sessions/:id/progress', (req, res) => {
  upstreamCalls.push({ path: req.path, query: '', auth: req.headers.authorization });
  res.status(404).json({ error: 'no progress' });
});
upstream.post('/logopedia/sessions/:id/progress', (req, res) => {
  upstreamCalls.push({ path: req.path, query: '', auth: req.headers.authorization });
  res.json(req.body);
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

test('das echte Bundle laedt Oggi mit genau einem date, verliert die History am Proxy und rendert eine Uebungszeile', async () => {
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
    const historyResponsePromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/logopedia/sessions',
      { timeout: 20000 },
    );
    await page.goto(`${baseUrl}/apps/logopedia/logopedia.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const response = await todayResponse;
    assert.equal(response.status(), 200, 'der Proxy laesst den heutigen Aufruf durch');
    const historyResponse = await historyResponsePromise;
    assert.equal(historyResponse.status(), 403, 'der Proxy verweigert die History fuer das Kiosk');

    // Der eigentliche Beweis: die Sitzung parsed, die echte Elternwahl wird
    // gerendert, und nach dem Klick darauf steht die Uebungszeile im Dokument -
    // nach dem 403 der History. Der Fortschritt entsteht im ausgelieferten
    // Engine-Pfad, nicht aus einem handgebauten JSON.
    await page.waitForSelector('.lp-parent-choice', { timeout: 20000 });
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('.lp-parent-choice button')]
        .find((candidate) => candidate.textContent?.includes('Mamma accompagna'));
      if (!button) throw new Error('Mamma-Knopf fehlt');
      button.click();
    });
    await page.waitForSelector('.lp-phase-list', { timeout: 20000 });
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('.lp-actions button')]
        .find((candidate) => candidate.textContent?.includes('Inizia la sessione'));
      if (!button) throw new Error('Startknopf fehlt');
      button.click();
    });
    await page.waitForSelector('.lp-exercise-name', { timeout: 20000 });
    const rendered = await page.evaluate(() => ({
      title: document.querySelector('.lp-header h1')?.textContent ?? '',
      eyebrow: document.querySelector('.lp-header .lp-eyebrow')?.textContent ?? '',
      exercise: document.querySelector('.lp-exercise-name')?.textContent ?? '',
      stage: document.querySelector('.lp-stage-title')?.textContent ?? '',
      hasOggi: [...document.querySelectorAll('button')].some((button) => button.textContent === 'Oggi'),
      hasHistory: [...document.querySelectorAll('button')].some((button) => button.textContent === 'Date e storico'),
    }));
    assert.equal(rendered.title, 'Un passo alla volta');
    assert.match(rendered.eyebrow, /spazio condiviso con un adulto/i);
    assert.equal(rendered.exercise, 'Lista di Comandi');
    assert.equal(rendered.stage, 'Riscaldamento');
    assert.equal(rendered.hasOggi, true);
    assert.equal(rendered.hasHistory, true, 'der History-Eintrag ist in der UI weiterhin da');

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
    assert.equal(
      browserResponses.find((r) => new URL(r.url).pathname === '/api/logopedia/sessions')?.status,
      403,
      'auch die aufgezeichnete Antwort ist die 403',
    );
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
    assert.ok(upstreamCalls.some((c) => c.path === `/logopedia/sessions/${SESSION_ID}/progress`), 'der Fortschritt wurde geladen');
  } finally {
    await page?.close();
    await browser.close();
  }
});
