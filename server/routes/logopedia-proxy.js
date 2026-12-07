/**
 * Logopedia consumption proxy.
 *
 * The standalone Logopedia UI is served by the fork, but its data stays in the
 * AgentOS backend: no second database, no duplicate writer. This route forwards
 * only /api/logopedia to that API with a dedicated, restricted token kept on the
 * server; the browser never sees it. Callers must be a paired display or a
 * signed-in household member of this fork.
 *
 * ── THE KIOSK IS TODAY-ONLY (AG-52, item 42) ───────────────────────────────
 *
 * A paired wall display consumes the session of the current day, its activity,
 * progress and completion - never the history. The rule is enforced HERE, on
 * the server, because the Logopedia UI ships as a prebuilt bundle whose source
 * is not in this repository: patching minified bytes would be neither reviewable
 * nor reproducible. `logopedia-kiosk-scope.js` carries the pure decision; this
 * router obtains the authoritative session ID of today from the backend and
 * only lets `/sessions/:id` through when that ID is today's.
 *
 * A signed-in HUMAN keeps the full view. Gabry's Control Center is private and
 * online, and this proxy is not the place to hide the history from it.
 */
import express from 'express';
import { authenticateDisplayDevice, displayTokenFromRequest } from '../services/display-accounts.js';
import {
  classifyLogopediaKioskRequest, createTodaySessionCache, LOGOPEDIA_SESSION_ID,
} from '../services/logopedia-kiosk-scope.js';
import { todayKey } from '../utils/timezone.js';
import { isHouseholdMember } from '../services/household-members.js';

const ALLOWED = new Set(['GET', 'POST']);

/**
 * @param {{database: any, upstream?: string, token?: string, now?: () => Date}} options
 * @returns {any}
 */
export function createLogopediaProxyRouter({
  database,
  upstream = process.env.FAMILY_LOGOPEDIA_API || 'https://api.gabry.online',
  token = process.env.FAMILY_LOGOPEDIA_TOKEN || '',
  now = () => new Date(),
}) {
  const router = express.Router();
  const todaySessions = createTodaySessionCache();
  const today = () => todayKey(database, now());

  /** Eine Anfrage an die AgentOS-API mit dem Dienst-Token - nie aus dem Browser. */
  /**
   * @param {string} pathAndQuery
   * @param {string} [method]
   * @param {any} [body]
   * @returns {Promise<any>}
   */
  async function upstreamRequest(pathAndQuery, method = 'GET', body = null) {
    const target = new URL(`/logopedia${pathAndQuery}`, upstream);
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${token}`,
      Origin: 'https://family.gabry.online',
      Accept: 'application/json',
    };
    /** @type {{method: string, headers: Record<string, string>, signal: AbortSignal, redirect: string, body?: string}} */
    const init = { method, headers, signal: AbortSignal.timeout(15000), redirect: 'error' };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    return fetch(target, init);
  }

  /** Die heutige Sitzung autoritativ lesen; `null`, wenn es keine gibt. */
  /** @param {string} day @returns {Promise<string|null>} */
  async function fetchTodaySession(day) {
    const response = await upstreamRequest(`/session/today?date=${encodeURIComponent(day)}`);
    if (response.status === 404 || response.status === 204) return null;
    if (!response.ok) throw new Error(`logopedia ${response.status}`);
    /** @type {any} */
    const payload = await response.json().catch(() => null);
    if (!payload || typeof payload !== 'object') return null;
    const id = payload.sessionId;
    const plannedDate = payload.plannedDate ?? payload.date ?? null;
    if (!LOGOPEDIA_SESSION_ID.test(String(id || ''))) return null;
    // Die API darf keine Sitzung eines anderen Tages als "heute" ausgeben. Wenn
    // sie es doch tut, wird sie nicht zur Erlaubnis fuer deren ID.
    if (plannedDate !== day) return null;
    return id;
  }

  router.use((/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) => {
    const credential = displayTokenFromRequest(req);
    const device = credential ? authenticateDisplayDevice(credential, { db: database }) : null;
    const humanId = Number(req.session?.userId);
    // EIN HAUSHALTSMITGLIED, NICHT JEDER ANGEMELDETE KONTO-HABER. Der alte
    // Riegel fragte nur `session.userId > 0`; damit kam auch ein geteilter
    // Ausgaben-Gast oder ein Hauspersonal-Konto an die Familien-History. Die
    // Grenze ist dieselbe wie im Proxy-Kopf und im Rest des Haushalts (#1207).
    const human = Number.isSafeInteger(humanId) && humanId > 0
      && isHouseholdMember(humanId, { db: database });
    if (!device && !human) {
      if (Number(req.session?.userId) > 0) return res.status(403).json({ error: 'Not authorized.', code: 403 });
      return res.status(401).json({ error: 'Accesso non autorizzato.', code: 401 });
    }
    if (!ALLOWED.has(req.method)) return res.status(405).json({ error: 'Metodo non consentito.', code: 405 });
    if (!token) return res.status(503).json({ error: 'Logopedia non configurata su questo server.', code: 503 });
    req.logopediaKiosk = Boolean(device);
    next();
  });

  router.use(async (/** @type {any} */ req, /** @type {any} */ res) => {
    const day = today();
    let kind = null;

    if (req.logopediaKiosk) {
      const decision = classifyLogopediaKioskRequest({
        method: req.method,
        path: req.path,
        originalUrl: req.originalUrl,
        today: day,
      });
      if (!decision.allowed) {
        return res.status(decision.status).json({ error: 'Solo la sessione di oggi.', code: decision.status, reason: decision.reason });
      }
      kind = decision;

      if (decision.kind === 'session') {
        let todayId = todaySessions.get(day);
        if (!todayId) {
          try {
            todayId = await fetchTodaySession(day);
          } catch {
            return res.status(503).json({ error: 'Logopedia non raggiungibile.', code: 503 });
          }
          if (todayId) todaySessions.remember(day, todayId);
        }
        if (!todayId || decision.sessionId !== todayId) {
          return res.status(404).json({ error: 'Sessione non disponibile per questo giorno.', code: 404, reason: 'not_today' });
        }
      }
    }

    const search = req.originalUrl.includes('?') ? `?${req.originalUrl.split('?').slice(1).join('?')}` : '';
    try {
      const body = req.method === 'POST' ? (req.body ?? {}) : null;
      const response = await upstreamRequest(`${req.path}${search}`, req.method, body);
      const text = await response.text();

      // Eine "heutige" Sitzung, die die API mit einem anderen Datum liefert,
      // wird nicht weitergereicht: sonst waere der Riegel nur eine Behauptung.
      // Erst nach dieser Pruefung wird ihre ID zur Erlaubnis fuer heute.
      if (kind?.kind === 'today' && response.ok) {
        /** @type {any} */
        let payload = null;
        try { payload = JSON.parse(text); } catch { /* unten behandelt */ }
        if (payload && typeof payload === 'object') {
          const plannedDate = payload.plannedDate ?? payload.date ?? null;
          if (plannedDate !== day) {
            return res.status(502).json({ error: 'Logopedia ha risposto con una sessione di un altro giorno.', code: 502 });
          }
          if (LOGOPEDIA_SESSION_ID.test(String(payload.sessionId || ''))) {
            todaySessions.remember(day, payload.sessionId);
          }
        }
      }

      res.status(response.status).set('Content-Type', response.headers.get('content-type') || 'application/json').send(text);
    } catch {
      res.status(502).json({ error: 'Logopedia non raggiungibile.', code: 502 });
    }
  });
  return router;
}
