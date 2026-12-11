/**
 * Modul: Der Fassungs-Dialog des Kontos (Family-Fork, 2026-12-10)
 * Zweck: Der Eigentuemer arbeitet am Muren-Tablet in der NORMALEN App, und die
 *        Frage "welche Fassung steht hier eigentlich" ist dort nicht ueber die
 *        Einstellungen zu beantworten: das Systemblatt (`admin-system`) ist
 *        `adminOnly`, und der Muren-Account ist ein Mitglied. Der Dialog
 *        beantwortet die Frage fuer JEDEN: Version, kurze Revision und
 *        Bauzeitpunkt, eine Handlung ("Schliessen"), und nur fuer die, die das
 *        Systemblatt oeffnen duerfen, ein Weg dorthin.
 *
 * WARUM DIE DATEN AUS DEM GEDAECHTNIS KOMMEN: die drei Angaben liegen in
 *        `version.json`, und der Versionswaechter holt diese Datei beim Start
 *        ohnehin (`utils/app-version.js`, `knownVersionInfo()`). Ein Dialog,
 *        der beim Oeffnen nachlaedt, waere eine zweite Anfrage fuer dieselbe
 *        Antwort - und auf einem Wandtablett eine Wartezeit vor einer Auskunft,
 *        die schon da ist. Fehlt eine Angabe, steht "nicht verfuegbar" da statt
 *        einer geratenen Zahl.
 *
 * Abhaengigkeiten: i18n.js, utils/html.js, utils/app-version.js,
 *        utils/version.js, components/modal.js
 */

import { t } from '/i18n.js';
import { esc } from '/utils/html.js';
import { knownVersionInfo } from '/utils/app-version.js';
import { displayVersion } from '/utils/version.js';
import { openModal, closeModal } from '/components/modal.js';

/** Das Blatt, auf dem die Version steht (settings/registry.js, `adminOnly`). */
export const SETTINGS_SYSTEM_PATH = '/settings/admin/system';

/**
 * Die kurze Revision, wie sie auf einem Etikett steht: acht Zeichen.
 * @param {unknown} value
 */
export function shortRevision(value) {
  const text = String(value ?? '').trim();
  return /^[0-9a-f]{7,40}$/i.test(text) ? text.slice(0, 8) : '';
}

/**
 * Bauzeitpunkt als `YYYY-MM-DD HH:MM` (UTC), direkt aus der ISO-Angabe.
 *
 * KEINE LOKALE UHRZEIT UND KEIN `toLocaleString`: das Tablet am Muren haengt an
 * einer Zeitzone, der Build lief in einer anderen, und eine Auskunft ueber den
 * BUILD soll nicht aussehen wie eine Uhrzeit im Wohnzimmer. Was hier steht,
 * steht genauso in `version.json`.
 * @param {unknown} value
 */
export function formatBuiltAt(value) {
  const text = String(value ?? '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text);
  return match ? `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}` : '';
}

/**
 * Die drei Zeilen des Dialogs. Eine fehlende Angabe wird EINE Zeile mit
 * "nicht verfuegbar" - nicht eine leere Zeile, und nicht weggelassen.
 * @param {{ version?: string, revision?: string, builtAt?: string }} [info]
 * @returns {Array<{ key: string, label: string, value: string }>}
 */
export function versionDialogRows(info = {}) {
  const unknown = t('nav.versionUnknown');
  return [
    { key: 'version', label: t('settings.systemVersionLabel'), value: displayVersion(info?.version) },
    { key: 'revision', label: t('nav.versionRevision'), value: shortRevision(info?.revision) },
    { key: 'built', label: t('nav.versionBuilt'), value: formatBuiltAt(info?.builtAt) },
  ].map((row) => ({ ...row, value: row.value || unknown }));
}

/**
 * Der Inhalt des Dialogs als HTML. `onOpenSettings` ist die Handlung des
 * optionalen Wegs ins Systemblatt; fehlt sie, gibt es den Weg nicht (und
 * keinen Fehler).
 * @param {{ info?: any, onOpenSettings?: (() => void) | null }} [options]
 */
export function versionDialogHtml({ info = {}, onOpenSettings = null } = {}) {
  const rows = versionDialogRows(info).map((row) => `
          <div class="version-dialog__row">
            <dt class="version-dialog__label">${esc(row.label)}</dt>
            <dd class="version-dialog__value" data-version-field="${esc(row.key)}">${esc(row.value)}</dd>
          </div>`).join('');
  const settings = typeof onOpenSettings === 'function'
    ? `
          <button type="button" class="btn btn--secondary" data-action="open-settings">${esc(t('nav.versionOpenSettings'))}</button>`
    : '';
  return `
        <dl class="version-dialog">
          ${rows}
        </dl>
        <div class="modal-panel__footer modal-panel__footer--plain">
          ${settings}
          <button type="button" class="btn btn--primary" data-action="close-version">${esc(t('common.close'))}</button>
        </div>`;
}

/**
 * Oeffnet den Dialog. Die Daten kommen aus dem Gedaechtnis der Seite; der
 * Aufrufer entscheidet mit `onOpenSettings`, ob es den Weg ins Systemblatt
 * gibt (das ist eine RECHTE-Frage, nicht eine Frage des Dialogs).
 * @param {{ info?: any, onOpenSettings?: (() => void) | null, title?: string }} [options]
 */
export function openVersionDialog({
  info = knownVersionInfo(),
  onOpenSettings = null,
  title = t('nav.version'),
} = {}) {
  // Der Typ von `openModal` ist am Aufruf nicht vollstaendig (die JSDoc dort
  // nennt `title`/`content`, die Signatur leitet aber anders ab): der Aufruf
  // ist derselbe wie in den Modulen, nur ohne Typstreit.
  openModal(/** @type {any} */ ({
    title,
    size: 'sm',
    content: `<div class="version-dialog__body">${versionDialogHtml({ info, onOpenSettings })}</div>`,
    /** @param {any} panel */
    onSave(panel) {
      const close = () => closeModal({ force: true });
      panel.querySelector('[data-action="close-version"]')?.addEventListener('click', close);
      const settings = /** @type {any} */ (panel.querySelector('[data-action="open-settings"]'));
      if (settings) {
        settings.addEventListener('click', () => {
          // ERST SCHLIESSEN, DANN GEHEN: der Dialog haelt den Fokus, und ein
          // Seitenwechsel unter einem offenen Dialog liesse ihn stehen.
          close();
          onOpenSettings?.();
        });
      }
      // Der Einstiegsfokus liegt auf "Schliessen": der Dialog hat genau diese
      // eine Handlung, und wer ihn mit der Tastatur oeffnet, soll nicht suchen.
      /** @type {any} */ (panel.querySelector('[data-action="close-version"]'))?.focus?.();
    },
  }));
}
