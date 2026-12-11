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
 * ISOLATION (Review Item 83): Bis dorthin erbte das Serverkind `process.env`,
 * und die Hintergrundjobs nach zehn Sekunden (`server/index.js`, erster
 * Sync-Takt) haetten mit `APPLE_CALDAV_URL`/`APPLE_APP_SPECIFIC_PASSWORD` eine
 * ECHTE CalDAV-Verbindung gezogen. Der Lauf war in leerer Umgebung gruen, aber
 * nicht hermetisch. Seither bauen `test/real-browser-kiosk-sandbox.js` und
 * dieser Harness die Kindumgebungen aus einer POSITIVEN Liste (`KIOSK_ENV_KEYS`)
 * mit synthetischen Werten, halten HOME/Temp/XDG/Chromium-Profil im
 * Temp-Verzeichnis und stellen einen Loopback-Guard vor Server- und
 * Fixture-Netzwerk. Erlaubte Variablen und Grenzen stehen in
 * docs/family/real-browser-kiosk.md; das Kind bekommt kein `*_FILE`, kein
 * `NODE_OPTIONS`, keine Proxys und keinen echten Integrationsschluessel.
 *
 * Ausfuehren: `npm run test:real-browser-kiosk`. Optional:
 * `YUVOMI_E2E_OUTPUT_DIR` behaelt Screenshots/den bereinigten Bericht und
 * `YUVOMI_E2E_REPO` faehrt einen anderen Checkout als Kandidaten. Diese zwei
 * Variablen liest nur der TESTPROZESS; in das Kind gehen sie nie.
 *
 * Abhaengigkeiten: puppeteer, scripts/lib/chrome-executable.js, test/tmp-dir.js,
 * test/real-browser-kiosk-sandbox.js, test/real-browser-kiosk-egress-preload.js
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { launchBrowser } from '../scripts/lib/chrome-executable.js';
import { layoutOf } from '../server/utils/frontend-dir.js';
import {
  assertLoopbackBaseUrl,
  buildBrowserEnv,
  buildServerEnv,
  installLoopbackOnlyGuard,
} from './real-browser-kiosk-sandbox.js';
import { tempDir } from './tmp-dir.js';

const DEFAULT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EGRESS_PRELOAD = fileURLToPath(new URL('./real-browser-kiosk-egress-preload.js', import.meta.url));
const ADMIN = Object.freeze({ username: 'e2e-kiosk-admin', display_name: 'E2E Kiosk Admin' });
const CHILD = Object.freeze({ username: 'e2e-kiosk-child', display_name: 'E2E Bambino' });
const DISPLAY_NAME = 'E2E Kiosk Prova';
const TASK_TITLE = 'E2E prova kiosk';
const SUBTASK_TITLE = 'E2E sottoattivita';
const VIEWPORT_DESKTOP = Object.freeze({ width: 1280, height: 800 });
const VIEWPORT_MOBILE = Object.freeze({ width: 390, height: 844 });
/** @typedef {{cookie: string, csrfToken: string}} Session */
/** @typedef {{childId: number, taskId: number, subtaskId: number, pairingCode: string, admin: Session}} Fixture */
/** @typedef {{supported: boolean, exercised: boolean, passed: boolean|null, detail: string}} UndoResult */
/** @typedef {import('puppeteer').Page} BrowserPage */
/** @typedef {import('puppeteer').Browser} Browser */

/** @param {number} ms */
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

/**
 * Chromium-Flags: kein Hintergrundverkehr, kein Proxy, und jede Aufloesung
 * ausser Loopback endet in `~NOTFOUND`. Das Profil liegt im Temp-Verzeichnis -
 * Chromium liest und schreibt damit keinen REA-/Orca-/System-Browserzustand.
 * @param {string} tmpDir
 * @returns {string[]}
 */
function browserArgs(tmpDir) {
  return [
    '--no-sandbox', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update',
    '--disable-domain-reliability', '--disable-sync', '--disable-breakpad',
    '--disable-client-side-phishing-detection', '--metrics-recording-only', '--no-pings',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=direct://', '--proxy-bypass-list=*',
    `--disk-cache-dir=${join(tmpDir, 'chrome-cache')}`,
    `--crash-dumps-dir=${join(tmpDir, 'chrome-crashes')}`,
  ];
}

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

/** @param {import('node:child_process').ChildProcess} child */
async function terminateServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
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
export async function api(baseUrl, session, method, path, body = undefined) {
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
export async function login(baseUrl, username, password) {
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

/**
 * Startet den Kandidaten als EIGENEN Prozess mit synthetischer Umgebung.
 *
 * Kein `...process.env`: die Positivliste liegt in
 * `test/real-browser-kiosk-sandbox.js`. Der Loopback-Guard laeuft als
 * `--import`-Einstieg VOR `server/index.js`.
 *
 * @param {object} options
 * @param {string} options.repoRoot
 * @param {string} options.tmpDir
 * @param {string} [options.logLevel]  `info` nur fuer Suiten, die den Takt belegen
 * @param {'ignore'|'pipe'} [options.stdio]
 * @returns {Promise<{
 *   child: import('node:child_process').ChildProcess,
 *   port: number, baseUrl: string, dbPath: string, egressLog: string|null,
 *   env: Record<string, string>, stop: () => Promise<void>, logText: () => string,
 * }>}
 */
export async function startKioskServer({ repoRoot, tmpDir, logLevel = 'error', stdio = 'ignore' }) {
  const port = await freePort();
  const baseUrl = assertLoopbackBaseUrl(`http://127.0.0.1:${port}`);
  const dbPath = join(tmpDir, 'kiosk.db');
  const egressLog = join(tmpDir, 'egress.log');
  const env = buildServerEnv({
    tmpDir, port, dbPath, baseUrl, logLevel, egressLog,
    sessionSecret: randomBytes(32).toString('base64url'),
  });
  const child = spawn(process.execPath, ['--import', EGRESS_PRELOAD, 'server/index.js'], {
    cwd: repoRoot,
    env,
    // Im Regelfall kein Serverlog: es enthaelt nichts, was der Lauf
    // exportieren muesste. Suiten, die den Sync-Takt belegen, lesen es
    // lokal und geben es NICHT aus (es kann Pfade nennen).
    stdio: ['ignore', stdio === 'pipe' ? 'pipe' : 'ignore', stdio === 'pipe' ? 'pipe' : 'ignore'],
  });
  let captured = '';
  child.stdout?.on('data', (chunk) => { captured += String(chunk); });
  child.stderr?.on('data', (chunk) => { captured += String(chunk); });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await terminateServer(child);
  };

  try {
    await waitForHttp(baseUrl, child);
  } catch (error) {
    await stop();
    throw error;
  }

  return { child, port, baseUrl, dbPath, egressLog, env, stop, logText: () => captured };
}

/**
 * Startet den echten Chromium mit synthetischer Umgebung und Temp-Profil.
 * @param {object} options
 * @param {string} options.tmpDir
 * @returns {Promise<Browser>}
 */
export async function launchKioskBrowser({ tmpDir }) {
  mkdirSync(join(tmpDir, 'chrome-profile'), { recursive: true });
  return launchBrowser(puppeteer, {
    headless: true,
    args: browserArgs(tmpDir),
    env: buildBrowserEnv({ tmpDir }),
    userDataDir: join(tmpDir, 'chrome-profile'),
  });
}

/**
 * Erzeugt ausschliesslich Fantasie-Konten, -Aufgabe, -Unteraufgabe und -Display.
 * @param {string} baseUrl
 * @returns {Promise<Fixture>}
 */
export async function seedKioskFixture(baseUrl) {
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
  return { childId, taskId, subtaskId: Number(subtask.data.id), pairingCode, admin };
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

/**
 * Wartet, bis der SERVER die Unteraufgabe so liest - nicht nur die Oberflaeche.
 *
 * `paintSubtaskDone()` in public/pages/tasks.js malt Haken und Zaehler im
 * Moment des Tipps; das `PATCH /tasks/:id/status` ist zu diesem Zeitpunkt noch
 * unterwegs. Der fruehere Read-back fragte die API direkt nach der
 * DOM-Zusicherung und las in der CI (gemessen am 2026-12-11) `open`, obwohl
 * die Zeile schon `done` aussah - ein Wettlauf, kein Fehler des Kandidaten.
 * Gefragt wird deshalb derselbe Weg, den die Seite selbst liest: `fetch` im
 * Browser, wiederholt bis die API den erwarteten Status nennt (kein fester
 * Sleep, sondern der Server als Bedingung).
 *
 * @param {BrowserPage} page
 * @param {number} taskId
 * @param {number} subtaskId
 * @param {'open'|'done'} expectedStatus
 * @param {number} [timeoutMs]
 */
async function waitForSubtaskApiStatus(page, taskId, subtaskId, expectedStatus, timeoutMs = 20_000) {
  await page.waitForFunction(
    /** @param {{parent: number, sub: number, expected: string}} ids */
    async ({ parent, sub, expected }) => {
      const response = await fetch(`/api/v1/tasks/${parent}`, { headers: { Accept: 'application/json' } });
      if (!response.ok) return false;
      const body = await response.json();
      const apiSub = (body?.data?.subtasks ?? []).find((/** @type {any} */ entry) => String(entry.id) === String(sub));
      return apiSub?.status === expected;
    },
    { timeout: timeoutMs, polling: 100 },
    { parent: taskId, sub: subtaskId, expected: expectedStatus },
  );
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
  // Erst der Server, dann der fertige Read-back: die Zeile war schon vorher
  // "done", ohne dass die Schreibung angekommen war.
  await waitForSubtaskApiStatus(page, taskId, subtaskId, 'done');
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
    // Dieselbe Vorsicht fuer den Rueckweg: der Haken faellt optisch sofort.
    await waitForSubtaskApiStatus(page, taskId, subtaskId, 'open');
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
 * Die Etiketten, die der Guard im Serverkind protokolliert hat.
 * Das Protokoll traegt nur feste Etiketten (`tcp|tls|dns` und `project|external`),
 * nie Hostnamen - die Liste ist deshalb berichtbar, ohne eine einzige
 * Umgebungsvariable oder ein Ziel zu nennen.
 * @param {string} path
 * @returns {string[]}
 */
function readEgressLabels(path) {
  /** @type {Set<string>} */
  const labels = new Set();
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const label = line.trim();
      if (/^(tcp|tls|dns):(project|external)$/.test(label)) labels.add(label);
      else if (label) labels.add('other');
    }
  } catch { /* keine Datei = nichts versucht */ }
  return [...labels].sort();
}

/**
 * Startet den vollstaendigen Lauf. `finally` zerstoert Browserkontext,
 * Browserprozess, Testserver und die gesamte temporaere DB - auch wenn eine
 * Zusicherung unterwegs scheitert; `summary.cleanup` belegt es dem Aufrufer.
 * @param {{repoRoot?: string, outputDir?: string|null}} [options]
 */
export async function runRealBrowserKioskE2E(options = {}) {
  const repoRoot = resolve(options.repoRoot || process.env.YUVOMI_E2E_REPO || DEFAULT_REPO);
  const outputDir = options.outputDir === undefined
    ? (process.env.YUVOMI_E2E_OUTPUT_DIR ? resolve(process.env.YUVOMI_E2E_OUTPUT_DIR) : null)
    : options.outputDir;
  assertCandidateBuild(repoRoot);
  const tmpDir = tempDir('yuvomi-real-browser-kiosk-');
  const shotsDir = outputDir || join(tmpDir, 'screenshots');
  /** @type {Awaited<ReturnType<typeof startKioskServer>>|null} */ let server = null;
  /** @type {Browser|null} */ let browser = null;
  /** @type {import('node:child_process').ChildProcess|null} */ let browserProcess = null;
  /** @type {import('puppeteer').BrowserContext|null} */ let context = null;
  /** @type {{browserClosed: boolean, serverExited: boolean, guardRestored: boolean, tempRemoved: boolean}} */
  const cleanup = { browserClosed: false, serverExited: false, guardRestored: false, tempRemoved: false };
  // Der Fixture-Prozess haelt sich an dieselbe Regel wie das Serverkind:
  // kein Netzwerkziel ausserhalb von Loopback. Der Guard steht VOR dem ersten
  // Spawn/fetch und wird im finally wieder abgebaut.
  const fixtureGuard = installLoopbackOnlyGuard();

  try {
    mkdirSync(shotsDir, { recursive: true });
    server = await startKioskServer({ repoRoot, tmpDir });
    const fixture = await seedKioskFixture(server.baseUrl);
    let pairingCode = fixture.pairingCode;

    browser = await launchKioskBrowser({ tmpDir });
    browserProcess = browser.process();
    const browserVersion = await browser.version();
    context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ ...VIEWPORT_DESKTOP, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
    await pairBrowser(page, server.baseUrl, pairingCode);
    // Kopplungscode ab jetzt aus den wiederverwendeten lokalen Variablen nehmen.
    pairingCode = '';
    fixture.pairingCode = '';
    const browserCookies = await context.cookies();
    const displayCookie = browserCookies.some((/** @type {{name: string}} */ cookie) => cookie.name === 'yuvomi.display');
    if (!displayCookie) throw new Error('Nach der Kopplung fehlt das Display-Cookie.');
    const wallResult = await showWall(page, server.baseUrl, shotsDir);
    if (wallResult.accessScope !== 'display') throw new Error(`Nicht als Display authentifiziert (access_scope=${wallResult.accessScope}).`);
    const interactionResult = await completeSubtask(page, fixture);
    const screenshots = [wallResult.screenshot, ...await screenshotTaskSurface(page, shotsDir)];
    const undo = await exerciseUndo(page, server.baseUrl, fixture);
    assertScreenshots(screenshots);
    const egressLabels = server.egressLog ? readEgressLabels(server.egressLog) : [];

    const summary = {
      browserVersion,
      viewportDesktop: VIEWPORT_DESKTOP, viewportMobile: VIEWPORT_MOBILE,
      display: { paired: displayCookie, accessScope: wallResult.accessScope, ...interactionResult.shell },
      wall: wallResult.wall,
      task: { id: fixture.taskId, subtaskId: fixture.subtaskId, childId: fixture.childId },
      interaction: interactionResult.interaction,
      undo, screenshots, outputDir,
      // Nur Schluesselnamen und Zaehler, nie Werte. `serverEnvKeys` macht den
      // Unterschied zwischen "leere Umgebung" und "Positivliste" nachpruefbar.
      isolation: {
        serverEnvKeys: Object.keys(server.env).sort(),
        egressLabels,
        egressAttempts: egressLabels.length,
        fixtureEgressAttempts: fixtureGuard.blocked.length,
      },
      cleanup,
    };
    writeFileSync(join(shotsDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  } finally {
    await context?.close().catch(() => {});
    context = null;
    if (browser) {
      await browser.close().catch(() => {});
      cleanup.browserClosed = browserProcess
        ? browserProcess.exitCode !== null || browserProcess.signalCode !== null
        : true;
    }
    try {
      await server?.stop();
      cleanup.serverExited = server ? server.child.exitCode !== null || server.child.signalCode !== null : true;
    } finally {
      fixtureGuard.restore();
      cleanup.guardRestored = true;
      rmSync(tmpDir, { recursive: true, force: true });
      cleanup.tempRemoved = !existsSync(tmpDir);
    }
  }
}

export const FIXTURES = Object.freeze({
  admin: ADMIN, child: CHILD, displayName: DISPLAY_NAME,
  taskTitle: TASK_TITLE, subtaskTitle: SUBTASK_TITLE,
});
