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
 *        sich der Knopf mit mini-dom wirklich druecken (test:display-task-entry-points).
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
 * IN DER WAND STEHT ER IM FUSS, NICHT DARUEBER (Befund vom Mauer-Test): die
 *        Wand reserviert in ihrer Knopfreihe einen Platz
 *        (`.wall__foot-slot[data-kiosk-refresh-slot]`), und der Knopf zieht
 *        dorthin - `position: static`, nichts liegt uebereinander. Fehlt dieser
 *        Platz, gibt es KEINEN Knopf: ein fixiertes 44x44-Ziel ueber dem Inhalt
 *        fing frueher die Tipps von Timer und "Esci" ab, und "kein Knopf" ist
 *        die ehrlichere Antwort als ein Knopf, der fremde Beruehrungen stiehlt.
 *
 * LEBENSZEIT: die Shell wird bei jedem Aufbau neu gehaengt. `createKioskRefresh()`
 *        gibt deshalb `{ element, sync, dispose }` zurueck; `dispose()` stoppt
 *        den Beobachter, haengt den Knopf an seinen Ursprungsort zurueck (nicht
 *        in einen abgehaengten Baum) und macht ihn wieder sichtbar, damit ein
 *        alter Knopf nichtt mehr in den neuen Slot kriecht.
 *
 * Abhaengigkeiten: i18n.js, utils/app-version.js
 */

import { t } from '/i18n.js';
import { reloadToLatest } from '/utils/app-version.js';

/** Der Reload laeuft (der Knopf zeigt Fortschritt und nimmt keinen zweiten Tipp). */
const BUSY_CLASS = 'kiosk-refresh--busy';
/** In der Wand: unsichtbar, aber treffbar (44x44, layout.css). */
const CONCEALED_CLASS = 'kiosk-refresh--concealed';
/** In der Wand: durch einen Tipp aufgedeckt. */
const REVEALED_CLASS = 'kiosk-refresh--revealed';
/** Im reservierten Platz des Wand-Fusses (layout.css: position static). */
const SLOTTED_CLASS = 'kiosk-refresh--slotted';
/** Kein Platz in der Wand: der Knopf tritt ab (statt als Overlay zu stoeren). */
const UNPLACED_CLASS = 'kiosk-refresh--unplaced';
/** So lange bleibt der aufgedeckte Knopf stehen, wenn niemand ihn drueckt. */
const REVEAL_GRACE_MS = 10 * 1000;

/**
 * Baut den Knopf und verdrahtet ihn.
 *
 * @param {{ reload?: typeof reloadToLatest, isWallMode?: () => boolean,
 *           graceMs?: number, setTimeout?: any, clearTimeout?: any,
 *           querySlot?: () => any, observe?: boolean }} [options]
 *        Alle Haken sind nur fuer Tests da; im Betrieb gilt `reloadToLatest`,
 *        `document.documentElement[data-wall-mode]` und die Zehn-Sekunden-Frist.
 * @returns {{ element: HTMLButtonElement, sync: () => void, dispose: () => void }}
 */
export function createKioskRefresh({
  reload = reloadToLatest,
  isWallMode = () => document.documentElement?.hasAttribute?.('data-wall-mode') === true,
  graceMs = REVEAL_GRACE_MS,
  setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
  querySlot = () => document.querySelector?.('[data-kiosk-refresh-slot]') ?? null,
  observe = true,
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
  let disposed = false;
  /** @type {any} */
  let hideTimer = null;
  /** Wo die Shell den Knopf eingehaengt hat - EINMAL gemerkt, nie ueberschrieben. */
  /** @type {any} */
  let home = null;
  /** @type {MutationObserver | null} */
  let observer = null;

  /** @param {boolean} on */
  const setRevealed = (on) => {
    revealed = on;
    button.classList.toggle(REVEALED_CLASS, on);
    button.classList.toggle(CONCEALED_CLASS, !on);
    if (hideTimer !== null) { cancel(hideTimer); hideTimer = null; }
    if (on) {
      button.removeAttribute('tabindex');
      button.removeAttribute('aria-hidden');
      hideTimer = later(() => setRevealed(false), graceMs);
      return;
    }
    // OCCULT IST NICHT FOKUSSIERBAR - und der Fokus darf nicht auf einem
    // `tabindex=-1`-Knoten zurueckbleiben (er waere fuer die Tastatur weg, ohne
    // dass es jemand merkt). Er geht an die Wand selbst, sonst an das Dokument.
    button.setAttribute('tabindex', '-1');
    button.setAttribute('aria-hidden', 'true');
    if (typeof document !== 'undefined' && document.activeElement === button) {
      const wall = /** @type {any} */ (document.querySelector?.('#wall-surface'));
      if (wall && typeof wall.focus === 'function') wall.focus();
      else button.blur?.();
    }
  };

  const place = () => {
    if (disposed) return;
    const wall = isWallMode();
    const slot = wall ? querySlot() : null;
    if (wall && !slot) {
      // KEIN PLATZ, KEIN KNOPF (siehe Kopf): kein fixiertes Rechteck ueber dem
      // Inhalt. Er bleibt im Ursprungsort, aber unsichtbar und unantastbar.
      button.classList.remove(SLOTTED_CLASS);
      button.classList.add(UNPLACED_CLASS);
      button.setAttribute('tabindex', '-1');
      button.setAttribute('aria-hidden', 'true');
      return;
    }
    button.classList.remove(UNPLACED_CLASS);
    if (slot) {
      // `home` wird NUR beim ersten Mal gesetzt: ein spaeteres Umhaengen darf
      // den Ursprungsort nicht durch den Slot ersetzen (sonst kehrte der Knopf
      // beim Ausstieg in einen abgehaengten Baum zurueck).
      if (!home && button.parentNode && button.parentNode !== slot) home = button.parentNode;
      if (button.parentNode !== slot) slot.appendChild(button);
      button.classList.add(SLOTTED_CLASS);
    } else if (button.classList.contains(SLOTTED_CLASS)) {
      button.classList.remove(SLOTTED_CLASS);
      if (home && typeof home.appendChild === 'function') home.appendChild(button);
    }
    if (wall) {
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

  const sync = () => place();

  button.addEventListener('click', () => {
    if (disposed) return;
    // DER ERSTE TIPP AN DER WAND DECKT NUR AUF. Er laedt nichts: ein Kind, das
    // in die Ecke tippt, soll nicht die Anzeige der ganzen Kueche wegziehen.
    if (isWallMode() && !revealed) {
      setRevealed(true);
      return;
    }
    // Ein Tipp auf einen AUFGEDECKTEN Knopf waehrend des Ladens ist kein
    // zweiter Reload: der erste laedt die Seite ohnehin neu.
    if (busy) return;
    // DER ZWEITE TIPP VERBRAUCHT DIE AUFDECKUNG.
    if (isWallMode()) {
      revealed = false;
      button.classList.remove(REVEALED_CLASS);
      if (hideTimer !== null) { cancel(hideTimer); hideTimer = null; }
    }
    busy = true;
    button.classList.add(BUSY_CLASS);
    button.setAttribute('aria-busy', 'true');
    return Promise.resolve(reload()).catch(() => {}).finally(() => {
      busy = false;
      button.classList.remove(BUSY_CLASS);
      button.removeAttribute('aria-busy');
      if (isWallMode() && !revealed) setRevealed(false);
    });
  });

  place();

  if (observe && typeof MutationObserver === 'function') {
    let queued = false;
    observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      Promise.resolve().then(() => { queued = false; if (!disposed) place(); });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-wall-mode'] });
    const body = document.body ?? document.documentElement;
    if (body) observer.observe(body, { childList: true, subtree: true });
  }

  return {
    element: button,
    sync,
    /**
     * Die Shell wird ersetzt: Beobachter stoppen und den Knopf nach Hause
     * haengen. Danach raeumt der Aufrufer den Container - ein alter Knopf darf
     * im neuen Slot nichts mehr bewegen.
     */
    dispose() {
      if (disposed) return;
      disposed = true;
      observer?.disconnect();
      observer = null;
      if (hideTimer !== null) { cancel(hideTimer); hideTimer = null; }
      if (button.classList.contains(SLOTTED_CLASS)) {
        button.classList.remove(SLOTTED_CLASS);
        if (home && typeof home.appendChild === 'function') home.appendChild(button);
      }
      button.classList.remove(UNPLACED_CLASS);
    },
  };
}
