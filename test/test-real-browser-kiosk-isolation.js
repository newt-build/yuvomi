/**
 * Test: Isolation des Wegwerf-Kiosk-E2E (#53, Review Item 83)
 *
 * Befund am Stand davor: `test/real-browser-kiosk-harness.js:354` startete den
 * Kandidaten mit `env: { ...process.env, ... }`. Der Test war damit in leerer
 * Umgebung gruen, aber nicht hermetisch: mit `APPLE_CALDAV_URL`,
 * `APPLE_USERNAME`, `APPLE_APP_SPECIFIC_PASSWORD` (oder `<SECRET>_FILE`,
 * `NODE_OPTIONS`, Proxy-Variablen) im Elternprozess haetten die
 * Hintergrundjobs nach zehn Sekunden eine echte CalDAV-Verbindung gezogen.
 *
 * Diese Datei prueft die Zusage an DREI Stellen, ohne einen einzigen echten
 * Dienst zu beruehren:
 *
 *   1. Der Bau der Kindumgebung selbst: Positivliste, synthetische Werte,
 *      Canaries und `*_FILE`/`NODE_OPTIONS` kommen nicht durch; die
 *      Fehlermeldung nennt Namen, nie Werte.
 *   2. Der Prozessrand: ein echtes `server/index.js`-Kind mit vergifteter
 *      Elternumgebung. Die Canaries liegen auf einem FALSCHEN Dienst, der nur
 *      auf 127.0.0.1 lauscht. Geprueft wird (a) die Umgebung des laufenden
 *      Kindes aus `/proc/<pid>/environ`, (b) dass der Apple-Sync-Weg
 *      (/calendar/apple/status, /calendar/apple/sync) NICHT konfiguriert ist,
 *      obwohl die Elternumgebung es suggeriert, (c) dass der Start-Takt
 *      wirklich gelaufen ist (Logmarker, kein fester Sleep) und der
 *      Canary-Dienst null Anfragen und null Verbindungen gesehen hat.
 *   3. Der Fehlerweg: ein Abbruch nach dem Anlegen des Temp-Verzeichnisses und
 *      ein Kandidat, der vor dem ersten Request stirbt - beide muessen
 *      aufraeumen (Temp weg, kein Serverprozess) und nicht still gruen werden.
 *
 *   4. Der Loopback-Leser selbst: nur streng gepruefte Literale (`127.0.0.0/8`,
 *      `::1`, IPv4-gemappt) und `localhost` (fest auf 127.0.0.1 abgebildet,
 *      ohne Resolver). `127.0.0.999`, `127.1`, Hex-/Dezimalformen, halbe
 *      Klammern und `localhost.` werden VOR DNS/Socket abgewiesen; belegt mit
 *      Spies auf `dns.lookup`/`dns.resolve4`/`net.Socket#connect`. Kein
 *      Testziel ist ein nicht-Loopback-Adressliteral (auch nicht TEST-NET).
 *
 * Die Loopback-Ziele sind erfunden (`127.0.0.1` und der falsche Dienst darauf);
 * es gibt keinen Zugriff auf Home/M920Q, DB, Endpunkte, Secrets oder echte
 * Konten.
 *
 * Braucht `npm run build` (der Pretest von test:real-browser-kiosk baut).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KIOSK_ENV_KEYS,
  assertLoopbackBaseUrl,
  assertOnlyKioskEnv,
  buildBrowserEnv,
  buildServerEnv,
  installLoopbackOnlyGuard,
  classifyHost,
  isLoopbackHost,
  loopbackLookupTarget,
  processEnvironment,
} from './real-browser-kiosk-sandbox.js';
import {
  api,
  runRealBrowserKioskE2E,
  seedKioskFixture,
  startKioskServer,
} from './real-browser-kiosk-harness.js';
import { tempDir } from './tmp-dir.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HAS_BUILD = (() => {
  try {
    return readdirSync(join(REPO, 'dist')).includes('index.html');
  } catch {
    return false;
  }
})();

/**
 * Erfundene Variablen, die eine echte Installation tragen koennte. Die Werte
 * sind absichtlich erkennbar (`canary-...`) - so faellt ein Leck auf, ohne dass
 * irgendein echter Wert in diesem Test vorkommt.
 */
const CANARIES = Object.freeze({
  APPLE_CALDAV_URL: 'http://127.0.0.1:9/canary-caldav',
  APPLE_USERNAME: 'canary-apple-user@example.invalid',
  APPLE_APP_SPECIFIC_PASSWORD: 'canary-apple-password',
  OPENWEATHER_API_KEY: 'canary-weather-key',
  SESSION_SECRET_FILE: '/nonexistent/canary/session_secret',
  DOTENV_CONFIG_PATH: '/nonexistent/canary/real.env',
  NODE_OPTIONS: '--import=/nonexistent/canary/preload.js',
  HTTP_PROXY: 'http://127.0.0.1:9',
  YUVOMI_E2E_CANARY: 'canary-invented-value',
});

const sleep = /** @param {number} ms */ (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * Setzt die Canaries im TESTPROZESS und stellt sie danach wieder her.
 * @template T
 * @param {Record<string, string>} canaries
 * @param {() => T} run
 * @returns {T}
 */
function withCanaryEnvironment(canaries, run) {
  const previous = new Map(Object.keys(canaries).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(canaries)) process.env[key] = value;
    return run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** @param {string} needle @param {string} haystack @param {string} label */
function assertAbsent(needle, haystack, label) {
  assert.equal(haystack.includes(needle), false, `${label} darf nicht im Kind ankommen`);
}

/**
 * Ein falscher Dienst: lauscht nur auf 127.0.0.1 und zaehlt Anfragen und
 * Verbindungen. Er beantwortet nichts Sinnvolles - er ist ein Bewegungsmelder.
 * @returns {Promise<{url: string, contacts: () => number, close: () => Promise<void>}>}
 */
async function fakeLoopbackService() {
  let requests = 0;
  let connections = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('canary: not a real service');
  });
  server.on('connection', () => { connections += 1; });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen(undefined));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'der Canary-Dienst hat keinen Loopback-Port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    contacts: () => requests + connections,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

/**
 * @param {Awaited<ReturnType<typeof startKioskServer>>} server
 * @param {string} marker
 * @param {number} [timeoutMs]
 */
async function waitForServerLog(server, marker, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.logText().includes(marker)) return;
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error('Der Kandidat endete, bevor sein Start-Takt im Log stand.');
    }
    await sleep(100);
  }
  throw new Error(`Der Marker "${marker}" erschien nicht im Serverlog.`);
}

/** @returns {string[]} */
function leftoverKioskDirs() {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith('yuvomi-real-browser-kiosk-'));
  } catch {
    return [];
  }
}

test('die Kindumgebung ist eine Positivliste mit synthetischen Werten', async (t) => {
  const tmpDir = tempDir('yuvomi-kiosk-env-');
  await withCanaryEnvironment(CANARIES, () => {
    const env = buildServerEnv({
      tmpDir, port: 45678, dbPath: join(tmpDir, 'kiosk.db'),
      baseUrl: 'http://127.0.0.1:45678', sessionSecret: 's'.repeat(48), logLevel: 'info',
      egressLog: join(tmpDir, 'egress.log'),
    });
    const browserEnv = buildBrowserEnv({ tmpDir });
    const allowed = new Set(KIOSK_ENV_KEYS);

    for (const [label, built] of /** @type {Array<[string, Record<string, string>]>} */ ([
      ['Server', env], ['Browser', browserEnv],
    ])) {
      for (const key of Object.keys(built)) {
        assert.ok(allowed.has(key), `${label}-Environment darf nur Schluessel der Positivliste tragen (${key})`);
      }
      for (const [key, value] of Object.entries(CANARIES)) {
        assert.equal(key in built, false, `${label}-Environment darf ${key} nicht tragen`);
        assertAbsent(value, Object.values(built).join('\n'), `${label}: Wert von ${key}`);
      }
      assert.equal(Object.keys(built).some((key) => key.endsWith('_FILE')), false,
        `${label}-Environment darf keine *_FILE-Variable tragen`);
      assert.equal('NODE_OPTIONS' in built, false, `${label}-Environment darf NODE_OPTIONS nicht tragen`);
      assert.equal('DOTENV_CONFIG_PATH' in built, false, `${label}-Environment darf den env-Loader nicht umbiegen`);
      assert.equal(built.TZ, 'UTC');
      assert.ok(built.HOME.startsWith(tmpDir), 'HOME liegt im Temp-Verzeichnis');
      assert.ok(built.TMPDIR.startsWith(tmpDir), 'TMPDIR liegt im Temp-Verzeichnis');
    }

    assert.equal(env.DB_PATH, join(tmpDir, 'kiosk.db'));
    assert.equal(env.BIND_ADDRESS, '127.0.0.1');
    assert.equal(env.BACKUP_ENABLED, 'false');
    assert.equal(env.SESSION_SECRET, 's'.repeat(48));
    assert.equal(browserEnv.HOME.startsWith(join(tmpDir, 'browser')), true,
      'der Browser bekommt ein eigenes Profil-HOME');

    // Ein Schluessel ausserhalb der Liste bricht ab und nennt NUR den Namen.
    assert.throws(
      () => assertOnlyKioskEnv({ ...env, YUVOMI_E2E_CANARY: CANARIES.YUVOMI_E2E_CANARY }),
      (error) => {
        const message = String(/** @type {Error} */ (error).message);
        assert.match(message, /YUVOMI_E2E_CANARY/);
        assertAbsent(CANARIES.YUVOMI_E2E_CANARY, message, 'der Canary-Wert in der Fehlermeldung');
        return true;
      },
    );
    t.diagnostic(`Positivliste: ${KIOSK_ENV_KEYS.length} erlaubte Schluessel, ${Object.keys(CANARIES).length} Canaries entfernt.`);
  });
});

test('Loopback-Grenze: streng geprueft, localhost ohne Resolver, kein Socket fuer Ungueltiges', async () => {
  // Reine Tabelle: kein Netz, keine Namensaufloesung.
  const allowedHosts = [
    '127.0.0.1', '127.9.8.7', 'localhost', 'LOCALHOST', '::1', '[::1]', '::ffff:127.0.0.1',
  ];
  for (const host of allowedHosts) {
    assert.equal(isLoopbackHost(host), true, `${host} muss als Loopback gelten`);
  }
  const rejectedHosts = [
    '127.0.0.256', '127.0.0.999', '127.1', '999.0.0.1', '127.0.0.01.2',
    '127.0.0.1 ', ' 127.0.0.1', '127.0.0.1\n', '[::1', '::1]',
    '0x7f.0.0.1', '2130706433', 'localhost.', 'api.localhost', 'printer.local',
    '127.0.0.1.example.com', '::2', '::ffff:127.0.0.999', '::ffff:192.168.0.1',
  ];
  for (const host of rejectedHosts) {
    assert.equal(isLoopbackHost(host), false, `${host} darf kein Loopback sein`);
  }
  // "invalid" heisst: sieht wie eine Adresse oder ein lokaler Name aus, ist aber
  // kein gueltiges Literal - genau die Sorte Wert, die vorher bis dns.lookup kam.
  for (const host of ['127.0.0.999', '127.1', '0x7f.0.0.1', 'localhost.', '::1]']) {
    assert.equal(classifyHost(host), 'invalid', `${host} muss als ungueltig gelten`);
  }
  assert.equal(classifyHost('api.github.com'), 'external');
  assert.equal(assertLoopbackBaseUrl('http://127.0.0.1:4321'), 'http://127.0.0.1:4321');
  // WHATWG verwirft `127.0.0.999` als Host schon selbst - fail-closed, noch vor
  // unserem Parser. Belegt ist damit die Basis-URL-Grenze, nicht der Parser;
  // den deckt die Tabelle oben ab.
  assert.throws(() => assertLoopbackBaseUrl('http://127.0.0.999:4321'));

  // Spy/Mock statt Netz: die ECHTEN Leser werden gezaehlt. Kein Testziel ist
  // ein nicht-Loopback-Adressliteral, auch nicht TEST-NET.
  const dnsModule = (await import('node:dns')).default;
  const netModule = await import('node:net');
  const originalLookup = dnsModule.lookup;
  const originalResolve4 = dnsModule.resolve4;
  const originalConnect = netModule.Socket.prototype.connect;
  /** @type {string[]} */
  const lookupHosts = [];
  let resolveCalls = 0;
  let connectCalls = 0;
  /** @param {any} hostname @param {...any} rest @returns {any} */
  function spiedLookup(hostname, ...rest) {
    lookupHosts.push(String(hostname));
    return Reflect.apply(originalLookup, dnsModule, [hostname, ...rest]);
  }
  /** @param {...any} args @returns {any} */
  function spiedResolve4(...args) {
    resolveCalls += 1;
    return Reflect.apply(originalResolve4, dnsModule, args);
  }
  /** @this {any} @param {...any} args @returns {any} */
  function spiedConnect(...args) {
    connectCalls += 1;
    return Reflect.apply(originalConnect, this, args);
  }
  dnsModule.lookup = /** @type {any} */ (spiedLookup);
  dnsModule.resolve4 = /** @type {any} */ (spiedResolve4);
  netModule.Socket.prototype.connect = /** @type {any} */ (spiedConnect);

  const guard = installLoopbackOnlyGuard();
  try {
    for (const host of ['127.0.0.999', '127.1', '0x7f.0.0.1', 'localhost.', '127.0.0.1 ']) {
      assert.throws(
        () => netModule.connect({ host, port: 9 }),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, 'ERR_E2E_SANDBOX_NETWORK');
          return true;
        },
        `${host} muss vor dem Socket abgewiesen werden`,
      );
      assert.throws(
        () => netModule.connect(9, host),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, 'ERR_E2E_SANDBOX_NETWORK');
          return true;
        },
        `${host} muss auch in der Port/Host-Form abgewiesen werden`,
      );
    }
    assert.equal(connectCalls, 0, 'fuer ungueltige Ziele entsteht kein Socket');
    assert.deepEqual(lookupHosts, [], 'fuer ungueltige Ziele startet keine dns.lookup');
    assert.equal(resolveCalls, 0, 'fuer ungueltige Ziele startet keine Resolver-Abfrage');
    assert.ok(guard.blocked.filter((label) => label === 'tcp:invalid').length >= 5,
      'der Guard protokolliert die ungueltigen Ziele als invalid');

    // Callback-Pfad: Fehler VOR dem Resolver, der echte Leser bleibt ungefragt.
    await new Promise((resolveCall) => {
      dnsModule.lookup('127.0.0.999', (error) => {
        assert.equal(/** @type {any} */ (error).code, 'ERR_E2E_SANDBOX_NETWORK');
        assert.deepEqual(lookupHosts, [], 'der Resolver wurde nicht gefragt');
        resolveCall(undefined);
      });
    });

    // localhost: feste Loopback-Adresse, ohne den Resolver zu konsultieren.
    const address = await new Promise((resolveAddress, rejectAddress) => {
      dnsModule.lookup('localhost', (error, resolved) => (error ? rejectAddress(error) : resolveAddress(resolved)));
    });
    assert.equal(address, '127.0.0.1');
    assert.deepEqual(lookupHosts, ['127.0.0.1'], 'nur die feste Adresse erreicht den echten Leser');
    assert.equal(loopbackLookupTarget('LOCALHOST'), '127.0.0.1');

    // `dns.resolve*` laeuft ueber c-ares (eigene UDP-Sockets) und wird ganz
    // abgewiesen, bevor eine Abfrage hinausgeht.
    await assert.rejects(
      () => dnsModule.promises.resolve4('127.0.0.1'),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'ERR_E2E_SANDBOX_NETWORK');
        return true;
      },
    );
    assert.equal(resolveCalls, 0, 'keine Resolver-Abfrage erreicht c-ares');
    assert.ok(guard.blocked.includes('dns:query'));
  } finally {
    guard.restore();
    dnsModule.lookup = originalLookup;
    dnsModule.resolve4 = originalResolve4;
    netModule.Socket.prototype.connect = originalConnect;
  }
});

test('ein echtes Serverkind erbt keine Canaries, auch nicht im Start-Takt', { timeout: 120_000 }, async (t) => {
  if (!HAS_BUILD) {
    t.skip('ohne gebautes dist/ nicht sinnvoll - npm run build');
    return;
  }
  const service = await fakeLoopbackService();
  const tmpDir = tempDir('yuvomi-kiosk-proc-');
  const canaries = {
    ...CANARIES,
    APPLE_CALDAV_URL: `${service.url}/canary-caldav`,
    APPLE_USERNAME: 'canary-apple-user@example.invalid',
  };
  const previous = new Map(Object.keys(canaries).map((key) => [key, process.env[key]]));
  /** @type {Awaited<ReturnType<typeof startKioskServer>>|null} */
  let server = null;

  try {
    // Vergiftete Elternumgebung: ab hier sieht JEDER Prozess, der `...process.env`
    // erbt, Zugangsdaten fuer einen Dienst, den es nicht gibt.
    for (const [key, value] of Object.entries(canaries)) process.env[key] = value;
    server = await startKioskServer({ repoRoot: REPO, tmpDir, logLevel: 'info', stdio: 'pipe' });
    const fixture = await seedKioskFixture(server.baseUrl);

    // (a) Der Prozessrand: /proc zeigt, was das Kind WIRKLICH bekommen hat.
    const childEnv = processEnvironment(server.child.pid ?? -1);
    if (childEnv) {
      for (const [key, value] of Object.entries(canaries)) {
        assert.equal(key in childEnv, false, `/proc/<pid>/environ darf ${key} nicht tragen`);
        assertAbsent(value, Object.values(childEnv).join('\n'), `Wert von ${key} im Kind`);
      }
      assert.equal(Object.keys(childEnv).some((key) => key.endsWith('_FILE')), false,
        'das Kind bekommt keine *_FILE-Variablen');
      const allowed = new Set(KIOSK_ENV_KEYS);
      const foreign = Object.keys(childEnv).filter((key) => !allowed.has(key)).sort();
      assert.deepEqual(foreign, [], `das Kind bekommt nur Schluessel der Positivliste (fremd: ${foreign.join(', ')})`);
      assert.ok(String(childEnv.HOME).startsWith(tmpDir), 'das Kind schreibt nach Temp-HOME');
    } else {
      // Nicht-Linux: dieselbe Zusage ueber die Umgebung, mit der gespawnt wurde.
      for (const key of Object.keys(canaries)) assert.equal(key in server.env, false, `${key} fehlt im Spawn-Environment`);
      assert.equal(Object.keys(server.env).some((key) => key.endsWith('_FILE')), false, 'keine *_FILE-Variablen');
    }

    // (b) Der gefaehrliche Weg selbst: Apple-CalDAV meldet "nicht
    // konfiguriert", obwohl die Elternumgebung Zugangsdaten vortaeuscht.
    const status = await api(server.baseUrl, fixture.admin, 'GET', '/calendar/apple/status');
    assert.equal(status.configured, false, 'APPLE_* aus der Elternumgebung erreicht die App nicht');

    const syncResponse = await fetch(`${server.baseUrl}/api/v1/calendar/apple/sync`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Cookie: fixture.admin.cookie,
        'X-CSRF-Token': fixture.admin.csrfToken,
      },
    });
    assert.equal(syncResponse.status, 409, 'der erzwungene Sync findet keine Zugangsdaten');
    const syncBody = await syncResponse.json();
    assert.equal(syncBody.reason, 'apple_not_configured');

    // (c) Der Start-Takt lief wirklich (Logmarker nach dem ersten syncTick),
    // und bis dahin hat der Canary-Dienst NICHTS gesehen.
    await waitForServerLog(server, 'Auto-sync active every');
    assert.equal(service.contacts(), 0, 'der Canary-Dienst darf weder Anfrage noch Verbindung sehen');
    assert.equal(server.env.YUVOMI_E2E_EGRESS_GUARD, '1', 'der Loopback-Guard laeuft im Kind');
    const egress = server.egressLog && existsSync(server.egressLog)
      ? readFileSync(server.egressLog, 'utf8').split('\n').filter(Boolean)
      : [];
    assert.deepEqual(egress, [], 'das Kind hat keinen Ausgang ausserhalb von Loopback versucht');
    t.diagnostic('Serverkind: Canaries im /proc-Environment abwesend, Apple-Sync 409, Start-Takt gelaufen, 0 Canary-Kontakte.');
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await server?.stop();
    const lastContacts = service.contacts();
    await service.close();
    assert.equal(lastContacts, 0, 'auch nach dem Stoppen keine Canary-Kontakte');
  }
});

test('ein Fehler nach dem Anlegen des Temp-Verzeichnisses raeumt auf', { timeout: 120_000 }, async (t) => {
  if (!HAS_BUILD) {
    t.skip('ohne gebautes dist/ nicht sinnvoll - npm run build');
    return;
  }
  const blocker = tempDir('yuvomi-kiosk-blocker-');
  const blockerFile = join(blocker, 'not-a-directory');
  writeFileSync(blockerFile, 'x', 'utf8');
  const before = new Set(leftoverKioskDirs());
  await assert.rejects(
    () => runRealBrowserKioskE2E({ outputDir: join(blockerFile, 'shots') }),
    (error) => {
      assert.match(String(/** @type {Error} */ (error).message), /ENOTDIR|not a directory/i);
      return true;
    },
  );
  const leftover = leftoverKioskDirs().filter((name) => !before.has(name));
  assert.deepEqual(leftover, [], 'auch bei einem Fehler bleibt kein Kiosk-Temp-Verzeichnis liegen');
});

test('ein Kandidat, der vor dem ersten Request stirbt, wird rot und aufgeraeumt', { timeout: 120_000 }, async (t) => {
  if (!HAS_BUILD) {
    t.skip('ohne gebautes dist/ nicht sinnvoll - npm run build');
    return;
  }
  const brokenRepo = tempDir('yuvomi-kiosk-broken-');
  mkdirSync(join(brokenRepo, 'server'), { recursive: true });
  symlinkSync(join(REPO, 'dist'), join(brokenRepo, 'dist'), 'dir');
  writeFileSync(join(brokenRepo, 'server', 'index.js'), 'process.exit(7);\n', 'utf8');
  const before = new Set(leftoverKioskDirs());
  await assert.rejects(
    () => runRealBrowserKioskE2E({ repoRoot: brokenRepo, outputDir: join(brokenRepo, 'shots') }),
    (error) => {
      assert.match(String(/** @type {Error} */ (error).message), /vor dem ersten Request beendet/);
      return true;
    },
  );
  const leftover = leftoverKioskDirs().filter((name) => !before.has(name));
  assert.deepEqual(leftover, [], 'der gestorbene Kandidat hinterlaesst kein Temp-Verzeichnis');
  t.diagnostic('Fehlerweg: Abbruch nach Temp-Anlage und toter Kandidat raeumen beide auf.');
});
