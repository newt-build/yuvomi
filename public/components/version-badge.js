/**
 * Modul: Versionsabzeichen der Wand (Kiosk)
 * Zweck: Am gekoppelten Display steht die Fassung, die gerade LAEUFT, klein in
 *        der Ecke - und wird sie alt, ist das Abzeichen selbst der Knopf, der
 *        neu laedt. Wer wochenlang nicht neu startet, sieht so wenigstens, dass
 *        eine neue Fassung da ist; niemand muss ein Menue suchen oder die Seite
 *        von Hand neu laden.
 *
 * WARUM NICHT UNTER DER WORTMARKE (R14, A1 P3-7): dort stand die Version
 * dauerhaft in jeder Sitzung und sagte immer dasselbe. Hier steht sie nur am
 * Kiosk, klein und im Hintergrund - und wird laut, wenn sie etwas zu sagen hat.
 *
 * Abhaengigkeiten: i18n.js, utils/app-version.js
 */

import { t } from '/i18n.js';
import { loadedVersion, onVersionState, reloadToLatest, versionLabelText } from '/utils/app-version.js';

/**
 * Baut das Abzeichen und haengt es an die geteilte Versionswache.
 * @returns {{ element: HTMLElement, stop: () => void }}
 */
export function createVersionBadge() {
  const element = document.createElement('div');
  element.className = 'version-badge';
  element.setAttribute('role', 'status');
  element.setAttribute('aria-live', 'polite');

  const code = document.createElement('span');
  code.className = 'version-badge__code';
  element.appendChild(code);

  const reload = document.createElement('button');
  reload.type = 'button';
  reload.className = 'version-badge__reload';
  reload.textContent = t('common.reload');
  reload.hidden = true;
  element.appendChild(reload);

  let busy = false;
  reload.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    element.classList.add('version-badge--busy');
    // Der Handler laedt die Seite; der Zustand bleibt nur fuer den Fall stehen,
    // dass der Browser den Reload verweigert (dann ist der Knopf wieder nutzbar).
    reloadToLatest().finally(() => {
      busy = false;
      element.classList.remove('version-badge--busy');
    });
  });

  const stop = onVersionState(({ loaded, available, mismatch }) => {
    const shown = loaded || '';
    if (!shown) {
      element.hidden = true;
      return;
    }
    element.hidden = false;
    const label = t('settings.systemVersionLabel');
    code.textContent = `v${shown}`;
    element.classList.toggle('version-badge--update', mismatch);
    reload.hidden = !mismatch;
    if (mismatch && available) {
      const hint = t('common.updateAvailable');
      element.setAttribute('title', hint);
      reload.setAttribute('aria-label', hint);
      reload.setAttribute('title', hint);
      code.setAttribute('title', versionLabelText(label, t('settings.systemVersionValue', { version: shown })));
    } else {
      const hint = versionLabelText(label, t('settings.systemVersionValue', { version: shown }));
      element.setAttribute('title', hint);
      code.setAttribute('title', hint);
      reload.removeAttribute('aria-label');
      reload.removeAttribute('title');
    }
  });

  if (!loadedVersion()) element.hidden = true;
  return { element, stop };
}
