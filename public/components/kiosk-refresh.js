/**
 * Modul: Aktualisieren-Knopf des Kiosks (Family-Fork, 2026-12-09)
 * Zweck: Ein Wandtablett hat keine Tastatur. Wenn die Oberflaeche alt aussieht
 *        - und niemand weiss, ob eine neue Fassung ausgeliefert wurde -, ist
 *        dieser Knopf der einzige Weg zurueck zu einer frischen Shell. Er steht
 *        deshalb IMMER da, nicht nur wenn die Versionswache eine neue Fassung
 *        meldet.
 *
 * WARUM HIER UND NICHT IN router.js: die Verdrahtung ist die halbe Zusage, und
 *        eine Zusage ohne Test ist eine Behauptung. Als eigenes Modul laesst
 *        sich der Knopf mit mini-dom wirklich druecken (test:app-version).
 *        Die ARBEIT macht er nicht selbst: `reloadToLatest()` in
 *        utils/app-version.js stoesst `registration.update()` an, laesst einen
 *        wartenden/installierenden Worker `SKIP_WAITING` nehmen und laedt erst
 *        nach `controllerchange`; ohne Service Worker laedt es direkt. Genau
 *        derselbe Weg wie der Knopf im "neue Fassung"-Toast - keine zweite
 *        Logik, die auseinanderlaufen koennte.
 *
 * WARUM KEIN TEXT UND NUR EIN ZEICHEN: das Geraet haengt an der Wand, der
 *        Knopf soll nicht mit den Inhalten um Aufmerksamkeit ringen. Den Namen
 *        tragen `aria-label` und `title` (i18n), die Trefferflaeche steht in
 *        layout.css (44x44). Das Zeichen dreht sich nicht und blinkt nicht.
 *
 * WALL MODE BRAUCHT IHN AM MEISTEN (Befund vom Mauer-Test, 2026-12-09): die
 *        fruehere CSS-Regel `[data-wall-mode] .kiosk-refresh { display: none }`
 *        blendete ihn genau dort aus, wo er der einzige Weg zu einer frischen
 *        Shell ist. Jetzt bleibt in der Wand ein UNSICHTBARES Ziel von 44x44 in
 *        der Ecke: EIN Tipp darauf macht den Knopf sichtbar (und laedt NICHT),
 *        ein zweiter Tipp laedt; ohne zweiten Tipp verschwindet er nach der
 *        Frist von selbst. Ausserhalb der Wand ist er wie bisher immer da.
 *
 * Abhaengigkeiten: i18n.js, utils/app-version.js
 */

import { t } from '/i18n.js';
import { reloadToLatest } from '/utils/app-version.js';

/** Wie oft der Knopf hoechstens je Druecken arbeitet (der Reload beendet ihn). */
const BUSY_CLASS = 'kiosk-refresh--busy';
/** In der Wand: unsichtbar, aber treffbar (44x44, layout.css). */
const CONCEALED_CLASS = 'kiosk-refresh--concealed';
/** In der Wand: durch einen Tipp aufgedeckt. */
const REVEALED_CLASS = 'kiosk-refresh--revealed';
/** Im reservierten Platz des Wand-Fusses (layout.css: position static). */
const SLOTTED_CLASS = 'kiosk-refresh--slotted';
/** So lange bleibt der aufgedeckte Knopf stehen, wenn niemand ihn drueckt. */
const REVEAL_GRACE_MS = 10 * 1000;

/**
 * Baut den Knopf und verdrahtet ihn.
 *
 * @param {{ reload?: typeof reloadToLatest, isWallMode?: () => boolean,
 *           graceMs?: number, setTimeout?: any, clearTimeout?: any }} [options]
 *        Alle vier sind nur fuer Tests da; im Betrieb gilt `reloadToLatest`,
 *        `document.documentElement[data-wall-mode]` und die Zehn-Sekunden-Frist.
 * @returns {HTMLButtonElement}
 */
export function createKioskRefresh({
  reload = reloadToLatest,
  isWallMode = () => document.documentElement?.hasAttribute?.('data-wall-mode') === true,
  graceMs = REVEAL_GRACE_MS,
  setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
} = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'kiosk-refresh';
  button.className = 'kiosk-refresh';
  const label = t('common.refreshInterface');
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);

  const icon = document.createElement('i');
  icon.dataset.lucide = 'refresh-cw';
  icon.className = 'icon-md';
  icon.setAttribute('aria-hidden', 'true');
  button.appendChild(icon);

  let busy = false;
  let revealed = false;
  /** @type {any} */
  let hideTimer = null;
  /** Wo der Knopf ausserhalb der Wand wohnt (die Shell hat ihn dort eingehaengt). */
  /** @type {any} */
  let home = null;

  /**
   * Sichtbarkeit UND Tastatur in einem Schritt: occult ist der Knopf unsichtbar
   * und NICHT im Tab-Gang (`tabindex=-1`, `aria-hidden`), aufgedeckt ist er ein
   * gewoehnlicher Knopf mit sichtbarem Fokusring. Eine Trappe entsteht nicht -
   * es gibt genau ein Ziel, und das ist der Knopf selbst.
   * @param {boolean} on
   */
  const setRevealed = (on) => {
    revealed = on;
    button.classList.toggle(REVEALED_CLASS, on);
    button.classList.toggle(CONCEALED_CLASS, !on);
    if (hideTimer !== null) { cancel(hideTimer); hideTimer = null; }
    if (on) {
      button.removeAttribute('tabindex');
      button.removeAttribute('aria-hidden');
      // Die Aufdeckung ist eine LEIHGABE: ohne zweiten Tipp geht sie von selbst.
      hideTimer = later(() => setRevealed(false), graceMs);
    } else {
      button.setAttribute('tabindex', '-1');
      button.setAttribute('aria-hidden', 'true');
    }
  };

  /**
   * Den Knopf in den RESERVIERTEN PLATZ des Wand-Fusses haengen (und wieder
   * heraus, wenn die Wand endet). Der Slot ist ein Platz in der Knopfreihe des
   * Fusses - dort kann der Knopf keinen Inhalt treffen, den er nicht besitzt;
   * ausserhalb der Wand steht er in der Ecke, deren Platz die untere Kapsel
   * ohnehin freihaelt (der FAB fehlt am Kiosk).
   */
  const adopt = () => {
    const wall = isWallMode();
    const slot = wall ? document.querySelector?.('[data-kiosk-refresh-slot]') : null;
    if (slot) {
      home = button.parentNode && button.parentNode !== slot ? button.parentNode : home;
      if (button.parentNode !== slot) slot.appendChild(button);
      button.classList.add(SLOTTED_CLASS);
    } else if (button.classList.contains(SLOTTED_CLASS)) {
      button.classList.remove(SLOTTED_CLASS);
      if (home) home.appendChild(button);
    }
    return wall;
  };
  // In der Wand startet der Knopf unsichtbar - er ist trotzdem ein Ziel.
  const syncWall = () => {
    if (adopt()) {
      if (!revealed) setRevealed(false);
      return;
    }
    // Ausserhalb der Wand ist er immer da und immer im Tab-Gang.
    if (hideTimer !== null) { cancel(hideTimer); hideTimer = null; }
    revealed = false;
    button.classList.remove(CONCEALED_CLASS);
    button.classList.remove(REVEALED_CLASS);
    button.removeAttribute('tabindex');
    button.removeAttribute('aria-hidden');
  };
  syncWall();
  // Der Wandmodus wird zur LAUFZEIT betreten und verlassen (utils/wall-mode.js
  // setzt und entfernt `data-wall-mode`). Ohne diesen Beobachter stuende der
  // Knopf nach dem Betreten sichtbar ueber dem Wandbild, bis ihn jemand
  // antippt - genau die Stoerung, die er nicht sein soll.
  if (typeof MutationObserver === 'function') {
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      Promise.resolve().then(() => { queued = false; syncWall(); });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-wall-mode'] });
    // Die Wand zeichnet sich bei jedem Datenabgleich neu - und mit ihr der
    // Slot. Ohne diesen Blick bliebe der Knopf an einem entfernten Knoten
    // haengen und waere weg. `childList` genuegt; der Beobachter ist billig,
    // weil er nur EINMAL je Mikrotask nachsieht.
    const body = document.body ?? document.documentElement;
    if (body) observer.observe(body, { childList: true, subtree: true });
  }

  button.addEventListener('click', () => {
    // DER ERSTE TIPP AN DER WAND DECKT NUR AUF. Er laedt nichts: ein Kind, das
    // in die Ecke tippt, soll nicht die Anzeige der ganzen Kueche wegziehen.
    // Steht das vor dem Busy-Riegel, deckt auch ein Tipp waehrend eines
    // laufenden Versuchs nur auf - und loest nie einen zweiten Reload aus.
    if (isWallMode() && !revealed) {
      setRevealed(true);
      return;
    }
    // Ein zweiter Tipp auf einen AUFGEDECKTEN Knopf waehrend des Ladens ist
    // kein zweiter Reload: der erste laedt die Seite ohnehin neu.
    if (busy) return;
    // DER ZWEITE TIPP VERBRAUCHT DIE AUFDECKUNG. Ein dritter Tipp deckt
    // spaeter wieder auf (und laedt nicht), statt den Reload zu wiederholen -
    // der Busy-Riegel oben deckt den Fall ab, dass die Navigation noch laeuft.
    // Occult wird erst, wenn der Versuch endet: waehrend des Ladens bleibt der
    // Fortschrittszeiger sichtbar statt eines leeren Platzes.
    if (isWallMode()) {
      revealed = false;
      button.classList.remove(REVEALED_CLASS);
      if (hideTimer !== null) { cancel(hideTimer); hideTimer = null; }
    }
    busy = true;
    button.classList.add(BUSY_CLASS);
    button.setAttribute('aria-busy', 'true');
    // Der Handler laedt die Seite. Bleibt sie stehen (Browser verweigert den
    // Reload), wird der Knopf wieder benutzbar statt dauerhaft "beschaeftigt".
    return Promise.resolve(reload()).catch(() => {}).finally(() => {
      busy = false;
      button.classList.remove(BUSY_CLASS);
      button.removeAttribute('aria-busy');
      // Die Aufdeckung ist verbraucht: der naechste Tipp deckt neu auf.
      if (isWallMode() && !revealed) setRevealed(false);
    });
  });

  return button;
}
