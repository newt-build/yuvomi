/**
 * Logopedia consumption proxy.
 *
 * The standalone Logopedia UI is served by the fork, but its data stays in the
 * AgentOS backend: no second database, no duplicate writer. This route forwards
 * only /api/logopedia to that API with a dedicated, restricted token kept on the
 * server; the browser never sees it. Callers must be a paired display or a
 * signed-in household member of this fork.
 */
import express from 'express';
import { authenticateDisplayDevice, displayTokenFromRequest } from '../services/display-accounts.js';

const ALLOWED = new Set(['GET', 'POST']);

export function createLogopediaProxyRouter({ database, upstream = process.env.FAMILY_LOGOPEDIA_API || 'https://api.gabry.online', token = process.env.FAMILY_LOGOPEDIA_TOKEN || '' }) {
  const router = express.Router();
  router.use((req, res, next) => {
    const credential = displayTokenFromRequest(req);
    const device = credential ? authenticateDisplayDevice(credential, { db: database }) : null;
    const human = Number(req.session?.userId) > 0;
    if (!device && !human) return res.status(401).json({ error: 'Accesso non autorizzato.', code: 401 });
    if (!ALLOWED.has(req.method)) return res.status(405).json({ error: 'Metodo non consentito.', code: 405 });
    if (!token) return res.status(503).json({ error: 'Logopedia non configurata su questo server.', code: 503 });
    next();
  });
  router.use(async (req, res) => {
    const search = req.originalUrl.includes('?') ? `?${req.originalUrl.split('?').slice(1).join('?')}` : '';
    const target = new URL(`/logopedia${req.path}${search}`, upstream);
    try {
      const headers = { Authorization: `Bearer ${token}`, Origin: 'https://family.gabry.online', Accept: 'application/json' };
      const init = { method: req.method, headers, signal: AbortSignal.timeout(15000), redirect: 'error' };
      if (req.method === 'POST') { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(req.body ?? {}); }
      const response = await fetch(target, init);
      const text = await response.text();
      res.status(response.status).set('Content-Type', response.headers.get('content-type') || 'application/json').send(text);
    } catch {
      res.status(502).json({ error: 'Logopedia non raggiungibile.', code: 502 });
    }
  });
  return router;
}
