/**
 * Modul: Versionscode der Family-App und der Weg von "alte Fassung" zum Reload
 * Zweck: Der Eigentuemer sieht am Kiosk und im Blatt System, welche Fassung
 *        laeuft, und eine alte Seite bietet einen Knopf, der WIRKLICH die neue
 *        holt. Geprueft wird in vier Ringen:
 *
 *        1. DER CODE (scripts/build/version.ts): `<upstream>.<patch>` mit dem
 *           Upstream aus package.json und dem Zaehler seit dem Upstream-Tag.
 *           Die Reihenfolge der Quellen ist injizierbar (env, git, Revision),
 *           damit jede ohne ein zweites Repository fahrbar ist; `renderVersionFile`
 *           ist bytegleich fuer denselben Stand (Determinismus).
 *        2. DIE VERGLEICHSREGEL (public/utils/app-version.js): numerisch, nicht
 *           alphabetisch (2.88.0.9 < 2.88.0.10), gleiche Fassung = kein Hinweis,
 *           fehlende/kaputte Datei = stiller Rueckfall.
 *        3. DER WACHTER: gleiche Fassung meldet nichts, eine andere GENAU EINMAL,
 *           ein Netzfehler wirft nicht - und nach dem Melden fragt er nicht mehr.
 *        4. DER KNOPF: reloadToLatest() stoesst registration.update() an, laesst
 *           einen wartenden Worker SKIP_WAITING nehmen und laedt erst nach
 *           `controllerchange`; ohne Worker/Registration laedt es direkt.
 *
 *        Dazu die Oberflaeche: die Fassungsnummer steht NUR im Blatt System
 *        (2026-12-09 aus der Kiosk-Ecke entfernt), und das Kiosk traegt
 *        stattdessen einen immer sichtbaren Aktualisieren-Knopf, der
 *        denselben `reloadToLatest()`-Weg geht. Dann das Artefakt: `dist/version.json` liegt im Build (die Docker-
 *        Laufzeit kopiert `dist/`), wird OHNE Anmeldung ausgeliefert und steht
 *        NICHT im Precache - waere es dort, beantwortete der Worker die Frage
 *        "was liegt jetzt in Produktion?" mit der alten Antwort.
 * Ausfuehren: npm run build && node --test test/test-app-version.js
 * Abhaengigkeiten: dist/ (npm run build), server-ready.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  builtAtFromEnv,
  choosePatch,
  commitCountSinceTag,
  readVersionInfo,
  renderVersionFile,
  revisionPatch,
  shortRevision,
} from '../scripts/build/version.ts';
import {
  compareVersionCodes,
  createVersionWatcher,
  fetchVersionFile,
  isVersionMismatch,
  parseVersionCode,
  reloadToLatest,
  versionLabelText,
} from '../public/utils/app-version.js';
import { readDist, distPrecache } from './dist-build.js';
import { startTestServer } from './server-ready.js';

/** @param {string} rel */
function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}
const pkg = JSON.parse(read('../package.json'));

// Die App als Programm: statische Dateien aus dist/ kommen ohne Anmeldung, und
// genau so muss `/version.json` erreichbar sein (der Kiosk fragt ohne Menue).
const { baseUrl: BASE } = await startTestServer({
  name: 'app-version',
  env: { SESSION_SECRET: 'test-app-version-secret-minimum-32ch' },
});

// --------------------------------------------------------
// 1. Der Code: <upstream>.<patch>
// --------------------------------------------------------

test('parseVersionCode: upstream und patch, sonst null', () => {
  assert.deepEqual(parseVersionCode('2.88.0.41'), { upstream: '2.88.0', patch: 41, version: '2.88.0.41' });
  assert.deepEqual(parseVersionCode(' 2.88.0.0 '), { upstream: '2.88.0', patch: 0, version: '2.88.0.0' });
  for (const bad of ['', '2.88.0', '2.88.0.', 'v2.88.0.4', '2.88.0.4-rc1', null, 4, {}]) {
    assert.equal(parseVersionCode(bad), null, `${JSON.stringify(bad)} ist kein Code`);
  }
});

test('der Vergleich ist numerisch, nicht alphabetisch', () => {
  assert.equal(compareVersionCodes('2.88.0.9', '2.88.0.10'), -1);
  assert.equal(compareVersionCodes('2.88.0.10', '2.88.0.9'), 1);
  assert.equal(compareVersionCodes('2.88.0.41', '2.88.0.41'), 0);
  assert.equal(compareVersionCodes('2.88.0.99', '2.89.0.1'), -1);
  assert.equal(compareVersionCodes('3.0.0.0', '2.99.99.99'), 1);
  assert.equal(compareVersionCodes('2.88.0.1', 'kaputt'), null);
});

test('die Version traegt ihre Bezeichnung, nicht nur die Zahl', () => {
  assert.equal(versionLabelText('Versione applicazione', 'v2.88.0.43'), 'Versione applicazione: v2.88.0.43');
  assert.equal(versionLabelText('Anwendungsversion', 'v2.88.0.43'), 'Anwendungsversion: v2.88.0.43');
  assert.equal(versionLabelText(' Application version ', ' v2.88.0.43 '), 'Application version: v2.88.0.43');
});

test('die sichtbare Bezeichnung ist ein eigener i18n-Wert, keine Verkettung', () => {
  // Der fruehere Fehler war ein angeklebtes Praefix vor "versione applicazione".
  // Die Bezeichnung kommt aus JEDER Sprache als GANZER Wert; Italienisch sagt
  // genau "Versione applicazione", Deutsch "Anwendungsversion", Englisch
  // "Application version". Kein Wert ist leer oder traegt einen Platzhalter.
  const dir = new URL('../public/locales/', import.meta.url);
  const values = new Map();
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const json = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
    const value = json?.settings?.systemVersionLabel;
    assert.equal(typeof value, 'string', `${file}: settings.systemVersionLabel fehlt`);
    assert.ok(value.trim().length > 2, `${file}: die Bezeichnung ist leer`);
    assert.ok(!value.includes('{{'), `${file}: die Bezeichnung traegt einen Platzhalter`);
    values.set(file.replace(/\.json$/, ''), value);
  }
  assert.equal(values.get('it'), 'Versione applicazione');
  assert.equal(values.get('de'), 'Anwendungsversion');
  assert.equal(values.get('en'), 'Application version');
  assert.ok(!values.get('it').startsWith('An'), 'das deutsche Praefix darf nicht an der italienischen Bezeichnung haengen');
});

test('gleiche Fassung ist kein Update, unlesbare Angaben ebenso wenig', () => {
  assert.equal(isVersionMismatch('2.88.0.41', '2.88.0.41'), false);
  assert.equal(isVersionMismatch('2.88.0.41', '2.88.0.42'), true);
  assert.equal(isVersionMismatch('2.88.0.41', ''), false);
  assert.equal(isVersionMismatch('', '2.88.0.42'), false);
  assert.equal(isVersionMismatch('2.88.0.41', null), false);
  assert.equal(isVersionMismatch('2.88.0.41', 'nicht-json'), false);
});

test('die Patch-Quelle hat eine feste Reihenfolge: env, git, Revision', () => {
  assert.deepEqual(choosePatch({ envPatch: '7', commitCount: 41, revision: '5483bb1f' }), { patch: 7, source: 'counter' });
  assert.deepEqual(choosePatch({ envPatch: '  ', commitCount: 41, revision: '5483bb1f' }), { patch: 41, source: 'counter' });
  assert.deepEqual(choosePatch({ envPatch: 'x', commitCount: null, revision: '5483bb1f' }), { patch: revisionPatch('5483bb1f'), source: 'revision' });
  assert.equal(revisionPatch('5483bb1f'), 538747, 'sechs Hex-Ziffern, auf sechs Dezimalstellen gefaltet');
  assert.equal(revisionPatch('5483bb1f'), revisionPatch('5483bb1f'), 'stabil fuer dieselbe Revision');
  assert.ok(revisionPatch('zzzzzz') === 0);
  assert.equal(shortRevision('5483bb1f8c0d1e2f3a4b'), '5483bb1f');
  assert.equal(shortRevision(''), 'unknown');
});

test('der Commit-Zaehler wird in einem flachen Klon und ohne Tag nicht benutzt', () => {
  const answers = new Map([
    ['rev-parse --is-shallow-repository', 'false'],
    ['rev-parse --verify refs/tags/v2.88.0', 'abc'],
    ['rev-list --count v2.88.0..HEAD', '41'],
  ]);
  /** @param {readonly string[]} args */
  const git = (args) => answers.get(args.join(' ')) ?? null;
  assert.equal(commitCountSinceTag('/repo', '2.88.0', git), 41);
  assert.equal(commitCountSinceTag('/repo', '2.88.0', (args) => (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository' ? 'true' : git(args))), null);
  assert.equal(commitCountSinceTag('/repo', '2.88.0', (args) => (args.includes('refs/tags/v2.88.0') ? null : git(args))), null);
  assert.equal(commitCountSinceTag('/repo', '2.88.0', () => null), null);
});

test('readVersionInfo: upstream aus package.json, Revision kurz, builtAt aus der Umgebung', () => {
  /** @param {readonly string[]} args */
  const git = (args) => {
    if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return 'true';
    if (args[0] === 'show') return '2026-12-07T10:11:12+01:00';
    return null;
  };
  const info = readVersionInfo(fileURLToPath(new URL('..', import.meta.url)), {
    APP_BUILD_REVISION: '5483bb1f8c0d1e2f3a4b',
    APP_BUILD_TIME: '2026-12-07T09:00:00Z',
    APP_VERSION_PATCH: '41',
  }, { git });
  assert.equal(info.upstream, pkg.version);
  assert.equal(info.version, `${pkg.version}.41`);
  assert.equal(info.patch, 41);
  assert.equal(info.patchSource, 'counter');
  assert.equal(info.revision, '5483bb1f');
  assert.equal(info.builtAt, '2026-12-07T09:00:00.000Z');
  // Derselbe Stand, dieselben Bytes - der Determinismus-Lauf vergleicht sie.
  assert.equal(renderVersionFile(info), renderVersionFile({ ...info }));
});

test('readVersionInfo faellt ohne Git und ohne env stabil auf die Revision zurueck', () => {
  const info = readVersionInfo(fileURLToPath(new URL('..', import.meta.url)), {
    APP_BUILD_REVISION: '5483bb1f8c0d1e2f3a4b',
  }, { git: () => null });
  assert.equal(info.patchSource, 'revision');
  assert.equal(info.patch, revisionPatch('5483bb1f8c0d1e2f3a4b'));
  assert.equal(info.builtAt, '');
  assert.equal(info.version, `${pkg.version}.${info.patch}`);
});

test('builtAt kommt nie aus der Uhr: APP_BUILD_TIME, SOURCE_DATE_EPOCH, sonst nichts', () => {
  assert.equal(builtAtFromEnv({ APP_BUILD_TIME: '2026-12-07T09:00:00Z' }), '2026-12-07T09:00:00.000Z');
  assert.equal(builtAtFromEnv({ SOURCE_DATE_EPOCH: '1796634000' }), new Date(1796634000 * 1000).toISOString());
  assert.equal(builtAtFromEnv({ APP_BUILD_TIME: 'gestern' }), null);
  assert.equal(builtAtFromEnv({}), null);
});

test('renderVersionFile verlangt den Code <upstream>.<patch>', () => {
  assert.throws(() => renderVersionFile({
    version: '2.88.0', upstream: '2.88.0', patch: 0, builtAt: '', revision: '5483bb1f', patchSource: 'counter',
  }), /is not <upstream>\.<patch>/);
});

// --------------------------------------------------------
// 2. Der Waechter: kein Laerm bei gleicher Fassung
// --------------------------------------------------------

/**
 * Ein Waechter mit von Hand fahrbaren Timern und einem gezaehlten Netz.
 * @param {{ loaded?: string, remote?: any, reject?: boolean }} [options]
 */
function watcherHarness({ loaded = '2.88.0.41', remote = { version: '2.88.0.41' }, reject = false } = {}) {
  /** @type {Array<() => void>} */
  const scheduled = [];
  /** @type {number[]} */
  const cancelled = [];
  let fetches = 0;
  let mismatches = 0;
  const watcher = createVersionWatcher({
    loaded,
    fetchVersion: async () => {
      fetches += 1;
      if (reject) throw new Error('offline');
      return remote;
    },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    /** @param {() => void} fn */
    setTimeout: (fn) => { scheduled.push(fn); return scheduled.length; },
    /** @param {number} id */
    clearTimeout: (id) => { cancelled.push(id); },
    startDelayMs: 1000,
    intervalMs: 5000,
    foregroundGapMs: 0,
    now: () => 0,
    onMismatch: () => { mismatches += 1; },
  });
  return {
    watcher,
    get fetches() { return fetches; },
    get mismatches() { return mismatches; },
    scheduled,
    cancelled,
  };
}

test('gleiche Fassung: keine Meldung, auch nach mehreren Pruefungen', async () => {
  const h = watcherHarness();
  await h.watcher.check({ force: true });
  await h.watcher.check({ force: true });
  assert.equal(h.mismatches, 0);
  assert.equal(h.fetches, 2, 'gleiche Fassung darf weiter geprueft werden');
});

test('andere Fassung: genau eine Meldung, danach wird nicht mehr gefragt', async () => {
  const h = watcherHarness({ remote: { version: '2.88.0.42' } });
  await h.watcher.check({ force: true });
  assert.equal(h.mismatches, 1);
  assert.equal(h.fetches, 1);
  await h.watcher.check({ force: true });
  assert.equal(h.fetches, 1, 'nach der Meldung stellt der Waechter die Uhr an');
  assert.equal(h.mismatches, 1, 'kein zweiter Hinweis fuer dieselbe Fassung');
});

test('ein Netzfehler oder eine kaputte Antwort ist still', async () => {
  const offline = watcherHarness({ reject: true });
  assert.equal(await offline.watcher.check({ force: true }), null);
  assert.equal(offline.mismatches, 0);
  const broken = watcherHarness({ remote: { version: 'kaputt' } });
  await broken.watcher.check({ force: true });
  assert.equal(broken.mismatches, 0);
  const missing = watcherHarness({ remote: null });
  await missing.watcher.check({ force: true });
  assert.equal(missing.mismatches, 0);
});

test('ohne geladene Version fragt der Waechter gar nicht', async () => {
  const h = watcherHarness({ loaded: '' });
  assert.equal(await h.watcher.check({ force: true }), null);
  assert.equal(h.fetches, 0);
});

test('fetchVersionFile: no-store, JSON, und bei jedem Fehler null', async () => {
  /** @type {Array<{ url: string, init: any }>} */
  const seen = [];
  /** @param {any} url @param {any} init */
  async function okFetch(url, init) {
    seen.push({ url, init });
    return { ok: true, json: async () => ({ version: '2.88.0.42' }) };
  }
  const data = await fetchVersionFile({ fetchImpl: okFetch });
  assert.deepEqual(data, { version: '2.88.0.42' });
  assert.equal(seen[0].init.cache, 'no-store');
  assert.equal(seen[0].url, '/version.json');
  assert.equal(await fetchVersionFile({ fetchImpl: async () => ({ ok: false, json: async () => ({}) }) }), null);
  assert.equal(await fetchVersionFile({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), null);
  assert.equal(await fetchVersionFile({ fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await fetchVersionFile({ fetchImpl: undefined }), null);
});

// --------------------------------------------------------
// 3. Der Knopf: Service Worker aktualisieren, dann laden
// --------------------------------------------------------

/**
 * Ein ServiceWorkerContainer, der seine Zuhoerer kennt.
 * @param {{ registration: any }} options
 */
function fakeServiceWorker({ registration }) {
  /** @type {Map<string, Function>} */
  const listeners = new Map();
  /** @type {any[]} */
  const messages = [];
  let reloads = 0;
  const sw = {
    getRegistration: async () => registration,
    /** @param {string} type @param {Function} fn */
    addEventListener: (type, fn) => { listeners.set(type, fn); },
    /** @param {string} type */
    removeEventListener: (type) => { listeners.delete(type); },
    takeOver() { listeners.get('controllerchange')?.(); },
  };
  return {
    sw,
    messages,
    get reloads() { return reloads; },
    location: { reload: () => { reloads += 1; } },
  };
}

function worker() {
  /** @type {any[]} */
  const messages = [];
  /** @param {any} message */
  const postMessage = (message) => messages.push(message);
  return { postMessage, messages, state: 'installed' };
}

test('der Knopf stoesst update() an, laesst den Worker uebernehmen und laedt erst dann', async () => {
  const next = worker();
  let updates = 0;
  const registration = { waiting: next, installing: null, update: async () => { updates += 1; } };
  const sw = fakeServiceWorker({ registration });
  const pending = reloadToLatest({ serviceWorker: sw.sw, location: sw.location, waitMs: 1000, setTimeout: () => 0, clearTimeout() {} });
  // update() und SKIP_WAITING laufen in Microtasks; reload erst nach Uebernahme.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates, 1);
  assert.deepEqual(next.messages, [{ type: 'SKIP_WAITING' }]);
  assert.equal(sw.reloads, 0, 'vor controllerchange wird nicht geladen');
  sw.sw.takeOver();
  assert.equal(await pending, 'updated');
  assert.equal(sw.reloads, 1);
});

test('ohne neuen Worker laedt der Knopf direkt (die Shell kommt network-first)', async () => {
  const registration = { waiting: null, installing: null, update: async () => {} };
  const sw = fakeServiceWorker({ registration });
  assert.equal(await reloadToLatest({ serviceWorker: sw.sw, location: sw.location }), 'reloaded');
  assert.equal(sw.reloads, 1);
});

test('ohne Service Worker und ohne Registration laedt der Knopf trotzdem', async () => {
  let reloads = 0;
  const location = { reload: () => { reloads += 1; } };
  assert.equal(await reloadToLatest({ serviceWorker: null, location }), 'no-service-worker');
  assert.equal(reloads, 1);
  const sw = fakeServiceWorker({ registration: null });
  assert.equal(await reloadToLatest({ serviceWorker: sw.sw, location: sw.location }), 'no-registration');
  assert.equal(sw.reloads, 1);
});

test('ein scheiterndes update() haelt den Reload nicht auf', async () => {
  const registration = { waiting: null, installing: null, update: async () => { throw new Error('offline'); } };
  const sw = fakeServiceWorker({ registration });
  assert.equal(await reloadToLatest({ serviceWorker: sw.sw, location: sw.location }), 'reloaded');
  assert.equal(sw.reloads, 1);
});

test('eine haengende update()-Anfrage laesst den Knopf nicht ewig „beschaeftigt"', async () => {
  // REVIEW (2026-12-09): die Frist wurde erst NACH `registration.update()`
  // angestellt; blieb der Aufruf haengen, gab es weder Reload noch Ende und
  // der Kiosk-Knopf blieb fuer immer busy. Sie laeuft jetzt ab dem ersten
  // Schritt und deckt update(), Warten und Reload ab.
  /** @type {any} */
  let timeoutFn = null;
  let updateCalled = 0;
  const registration = {
    waiting: null,
    installing: null,
    update: () => { updateCalled += 1; return new Promise(() => {}); },
  };
  const sw = fakeServiceWorker({ registration });
  const pending = reloadToLatest({
    serviceWorker: sw.sw,
    location: sw.location,
    waitMs: 5000,
    setTimeout: (/** @type {any} */ fn) => { timeoutFn = fn; return 7; },
    clearTimeout() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updateCalled, 1);
  assert.equal(typeof timeoutFn, 'function',
    'die Frist steht, obwohl update() noch nicht geantwortet hat');
  assert.equal(sw.reloads, 0, 'vor der Frist wird nicht geladen');
  timeoutFn();
  assert.equal(await pending, 'updated');
  assert.equal(sw.reloads, 1, 'die Frist beendet den Versuch mit einem Reload');
});

// --------------------------------------------------------
// 4. Die Oberflaeche: Nummer nur im Blatt System, Knopf am Kiosk
// --------------------------------------------------------

test('die Fassungsnummer steht in den Einstellungen - und nicht mehr in der Kiosk-Ecke', () => {
  // ENTSCHEIDUNG DES EIGENTUEMERS (2026-12-09): die Zahl bei jedem Blick in
  // der Ecke sagte immer dasselbe. Das Blatt System nennt sie weiter.
  const system = read('../public/settings/pages/admin-system.js');
  assert.match(system, /settings\.systemVersionLabel/, 'das Blatt System nennt die Fassung');

  assert.equal(existsSync(new URL('../public/components/version-badge.js', import.meta.url)), false,
    'das Abzeichen der Kiosk-Ecke ist entfernt');
  const router = read('../public/router.js');
  assert.doesNotMatch(router, /version-badge/, 'kein Verweis mehr auf das Abzeichen');
  assert.doesNotMatch(router, /createVersionBadge/, 'und kein Aufruf mehr');
});

test('der Kiosk traegt einen immer sichtbaren Aktualisieren-Knopf', () => {
  const router = read('../public/router.js');
  assert.match(router, /import \{ createKioskRefresh \} from '\/components\/kiosk-refresh\.js'/);
  // Er haengt an der Display-Schale, NICHT an einer gemeldeten neuen Fassung:
  // der reale Fall ist "die UI wirkt alt und niemand weiss es".
  assert.match(router, /if \(isDisplayShell\) \{\s*const refresh = createKioskRefresh\(\);/,
    'er steht immer da, sobald die Sitzung ein Display ist');
  assert.match(router, /_stopKioskRefresh = refresh\.dispose;/,
    'und die Shell stoppt den Beobachter des alten Knopfes beim Neuaufbau');
  assert.match(router, /_stopKioskRefresh\?\.\(\);/, 'sonst kriecht der alte Knopf in den neuen Slot');
  assert.match(router, /setAttribute\('data-display-shell'/,
    'die Schale setzt die Marke, an der die CSS-Regeln des Geraets haengen');

  const component = read('../public/components/kiosk-refresh.js');
  // KEINE ZWEITE LOGIK: derselbe Weg wie der Toast-Knopf und wie "Ricarica"
  // im Konto-Menue - ein Reload-Weg, der den Service Worker mitnimmt.
  assert.match(component, /import \{ reloadToLatest \} from '\/utils\/app-version\.js'/);
  assert.match(component, /reload = reloadToLatest/);
  assert.match(component, /t\('common\.refreshInterface'\)/,
    'Beschriftung und Tooltip kommen aus i18n');

  // 44x44 Trefferflaeche.
  const css = read('../public/styles/layout.css');
  const block = css.slice(css.indexOf('.kiosk-refresh {'), css.indexOf('.kiosk-refresh:hover'));
  assert.match(block, /inline-size: var\(--target-base\)/);
  assert.match(block, /block-size: var\(--target-base\)/);
  // In der Wand steht er im reservierten Platz des Fusses (position static)
  // oder - ohne Platz - SICHTBAR in der Ecke oben rechts. Das Ausblenden der
  // ersten Fassung ist gestrichen: der Eigentuemer hat den Knopf nicht gefunden
  // (2026-12-10).
  assert.match(css, /\.kiosk-refresh--slotted \{[^}]*position: static/);
  assert.match(css, /\.kiosk-refresh--corner \{[^}]*inset-block-start/,
    'ohne Platz steht er in der Ecke oben rechts');
  assert.doesNotMatch(css, /\.kiosk-refresh--(?:concealed|revealed|unplaced)/,
    'und keine Regel blendet ihn aus');
  // Die Aktualisieren-Aktion der Meldung ist am Display ein volles Ziel.
  assert.match(css, /html\[data-display-shell\] \.toast__undo \{[^}]*min-block-size: var\(--target-base\)/);
});

test('der neue Schluessel steht in jeder Sprache', () => {
  const dirs = readdirSync(new URL('../public/locales/', import.meta.url));
  assert.ok(dirs.length >= 20, `nur ${dirs.length} Locales gefunden`);
  for (const file of dirs.filter((name) => name.endsWith('.json'))) {
    const dict = JSON.parse(read(`../public/locales/${file}`));
    const value = dict?.common?.refreshInterface;
    assert.equal(typeof value, 'string', `${file} nennt common.refreshInterface nicht`);
    assert.ok(value.trim().length > 0, `${file}: der Wert ist leer`);
  }
});

// --------------------------------------------------------
// 5. Das Artefakt: gebaut, ausgeliefert, nicht precacht
// --------------------------------------------------------

test('dist/version.json nennt Fassung, Upstream, Patch, Datum und Revision', () => {
  const info = JSON.parse(readDist('version.json'));
  assert.match(info.version, /^\d+\.\d+\.\d+\.\d+$/);
  assert.equal(info.upstream, pkg.version, 'der Upstream ist der Stand aus package.json');
  assert.equal(info.version, `${info.upstream}.${info.patch}`);
  assert.ok(Number.isInteger(info.patch) && info.patch >= 0);
  assert.ok(info.builtAt === '' || Number.isFinite(Date.parse(info.builtAt)), 'builtAt ist ein ISO-Zeitpunkt oder leer');
  assert.match(info.revision, /^[0-9a-f]{7,8}$/i);
  assert.deepEqual(Object.keys(info).sort(), ['builtAt', 'patch', 'patchSource', 'revision', 'upstream', 'version']);
  assert.ok(['counter', 'revision'].includes(info.patchSource));
});

test('/version.json wird ohne Anmeldung ausgeliefert und revalidiert', async () => {
  const response = await fetch(`${BASE}/version.json`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  assert.match(response.headers.get('cache-control') ?? '', /no-cache/);
  const body = await response.json();
  assert.equal(body.version, JSON.parse(readDist('version.json')).version);
});

test('das Image nimmt version.json mit: dist/ kommt aus der Build-Stage', () => {
  const dockerfile = read('../Dockerfile');
  assert.match(dockerfile, /COPY --from=build \/app\/dist \.\/dist/, 'die Laufzeit kopiert das gebaute dist/');
  assert.match(dockerfile, /ARG APP_VERSION_PATCH/, 'der Zaehler reist als Build-Argument ins Image');
  assert.match(dockerfile, /ARG APP_BUILD_TIME/);
});

test('version.json steht nicht im Precache und der Worker laesst es am Cache vorbei', () => {
  assert.ok(!distPrecache().includes('/version.json'), 'sonst beantwortet der Worker die Frage mit der alten Fassung');
  const sw = readDist('sw.js');
  assert.match(sw, /url\.pathname === '\/version\.json'/);
  assert.match(sw, /type === 'SKIP_WAITING'/);
});
