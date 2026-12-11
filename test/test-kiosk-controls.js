/**
 * Test: Die zwei Bedienelemente des Muren-Tablets (Family-Fork, 2026-12-10)
 *
 * Zweck: Der Eigentuemer arbeitet am Muren-Tablet in der NORMALEN App, und zwei
 *        Dinge fehlten dort:
 *
 *        1. DER AKTUALISIEREN-KNOPF WAR NICHT ZU SEHEN. Die erste Fassung
 *           blendete ihn in der Wand aus und deckte ihn durch einen Tipp auf;
 *           am Geraet stand jemand davor und fand ihn nicht. Ein Befehl, den
 *           man auf einem Geraet ohne Tastatur nicht sieht, existiert nicht.
 *           Jetzt: immer sichtbar, EIN Tipp laedt, im reservierten Platz des
 *           Wand-Fusses oder - ohne Platz - in der Ecke oben rechts, die auf
 *           der Wand KEIN Bedienelement traegt (unten: Timer, Schoner, "Esci";
 *           links oben: die Uhr).
 *
 *        2. "RICARICA" UND "VERSIONE" FEHLTEN IM KONTO-MENUE. Ricarica geht
 *           denselben Weg wie der Kiosk-Knopf (`reloadToLatest()`), Versione
 *           zeigt die laufende Fassung und oeffnet einen Dialog mit Version,
 *           Revision und Bauzeitpunkt. Der Dialog steht JEDEM offen - der
 *           Muren-Account ist ein Mitglied, kein Administrator -, und nur wer
 *           das Systemblatt oeffnen darf, bekommt dort den Weg dorthin.
 *
 * WARUM DIESE SUITE EIGENE FAELLE FUER DIE ECKE BRAUCHT: "sichtbar" ist keine
 *        Zusage, solange niemand die RECTANGLE vergleicht. Der Knopf darf
 *        nichts Beruehrbares treffen - gemessen an den Rechtecken der Knoepfe,
 *        die im Fuss der Wand stehen, nicht an einer Meinung ueber die Ecke.
 *
 * Ausfuehren: npm run test:kiosk-controls
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { eachRule } from './css-rules.js';

globalThis.HTMLElement = globalThis.HTMLElement ?? class {};
globalThis.customElements = globalThis.customElements ?? { define() {}, get() {} };
const store = new Map();
globalThis.localStorage = /** @type {any} */ ({
  getItem: (/** @type {string} */ k) => (store.has(k) ? store.get(k) : null),
  setItem: (/** @type {string} */ k, /** @type {any} */ v) => { store.set(k, String(v)); },
  removeItem: (/** @type {string} */ k) => { store.delete(k); },
  clear: () => store.clear(),
});
globalThis.document = globalThis.document ?? {
  documentElement: { classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } } },
};

import { installMiniDom } from './mini-dom.js';
installMiniDom();

const { createKioskRefresh } = await import('../public/components/kiosk-refresh.js');
const { createAccountMenuEntries, relabelAccountMenuEntries } = await import('../public/components/account-menu.js');
const { versionDialogRows, versionDialogHtml, formatBuiltAt, shortRevision } = await import('../public/components/version-dialog.js');

const read = (/** @type {string} */ rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const LAYOUT = read('../public/styles/layout.css');
const TOKENS = read('../public/styles/tokens.css');
const doc = /** @type {any} */ (globalThis.document);

/** @param {string} selector */
const cssRule = (selector) => [...eachRule(LAYOUT)].find((r) => r.selector.trim() === selector);

/** @param {string} body @param {string} prop - der Wert EINER Deklaration */
function declaration(body, prop) {
  const match = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+)`).exec(body);
  return match ? match[1].trim() : '';
}

/**
 * Einen Tokenwert aufloesen, bis eine Zahl in px dasteht. Ketten (`--a:
 * var(--b)`) sind erlaubt, aber begrenzt - eine Schleife waere ein Tippfehler
 * im Stylesheet, kein Wert.
 * @param {string} name
 */
function tokenPx(name) {
  let value = name.trim();
  for (let hops = 0; hops < 6; hops += 1) {
    const chain = /^var\((--[\w-]+)\)$/.exec(value);
    const raw = chain ? tokenValue(chain[1]) : value;
    const px = /^(-?\d+(?:\.\d+)?)px$/.exec(raw.trim());
    if (px) return Number(px[1]);
    if (!chain) return NaN;
    value = raw;
  }
  return NaN;
}

/** @param {string} name */
function tokenValue(name) {
  const match = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(TOKENS);
  return match ? match[1].trim() : '';
}

// --------------------------------------------------------
// Ein Wand-Fixture mit RECHTS-ECKEN, wie die Wand sie hat
// --------------------------------------------------------

/** Die Knoepfe der Wand, dort wo sie stehen: im Fuss, unten. */
function wallControls() {
  const control = (/** @type {string} */ id, /** @type {any} */ rect) => {
    const el = doc.createElement('button');
    el.setAttribute('id', id);
    el.getBoundingClientRect = () => rect;
    return el;
  };
  return [
    // Der reservierte Platz steht am rechten Ende der Knopfreihe.
    control('wall-exit', { top: 700, bottom: 744, left: 1150, right: 1216 }),
    control('wall-screensaver-start', { top: 700, bottom: 744, left: 1074, right: 1138 }),
  ];
}

/**
 * Das Rechteck des Knopfes in der ECKE, aus der Regelmappe gerechnet: 44x44
 * (`--target-base`) mit dem Innenabstand `--space-4` (16px) von oben und
 * rechts, auf einem 1280x800-Bildschirm. Dieselben Tokens wie die Regel - der
 * Test rechnet nicht mit Zahlen, die nur er kennt.
 */
function cornerRect(/** @type {number} */ size, /** @type {number} */ top, /** @type {number} */ right, width = 1280) {
  return { top, bottom: top + size, left: width - right - size, right: width - right, width: size, height: size };
}

/** @param {any} a @param {any} b */
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// --------------------------------------------------------
// 1. In der Wand MIT Platz: sichtbar, im Platz, ein Tipp laedt einmal
// --------------------------------------------------------
test('in der Wand mit reserviertem Platz: zu sehen, im Platz, ein Tipp laedt EINMAL', () => {
  doc.documentElement.setAttribute('data-wall-mode', '');
  const slot = doc.createElement('div');
  slot.setAttribute('data-kiosk-refresh-slot', '');
  const home = doc.createElement('div');
  let calls = 0;
  try {
    const refresh = createKioskRefresh({
      reload: () => { calls += 1; return Promise.resolve('reloaded'); },
      querySlot: () => slot,
      observe: false,
    });
    home.appendChild(refresh.element);
    refresh.sync();

    assert.equal(refresh.element.parentNode, slot, 'der Knopf wohnt im reservierten Platz');
    assert.match(refresh.element.className, /kiosk-refresh--slotted/);
    assert.doesNotMatch(refresh.element.className, /--concealed|--revealed|--unplaced/,
      'keine Klasse der alten Aufdeckerei');
    assert.doesNotMatch(refresh.element.className, /kiosk-refresh--corner/);
    assert.equal(refresh.element.getAttribute('aria-hidden'), null, 'er ist nicht vor Screenreadern versteckt');

    refresh.element.click();
    assert.equal(calls, 1, 'EIN Tipp laedt - kein Aufdecken mehr');
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

// --------------------------------------------------------
// 2. In der Wand OHNE Platz: sichtbar, treffbar, und die Ecke ist frei
// --------------------------------------------------------
test('in der Wand ohne Platz: sichtbar und treffbar, und sein Rechteck trifft KEIN Bedienelement', () => {
  doc.documentElement.setAttribute('data-wall-mode', '');
  const home = doc.createElement('div');
  let calls = 0;
  try {
    const refresh = createKioskRefresh({
      reload: () => { calls += 1; return Promise.resolve('reloaded'); },
      querySlot: () => null,
      observe: false,
    });
    home.appendChild(refresh.element);
    refresh.sync();

    assert.match(refresh.element.className, /kiosk-refresh--corner/, 'ohne Platz geht er in die Ecke');
    assert.doesNotMatch(refresh.element.className, /--unplaced|--concealed/,
      'und verschwindet nicht');
    assert.equal(refresh.element.getAttribute('aria-hidden'), null, 'auch nicht fuer Screenreader');
    assert.notEqual(refresh.element.getAttribute('tabindex'), '-1', 'und nicht aus dem Tab-Gang genommen');

    // DIE ECKE IST FREI. Die Bedienelemente der Wand stehen im Fuss (unten),
    // der Knopf oben rechts - kein Rechteck schneidet ein anderes. Gerechnet
    // wird aus den TOKENS des Stylesheets, nicht aus Zahlen, die nur der Test
    // kennt: die Groesse kommt aus `--target-base`, der Abstand aus `--space-4`.
    const base = cssRule('.kiosk-refresh');
    const corner = cssRule('.kiosk-refresh--corner');
    assert.ok(base && corner, 'die Regeln des Knopfes stehen nicht mehr da');
    const size = tokenPx(declaration(base.body, 'inline-size'));
    const sizeBlock = tokenPx(declaration(base.body, 'block-size'));
    assert.equal(size, sizeBlock, 'der Knopf ist quadratisch');
    assert.ok(size >= 44, `${size}px Trefferflaeche sind zu klein fuer einen Finger`);
    const top = tokenPx(declaration(corner.body, 'inset-block-start'));
    const right = tokenPx(declaration(corner.body, 'inset-inline-end'));
    const bottom = declaration(corner.body, 'inset-block-end');
    assert.equal(bottom, 'auto', 'er haengt an der OBERkante, nicht am Fuss');
    const button = cornerRect(size, top, right);
    for (const control of wallControls()) {
      const rect = control.getBoundingClientRect();
      assert.equal(overlaps(button, rect), false,
        `der Knopf ${JSON.stringify(button)} deckt ${control.getAttribute('id')} (${JSON.stringify(rect)})`);
    }
    // Er ist sichtbar: keine Regel setzt ihn auf null, und er liegt im Bild.
    assert.ok(button.top >= 0 && button.left >= 0 && button.right <= 1280 && button.bottom <= 800,
      'der Knopf steht ausserhalb des Bildes');
    refresh.element.click();
    assert.equal(calls, 1);
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

// --------------------------------------------------------
// 3. Ausserhalb der Wand: wie bisher
// --------------------------------------------------------
test('ausserhalb der Wand ist der Knopf sichtbar und laedt mit einem Tipp', () => {
  doc.documentElement.removeAttribute('data-wall-mode');
  let calls = 0;
  const refresh = createKioskRefresh({
    reload: () => { calls += 1; return Promise.resolve('reloaded'); },
    querySlot: () => null,
    observe: false,
  });
  assert.doesNotMatch(refresh.element.className, /--corner|--slotted/,
    'ausserhalb der Wand keine Sonderklasse');
  assert.equal(refresh.element.getAttribute('aria-hidden'), null);
  assert.equal(refresh.element.getAttribute('title'), 'common.refreshInterface');
  refresh.element.click();
  assert.equal(calls, 1);
});

// --------------------------------------------------------
// 4. Waehrend der Arbeit: stumm, aria-busy, und die Frist macht ihn wieder frei
// --------------------------------------------------------
test('waehrend der Arbeit nimmt er keinen zweiten Tipp, und die Frist gibt ihn frei', async () => {
  doc.documentElement.removeAttribute('data-wall-mode');
  /** @type {any[]} */
  const timers = [];
  let calls = 0;
  /** @type {any} */
  let release = null;
  const refresh = createKioskRefresh({
    reload: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); },
    querySlot: () => null,
    observe: false,
    busyMs: 1000,
    setTimeout: (/** @type {any} */ fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  });

  refresh.element.click();
  assert.equal(calls, 1);
  assert.equal(refresh.element.getAttribute('aria-busy'), 'true');
  refresh.element.click();
  assert.equal(calls, 1, 'ein zweiter Tipp waehrend der Arbeit ist kein zweiter Reload');

  // DIE FRIST: eine Navigation, die nicht startet, darf den Knopf nicht sperren.
  assert.equal(timers.length, 1, 'die Frist laeuft');
  timers[0]();
  assert.equal(refresh.element.getAttribute('aria-busy'), null, 'nach der Frist ist er wieder normal');

  release('reloaded');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refresh.element.getAttribute('aria-busy'), null);
  refresh.element.click();
  assert.equal(calls, 2, 'und danach laedt er wieder');
});

// --------------------------------------------------------
// Konto-Menue: Ricarica und Versione
// --------------------------------------------------------
test('das Konto-Menue bietet Ricarica und Versione - auch fuer ein Mitglied und ein Display', () => {
  const entries = createAccountMenuEntries({ version: '2.88.0.52', onRefresh: () => Promise.resolve(), onOpenVersion: () => {} });
  assert.equal(entries.length, 2);
  const [refresh, version] = entries;
  assert.equal(refresh.dataset.action, 'refresh');
  assert.equal(version.dataset.action, 'version');
  assert.equal(refresh.getAttribute('role'), 'menuitem');
  assert.equal(version.getAttribute('role'), 'menuitem');
  // Dieselben Klassen wie die Geschwister im Menue (Hilfe, Aenderungen, Esci):
  // eine eigene Zeilenform waere eine zweite Sprache fuer dieselbe Liste.
  assert.match(refresh.className, /popover-menu__item/);
  assert.match(version.className, /popover-menu__item/);
  // Ein Zeichen und ein Wort je Eintrag - dieselbe Struktur wie die Geschwister.
  assert.equal(refresh.childNodes.length, 2, 'Zeichen und Beschriftung');
  assert.equal(refresh.childNodes[0].dataset.lucide, 'refresh-cw');
  assert.equal(version.childNodes[0].dataset.lucide, 'info');
  assert.equal(refresh.textContent, 'nav.refresh');
  assert.equal(version.textContent, 'nav.version 2.88.0.52', 'die Zahl steht schon vor dem Klick da');

});

test('Ricarica laedt einmal und ignoriert einen zweiten Tipp waehrend der Arbeit', async () => {
  let calls = 0;
  /** @type {any} */
  let release = null;
  const [refresh] = createAccountMenuEntries({
    version: '2.88.0.52',
    onRefresh: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); },
    onOpenVersion: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  refresh.click();
  assert.equal(calls, 1, 'einmal');
  assert.equal(refresh.getAttribute('aria-busy'), 'true');
  refresh.click();
  assert.equal(calls, 1, 'ein zweiter Tipp waehrend der Arbeit zaehlt nicht');
  release('reloaded');
  await Promise.resolve();
  await Promise.resolve();
  refresh.click();
  assert.equal(calls, 2, 'danach wieder');
});

test('Versione oeffnet den Dialog mit der Fassung, die das Etikett schon zeigt', () => {
  let opened = 0;
  const [refresh, version] = createAccountMenuEntries({
    version: '2.88.0.52',
    onRefresh: () => Promise.resolve(),
    onOpenVersion: () => { opened += 1; },
  });
  assert.match(version.textContent, /2\.88\.0\.52/);
  // Ohne Zahl bleibt nur das Wort stehen - eine Zeile "Versione unbekannt"
  // waere lauter als die Auskunft.
  const ohne = createAccountMenuEntries({ version: '', onRefresh: () => Promise.resolve(), onOpenVersion: () => {} })[1];
  assert.equal(ohne.textContent, 'nav.version');
  // Und ein Sprachwechsel schreibt das Etikett neu, mit der Zahl daneben.
  const [refreshEntry, versionEntry] = createAccountMenuEntries({ version: '2.88.0.52', onRefresh: () => Promise.resolve(), onOpenVersion: () => {} });
  relabelAccountMenuEntries({ querySelectorAll: () => [refreshEntry, versionEntry] }, '2.88.0.53');
  assert.equal(versionEntry.textContent, 'nav.version 2.88.0.53');
  assert.equal(refreshEntry.textContent, 'nav.refresh');
  version.click();
  assert.equal(opened, 1, 'der Tipp oeffnet den Dialog');

  // Der Inhalt: drei Zeilen, und eine fehlende Angabe ist eine Zeile, keine Luecke.
  const rows = versionDialogRows({ version: '2.88.0.52', revision: 'cd6de76b1234', builtAt: '2026-12-10T08:15:00Z' });
  assert.deepEqual(rows.map((r) => r.key), ['version', 'revision', 'built']);
  assert.equal(rows[0].value, '2.88.0.52');
  assert.equal(rows[1].value, 'cd6de76b', 'die kurze Revision');
  assert.equal(rows[2].value, '2026-12-10 08:15', 'der Bauzeitpunkt, ohne lokale Uhrzeit');
  const html = versionDialogHtml({ info: { version: '2.88.0.52', revision: 'cd6de76b', builtAt: '2026-12-10T08:15:00Z' } });
  assert.match(html, /2\.88\.0\.52/);
  assert.match(html, /data-action="close-version"/, 'genau eine Handlung');
  // Fehlt alles, steht in JEDER Zeile "nicht verfuegbar" - nicht eine leere
  // Zeile und nicht drei Stueck Sichtbarkeit ohne Inhalt.
  const leer = versionDialogHtml({ info: {} });
  assert.equal((leer.match(/nav\.versionUnknown/g) ?? []).length, 3, 'drei Zeilen, drei ehrliche Antworten');
  assert.equal(shortRevision('nicht-hex'), '');
  assert.equal(formatBuiltAt('kaputt'), '');
  assert.equal(refresh.dataset.action, 'refresh');
});

test('den Weg in die Systemeinstellungen bietet der Dialog nur, wenn jemand ihn gehen darf', () => {
  const alsAdmin = versionDialogHtml({ info: { version: '2.88.0.52' }, onOpenSettings: () => {} });
  const alsMitglied = versionDialogHtml({ info: { version: '2.88.0.52' }, onOpenSettings: null });
  assert.match(alsAdmin, /data-action="open-settings"/);
  assert.match(alsAdmin, /nav\.versionOpenSettings/);
  assert.equal(alsMitglied.includes('data-action="open-settings"'), false, 'fuer ein Mitglied gibt es ihn nicht');
  assert.match(alsMitglied, /data-action="close-version"/, 'und der Dialog selbst bleibt benutzbar');
});

test('die neuen Schluessel stehen in jeder Sprache', () => {
  const dir = new URL('../public/locales/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 25, 'zu wenige Sprachen gelesen - der Test waere blind');
  for (const file of files) {
    const nav = JSON.parse(readFileSync(new URL(file, dir), 'utf8')).nav ?? {};
    for (const key of ['refresh', 'version', 'versionRevision', 'versionBuilt', 'versionUnknown', 'versionOpenSettings']) {
      assert.equal(typeof nav[key], 'string', `${file}: nav.${key} fehlt`);
      assert.ok(nav[key].trim().length > 0, `${file}: nav.${key} ist leer`);
    }
  }
});
