/**
 * Modul: Eine Handlung, die waehrend ihrer Ausfuehrung nicht zweimal laeuft
 * Zweck: "Ricarica" im Konto-Menue und der Aktualisieren-Knopf des Kiosks tun
 *        dasselbe: sie stossen einen Reload an, der die Seite ohnehin ersetzt.
 *        Zwei Tipps hintereinander sind deshalb kein zweiter Reload, sondern
 *        ein Zeichen, dass der erste noch nicht angekommen ist - der Knopf
 *        bleibt stumm, zeigt `aria-busy` und wird wieder bedienbar, wenn die
 *        Handlung endet ODER die Frist ablaeuft (eine Navigation, die nicht
 *        startet, darf den Knopf nicht fuer immer sperren).
 *
 * WARUM DIE FRIST HIER STEHT UND NICHT NUR IM RELOAD: `reloadToLatest()` hat
 *        eine eigene Frist, aber sie endet mit `location.reload()` - in einem
 *        Test (und in einem Browser, der den Reload verweigert) sieht der Knopf
 *        davon nichts. Die Sperre gehoert dem Knopf, nicht dem Aufruf.
 *
 * Abhaengigkeiten: keine
 */

/** So lange bleibt ein Knopf hoechstens "beschaeftigt", wenn nichts zurueckmeldet. */
const BUSY_TIMEOUT_MS = 15 * 1000;

/**
 * Verdrahtet den Tipp auf einen Knopf, der EINE Handlung ausloest.
 *
 * @param {any} button
 * @param {() => any} action - darf ein Promise liefern; ein Wurf ist kein
 *        zweiter Versuch und keine Fehlermeldung: der Knopf wird nur frei.
 * @param {{ busyClass?: string, busyMs?: number, setTimeout?: any, clearTimeout?: any }} [options]
 * @returns {{ busy: () => boolean, dispose: () => void }}
 */
export function wireBusyAction(button, action, {
  busyClass = 'is-busy',
  busyMs = BUSY_TIMEOUT_MS,
  setTimeout: later = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
} = {}) {
  let busy = false;
  let disposed = false;
  /** @type {any} */
  let watchdog = null;

  const release = () => {
    busy = false;
    if (watchdog !== null) { cancel(watchdog); watchdog = null; }
    if (disposed) return;
    button.classList?.remove(busyClass);
    button.removeAttribute?.('aria-busy');
    if ('disabled' in button) button.disabled = false;
  };

  button.addEventListener('click', () => {
    if (disposed || busy) return;
    busy = true;
    button.classList?.add(busyClass);
    button.setAttribute?.('aria-busy', 'true');
    if ('disabled' in button) button.disabled = true;
    watchdog = later(release, busyMs);
    let result;
    try {
      result = action();
    } catch {
      release();
      return;
    }
    Promise.resolve(result).catch(() => {}).finally(release);
  });

  return {
    busy: () => busy,
    dispose() {
      disposed = true;
      if (watchdog !== null) { cancel(watchdog); watchdog = null; }
    },
  };
}
