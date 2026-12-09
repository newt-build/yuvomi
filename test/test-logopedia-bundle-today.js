/**
 * Test: Das AUSGELIEFERTE Logopedia-Oggi-Artefakt, mobil in Chromium - Oggi,
 *       Uebungen, Fortschritt, Abschluss, Reload, keine History (AG-52, item 42)
 *
 * Zweck: Der Artefakt-Build (public/apps/logopedia/, gebaut aus AgentOS PR #42)
 *        ist keine Behauptung auf Papier: diese Suite faehrt ihn in einem echten
 *        Chromium mit einem echten Display-Cookie und einem synthetischen
 *        AgentOS, im mobilen Viewport:
 *
 *          - der Browser laedt das Artefakt aus `dist/` (dieselbe Datei, die das
 *            Image ausliefert), nicht aus einer Testkopie;
 *          - `GET /api/logopedia/session/today?date=…` mit genau einem date;
 *          - Oggi und die Uebungszeile werden gerendert, die Elternwahl und der
 *            Start laufen ueber den ausgelieferten Engine-Pfad;
 *          - der Fortschritt wird geschrieben (POST …/progress), der Abschluss
 *            ebenso (POST …/complete), und nach einem RELOAD steht der
 *            abgeschlossene Zustand wieder da (Server bleibt die Autoritaet);
 *          - KEINE Anfrage an `/api/logopedia/sessions` (History) und kein
 *            History-Knopf/Kalender im DOM: der today-only-Target fragt sie
 *            nicht an, auch ohne Server-Riegel;
 *          - der Server verweigert History (403) und einen anderen Tag (404)
 *            trotzdem - der Riegel haengt nicht an der UI;
 *          - kein Bearer, nur das httpOnly Display-Cookie, keine Erwachsenen-
 *            Sitzung; kein horizontaler Overflow bei 390px.
 *
 * Die Sitzung, der Fortschritt und alle Antworten sind SYNTHETISCH und folgen
 * dem veroeffentlichten Logopedia-Vertrag. Keine echten Daten, kein AgentOS.
 *
 * Grenze: das Docker-Image wird hier NICHT gebaut (kein Docker-Socket auf
 * dieser Maschine). `dist/` ist der gebaute Baum, den das Image kopiert; die
 * Bytes sind zusaetzlich per Hash im Manifest gepinnt (test:logopedia-artifact).
 *
 * Ausfuehren: npm run test:logopedia-bundle-today
 */
// @ts-nocheck - dynamische Fake-Antworten und Browser-Handles, kein Produktionspfad.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import puppeteer from 'puppeteer';
import { launchBrowser } from '../scripts/lib/chrome-executable.js';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS } from '../server/db.js';
import { createLogopediaProxyRouter } from '../server/routes/logopedia-proxy.js';
import {
  DISPLAY_COOKIE, issuePairingCode, redeemPairingCode,
} from '../server/services/display-accounts.js';
import { utcDateKey } from '../server/utils/timezone.js';
import { requireDist } from './dist-build.js';

const ZONE = 'Europe/Rome';
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
const YESTERDAY = utcDateKey(new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86400000));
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

// ── Synthetische, vertragsgueltige Sitzung ──────────────────────────────────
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

// ── DB + Display-Kopplung (synthetisch, wie im echten Pairing) ──────────────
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

// ── Fake-AgentOS: Sitzung + echter Fortschrittsspeicher ────────────────────
const upstreamCalls = [];
const storedProgress = new Map();
const upstream = express();
upstream.use(express.json());
upstream.get('/logopedia/session/today', (req, res) => {
  upstreamCalls.push({ path: req.path, query: req.url.includes('?') ? req.url.split('?')[1] : '', auth: req.headers.authorization });
  if (req.query.date !== TODAY) return res.status(404).json({ error: 'not found' });
  res.json(session(TODAY));
});
upstream.get('/logopedia/sessions/:id/progress', (req, res) => {
  upstreamCalls.push({ path: req.path, query: '', auth: req.headers.authorization, method: req.method });
  const stored = storedProgress.get(req.params.id);
  if (!stored) return res.status(404).json({ error: 'no progress' });
  res.json(stored);
});
upstream.post('/logopedia/sessions/:id/progress', (req, res) => {
  upstreamCalls.push({ path: req.path, query: '', auth: req.headers.authorization, method: req.method });
  storedProgress.set(req.params.id, req.body);
  res.json(req.body);
});
upstream.post('/logopedia/sessions/:id/complete', (req, res) => {
  upstreamCalls.push({ path: req.path, query: '', auth: req.headers.authorization, method: req.method });
  storedProgress.set(req.params.id, req.body);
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

// ── Der Yuvomi-Server: Proxy + das GEBAUTE dist/ (was das Image ausliefert) ─
const dist = requireDist();
const app = express();
app.use(express.json());
app.use('/api/logopedia', createLogopediaProxyRouter({
  database: db, upstream: upstreamUrl, token: 'test-logopedia-token',
}));
app.use(express.static(dist));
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

/** Ein Schritt im ausgelieferten UI: Elternwahl, Frage, oder der Primaerknopf. */
async function clickStep(page) {
  return page.evaluate(() => {
    // `text-transform` schreibt den Text gross: Chrome liefert in innerText
    // die gerenderte Form.
    if (/quattro fasi completate/i.test(document.body.innerText)) return 'done';
    const parent = [...document.querySelectorAll('.lp-parent-choice button')]
      .find((button) => button.textContent?.includes('Mamma accompagna'));
    if (parent) { parent.click(); return 'parent'; }
    const question = document.querySelector('.lp-question');
    // Erst antworten, wenn noch keine Antwort steht: sonst klickt der Schritt
    // die naechste Option und pendelt zwischen zwei Antworten hin und her.
    if (question && !question.querySelector('.lp-feedback')) {
      const first = question.querySelector('button');
      if (first) { first.click(); return 'answer'; }
    }
    const primary = [...document.querySelectorAll('button.lp-primary:not([disabled])')][0];
    if (primary) { primary.click(); return primary.textContent?.trim() || 'primary'; }
    const next = [...document.querySelectorAll('.lp-actions button:not([disabled])')]
      .find((button) => /Avanti|Continua|Ho letto|Ho finito|Inizia la sessione/.test(button.textContent || ''));
    if (next) { next.click(); return next.textContent?.trim() || 'next'; }
    return 'stuck';
  });
}

test('mobil: Oggi, Uebungen, Fortschritt, Abschluss und Reload - ohne jede History-Anfrage', async () => {
  const browser = await launchBrowser(puppeteer, {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  let page;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await page.emulateTimezone(ZONE);
    await page.setCookie({
      name: DISPLAY_COOKIE,
      value: device.token,
      url: baseUrl,
      httpOnly: true,
      sameSite: 'Lax',
    });

    const apiRequests = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/logopedia')) {
        apiRequests.push({ url: request.url(), method: request.method(), headers: request.headers() });
      }
    });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(`${baseUrl}/apps/logopedia/logopedia.html`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('.lp-parent-choice', { timeout: 20000 });

    const initial = await page.evaluate(() => ({
      title: document.querySelector('.lp-header h1')?.textContent ?? '',
      buttons: [...document.querySelectorAll('button')].map((button) => button.textContent?.trim()),
      hasCalendar: Boolean(document.querySelector('.lp-calendar-grid, .lp-history-layout, .lp-history-list')),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }));
    assert.equal(initial.title, 'Un passo alla volta', 'der today-only-Target startet auf Oggi');
    assert.equal(initial.buttons.includes('Date e storico'), false, 'kein History-Knopf im DOM');
    assert.equal(initial.buttons.includes('Oggi'), false, 'auch kein Umschalter: es gibt nur einen Zielzustand');
    assert.equal(initial.hasCalendar, false, 'kein Kalender/History-Layout');
    assert.ok(initial.overflow <= 1, `kein horizontaler Overflow bei 390px (${initial.overflow}px)`);

    // Den ganzen Fluss ueber die ausgelieferte UI fahren.
    let steps = 0;
    for (; steps < 120; steps += 1) {
      const result = await clickStep(page);
      if (result === 'done') break;
      if (result === 'stuck') {
        const body = await page.evaluate(() => document.body.innerText);
        assert.fail(`die UI kam nicht weiter (Schritt ${steps}):\n${body}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    assert.ok(steps < 120, 'der Fluss endet innerhalb der Schritte');
    await page.waitForFunction(() => /quattro fasi completate/i.test(document.body.innerText), { timeout: 20000 });

    const completed = await page.evaluate(() => ({
      title: document.querySelector('.lp-header h1')?.textContent ?? '',
      text: document.body.innerText,
      historyButton: [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Date e storico'),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }));
    assert.equal(completed.title, 'Un passo alla volta');
    assert.match(completed.text, /quattro fasi completate/i);
    assert.match(completed.text, /Grazie per aver letto e giocato insieme/);
    assert.equal(completed.historyButton, false);
    assert.ok(completed.overflow <= 1, 'auch am Ende kein horizontaler Overflow');

    // Genau eine Sitzung, genau ein date, keine History, kein Bearer.
    const todayCalls = apiRequests.filter((request) => new URL(request.url).pathname === '/api/logopedia/session/today');
    assert.equal(todayCalls.length, 1, 'die Sitzung wird einmal geladen');
    const todayUrl = new URL(todayCalls[0].url);
    assert.equal(todayCalls[0].method, 'GET');
    assert.match(todayUrl.search, /^\?date=\d{4}-\d{2}-\d{2}$/, `genau ein date-Parameter, war ${todayUrl.search}`);
    assert.equal(todayUrl.searchParams.get('date'), TODAY, 'der Tag ist heute in Europe/Rome');

    const historyCalls = apiRequests.filter((request) => new URL(request.url).pathname === '/api/logopedia/sessions');
    assert.deepEqual(historyCalls, [], 'der today-only-Target fragt die History GAR NICHT an');
    assert.deepEqual(upstreamCalls.filter((call) => call.path === '/logopedia/sessions'), [], 'auch der Server sieht keine History-Anfrage');
    assert.equal(apiRequests.some((request) => request.headers.authorization !== undefined), false, 'kein Bearer im Browser');

    const progressWrites = upstreamCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/progress'));
    const completions = upstreamCalls.filter((call) => call.method === 'POST' && call.path.endsWith('/complete'));
    assert.ok(progressWrites.length >= 5, `der Fortschritt wird geschrieben (${progressWrites.length} POSTs)`);
    assert.equal(completions.length, 1, 'der Abschluss wird genau einmal geschrieben');

    // RELOAD: der abgeschlossene Zustand kommt vom Server, nicht aus dem RAM.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /quattro fasi completate/i.test(document.body.innerText), { timeout: 20000 });
    const afterReload = await page.evaluate(() => ({
      text: document.body.innerText,
      historyButton: [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Date e storico'),
    }));
    assert.match(afterReload.text, /Grazie per aver letto e giocato insieme/);
    assert.equal(afterReload.historyButton, false);
    assert.equal(
      apiRequests.filter((request) => new URL(request.url).pathname === '/api/logopedia/sessions').length,
      0,
      'auch der Reload fragt keine History an',
    );

    // Der Server-Riegel haengt NICHT an der UI: dieselbe Display-Sitzung bekommt
    // History 403 und einen anderen Tag 404, auch wenn ein Client es versucht.
    const probes = await page.evaluate(async ({ yesterday }) => {
      const attempt = async (url, init) => (await fetch(url, { credentials: 'same-origin', ...init })).status;
      return {
        history: await attempt('/api/logopedia/sessions?from=2026-01-01&to=2026-01-02'),
        otherDay: await attempt(`/api/logopedia/session/today?date=${yesterday}`),
        todayById: await attempt('/api/logopedia/sessions/sess-bundle-today/progress'),
      };
    }, { yesterday: YESTERDAY });
    assert.equal(probes.history, 403, 'History bleibt fuer das Kiosk gesperrt');
    assert.equal(probes.otherDay, 404, 'ein anderer Tag ist keine heutige Sitzung');
    assert.equal(probes.todayById, 200, 'die heutige Sitzung bleibt bedienbar');

    const cookies = await page.cookies(baseUrl);
    assert.ok(cookies.some((cookie) => cookie.name === DISPLAY_COOKIE && cookie.httpOnly), 'nur das httpOnly Display-Cookie');
    assert.equal(cookies.some((cookie) => cookie.name === 'yuvomi.sid'), false, 'keine Erwachsenen-Sitzung im Kiosk');
    assert.deepEqual(pageErrors, [], 'keine Skriptfehler');
  } finally {
    await page?.close();
    await browser.close();
  }
});
