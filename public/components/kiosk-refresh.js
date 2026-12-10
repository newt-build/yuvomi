/**
 * Modul: Aktualisieren-Knopf des Kiosks (Family-Fork, 2026-12-09/10)
 * Zweck: Ein Wandtablett hat keine Tastatur. Wenn die Oberflaeche alt aussieht
 *        - und niemand weiss, ob eine neue Fassung ausgeliefert wurde -, ist
 *        dieser Knopf der einzige Weg zurueck zu einer frischen Shell. Er steht
 *        deshalb IMMER da, und er ist IMMER ZU SEHEN.
 *
 * WARUM DAS DIE ZWEITE FASSUNG IST (2026-12-10): die erste war "unsichtbar in
 *        der Wand, ein Tipp deckt auf". Der Eigentuemer hat vor dem Geraet
 *        gestanden und den Knopf NICHT GEFUNDEN - ein Befehl, den man nicht
 *        sieht, existiert auf einem Geraet ohne Tastatur nicht. Die
 *        Aufdeckerei ist ersatzlos gestrichen: keine Ausblende-Klasse, keine
 *        Aufdeck-Klasse, keine Frist, kein erster Tipp, der nichts tut. EIN
 *        Tipp laedt.
 *
 * WARUM HIER UND NICHT IN router.js: die Verdrahtung ist die halbe Zusage, und
 *        eine Zusage ohne Test ist eine Behauptung. Als eigenes Modul laesst
 *        sich der Knopf mit mini-dom wirklich druecken (test:account-menu).
 *        Die ARBEIT macht er nicht selbst: `reloadToLatest()` in
 *        utils/app-version.js stoesst `registration.update()` an, laesst einen
 *        wartenden/installierenden Worker `SKIP_WAITING` nehmen und laedt erst
 *        nach `controllerchange`; ohne Service Worker laedt es direkt. Genau
 *        derselbe Weg wie der Knopf im "neue Fassung"-Toast und wie "Ricarica"
 *        im Konto-Menue - keine zweite Logik, die auseinanderlaufen koennte.
 *
 * WO ER STEHT:
 *        - In der WAND im reservierten Platz des Fusses
 *          (`.wall__foot-slot[data-kiosk-refresh-slot]`), `position: static`,
 *          nichts liegt uebereinander.
 *        - Ohne diesen Platz (eine Display-Seite ohne Wand-Fuss) in der ECKE
 *          OBEN RECHTS. Diese Ecke ist auf der Wand frei - Uhr links oben,
 *          Timer und "Esci" im Fuss unten -, und sie ist der einzige Ort, an
 *          dem ein 44x44-Ziel nichts Beruehrbares trifft. Ueber einem
 *          Bildschirmschoner bleibt er sichtbar: auch dort gibt es keinen
 *          zweiten Weg zurueck zu einer frischen Shell.
 *
 * WARUM KEIN TEXT UND NUR EIN ZEICHEN: das Geraet haengt an der Wand, der
 *        Knopf soll nicht mit den Inhalten um Aufmerksamkeit ringen. Den Namen
 *        tragen `aria-label` und `title` (i18n), die Trefferflaeche steht in
 *        layout.css (44x44). Das Zeichen dreht sich nicht und blinkt nicht.
 *
 * LEBENSZEIT: die Shell wird bei jedem Aufbau neu gehaengt. `createKioskRefresh()`
 *        gibt deshalb `{ element, sync, dispose }` zurueck; `dispose()` stoppt
 *        den Beobachter, haengt den Knopf an seinen Ursprungsort zurueck (nicht
 *        in einen abgehaengten Baum) und nimmt die Eck-Markierung von `<html>`.
 *
 * Abhaengigkeiten: i18n.js, utils/app-version.js, utils/busy-action.js
 */

import { t } from '/i18n.js';
import { reloadToLatest } from '/utils/app-version.js';
import { wireBusyAction } from '/utils/busy-action.js';

/** Der Reload laeuft (der Knopf zeigt Fortschritt und nimmt keinen zweiten Tipp). */
const BUSY_CLASS = 'kiosk-refresh--busy';
/** Im reservierten Platz des Wand-Fusses (layout.css: position static). */
const SLOTTED_CLASS = 'kiosk-refresh--slotted';
/** Ohne Platz: feste Ecke oben rechts, sichtbar und treffbar. */
const CORNER_CLASS = 'kiosk-refresh--corner';
/** Markiert am `<html>`, dass die Ecke belegt ist (der Schoner macht Platz). */
const CORNER_ATTR = 'data-kiosk-refresh-corner';

/**
 * Baut den Knopf und verdrahtet ihn.
 *
 * @param {{ reload?: typeof reloadToLatest, isWallMode?: () => boolean,
 *           busyMs?: number, setTimeout?: any, clearTimeout?: any,
 *           querySlot?: () => any, observe?: boolean }} [options]
 *        Alle Haken sind nur fuer Tests da; im Betrieb gilt `reloadToLatest`
 *        und `document.documentElement[data-wall-mode]`.
 * @returns {{ element: HTMLButtonElement, sync: () => void, dispose: () => void }}
 */
export function createKioskRefresh({
  reload = reloadToLatest,
  isWallMode = () => document.documentElement?.hasAttribute?.('data-wall-mode') === true,
  busyMs,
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

  let disposed = false;
  /** Wo die Shell den Knopf eingehaengt hat - EINMAL gemerkt, nie ueberschrieben. */
  /** @type {any} */
  let home = null;
  /** @type {MutationObserver | null} */
  let observer = null;

  const busy = wireBusyAction(button, reload, { busyClass: BUSY_CLASS, busyMs, setTimeout: later, clearTimeout: cancel });

  const setCornerMarker = (/** @type {boolean} */ on) => {
    const root = document.documentElement;
    if (!root) return;
    if (on) {
      root.setAttribute?.(CORNER_ATTR, '');
      // mini-dom und aeltere Staende kennen `dataset` nicht immer.
      if (root.dataset) root.dataset.kioskRefreshCorner = '';
    } else {
      root.removeAttribute?.(CORNER_ATTR);
      if (root.dataset) delete root.dataset.kioskRefreshCorner;
    }
  };

  const place = () => {
    if (disposed) return;
    const wall = isWallMode();
    const slot = wall ? querySlot() : null;
    if (slot) {
      // `home` wird NUR beim ersten Mal gesetzt: ein spaeteres Umhaengen darf
      // den Ursprungsort nicht durch den Slot ersetzen (sonst kehrte der Knopf
      // beim Ausstieg in einen abgehaengten Baum zurueck).
      if (!home && button.parentNode && button.parentNode !== slot) home = button.parentNode;
      if (button.parentNode !== slot) slot.appendChild(button);
      button.classList.add(SLOTTED_CLASS);
      button.classList.remove(CORNER_CLASS);
      setCornerMarker(false);
      return;
    }
    if (button.classList.contains(SLOTTED_CLASS)) {
      button.classList.remove(SLOTTED_CLASS);
      if (home && typeof home.appendChild === 'function') home.appendChild(button);
    }
    // OHNE PLATZ IN DIE ECKE - und zwar sichtbar. Kein Verstecken mehr.
    button.classList.toggle(CORNER_CLASS, wall);
    setCornerMarker(wall);
  };

  const sync = () => place();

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
     * Die Shell wird ersetzt: Beobachter stoppen, den Knopf nach Hause haengen
     * und die Eck-Markierung abnehmen. Danach raeumt der Aufrufer den
     * Container - ein alter Knopf darf im neuen Slot nichts mehr bewegen.
     */
    dispose() {
      if (disposed) return;
      disposed = true;
      busy.dispose();
      observer?.disconnect();
      observer = null;
      if (button.classList.contains(SLOTTED_CLASS)) {
        button.classList.remove(SLOTTED_CLASS);
        if (home && typeof home.appendChild === 'function') home.appendChild(button);
      }
      button.classList.remove(CORNER_CLASS);
      setCornerMarker(false);
    },
  };
}
