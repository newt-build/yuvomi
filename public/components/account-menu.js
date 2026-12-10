/**
 * Modul: Die zwei Eintraege des Konto-Menues (Family-Fork, 2026-12-10)
 * Zweck: Der Eigentuemer arbeitet am Muren-Tablet in der NORMALEN App, nicht in
 *        der Wand. Dort braucht er zwei Dinge, die es im Menue nicht gab:
 *
 *        1. "Ricarica" - derselbe Weg wie der Kiosk-Knopf: `reloadToLatest()`
 *           stossen den Service Worker an, warten, dann laden. Ein blosses
 *           `location.reload()` koennte aus dem Cache des alten Workers
 *           beantwortet werden - genau der Grund, warum die alte Seite
 *           ueberhaupt noch steht. Die Handlung ist EINE: waehrend sie laeuft,
 *           nimmt der Knopf keinen zweiten Tipp (`utils/busy-action.js`).
 *        2. "Versione" - mit der laufenden Fassung daneben, damit man sie
 *           liest, ohne etwas zu oeffnen. Der Tipp oeffnet den Fassungs-Dialog
 *           (`components/version-dialog.js`): Version, Revision, Bauzeitpunkt.
 *
 * WARUM DIESE DATEI UND NICHT NUR router.js: das Menue ist eine Zusage an ein
 *        Geraet ohne Tastatur, und eine Zusage ohne Test ist eine Behauptung.
 *        `router.js` hat keine Testexporte (es ist ein Programm), deshalb
 *        entstehen die Eintraege hier - mit denselben Klassen und derselben
 *        Struktur wie die Geschwister im Menue -, und `router.js` haengt sie
 *        nur ein. Die Beschriftung kommt aus i18n, nie aus einer Zeichenkette
 *        in dieser Datei.
 *
 * Abhaengigkeiten: i18n.js, utils/app-version.js, utils/version.js,
 *        utils/busy-action.js
 */

import { t } from '/i18n.js';
import { reloadToLatest } from '/utils/app-version.js';
import { displayVersion } from '/utils/version.js';
import { wireBusyAction } from '/utils/busy-action.js';

/**
 * Die Beschriftung des Fassungs-Eintrags: "Versione" und, wenn die Zahl schon
 * bekannt ist, die Zahl daneben. Ohne Zahl bleibt nur das Wort stehen - eine
 * Zeile "Versione unbekannt" waere lauter als die Auskunft.
 * @param {unknown} version
 */
function versionEntryLabel(version) {
  const shown = displayVersion(version);
  return shown ? `${t('nav.version')} ${shown}` : t('nav.version');
}

/** @param {string} action @param {string} icon @param {string} label */
function entryButton(action, icon, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.className = 'popover-menu__item';
  button.dataset.action = action;
  const glyph = document.createElement('i');
  glyph.dataset.lucide = icon;
  glyph.className = 'icon-md';
  glyph.setAttribute('aria-hidden', 'true');
  const span = document.createElement('span');
  span.textContent = label;
  button.append(glyph, span);
  // Die Beschriftung haengt am Knopf, nicht an einem Selektor: `syncSidebarAccount`
  // schreibt sie beim Sprachwechsel neu, und ein `querySelector('span')` waere
  // in jeder DOM-Attrappe der Tests ein stilles Nichts.
  /** @type {any} */ (button).labelEl = span;
  return button;
}

/**
 * "Ricarica": fuer JEDEN, auch fuer ein Display. Der Tipp laedt die Seite ueber
 * den Service Worker neu; ein zweiter Tipp waehrend der Arbeit tut nichts.
 * @param {{ onRefresh?: () => any, busyMs?: number, setTimeout?: any, clearTimeout?: any }} [options]
 */
function createRefreshEntry({ onRefresh = reloadToLatest, ...busy } = {}) {
  const button = entryButton('refresh', 'refresh-cw', t('nav.refresh'));
  wireBusyAction(button, onRefresh, busy);
  return button;
}

/**
 * "Versione": zeigt die laufende Fassung und oeffnet den Dialog. Die Zahl wird
 * beim Aufbau gesetzt und bei einem Sprachwechsel neu geschrieben
 * (`relabelAccountMenuEntries`).
 * @param {{ version?: string, onOpen?: () => void }} [options]
 */
function createVersionEntry({ version = '', onOpen = () => {} } = {}) {
  const button = entryButton('version', 'info', versionEntryLabel(version));
  button.dataset.version = String(version ?? '');
  button.addEventListener('click', () => onOpen());
  return button;
}

/**
 * Beide Eintraege in der Reihenfolge, in der sie im Menue stehen: Ricarica,
 * dann Versione. Der Aufrufer haengt sie VOR den Trenner von "Esci".
 * @param {{ version?: string, onRefresh?: () => any, onOpenVersion?: () => void,
 *           busyMs?: number, setTimeout?: any, clearTimeout?: any }} [options]
 * @returns {any[]}
 */
export function createAccountMenuEntries({ version = '', onRefresh, onOpenVersion, busyMs, setTimeout, clearTimeout } = {}) {
  return [
    createRefreshEntry({ onRefresh, busyMs, setTimeout, clearTimeout }),
    createVersionEntry({ version, onOpen: onOpenVersion }),
  ];
}

/**
 * Nach einem Sprachwechsel (und nachdem die Fassung bekannt wurde) die
 * Beschriftung neu setzen - dieselbe Stelle, die `syncSidebarAccount()` fuer
 * Hilfe und Aenderungen benutzt.
 * @param {any} root - das Menue oder ein Knoten darin
 * @param {string} [version]
 */
export function relabelAccountMenuEntries(root, version) {
  if (!root?.querySelectorAll) return;
  for (const button of root.querySelectorAll('.popover-menu__item')) {
    const span = /** @type {any} */ (button).labelEl ?? button.querySelector?.('span');
    if (!span) continue;
    if (button.dataset.action === 'refresh') span.textContent = t('nav.refresh');
    else if (button.dataset.action === 'version') {
      const current = version ?? button.dataset.version ?? '';
      button.dataset.version = String(current ?? '');
      span.textContent = versionEntryLabel(current);
    }
  }
}
