/**
 * Modul: Isolation fuer den Wegwerf-Kiosk-E2E (#53, Review Item 83)
 *
 * Der Harness startet `server/index.js` als eigenen Prozess und einen echten
 * Chromium. Bis zum Review (Item 83) erbte der Server `...process.env`: auf
 * einem Rechner mit `APPLE_CALDAV_URL`, `APPLE_APP_SPECIFIC_PASSWORD`,
 * `OPENWEATHER_API_KEY` oder `<SECRET>_FILE` starteten die Hintergrundjobs
 * (erster Sync nach zehn Sekunden, `server/index.js`) also mit echten
 * Integrationen - der Lauf war gruen, aber nicht hermettisch.
 *
 * Diese Datei zieht die Grenze an ZWEI Stellen, ohne die App zu aendern:
 *
 *   1. POSITIVE LISTE statt Vererbung. Der Kindprozess bekommt ein von Hand
 *      gebautes Environment: nur die Schluessel aus `KIOSK_ENV_KEYS`, nur
 *      synthetische Werte (Temp-HOME, Temp-XDG, Loopback-Port, Zufalls-Secret).
 *      Alles andere - auch `*_FILE`, `DOTENV_CONFIG_PATH`, `NODE_OPTIONS`,
 *      Proxy-Variablen und jeder echte Integrationsschluessel - existiert im
 *      Kind nicht. `assertOnlyKioskEnv()` bricht ab, falls je ein fremder
 *      Schluessel hineingeriete; genannt wird nur der NAME, nie ein Wert.
 *
 *   2. LOOPBACK-ONLY-GUARD. `installLoopbackOnlyGuard()` patcht in EINEM
 *      Prozess `net.Socket#connect`, `tls.connect` und die `dns`-Familie:
 *      Ziele ausserhalb von 127.0.0.0/8, ::1 und `localhost` werden blockiert,
 *      bevor ein Socket entsteht. Der Guard laeuft als `--import`-Einstieg im
 *      Serverkind (test/real-browser-kiosk-egress-preload.js) und waehrend des
 *      Laufs auch im Harness-Prozess (Fixture). Er ist eine ZUSAGE GEGEN
 *      VERSEHEN, keine Sicherheitsgrenze gegen absichtlich boesartigen Code:
 *      ein Prozess, der `curl` startet oder rohe Sockets baut, kaeme daran
 *      vorbei. Deshalb steht das auch in docs/family/real-browser-kiosk.md.
 *
 * Kein Produktionsverhalten wird geaendert: die App liest weiterhin
 * `process.env`, sie bekommt hier nur nichts Echtes mehr.
 *
 * Abhaengigkeiten: node:net, node:tls, node:dns, node:fs, node:path
 */
import dns from 'node:dns';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';

/** Fester, nicht geerbter Suchpfad. Kein Host-Wert, nur Systemverzeichnisse. */
const SYNTHETIC_PATH = '/usr/local/bin:/usr/bin:/bin';
const SYNTHETIC_LOCALE = 'C.UTF-8';
const SYNTHETIC_TIMEZONE = 'UTC';

/**
 * Die EINZIGE Liste erlaubter Variablen fuer Server- und Browserkind.
 *
 * Bewusst kurz: was hier fehlt, kann im Testprozess nicht wirken. Neue
 * Eintraege brauchen einen Grund in der Doku, nicht nur einen Bedarf.
 */
export const KIOSK_ENV_KEYS = Object.freeze([
  // Laufzeit und Ablage - synthetisch, nie geerbt
  'PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  // Der Kandidat selbst: Loopback, frische DB, Zufalls-Secret
  'NODE_ENV', 'DB_PATH', 'PORT', 'BIND_ADDRESS', 'BASE_URL',
  'SESSION_SECRET', 'SESSION_SECURE', 'DB_ENCRYPTION_AUTO_KEY',
  // Die unterstuetzten Testschalter (siehe docs/family/real-browser-kiosk.md)
  'BACKUP_ENABLED', 'RATE_LIMIT_MAX_ATTEMPTS', 'RATE_LIMIT_WINDOW_MS',
  'LOG_LEVEL', 'YUVOMI_BUILD_LAYOUT',
  // Der Loopback-Guard im Kind: Flag und Protokolldatei ohne Fremdwerte
  'YUVOMI_E2E_EGRESS_GUARD', 'YUVOMI_E2E_EGRESS_LOG',
]);

const KIOSK_ENV_KEY_SET = new Set(KIOSK_ENV_KEYS);

/**
 * Bricht ab, wenn ein Schluessel nicht auf der Liste steht.
 *
 * Die Fehlermeldung nennt ausschliesslich Namen - Werte koennen Secrets sein
 * und duerfen weder im TAP-Log noch in einer Assertion landen.
 * @param {Record<string, string>} env
 * @returns {Record<string, string>} dasselbe Objekt, fuer Verkettung
 */
export function assertOnlyKioskEnv(env) {
  const unexpected = Object.keys(env).filter((key) => !KIOSK_ENV_KEY_SET.has(key)).sort();
  if (unexpected.length > 0) {
    throw new Error(`Kiosk-Environment enthaelt Schluessel ausserhalb der Positivliste: ${unexpected.join(', ')}`);
  }
  return env;
}

/**
 * Legt die synthetischen HOME-/Temp-/XDG-Ordner an und liefert ihre Pfade.
 * @param {string} tmpDir
 * @returns {{ home: string, tmp: string, cache: string, config: string, data: string, state: string }}
 */
function syntheticUserDirs(tmpDir) {
  const dirs = {
    home: join(tmpDir, 'home'),
    tmp: join(tmpDir, 'tmp'),
    cache: join(tmpDir, 'xdg-cache'),
    config: join(tmpDir, 'xdg-config'),
    data: join(tmpDir, 'xdg-data'),
    state: join(tmpDir, 'xdg-state'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return dirs;
}

/**
 * Environment fuer das Serverkind: ausschliesslich synthetische Werte.
 *
 * `NODE_ENV` bleibt `development` wie im bisherigen Harness - die Suite soll
 * den Kandidaten so fahren, wie er lokal startet, nicht im Produktionszweig
 * (`ENABLE_API_DOCS`, sichere Cookies).
 *
 * @param {object} options
 * @param {string} options.tmpDir
 * @param {number} options.port
 * @param {string} options.dbPath
 * @param {string} options.baseUrl
 * @param {string} options.sessionSecret  Zufallswert des Harness, nie geerbt
 * @param {string} [options.logLevel]
 * @param {string|null} [options.egressLog]  Pfad des Guard-Protokolls im Temp
 * @returns {Record<string, string>}
 */
export function buildServerEnv({ tmpDir, port, dbPath, baseUrl, sessionSecret, logLevel = 'error', egressLog = null }) {
  if (!sessionSecret || sessionSecret.length < 32) throw new Error('Kiosk-Server-Env braucht ein synthetisches Session-Secret (>= 32 Zeichen).');
  const dirs = syntheticUserDirs(tmpDir);
  /** @type {Record<string, string>} */
  const env = {
    PATH: SYNTHETIC_PATH,
    HOME: dirs.home,
    TMPDIR: dirs.tmp, TMP: dirs.tmp, TEMP: dirs.tmp,
    LANG: SYNTHETIC_LOCALE, LC_ALL: SYNTHETIC_LOCALE, TZ: SYNTHETIC_TIMEZONE,
    XDG_CACHE_HOME: dirs.cache, XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state,
    NODE_ENV: 'development',
    DB_PATH: dbPath,
    PORT: String(port),
    BIND_ADDRESS: '127.0.0.1',
    BASE_URL: baseUrl,
    SESSION_SECRET: sessionSecret,
    SESSION_SECURE: 'false',
    DB_ENCRYPTION_AUTO_KEY: 'false',
    BACKUP_ENABLED: 'false',
    RATE_LIMIT_MAX_ATTEMPTS: '1000',
    LOG_LEVEL: logLevel,
    YUVOMI_BUILD_LAYOUT: '',
  };
  if (egressLog) {
    env.YUVOMI_E2E_EGRESS_GUARD = '1';
    env.YUVOMI_E2E_EGRESS_LOG = egressLog;
  }
  return assertOnlyKioskEnv(env);
}

/**
 * Environment fuer den Chromium-Kindprozess: gleiche Positivliste, eigenes
 * Profil-HOME, kein Display, kein Proxy, kein Puppeteer-Schalter von aussen.
 * @param {object} options
 * @param {string} options.tmpDir
 * @returns {Record<string, string>}
 */
export function buildBrowserEnv({ tmpDir }) {
  const dirs = syntheticUserDirs(join(tmpDir, 'browser'));
  return assertOnlyKioskEnv({
    PATH: SYNTHETIC_PATH,
    HOME: dirs.home,
    TMPDIR: dirs.tmp, TMP: dirs.tmp, TEMP: dirs.tmp,
    LANG: SYNTHETIC_LOCALE, LC_ALL: SYNTHETIC_LOCALE, TZ: SYNTHETIC_TIMEZONE,
    XDG_CACHE_HOME: dirs.cache, XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state,
  });
}

/**
 * Ist das Ziel Loopback? `undefined`/leer heisst bei Node "localhost".
 * @param {string|null|undefined} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  if (host === undefined || host === null || String(host).trim() === '') return true;
  const value = String(host).trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (value === 'localhost' || value.endsWith('.localhost')) return true;
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  if (value.startsWith('::ffff:')) return /^::ffff:127\./.test(value);
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
}

/**
 * Die Basis-URL des Kandidaten muss Loopback sein - sonst zeigt der Lauf auf
 * ein echtes Geraet.
 * @param {string} baseUrl
 * @returns {string} dieselbe URL
 */
export function assertLoopbackBaseUrl(baseUrl) {
  const host = new URL(baseUrl).hostname;
  if (!isLoopbackHost(host)) throw new Error('Die Kiosk-Basis-URL zeigt nicht auf 127.0.0.1/localhost.');
  return baseUrl;
}

/** @returns {Error} */
function sandboxNetworkError() {
  const error = new Error('E2E-Sandbox: Netzwerkziel ausserhalb von Loopback blockiert.');
  /** @type {any} */ (error).code = 'ERR_E2E_SANDBOX_NETWORK';
  return error;
}

/**
 * Oeffentliche Projekt-Hosts, die die App SELBST nennt: der Changelog-/Update-
 * Abruf (`server/routes/changelog.js`) und der Modul-Katalog
 * (`server/services/module-github.js`). Der Guard unterscheidet nur
 * `project` von `external` - ein geerbter CalDAV-/Wetter-/Mail-Host aus einer
 * echten Umgebung faellt damit als `external` auf, ohne dass sein Name im
 * Protokoll oder Bericht landet. Die Liste ist Quelltext des Repos, kein
 * Geheimnis.
 */
const PROJECT_HOSTS = new Set([
  'api.github.com', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com',
]);

/**
 * @param {'tcp'|'tls'|'dns'} kind
 * @param {string} host
 * @returns {string} festes Etikett, nie der Host selbst
 */
function destinationLabel(kind, host) {
  const known = PROJECT_HOSTS.has(String(host).trim().replace(/^\[|\]$/g, '').toLowerCase());
  return `${kind}:${known ? 'project' : 'external'}`;
}

/**
 * `net.connect()` reicht seine Argumente als VOR-verarbeitetes Array weiter
 * (`[options, callback, Symbol(normalizedArgs)]`), nicht als Objekt. Ohne das
 * Auspacken saehe der Guard `args[0] === Array` und hielte jedes Ziel fuer
 * `localhost` - genau so rutschte TEST-NET im ersten Anlauf durch.
 * @param {unknown[]} args
 * @returns {unknown[]}
 */
function unwrapNormalizedArgs(args) {
  const [first] = args;
  if (Array.isArray(first)) return /** @type {unknown[]} */ (first);
  return args;
}

/**
 * @param {unknown[]} rawArgs
 * @returns {{host: string}|null}
 */
function connectTarget(rawArgs) {
  const [first, second] = unwrapNormalizedArgs(rawArgs);
  if (first === undefined || first === null) return null;
  if (typeof first === 'object') {
    const options = /** @type {{path?: unknown, host?: unknown}} */ (first);
    if (options.path !== undefined && options.path !== null) return null;
    return { host: options.host === undefined ? 'localhost' : String(options.host) };
  }
  // connect(path[, listener]) - ein String, der keine Portnummer ist.
  if (typeof first === 'string' && !/^\d+$/.test(first)) return null;
  const host = typeof second === 'string' && !/^\d+$/.test(second) ? second : 'localhost';
  return { host };
}

/** @param {unknown[]} rawArgs @returns {{host: string}|null} */
function tlsTarget(rawArgs) {
  const [first, second] = unwrapNormalizedArgs(rawArgs);
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return { host: typeof second === 'string' && !/^\d+$/.test(second) ? second : 'localhost' };
  }
  if (first && typeof first === 'object') {
    const options = /** @type {{socket?: unknown, host?: unknown, servername?: unknown}} */ (first);
    if (options.socket) return null; // bereits verbundener Socket, kein neues Ziel
    const host = options.host ?? options.servername ?? 'localhost';
    return { host: String(host) };
  }
  return null;
}

/** @type {{restore: () => void, blocked: string[]}|null} */
let activeGuard = null;
let guardUsers = 0;

/**
 * Blockiert in DIESEM Prozess jedes neue Netzwerkziel ausserhalb von Loopback.
 *
 * Mehrfachinstallation ist erlaubt (Referenzzaehlung); `restore()` zweimal
 * aufzurufen ist harmlos. `blocked` sammelt feste Etiketten (`tcp`, `tls`,
 * `dns`) - nie Hostnamen, Pfade oder Werte, die aus der Umgebung kaemen.
 *
 * @param {{logPath?: string|null}} [options]
 * @returns {{restore: () => void, blocked: string[]}}
 */
export function installLoopbackOnlyGuard({ logPath = null } = {}) {
  if (activeGuard) {
    guardUsers += 1;
    return {
      blocked: activeGuard.blocked,
      restore: () => {
        guardUsers -= 1;
        if (guardUsers === 0 && activeGuard) {
          activeGuard.restore();
          activeGuard = null;
        }
      },
    };
  }

  /** @type {string[]} */
  const blocked = [];
  /** @param {string} label */
  const record = (label) => {
    blocked.push(label);
    if (logPath) {
      try {
        appendFileSync(logPath, `${label}\n`);
      } catch { /* Das Protokoll ist Beleg, nicht Bedingung. */ }
    }
  };
  /** @param {string} label @returns {Error} */
  const deny = (label) => {
    record(label);
    return sandboxNetworkError();
  };

  const originalConnect = net.Socket.prototype.connect;
  const originalTlsConnect = tls.connect;
  const originalLookup = dns.lookup;
  const originalPromisesLookup = dns.promises.lookup;

  /** @this {any} @param {...any} args @returns {any} */
  function guardedConnect(...args) {
    const target = connectTarget(args);
    if (target && !isLoopbackHost(target.host)) throw deny(destinationLabel('tcp', target.host));
    return Reflect.apply(originalConnect, this, args);
  }

  /** @this {any} @param {...any} args @returns {any} */
  function guardedTlsConnect(...args) {
    const target = tlsTarget(args);
    if (target && !isLoopbackHost(target.host)) throw deny(destinationLabel('tls', target.host));
    return Reflect.apply(originalTlsConnect, this, args);
  }

  /** @param {any} hostname @param {...any} rest @returns {any} */
  function guardedLookup(hostname, ...rest) {
    if (!isLoopbackHost(String(hostname))) {
      const error = deny(destinationLabel('dns', String(hostname)));
      const callback = rest.find((entry) => typeof entry === 'function');
      if (typeof callback === 'function') {
        process.nextTick(() => callback(error));
        return undefined;
      }
      throw error;
    }
    return Reflect.apply(originalLookup, dns, [hostname, ...rest]);
  }

  /** @param {any} hostname @param {...any} rest @returns {any} */
  function guardedPromisesLookup(hostname, ...rest) {
    if (!isLoopbackHost(String(hostname))) {
      return Promise.reject(deny(destinationLabel('dns', String(hostname))));
    }
    return Reflect.apply(originalPromisesLookup, dns.promises, [hostname, ...rest]);
  }

  net.Socket.prototype.connect = /** @type {any} */ (guardedConnect);
  tls.connect = /** @type {any} */ (guardedTlsConnect);
  dns.lookup = /** @type {any} */ (guardedLookup);
  dns.promises.lookup = /** @type {any} */ (guardedPromisesLookup);

  const RESOLVE_METHODS = [
    'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname',
    'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv',
    'resolveTxt',
  ];
  /** @type {Array<() => void>} */
  const restoreResolvers = [];
  for (const method of RESOLVE_METHODS) {
    for (const container of [/** @type {Record<string, any>} */ (/** @type {unknown} */ (dns)),
      /** @type {Record<string, any>} */ (/** @type {unknown} */ (dns.promises))]) {
      const original = container[method];
      if (typeof original !== 'function') continue;
      /** @param {any} hostname @param {...any} rest @returns {any} */
      const patched = (hostname, ...rest) => {
        const callback = rest.find((entry) => typeof entry === 'function');
        if (!isLoopbackHost(String(hostname))) {
          const error = deny(destinationLabel('dns', String(hostname)));
          if (typeof callback === 'function') {
            process.nextTick(() => callback(error));
            return undefined;
          }
          if (container === dns.promises) return Promise.reject(error);
          throw error;
        }
        return Reflect.apply(original, container, [hostname, ...rest]);
      };
      container[method] = patched;
      restoreResolvers.push(() => { container[method] = original; });
    }
  }

  const restore = () => {
    net.Socket.prototype.connect = originalConnect;
    tls.connect = originalTlsConnect;
    dns.lookup = originalLookup;
    dns.promises.lookup = originalPromisesLookup;
    for (const undo of restoreResolvers) undo();
  };

  activeGuard = { restore, blocked };
  guardUsers = 1;
  return {
    blocked,
    restore: () => {
      guardUsers -= 1;
      if (guardUsers === 0 && activeGuard) {
        activeGuard.restore();
        activeGuard = null;
      }
    },
  };
}

/**
 * Liest die Umgebung eines laufenden Prozesses direkt aus `/proc` (Linux) -
 * der Beleg am Prozessrand statt an einer Ancestor-Kopie. Gibt `null`, wenn
 * das Betriebssystem das nicht anbietet (macOS, Windows).
 * @param {number} pid
 * @returns {Record<string, string>|null}
 */
export function processEnvironment(pid) {
  try {
    const raw = requireProcEnvironment(pid);
    if (raw === null) return null;
    /** @type {Record<string, string>} */
    const env = {};
    for (const entry of raw.split('\0')) {
      if (!entry) continue;
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  } catch {
    return null;
  }
}

/**
 * Der `/proc`-Leser liegt in einer eigenen Funktion, damit `processEnvironment`
 * ohne Plattformzweig bleibt.
 * @param {number} pid
 * @returns {string|null}
 */
function requireProcEnvironment(pid) {
  if (process.platform !== 'linux') return null;
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    return null;
  }
}
