/**
 * Modul: Versionscode der geladenen Shell und Waechter auf eine neue Fassung
 * Zweck: Der Eigentuemer soll auf einen Blick sehen, ob die Seite vor ihm die
 *        Fassung ist, die gerade in Produktion liegt - oder eine alte aus dem
 *        Cache (Service Worker, offener Kiosk, seit Tagen nicht geladenes
 *        Bundle). Drei Teile:
 *
 *        1. DIE GELADENE VERSION KOMMT AUS DEM BUILD, NICHT AUS DEM NETZ.
 *           `__YUVOMI_APP_VERSION__` ersetzt Vite beim Bauen (scripts/build/
 *           version.ts). Wuerde die Seite `/version.json` als ihre eigene
 *           Version lesen, saehe eine alte Shell die neue Zahl und meldete nie
 *           etwas; genau dieser Vergleich ist der Zweck.
 *
 *        2. DER WACHTER FRAGT `/version.json` MIT `cache: 'no-store'` UND
 *           VERGLEICHT. In festen Abstaenden, beim Zurueckkommen in den
 *           Vordergrund (visibilitychange) und einmal kurz nach dem Start.
 *           Abgefragt wird nicht oefter als VERSION_FOREGROUND_MIN_GAP_MS;
 *           laeuft schon eine Anfrage, wird sie geteilt. Ist die Fassung
 *           dieselbe, passiert nichts. Ist sie anders, meldet er GENAU EINMAL
 *           und stellt die Uhr an.
 *
 *        3. DER NEULADE-KNOPF AKTUALISIERT DEN SERVICE WORKER. Ein blosses
 *           location.reload() kann aus dem Cache des Workers beantwortet
 *           werden - der Grund, warum die alte Seite ueberhaupt noch steht.
 *           reloadToLatest() stoesst `registration.update()` an, laesst einen
 *           wartenden/installierenden Worker `SKIP_WAITING` nehmen und laedt
 *           erst nach `controllerchange` neu; ohne Service Worker (Dev, alte
 *           Browser) laedt es direkt.
 *
 * Abhaengigkeiten: keine (fetch, document und Timer kommen von aussen, damit
 *        test/test-app-version.js den Ablauf ohne Browser fahren kann)
 */

const LOADED_VERSION = typeof __YUVOMI_APP_VERSION__ === 'undefined' ? '' : String(__YUVOMI_APP_VERSION__);

/** Die Datei, die der Build schreibt und der Server aus dist/ ausliefert. */
const VERSION_ENDPOINT = '/version.json';

/** So oft fragt eine offene Seite nach (10 Minuten). */
const VERSION_CHECK_INTERVAL_MS = 10 * 60 * 1000;

/** So dicht beieinander liegen zwei Anfragen hoechstens (Vordergrund-Sturm). */
const VERSION_FOREGROUND_MIN_GAP_MS = 60 * 1000;

/** So lange wartet der Knopf auf den neuen Worker, dann laedt er trotzdem. */
const RELOAD_WAIT_MS = 10 * 1000;

/** Die Version, mit der DIESE Seite gebaut wurde; leer ohne Build (Dev, Node-Test). */
export function loadedVersion() {
  return LOADED_VERSION;
}

/**
 * Die sichtbare Bezeichnung neben dem Code: "Versione applicazione: v2.88.0.41".
 * EINE Stelle fuer den Kiosk-Tooltip und jeden anderen Ort, damit die Zahl nie
 * nackt dasteht. Beide Haelften sind bereits uebersetzt: die Bezeichnung aus
 * `settings.systemVersionLabel`, der Wert aus `settings.systemVersionValue`
 * (`v{{version}}`) - hier steht nur der Doppelpunkt zwischen ihnen, keine
 * angeklebte Zeichenkette.
 * @param {string} label - bereits uebersetzt, z.B. t('settings.systemVersionLabel')
 * @param {string} value - bereits uebersetzt, z.B. t('settings.systemVersionValue', { version })
 */
export function versionLabelText(label, value) {
  return `${String(label ?? '').trim()}: ${String(value ?? '').trim()}`;
}

/**
 * `2.88.0.41` -> { upstream: '2.88.0', patch: 41 }. `null` fuer alles andere
 * (fehlende Datei, abgeschnittene Antwort, Vorversionsformat).
 * @param {unknown} value
 * @returns {{ upstream: string, patch: number, version: string } | null}
 */
export function parseVersionCode(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d+\.\d+\.\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  const patch = Number(match[2]);
  if (!Number.isSafeInteger(patch)) return null;
  return { upstream: match[1], patch, version: `${match[1]}.${patch}` };
}

/**
 * Numerischer Vergleich zweier Versionscodes: -1, 0, 1. `null`, wenn eine der
 * beiden kein Code ist - dann gibt es nichts zu vergleichen und nichts zu
 * melden (stiller Rueckfall, siehe isVersionMismatch).
 * @param {unknown} left
 * @param {unknown} right
 * @returns {number | null}
 */
export function compareVersionCodes(left, right) {
  const a = parseVersionCode(left);
  const b = parseVersionCode(right);
  if (!a || !b) return null;
  const aParts = [...a.upstream.split('.').map(Number), a.patch];
  const bParts = [...b.upstream.split('.').map(Number), b.patch];
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i += 1) {
    const diff = (aParts[i] ?? 0) - (bParts[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Ist die ausgelieferte Fassung eine andere als die geladene? Eine fehlende
 * oder unlesbare Angabe ist KEIN Update - sonst meldete jede Installation ohne
 * `version.json` (Dev-Server, alter Stand) bei jedem Start etwas.
 * @param {unknown} loaded
 * @param {unknown} remote
 */
export function isVersionMismatch(loaded, remote) {
  if (!parseVersionCode(loaded) || !parseVersionCode(remote)) return false;
  return compareVersionCodes(loaded, remote) !== 0;
}

/**
 * Holt `/version.json`. Kein Wurf nach aussen: offline, 404, HTML statt JSON
 * und ein abgebrochener Abruf sind alle derselbe stille Fall.
 * @param {{ fetchImpl?: any, url?: string }} [options]
 * @returns {Promise<{ version?: string, upstream?: string, patch?: number, builtAt?: string, revision?: string } | null>}
 */
export async function fetchVersionFile({ fetchImpl = globalThis.fetch, url = VERSION_ENDPOINT } = {}) {
  try {
    if (typeof fetchImpl !== 'function') return null;
    const response = await fetchImpl(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    if (!response || !response.ok) return null;
    const data = await response.json();
    if (!data || typeof data.version !== 'string') return null;
    rememberVersionFile(data);
    return data;
  } catch {
    return null;
  }
}

/**
 * WAS DIE SEITE UEBER IHRE EIGENE FASSUNG WEISS (2026-12-10).
 *
 * `version.json` traegt drei Angaben, die der Eigentuemer am Muren-Tablet
 * sehen will, ohne eine Einstellungsseite zu oeffnen: Version, kurze Revision
 * und Build-Zeitpunkt. Der Bau backt nur die VERSION ins Bundle; Revision und
 * Zeitpunkt stehen ausschliesslich in der Datei, die der Waechter ohnehin beim
 * Start holt. Sie wird deshalb gemerkt, statt sie beim Oeffnen eines Dialogs
 * noch einmal zu holen - die Frage "welche Fassung laeuft hier" darf keine
 * Netzanfrage ausloesen, und ohne Antwort bleibt der Dialog ehrlich leer
 * ("nicht verfuegbar") statt lange zu warten.
 * @type {{ version?: string, upstream?: string, patch?: number, builtAt?: string, revision?: string } | null}
 */
let knownFile = null;

/** @param {any} data */
function rememberVersionFile(data) {
  if (data && typeof data.version === 'string') knownFile = data;
}

/**
 * Version, Revision und Bauzeitpunkt aus dem GEDAECHTNIS dieser Seite: die
 * gebackene Version, ergaenzt um das, was der Waechter von `version.json`
 * gesehen hat. Fehlt beides, sind die Felder leer - der Aufrufer zeigt dann
 * "nicht verfuegbar" und nicht eine geratene Zahl.
 * @returns {{ version: string, revision: string, builtAt: string }}
 */
export function knownVersionInfo() {
  const version = String(knownFile?.version || LOADED_VERSION || '');
  return {
    version,
    revision: String(knownFile?.revision || ''),
    builtAt: String(knownFile?.builtAt || ''),
  };
}

/**
 * Der Waechter. `start()` fragt einmal kurz nach dem Start und dann im Takt,
 * `stop()` nimmt Listener und Uhr mit. `onMismatch(remote)` laeuft genau
 * einmal; danach fragt der Waechter nicht mehr.
 * @param {object} [options]
 * @param {string} [options.loaded]
 * @param {(options?: any) => Promise<any>} [options.fetchVersion]
 * @param {any} [options.document] - nur visibilityState und die beiden Listener
 * @param {number} [options.intervalMs]
 * @param {number} [options.foregroundGapMs]
 * @param {number} [options.startDelayMs]
 * @param {() => number} [options.now]
 * @param {any} [options.setTimeout]
 * @param {any} [options.clearTimeout]
 * @param {(remote: { version: string }) => void} [options.onMismatch]
 */
export function createVersionWatcher({
  loaded = LOADED_VERSION,
  fetchVersion = fetchVersionFile,
  document: doc = globalThis.document,
  intervalMs = VERSION_CHECK_INTERVAL_MS,
  foregroundGapMs = VERSION_FOREGROUND_MIN_GAP_MS,
  startDelayMs = 2500,
  now = () => Date.now(),
  setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
  onMismatch = () => {},
} = {}) {
  /** @type {number | null} */
  let timer = null;
  let lastCheckAt = 0;
  /** @type {Promise<object | null> | null} */
  let inFlight = null;
  let stopped = false;
  let notified = false;

  const stopTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  /** @param {number} delay */
  const schedule = (delay) => {
    if (stopped || notified) return;
    stopTimer();
    timer = later(() => {
      timer = null;
      schedule(intervalMs);
      void check();
    }, delay);
  };

  /**
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<object | null>}
   */
  const check = ({ force = false } = {}) => {
    if (stopped || notified) return Promise.resolve(null);
    if (!parseVersionCode(loaded)) return Promise.resolve(null);
    if (inFlight) return inFlight;
    const at = now();
    if (!force && lastCheckAt && at - lastCheckAt < foregroundGapMs) return Promise.resolve(null);
    lastCheckAt = at;
    inFlight = fetchVersion()
      .then((remote) => {
        // Auch ein eingesetzter Abruf (Tests) fuellt das Gedaechtnis: der
        // Dialog zeigt, was DIESE Seite gesehen hat.
        rememberVersionFile(remote);
        if (stopped || notified) return remote;
        if (remote && isVersionMismatch(loaded, remote.version)) {
          notified = true;
          stopTimer();
          onMismatch(/** @type {{ version: string }} */ (remote));
        }
        return remote;
      })
      .catch(() => null)
      .finally(() => { inFlight = null; });
    return inFlight;
  };

  const onVisibility = () => {
    if (doc?.visibilityState === 'visible') void check();
  };

  return {
    /** @param {{ immediate?: boolean }} [options] */
    start({ immediate = true } = {}) {
      if (stopped) return;
      doc?.addEventListener?.('visibilitychange', onVisibility);
      schedule(immediate ? startDelayMs : intervalMs);
    },
    stop() {
      stopped = true;
      stopTimer();
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    },
    /** Fuer den Start und die Tests: eine Pruefung jetzt (mit Drossel, ausser `force`). */
    check,
    /** Was der Waechter bisher gesehen hat - ohne Netzzugriff. */
    state() {
      return { loaded, notified };
    },
  };
}

/**
 * Die EINE Wache der laufenden Seite: startVersionWatch() ist idempotent, damit
 * ein Shell-Aufbau nach dem Login sie nicht ein zweites Mal anwirft.
 * @type {ReturnType<typeof createVersionWatcher> | null}
 */
let shared = null;
/** @type {{ loaded: string, available: string, mismatch: boolean }} */
let sharedState = { loaded: LOADED_VERSION, available: '', mismatch: false };
/** @type {Set<(state: { loaded: string, available: string, mismatch: boolean }) => void>} */
const listeners = new Set();

/** @param {(state: { loaded: string, available: string, mismatch: boolean }) => void} fn */
export function onVersionState(fn) {
  listeners.add(fn);
  try { fn({ ...sharedState }); } catch { /* ein Empfaenger darf die anderen nicht aufhalten */ }
  return () => { listeners.delete(fn); };
}

/** @param {string} available */
function publishMismatch(available) {
  sharedState = { ...sharedState, available, mismatch: true };
  listeners.forEach((fn) => {
    try { fn({ ...sharedState }); } catch { /* siehe onVersionState */ }
  });
}

/**
 * Startet die Wache dieser Seite (einmal). `onMismatch` bekommt die neue
 * Fassung, sobald sie da ist - der Aufrufer entscheidet, wie er sie zeigt.
 * @param {{ onMismatch?: (remote: { version: string }) => void } & Parameters<typeof createVersionWatcher>[0]} [options]
 */
export function startVersionWatch({ onMismatch, ...options } = {}) {
  if (shared) return shared;
  shared = createVersionWatcher({
    ...options,
    onMismatch: (remote) => {
      publishMismatch(remote.version);
      onMismatch?.(remote);
    },
  });
  shared.start();
  return shared;
}


/**
 * Laedt die Seite neu, nachdem der Service Worker die neue Fassung uebernommen
 * hat. Reihenfolge: update() anstossen, einen wartenden/installierenden Worker
 * `SKIP_WAITING` schicken, auf `controllerchange` warten, dann reload. Gibt es
 * keinen neuen Worker, wird sofort geladen - dann gibt es auch nichts, was der
 * alte Worker noch aus dem Cache beantworten koennte (sw.js traegt die Revision,
 * eine neue Fassung heisst also auch einen neuen Worker).
 * @param {object} [deps]
 * @param {any} [deps.serviceWorker]
 * @param {any} [deps.location]
 * @param {number} [deps.waitMs] Frist fuer den GANZEN Versuch (update, Worker, Reload)
 * @param {any} [deps.setTimeout]
 * @param {any} [deps.clearTimeout]
 * @returns {Promise<'reloaded' | 'no-service-worker' | 'no-registration' | 'updated'>}
 */
export function reloadToLatest({
  serviceWorker: sw = globalThis.navigator?.serviceWorker,
  location: loc = globalThis.location,
  waitMs = RELOAD_WAIT_MS,
  setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    /** @type {number | null} */
    let timer = null;
    /** @type {'reloaded' | 'no-service-worker' | 'no-registration' | 'updated'} */
    let outcome = 'reloaded';

    /** @param {'reloaded' | 'no-service-worker' | 'no-registration' | 'updated'} result */
    const done = (result) => {
      if (settled) return;
      settled = true;
      outcome = result;
      if (timer !== null) cancel(timer);
      try { sw?.removeEventListener?.('controllerchange', onControllerChange); } catch { /* egal */ }
      loc?.reload?.();
      resolve(outcome);
    };

    const onControllerChange = () => done('updated');

    if (!sw) {
      done('no-service-worker');
      return;
    }

    // DIE FRIST GILT DEM GANZEN VERSUCH, NICHT DEM WARTEN DANACH. Sie stand
    // frueher erst hinter `registration.update()`; haengte der Aufruf (oder die
    // Registrierung), blieb der Knopf „beschaeftigt" und es gab weder Reload
    // noch Ende (gemessen mit einem Stub). Jetzt laeuft sie ab dem ersten
    // Schritt und deckt update(), das Warten auf den Worker UND den Reload ab.
    timer = later(() => done('updated'), waitMs);

    try { sw.addEventListener?.('controllerchange', onControllerChange); } catch { /* egal */ }

    Promise.resolve()
      .then(() => sw.getRegistration?.())
      .then((registration) => {
        if (!registration) {
          done('no-registration');
          return null;
        }
        /** Der Worker, der schon wartet oder gerade installiert wird. */
        const next = () => registration.waiting ?? registration.installing ?? null;
        /** @type {any} */
        let asked = null;
        /** @param {any} worker */
        const askToSkip = (worker) => {
          if (!worker || asked === worker) return;
          asked = worker;
          try { worker.postMessage?.({ type: 'SKIP_WAITING' }); } catch { /* der neue Worker uebernimmt ohnehin per skipWaiting */ }
        };
        const waitingBefore = next();
        if (waitingBefore) askToSkip(waitingBefore);
        return Promise.resolve(registration.update?.())
          .catch(() => null)
          .then(() => {
            const worker = next();
            if (!worker) {
              // Kein neuer Worker: ein Reload holt die Shell aus dem Netz
              // (network-first) und ist hier der einzige Weg weiter.
              done('reloaded');
              return;
            }
            askToSkip(worker);
          });
      })
      .catch(() => done('reloaded'));
  });
}
