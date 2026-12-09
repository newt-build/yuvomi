/**
 * Modul: Was ein Kiosk von Logopedia sehen darf (AG-52, item 42)
 * Zweck: Der eine Riegel, der aus der Logopedia-API fuer ein gekoppeltes
 *        Wandtablett nur den HEUTIGEN Tag laesst.
 *
 * ── WARUM DIESER RIEGEL HIER STEHT UND NICHT IN DER UI ───────────────────
 *
 * Die Logopedia-Oberflaeche ist ein vorgebautes Bundle aus einem anderen
 * Projekt (`public/apps/logopedia/`). Sein Quelltext liegt nicht in diesem
 * Repository; ein Eingriff in die minifizierten Bytes waere weder pruefbar noch
 * reproduzierbar. Die Grenze muss deshalb dort liegen, wo die Daten den Server
 * verlassen: am Proxy. Ein Kiosk, der eine History-Seite aufruft, bekommt sie
 * dann nicht geliefert, auch wenn das Bundle sie noch so gern zeichnen wuerde.
 *
 * ── DIE REGEL, und warum sie so eng ist ──────────────────────────────────
 *
 * Erlaubt ist der Verbrauch von HEUTE: die heutige Sitzung, ihre Aktivitaet,
 * ihre Fortschritte und ihr Abschluss. Verboten ist alles, was einen anderen
 * Tag benennen kann:
 *
 *   - `GET /sessions?from=...&to=...` ist die History-Liste. Sie ist fuer ein
 *     Kiosk ganz gesperrt, nicht auf `from=to=heute` verengt: die Liste ist
 *     eine zweite Form des Zugriffs auf denselben Datensatz, und eine
 *     Bereichspruefung waere eine zweite Rechnung, die beim naechsten Parser
 *     danebenliegt.
 *   - `GET /sessions/:id` und die beiden Schreibpfade derselben Sitzung
 *     (`/progress`, `/complete`) sind nur erlaubt, wenn die ID die der
 *     HEUTIGEN Sitzung ist. Die ID allein sagt nichts ueber den Tag; sie wird
 *     deshalb gegen die autoritativ gelesene heutige Sitzung geprueft.
 *   - `GET /session/today?date=...` ist nur mit GENAU diesem Query erlaubt, und
 *     der Wert muss der heutige Tag in der Haushaltszone sein. Die rohe
 *     Query-Zeichenkette wird geprueft, nicht `req.query`: `date=heute&date=…`,
 *     `date[]=…`, `%64ate=…` und jeder andere Parser-Trick faellt damit durch,
 *     bevor irgendein Parser ihn interpretiert.
 *
 * ── WAS HIER BEWUSST NICHT PASSIERT ──────────────────────────────────────
 *
 * Kein Datum wird aus dem Pfad oder aus einem zweiten Feld abgeleitet, und die
 * Antwort der heutigen Sitzung wird nicht umgeschrieben. Der Proxy liefert
 * weiterhin die Bytes der AgentOS-API; er entscheidet nur, WELCHE Anfrage
 * hinausgeht. Das haelt die Quelle der Wahrheit dort, wo sie hingehoert.
 *
 * Abhaengigkeiten: KEINE Datenbank. Die Datei ist eine reine Entscheidung ueber
 * Methode, Pfad und Query; der Proxy holt die heutige Sitzung und ruft sie auf.
 */

import { utcDateKey } from '../utils/timezone.js';

/** Die ID-Form, die das offizielle Sitzungsschema von Logopedia verlangt. */
export const LOGOPEDIA_SESSION_ID = /^[a-z0-9][a-z0-9._:-]{1,96}$/;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Der Grund, den der Proxy fuer die gesperrte History an eine 403 haengt. */
const HISTORY = 'history';

/**
 * @typedef {{allowed: true, kind: 'today', date: string}
 *   | {allowed: true, kind: 'session', sessionId: string, action: 'read'|'progress'|'complete'}
 *   | {allowed: false, status: number, reason: string}} LogopediaKioskDecision
 */

/**
 * Ein Datum, das es im Kalender wirklich gibt (kein 31. Februar, kein Monat 13).
 * @param {unknown} value
 * @returns {boolean}
 */
function realDate(value) {
  if (!DATE.test(String(value || ''))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && utcDateKey(date) === value;
}

/**
 * @param {number} status
 * @param {string} reason
 * @returns {{allowed: false, status: number, reason: string}}
 */
function refuse(status, reason) {
  return { allowed: false, status, reason };
}

/**
 * Die rohe Query-Zeichenkette einer Anfrage - ohne das `?`.
 *
 * `req.originalUrl` ist der einzige Ort, an dem die Bytes noch so stehen, wie
 * der Client sie geschickt hat. Express' `req.query` ist bereits interpretiert:
 * aus `date=heute&date=morgen` wird ein Array, aus `date[]=…` ein Objekt. Wer
 * dagegen prueft, prueft eine andere Frage als die, die der Client gestellt hat.
 *
 * @param {string} originalUrl
 * @returns {string}
 */
export function rawQueryOf(originalUrl) {
  const url = String(originalUrl || '');
  const at = url.indexOf('?');
  return at < 0 ? '' : url.slice(at + 1);
}

/**
 * Darf dieses Kiosk-Request an die Logopedia-API?
 *
 * Der Aufrufer uebergibt den Pfad RELATIV zum Mount (`/api/logopedia`), wie
 * Express ihn in `req.path` liefert, und den heutigen Tag in der Haushaltszone.
 * Ein anderer Anker waere derselbe Fehler wie in `display-scopes.js`: der
 * Vergleich traefe nie, und die Antwort waere die geschlossene - richtig, aber
 * aus dem falschen Grund.
 *
 * @param {object} input
 * @param {string} input.method     HTTP-Methode
 * @param {string} input.path       Pfad relativ zum Mount
 * @param {string} input.originalUrl die vollstaendige URL (fuer die rohe Query)
 * @param {string} input.today      YYYY-MM-DD in der Haushaltszone
 * @returns {LogopediaKioskDecision}
 */
export function classifyLogopediaKioskRequest({ method, path, originalUrl, today }) {
  const verb = String(method || '').toUpperCase();
  const p = String(path || '');

  if (p === '/session/today') {
    if (verb !== 'GET') return refuse(405, 'method');
    const query = rawQueryOf(originalUrl);
    const match = /^date=(\d{4}-\d{2}-\d{2})$/.exec(query);
    if (!match || !realDate(match[1])) return refuse(400, 'invalid_query');
    if (match[1] !== today || !realDate(today)) return refuse(404, 'not_today');
    return { allowed: true, kind: 'today', date: match[1] };
  }

  // Pfad-Tricks (`.`/`..`, auch prozentkodiert) sind keine Sitzungs-ID und
  // keine History-Seite: sie bekommen dieselbe geschlossene Antwort.
  if (/(^|\/)\.\.?(\/|$)|%2e/i.test(p)) return refuse(404, 'unknown_path');

  const session = /^\/sessions\/([^/]+)(\/progress|\/complete)?$/.exec(p);
  if (session) {
    const [, id, suffix] = session;
    if (!LOGOPEDIA_SESSION_ID.test(id)) return refuse(404, 'unknown_session');
    if (suffix === '/complete') {
      if (verb !== 'POST') return refuse(405, 'method');
      return { allowed: true, kind: 'session', sessionId: id, action: 'complete' };
    }
    if (suffix === '/progress') {
      if (verb !== 'GET' && verb !== 'POST') return refuse(405, 'method');
      return { allowed: true, kind: 'session', sessionId: id, action: 'progress' };
    }
    if (verb !== 'GET') return refuse(405, 'method');
    return { allowed: true, kind: 'session', sessionId: id, action: 'read' };
  }

  // Die History-Liste und alles, was wie eine Sitzungssammlung aussieht, ist
  // fuer ein Kiosk kein „nicht gefunden", sondern ausdruecklich gesperrt.
  if (p === '/sessions' || p.startsWith('/sessions/')) return refuse(403, HISTORY);
  return refuse(404, 'unknown_path');
}

/**
 * Der Kurzzeitspeicher fuer die ID der heutigen Sitzung.
 *
 * WARUM ES IHN GIBT: `/sessions/:id/progress` nennt nur eine ID. Ob sie zu
 * heute gehoert, steht nirgends in der Anfrage - die Antwort kommt aus der
 * heutigen Sitzung selbst. Der Proxy merkt sie sich, sobald `/session/today`
 * erfolgreich geantwortet hat; fehlt sie (Neustart, erster Aufruf ist bereits
 * ein Fortschritt), holt der Proxy sie einmal autoritativ nach.
 *
 * Er ist absichtlich pro Datum geschluesselt: um Mitternacht ist die
 * gestrige ID keine Erlaubnis fuer heute mehr, auch wenn sie noch im Speicher
 * steht.
 */
export function createTodaySessionCache() {
  /** @type {string|null} */
  let date = null;
  /** @type {string|null} */
  let sessionId = null;
  return {
    /** @param {string} day @param {string} id */
    remember(day, id) {
      if (!DATE.test(String(day || '')) || !LOGOPEDIA_SESSION_ID.test(String(id || ''))) return;
      date = day;
      sessionId = id;
    },
    /** @param {string} day @returns {string|null} */
    get(day) {
      return date === day ? sessionId : null;
    },
    /** @param {string} day @param {string} id @returns {boolean} */
    matches(day, id) {
      return date === day && sessionId === id;
    },
  };
}
