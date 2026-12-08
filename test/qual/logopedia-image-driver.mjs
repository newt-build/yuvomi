// @ts-nocheck - Qualifikations-Harness: synthetische Fixtures und HTTP-Handles, kein Produktionspfad.
/**
 * Modul: Treiber der Image-Qualifikation (AG-52, item 42)
 * Zweck: Gegen ein LAUFENDES Yuvomi (Docker-Runtime-Stage oder lokal gebaute
 *        `dist/`) beweisen, dass die ausgelieferte Logopedia-Oggi-Oberflaeche
 *        mit einem synthetischen Display funktioniert und der Server die
 *        Grenzen haelt:
 *
 *          - /health antwortet; /sw.js traegt die erwartete Build-Revision;
 *          - Setup/Login/Display-Kopplung laufen ueber die echte API (kein
 *            DB-Zugriff von aussen, kein Testhaken);
 *          - Chromium (mobil 390x844) laedt /apps/logopedia/logopedia.html,
 *            zeigt Oggi + Uebung, schreibt Fortschritt, schliesst genau einmal
 *            ab und zeigt den Abschluss nach einem RELOAD wieder;
 *          - KEINE History-Anfrage, kein History-Knopf;
 *          - History 403 und ein anderer Tag 404 bleiben serverseitig, auch
 *            fuer einen direkten fetch mit demselben Cookie;
 *          - kein Bearer, kein Erwachsenen-Cookie im Browser; kein Overflow.
 *
 *        Der Fixture-Upstream laeuft im selben Prozess; das zu pruefende Yuvomi
 *        muss ihn unter derselben Loopback-Adresse erreichen (Docker:
 *        `--network host`, also http://127.0.0.1:<port>). Keine echten Daten.
 *
 * Benutzung: QUAL_BASE=http://127.0.0.1:3000 QUAL_REVISION=<sha> \
 *   node test/qual/logopedia-image-driver.mjs
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer';
import { launchBrowser } from '../../scripts/lib/chrome-executable.js';
import { startFixtureUpstream, SESSION_ID } from './logopedia-image-upstream.mjs';

const BASE = (process.env.QUAL_BASE || 'http://127.0.0.1:3000').replace(/\/$/, '');
const EXPECTED_REVISION = process.env.QUAL_REVISION || '';
const ZONE = 'Europe/Rome';
const RESULT_PATH = process.env.QUAL_RESULT || '';

const upstream = await startFixtureUpstream({
  port: Number(process.env.QUAL_UPSTREAM_PORT || 9099),
});

/** Kleines Cookie-Glas; ein Display hat nur sein Geraete-Cookie. */
function cookieHeader(setCookie) {
  return String(setCookie || '')
    .split(/,(?=\s*[^;,]+=)/)
    .map((cookie) => cookie.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

async function waitForHealth(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`, { headers: { Accept: 'application/json' } });
      if (response.ok) return;
      last = `${response.status}`;
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`/health nicht erreichbar nach ${timeoutMs} ms (${last})`);
}

async function run() {
  await waitForHealth();

  // 1) Die Revision, die der Server AUSLIEFERT (dist/sw.js), nicht die des Hosts.
  const sw = await (await fetch(`${BASE}/sw.js`)).text();
  const match = /APP_BUILD_REVISION = '([^']*)'/.exec(sw);
  assert.ok(match, 'dist/sw.js traegt die Zeile APP_BUILD_REVISION');
  const revision = match[1];
  // Die Revision steht im Bild; im CI-Lauf wird sie mit dem gebauten SHA
  // verglichen. Ein leerer Wert ist nur ausserhalb der Qualifikation erlaubt.
  if (EXPECTED_REVISION) assert.equal(revision, EXPECTED_REVISION, 'die ausgelieferte Revision ist die gebaute');

  // 2) Echtes Setup, echter Login, echte Kopplung - wie ein Betreiber.
  const setup = await fetch(`${BASE}/api/v1/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'qualadmin', display_name: 'Qual Admin', password: 'qualpass12345' }),
  });
  // Frische DB: 200/201. Zweiter Lauf auf derselben DB: 403 "es gibt schon
  // Nutzer" - dann wird nur eingeloggt (idempotenter Lauf).
  assert.ok([200, 201, 403].includes(setup.status), `setup: ${setup.status}`);

  const login = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'qualadmin', password: 'qualpass12345' }),
  });
  assert.equal(login.status, 200, 'login');
  const adminCookie = cookieHeader(login.headers.get('set-cookie'));
  const me = await (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Cookie: adminCookie } })).json();
  const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': me.csrfToken };

  const created = await fetch(`${BASE}/api/v1/displays`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ display_name: 'Qual Kueche' }),
  });
  assert.equal(created.status, 201, 'Display anlegen');
  const displayId = (await created.json()).data.id;

  const issued = await fetch(`${BASE}/api/v1/displays/${displayId}/pairing-code`, {
    method: 'POST', headers: adminHeaders, body: '{}',
  });
  assert.equal(issued.status, 201, 'Kopplungscode');
  const code = (await issued.json()).data.code;

  const paired = await fetch(`${BASE}/api/v1/displays/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  });
  assert.equal(paired.status, 201, 'Kopplung');
  const displayToken = decodeURIComponent(
    String(paired.headers.get('set-cookie') || '').match(/yuvomi\.display=([^;]+)/)?.[1] ?? '',
  );
  assert.ok(displayToken, 'das Display-Credential kommt als Cookie');

  // 3) Chromium: mobil, echter Container, synthetisches Display.
  const browser = await launchBrowser(puppeteer, {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  const apiRequests = [];
  const pageErrors = [];
  let page;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await page.emulateTimezone(ZONE);
    await page.setCookie({
      name: 'yuvomi.display', value: displayToken, url: BASE, httpOnly: true, sameSite: 'Lax',
    });
    page.on('request', (request) => {
      if (request.url().includes('/api/logopedia')) {
        apiRequests.push({ url: request.url(), method: request.method(), headers: request.headers() });
      }
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(`${BASE}/apps/logopedia/logopedia.html`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('.lp-parent-choice', { timeout: 30_000 });

    const initial = await page.evaluate(() => ({
      title: document.querySelector('.lp-header h1')?.textContent ?? '',
      historyButton: [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Date e storico'),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }));
    assert.equal(initial.title, 'Un passo alla volta');
    assert.equal(initial.historyButton, false, 'kein History-Knopf im Oggi-Artefakt');
    assert.ok(initial.overflow <= 1, `kein horizontaler Overflow (${initial.overflow}px)`);

    const clickStep = () => page.evaluate(() => {
      if (/quattro fasi completate/i.test(document.body.innerText)) return 'done';
      const parent = [...document.querySelectorAll('.lp-parent-choice button')]
        .find((button) => button.textContent?.includes('Mamma accompagna'));
      if (parent) { parent.click(); return 'parent'; }
      const question = document.querySelector('.lp-question');
      if (question && !question.querySelector('.lp-feedback')) {
        question.querySelector('button')?.click();
        return 'answer';
      }
      const primary = [...document.querySelectorAll('button.lp-primary:not([disabled])')][0];
      if (primary) { primary.click(); return 'primary'; }
      const next = [...document.querySelectorAll('.lp-actions button:not([disabled])')]
        .find((button) => /Avanti|Continua|Ho letto|Ho finito|Inizia la sessione/.test(button.textContent || ''));
      if (next) { next.click(); return 'next'; }
      return 'stuck';
    });

    let steps = 0;
    for (; steps < 140; steps += 1) {
      const step = await clickStep();
      if (step === 'done') break;
      if (step === 'stuck') assert.fail(`UI kam nicht weiter:\n${await page.evaluate(() => document.body.innerText)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(steps < 140, 'der Fluss endet');
    await page.waitForFunction(() => /quattro fasi completate/i.test(document.body.innerText), { timeout: 30_000 });

    const completed = await page.evaluate(() => ({
      text: document.body.innerText,
      historyButton: [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Date e storico'),
    }));
    assert.match(completed.text, /Grazie per aver letto e giocato insieme/);
    assert.equal(completed.historyButton, false);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /quattro fasi completate/i.test(document.body.innerText), { timeout: 30_000 });

    // Bis hierher ist das der Verkehr der UI; die folgende Sonde ist absichtlich
    // ein Regelverstoss und wird deshalb nicht mitgezaehlt.
    const uiRequests = apiRequests.slice();

    // 4) Der Server haelt die Grenze, auch wenn ein Client sie ignoriert.
    const probes = await page.evaluate(async () => {
      const status = async (url) => (await fetch(url, { credentials: 'same-origin' })).status;
      return {
        history: await status('/api/logopedia/sessions?from=2026-01-01&to=2026-01-02'),
        otherDay: await status('/api/logopedia/session/today?date=2026-01-02'),
        todayProgress: await status('/api/logopedia/sessions/sess-image-qual-1/progress'),
      };
    });
    assert.equal(probes.history, 403, 'History bleibt am Server gesperrt');
    assert.equal(probes.otherDay, 404, 'ein anderer Tag ist keine heutige Sitzung');
    assert.equal(probes.todayProgress, 200, 'die heutige Sitzung bleibt bedienbar');

    // 5) Grenzen des Browsers und des Proxy-Vertrags.
    const todayCalls = uiRequests.filter((request) => new URL(request.url).pathname === '/api/logopedia/session/today');
    // Ein Laden je Mount (Erststart und RELOAD) - jede Anfrage muss aber genau
    // einen `date`-Parameter fuer den heutigen Rome-Tag tragen.
    assert.ok(todayCalls.length >= 1 && todayCalls.length <= 3, `Oggi-Aufrufe: ${todayCalls.length}`);
    for (const call of todayCalls) {
      const todayUrl = new URL(call.url);
      assert.equal(call.method, 'GET');
      assert.match(todayUrl.search, /^\?date=\d{4}-\d{2}-\d{2}$/);
      assert.equal(todayUrl.searchParams.get('date'), upstream.today);
    }
    assert.deepEqual(
      uiRequests.filter((request) => new URL(request.url).pathname === '/api/logopedia/sessions'),
      [],
      'das Artefakt fragt die History GAR NICHT an',
    );
    assert.equal(uiRequests.some((request) => request.headers.authorization !== undefined), false, 'kein Bearer im Browser');

    const cookies = await page.cookies(BASE);
    assert.ok(cookies.some((cookie) => cookie.name === 'yuvomi.display' && cookie.httpOnly));
    assert.equal(cookies.some((cookie) => cookie.name === 'yuvomi.sid'), false, 'keine Erwachsenen-Sitzung im Kiosk');
    assert.deepEqual(pageErrors, [], 'keine Skriptfehler');

    // 6) Der Upstream hat nie eine History-Anfrage gesehen und immer den Token.
    assert.deepEqual(upstream.requests.filter((request) => request.path === '/logopedia/sessions'), []);
    assert.ok(upstream.requests.length > 0, 'der Proxy hat AgentOS gefragt');
    assert.ok(upstream.requests.every((request) => request.authorization === `Bearer ${process.env.QUAL_UPSTREAM_TOKEN || 'qual-fixture-service-token-0123456789'}`));
    const completions = upstream.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/complete'));
    assert.equal(completions.length, 1, 'der Abschluss wird genau einmal geschrieben');
    const progressWrites = upstream.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/progress'));
    assert.ok(progressWrites.length >= 5, `Fortschritt geschrieben (${progressWrites.length} POSTs)`);

    const result = {
      ok: true,
      base: BASE,
      revision,
      sessionId: SESSION_ID,
      today: upstream.today,
      steps,
      upstreamRequests: upstream.requests.length,
      historyRequests: 0,
      completions: completions.length,
      progressWrites: progressWrites.length,
      browser: { historyButton: false, cookies: cookies.map((cookie) => cookie.name) },
    };
    if (RESULT_PATH) writeFileSync(RESULT_PATH, `${JSON.stringify(result, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await page?.close();
    await browser.close();
  }
}

try {
  await run();
} catch (error) {
  if (RESULT_PATH) writeFileSync(RESULT_PATH, `${JSON.stringify({ ok: false, error: String(error?.stack ?? error) }, null, 2)}\n`);
  console.error(error);
  process.exitCode = 1;
} finally {
  await upstream.close();
}
