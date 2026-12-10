/**
 * Modul: Yuvomi-Kiosk im ECHTEN Browser - eine Wegwerf-Instanz (#53)
 *
 * Der Besitzer meldete: „Versione e aggiornamento vanno; completamento sì;
 * annullamento no." Dieses Harness baut eine kurzlebige Testfamilie, koppelt
 * Chromium ueber den normalen App-Fluss als Display, prueft die Wand und hakt
 * eine Unteraufgabe in der Aufgabenoberflaeche ab.
 *
 * WAS ES NICHT BEWEIST: kein gepairtes Familiengeraet, keine Produktionsdaten,
 * kein echtes Display und kein Rendering auf dem M920Q. Es ist ein headless
 * Chromium mit frischer DB, Cookie und Browserkontext. Die echten App-Cookies
 * werden nie kopiert, ausgelesen, ausgegeben oder abgelegt.
 *
 * Ausfuehren: `npm run test:real-browser-kiosk`. Optional:
 * `YUVOMI_E2E_OUTPUT_DIR` behaelt Screenshots/den bereinigten Bericht und
 * `YUVOMI_E2E_REPO` faehrt einen anderen Checkout als Kandidaten.
 *
 * Abhaengigkeiten: puppeteer, scripts/lib/chrome-executable.js, test/tmp-dir.js
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { launchBrowser } from '../scripts/lib/chrome-executable.js';
import { layoutOf } from '../server/utils/frontend-dir.js';
import { tempDir } from './tmp-dir.js';

const DEFAULT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = Object.freeze({ username: 'e2e-kiosk-admin', display_name: 'E2E Kiosk Admin' });
const CHILD = Object.freeze({ username: 'e2e-kiosk-child', display_name: 'E2E Bambino' });
const DISPLAY_NAME = 'E2E Kiosk Prova';
const TASK_TITLE = 'E2E prova kiosk';
const SUBTASK_TITLE = 'E2E sottoattivita';
const VIEWPORT_DESKTOP = Object.freeze({ width: 1280, height: 800 });
const VIEWPORT_MOBILE = Object.freeze({ width: 390, height: 844 });
/** @typedef {{cookie: string, csrfToken: string}} Session */
/** @typedef {{childId: number, taskId: number, subtaskId: number, pairingCode: string}} Fixture */
/** @typedef {{supported: boolean, exercised: boolean, passed: boolean|null, detail: string}} UndoResult */
/** @typedef {import('puppeteer').Page} BrowserPage */

/** @param {number} ms */
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (!address || typeof address === 'string') return reject(new Error('Der Loopback-Port ist nicht verfuegbar.'));
      srv.close(() => resolvePort(address.port));
    });
  });
}

/** @param {string} baseUrl @param {import('node:child_process').ChildProcess} child @param {number} [timeoutMs] */
async function waitForHttp(baseUrl, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Der Kandidat-Server ist vor dem ersten Request beendet worden.');
    try {
      const response = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
      if (response.status < 500) return;
    } catch { /* noch nicht oben */ }
    await wait(200);
  }
  throw new Error(`Der Kandidat-Server auf ${baseUrl} kam nicht hoch.`);
}

/** @param {import('node:child_process').ChildProcess|null} child */
async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.kill('SIGTERM');
  const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(hard);
}

/** @param {Response} response @returns {Promise<any>} */
async function readJson(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

/**
 * @param {string} baseUrl
 * @param {Session|null} session
 * @param {'GET'|'POST'|'PATCH'|'DELETE'} method
 * @param {string} path
 * @param {any} [body]
 * @returns {Promise<any>}
 */
async function api(baseUrl, session, method, path, body = undefined) {
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (session) {
    headers.Cookie = session.cookie;
    headers['X-CSRF-Token'] = session.csrfToken;
  }
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const parsed = await readJson(response);
  if (!response.ok) {
    const reason = parsed?.reason ? ` (${parsed.reason})` : '';
    throw new Error(`${method} ${path} antwortete ${response.status}${reason}`);
  }
  return parsed;
}

/** @param {string} baseUrl @param {string} username @param {string} password @returns {Promise<Session>} */
async function login(baseUrl, username, password) {
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) throw new Error(`Anmeldung ${username} antwortete ${response.status}`);
  // Cookie-Werte bleiben nur lokal fuer die folgenden API-Aufrufe, nie Bericht.
  const cookie = (response.headers.getSetCookie?.() ?? []).map((raw) => raw.split(';')[0].trim()).join('; ');
  const me = await api(baseUrl, { cookie, csrfToken: '' }, 'GET', '/auth/me');
  return { cookie, csrfToken: me.csrfToken };
}

/** @param {string} repoRoot */
function assertCandidateBuild(repoRoot) {
  const dist = join(repoRoot, 'dist');
  if (!existsSync(join(dist, 'index.html')) || !existsSync(join(dist, 'sw.js'))) {
    throw new Error(`Kein gebauter Kandidat in ${dist} - zuerst \`npm run build\` im Repo.`);
  }
  if (layoutOf(dist) !== 'bundle') {
    throw new Error('dist/ enthaelt die Browser-Testanordnung, nicht den ausgelieferten Build - zuerst `npm run build`.');
  }
}

/** Erzeugt ausschliesslich Fantasie-Konten, -Aufgabe, -Unteraufgabe und -Display. @param {string} baseUrl @returns {Promise<Fixture>} */
async function seedFixture(baseUrl) {
  const adminPassword = randomBytes(24).toString('base64url');
  const childPassword = randomBytes(24).toString('base64url');
  await api(baseUrl, null, 'POST', '/auth/setup', {
    ...ADMIN, password: adminPassword, language: 'it', timezone: 'Europe/Rome',
  });
  const admin = await login(baseUrl, ADMIN.username, adminPassword);
  const child = await api(baseUrl, admin, 'POST', '/auth/users', {
    ...CHILD, password: childPassword, family_role: 'child',
  });
  const childId = Number(child.user.id);
  const dueDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const task = await api(baseUrl, admin, 'POST', '/tasks', {
    title: TASK_TITLE, visibility: 'all', assigned_to: [childId], due_date: dueDate,
  });
  const taskId = Number(task.data.id);
  const subtask = await api(baseUrl, admin, 'POST', '/tasks', {
    title: SUBTASK_TITLE, parent_task_id: taskId, visibility: 'all', assigned_to: [childId],
  });
  const display = await api(baseUrl, admin, 'POST', '/displays', { display_name: DISPLAY_NAME });
  const issued = await api(baseUrl, admin, 'POST', `/displays/${Number(display.data.id)}/pairing-code`, {});
  const pairingCode = String(issued.data.code ?? '');
  if (pairingCode.length !== 10) throw new Error(`Der Kopplungscode hat nicht die erwartete Laenge (${pairingCode.length}).`);
  return { childId, taskId, subtaskId: Number(subtask.data.id), pairingCode };
}

/**
 * Die Kopplungsseite erhaelt den Code durch reales Tippen ins normale Formular.
 * Kein Code in URL, History, Log oder Fehlermeldung.
 */
/** @param {BrowserPage} page @param {string} baseUrl @param {string} pairingCode */
async function pairBrowser(page, baseUrl, pairingCode) {
  try {
    await page.goto(`${baseUrl}/pair`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#pair-code', { visible: true, timeout: 20_000 });
    await page.type('#pair-code', pairingCode);
    await page.type('#pair-label', 'E2E Kiosk Browser');
    await page.click('#pair-form button[type="submit"]');
    await page.waitForFunction(
      () => location.pathname === '/' && document.querySelector('#main-content'),
      { timeout: 25_000 },
    );
  } catch {
    throw new Error('Die normale Kopplung im Browser ist nicht bis zur Displayflaeche gekommen.');
  }
}

/** @param {BrowserPage} page @param {string} baseUrl @param {string} shotsDir */
async function showWall(page, baseUrl, shotsDir) {
  await page.evaluate(() => {
    localStorage.setItem('yuvomi-locale', 'it');
    localStorage.setItem('yuvomi-onboarded', '1');
    localStorage.setItem('yuvomi-install-dismissed', String(Date.now()));
    localStorage.setItem('yuvomi-theme', 'light');
    localStorage.setItem('yuvomi-wall-mode', '1');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.documentElement.hasAttribute('data-wall-mode') && document.querySelector('#wall-surface'),
    { timeout: 20_000 },
  );
  const accessScope = await page.evaluate(async () => {
    const response = await fetch('/api/v1/auth/me', { headers: { Accept: 'application/json' } });
    const body = await response.json();
    return body?.user?.access_scope ?? body?.access_scope ?? null;
  });
  const wall = await page.evaluate(/** @param {string} title */ (title) => ({
    active: document.documentElement.hasAttribute('data-wall-mode'),
    taskVisible: Boolean(document.querySelector('#wall-surface')?.textContent.includes(title)),
  }), TASK_TITLE);
  const screenshot = join(shotsDir, 'display-wall-1280x800.png');
  await page.screenshot({ path: screenshot });
  return { accessScope, wall, screenshot };
}

/** @param {BrowserPage} page */
async function displayShellFacts(page) {
  return page.evaluate(() => {
    const refresh = document.querySelector('#kiosk-refresh');
    const box = refresh?.getBoundingClientRect?.();
    const style = refresh ? getComputedStyle(refresh) : null;
    return {
      shell: document.documentElement.hasAttribute('data-display-shell'),
      kioskRefresh: Boolean(box && box.width > 0 && box.height > 0
        && style?.visibility !== 'hidden' && style?.display !== 'none'),
    };
  });
}

/** @param {BrowserPage} page @param {number} taskId @param {number} subtaskId */
async function readTaskSurface(page, taskId, subtaskId) {
  return page.evaluate(/** @param {{parent: number, sub: number}} ids */ async ({ parent, sub }) => {
    const row = document.querySelector(`.subtask-item[data-subtask-id="${sub}"]`);
    const counter = document.querySelector(`.task-card[data-task-id="${parent}"] .subtask-toggle__count`);
    const response = await fetch(`/api/v1/tasks/${parent}`, { headers: { Accept: 'application/json' } });
    const body = await response.json();
    const apiSub = (body?.data?.subtasks ?? []).find((/** @type {any} */ entry) => String(entry.id) === String(sub));
    return {
      subtaskDoneClass: Boolean(row?.classList.contains('subtask-item--done')),
      counter: counter?.textContent?.trim() ?? '',
      apiStatus: apiSub?.status ?? 'missing',
    };
  }, { parent: taskId, sub: subtaskId });
}

/** @param {BrowserPage} page @param {Fixture} fixture */
async function completeSubtask(page, { taskId, subtaskId, childId }) {
  await page.goto(`${new URL(page.url()).origin}/tasks`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(/** @param {number} id */ (id) => Boolean(document.querySelector(`.task-card[data-task-id="${id}"]`)), { timeout: 20_000 }, taskId);
  const shell = await displayShellFacts(page);
  const card = `.task-card[data-task-id="${taskId}"]`;
  const row = `.subtask-item[data-subtask-id="${subtaskId}"]`;
  await page.click(`${card} [data-action="toggle-subtasks"]`);
  await page.waitForSelector(row, { visible: true, timeout: 10_000 });
  const trigger = await page.$(`${row} button.popover-menu__trigger`);
  if (!trigger) throw new Error('Die Unteraufgabe hat am Display keinen Personen-Waehler.');
  await trigger.click();
  await page.waitForSelector(`[data-action="pick-subtask-doer"][data-id="${childId}"]`, { visible: true, timeout: 10_000 });
  await page.click(`[data-action="pick-subtask-doer"][data-id="${childId}"]`);
  await page.waitForFunction(({ parent, sub }) => {
    const item = document.querySelector(`.subtask-item[data-subtask-id="${sub}"]`);
    const counter = document.querySelector(`.task-card[data-task-id="${parent}"] .subtask-toggle__count`);
    return Boolean(item?.classList.contains('subtask-item--done')) && counter?.textContent?.trim() === '1/1';
  }, { timeout: 20_000 }, { parent: taskId, sub: subtaskId });
  return { shell, interaction: await readTaskSurface(page, taskId, subtaskId) };
}

/** @param {BrowserPage} page @param {string} shotsDir */
async function screenshotTaskSurface(page, shotsDir) {
  const screenshots = [];
  const desktopPath = join(shotsDir, 'display-tasks-1280x800.png');
  await page.screenshot({ path: desktopPath });
  screenshots.push(desktopPath);
  await page.setViewport({ ...VIEWPORT_MOBILE, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await wait(300);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (overflow > 1) throw new Error(`Die Display-Oberflaeche laeuft bei 390x844 horizontal ueber (${overflow}px).`);
  const mobilePath = join(shotsDir, 'display-tasks-390x844.png');
  await page.screenshot({ path: mobilePath });
  screenshots.push(mobilePath);
  return screenshots;
}

/** @param {BrowserPage} page @param {string} baseUrl @param {Fixture} fixture @returns {Promise<UndoResult>} */
async function exerciseUndo(page, baseUrl, { taskId, subtaskId, childId }) {
  await page.setViewport({ ...VIEWPORT_DESKTOP, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
  await page.goto(`${baseUrl}/tasks`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`.task-card[data-task-id="${taskId}"]`, { visible: true, timeout: 20_000 });
  await page.click(`.task-card[data-task-id="${taskId}"] [data-action="toggle-subtasks"]`);
  const row = `.subtask-item[data-subtask-id="${subtaskId}"]`;
  await page.waitForSelector(row, { visible: true, timeout: 10_000 });
  const trigger = await page.$(`${row} button[popovertarget^="subtask-undo-"]`);
  /** @type {UndoResult} */
  const undo = { supported: Boolean(trigger), exercised: false, passed: null, detail: 'Der Kandidat bietet am Kiosk keinen Annullier-Weg an.' };
  if (!trigger) return undo;
  undo.exercised = true;
  try {
    await trigger.click();
    const picker = `[data-action="unpick-subtask-doer"][data-id="${childId}"]`;
    await page.waitForSelector(picker, { visible: true, timeout: 10_000 });
    await page.click(picker);
    await page.waitForFunction(/** @param {{parent: number, sub: number}} ids */ ({ parent, sub }) => {
      const item = document.querySelector(`.subtask-item[data-subtask-id="${sub}"]`);
      const counter = document.querySelector(`.task-card[data-task-id="${parent}"] .subtask-toggle__count`);
      return item !== null && !item.classList.contains('subtask-item--done') && counter?.textContent?.trim() === '0/1';
    }, { timeout: 20_000 }, { parent: taskId, sub: subtaskId });
    const afterUndo = await readTaskSurface(page, taskId, subtaskId);
    undo.passed = afterUndo.apiStatus === 'open' && afterUndo.counter === '0/1' && !afterUndo.subtaskDoneClass;
    undo.detail = undo.passed
      ? 'Annullieren ueber die Personenwahl zurueckgelesen: Zeile offen, Zaehler 0/1, API open.'
      : 'Annullieren ist durchgelaufen, aber der Read-back ist nicht vollstaendig offen.';
  } catch (error) {
    undo.passed = false;
    undo.detail = `Annullieren ist am Kandidaten angeboten, aber gescheitert: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (undo.passed === false) throw new Error(undo.detail);
  return undo;
}

/** @param {string[]} screenshots */
function assertScreenshots(screenshots) {
  for (const path of screenshots) {
    if (!existsSync(path) || statSync(path).size < 1024) throw new Error(`Screenshot ${path} ist leer.`);
  }
}

/**
 * Startet den vollstaendigen Lauf. `finally` zerstoert Browserkontext,
 * Browserprozess, Testserver und die gesamte temporaere DB.
 * @param {{repoRoot?: string, outputDir?: string|null}} [options]
 */
export async function runRealBrowserKioskE2E(options = {}) {
  const repoRoot = resolve(options.repoRoot || process.env.YUVOMI_E2E_REPO || DEFAULT_REPO);
  const outputDir = options.outputDir === undefined
    ? (process.env.YUVOMI_E2E_OUTPUT_DIR ? resolve(process.env.YUVOMI_E2E_OUTPUT_DIR) : null)
    : options.outputDir;
  assertCandidateBuild(repoRoot);
  const tmpDir = tempDir('yuvomi-real-browser-kiosk-');
  const dbPath = join(tmpDir, 'kiosk.db');
  const shotsDir = outputDir || join(tmpDir, 'screenshots');
  /** @type {import('node:child_process').ChildProcess|null} */ let server = null;
  /** @type {import('puppeteer').Browser|null} */ let browser = null;
  /** @type {import('puppeteer').BrowserContext|null} */ let context = null;

  try {
    mkdirSync(shotsDir, { recursive: true });
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ['server/index.js'], {
      cwd: repoRoot,
      env: {
        ...process.env, NODE_ENV: 'development', DB_PATH: dbPath, PORT: String(port),
        BIND_ADDRESS: '127.0.0.1', BASE_URL: baseUrl,
        SESSION_SECRET: randomBytes(32).toString('base64url'), SESSION_SECURE: 'false',
        DB_ENCRYPTION_AUTO_KEY: 'false', BACKUP_ENABLED: 'false', DISABLE_BACKUP_SCHEDULER: '1',
        RATE_LIMIT_MAX_ATTEMPTS: '1000', LOG_LEVEL: 'error', YUVOMI_BUILD_LAYOUT: '',
      },
      // Kein Serverlog: es enthaelt nichts, was der Lauf exportieren muesste.
      stdio: 'ignore',
    });
    await waitForHttp(baseUrl, server);
    const fixture = await seedFixture(baseUrl);
    let pairingCode = fixture.pairingCode;

    const launchedBrowser = await launchBrowser(puppeteer, { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    browser = launchedBrowser;
    const browserVersion = await launchedBrowser.version();
    const browserContext = await launchedBrowser.createBrowserContext();
    context = browserContext;
    const page = await browserContext.newPage();
    await page.setViewport({ ...VIEWPORT_DESKTOP, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
    await pairBrowser(page, baseUrl, pairingCode);
    // Kopplungscode ab jetzt aus den wiederverwendeten lokalen Variablen nehmen.
    pairingCode = '';
    fixture.pairingCode = '';
    const browserCookies = await browserContext.cookies();
    const displayCookie = browserCookies.some((/** @type {{name: string}} */ cookie) => cookie.name === 'yuvomi.display');
    if (!displayCookie) throw new Error('Nach der Kopplung fehlt das Display-Cookie.');
    const wallResult = await showWall(page, baseUrl, shotsDir);
    if (wallResult.accessScope !== 'display') throw new Error(`Nicht als Display authentifiziert (access_scope=${wallResult.accessScope}).`);
    const interactionResult = await completeSubtask(page, fixture);
    const screenshots = [wallResult.screenshot, ...await screenshotTaskSurface(page, shotsDir)];
    const undo = await exerciseUndo(page, baseUrl, fixture);
    assertScreenshots(screenshots);

    const summary = {
      browserVersion,
      viewportDesktop: VIEWPORT_DESKTOP, viewportMobile: VIEWPORT_MOBILE,
      display: { paired: displayCookie, accessScope: wallResult.accessScope, ...interactionResult.shell },
      wall: wallResult.wall,
      task: { id: fixture.taskId, subtaskId: fixture.subtaskId, childId: fixture.childId },
      interaction: interactionResult.interaction,
      undo, screenshots, outputDir,
    };
    writeFileSync(join(shotsDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  } finally {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    try {
      await stopServer(server);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export const FIXTURES = Object.freeze({
  admin: ADMIN, child: CHILD, displayName: DISPLAY_NAME,
  taskTitle: TASK_TITLE, subtaskTitle: SUBTASK_TITLE,
});
