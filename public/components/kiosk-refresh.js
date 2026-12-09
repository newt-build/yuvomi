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
 * Abhaengigkeiten: i18n.js, utils/app-version.js
 */

import { t } from '/i18n.js';
import { reloadToLatest } from '/utils/app-version.js';

/** Wie oft der Knopf hoechstens je Druecken arbeitet (der Reload beendet ihn). */
const BUSY_CLASS = 'kiosk-refresh--busy';

/**
 * Baut den Knopf und verdrahtet ihn.
 *
 * @param {{ reload?: typeof reloadToLatest }} [options] `reload` ist nur fuer
 *        Tests da: der echte Weg ist `reloadToLatest`.
 * @returns {HTMLButtonElement}
 */
export function createKioskRefresh({ reload = reloadToLatest } = {}) {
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
  button.addEventListener('click', () => {
    // Ein zweiter Tipp waehrend des Ladens ist kein zweiter Reload: der erste
    // laedt die Seite ohnehin neu.
    if (busy) return;
    busy = true;
    button.classList.add(BUSY_CLASS);
    button.setAttribute('aria-busy', 'true');
    // Der Handler laedt die Seite. Bleibt sie stehen (Browser verweigert den
    // Reload), wird der Knopf wieder benutzbar statt dauerhaft "beschaeftigt".
    return Promise.resolve(reload()).catch(() => {}).finally(() => {
      busy = false;
      button.classList.remove(BUSY_CLASS);
      button.removeAttribute('aria-busy');
    });
  });

  return button;
}
