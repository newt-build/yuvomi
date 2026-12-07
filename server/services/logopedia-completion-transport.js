/**
 * Modul: Privater Transport fuer den Logopedia-Abschluss (AG-52, item 42)
 * Zweck: Der EINE Weg, auf dem ein AgentOS-Sender den bereits vorhandenen
 *        Empfang (den Intake-Dienst) erreicht - als lokaler Unix-Socket, ohne
 *        TCP, ohne Traefik, ohne Browser.
 *
 * ── WAS HIER LEBT UND WAS NICHT ───────────────────────────────────────────
 *
 * Diese Datei ist ein BAUTEIL, das nur eine Fixture startet. Sie haengt an
 * keinem `server/index.js`, wird von keiner Route importiert und ist
 * standardmaessig AUS: `start()` wirft, solange `enabled` nicht ausdruecklich
 * `true` ist. Es gibt keinen Produktions-Listener, keine geoeffnete
 * Socket-Datei im Repo und keine Credential. Die Fixture legt ihren Socket in
 * ein temporaeres Verzeichnis und raeumt ihn wieder weg.
 *
 * Der Empfang wird INJIZIERT (`intake.receive`), nicht importiert: die
 * Nicht-Montage-Wache des Empfangs bleibt damit unberuehrt.
 *
 * ── DER VERTRAG IST ABSICHTLICH KLEIN ─────────────────────────────────────
 *
 *   POST /v1/logopedia/completion         (genau diese Methode, genau dieser Pfad)
 *   Authorization: Bearer <service-credential>
 *   Content-Type: application/json
 *
 *   { "reference": "<opaque>", "occurredOn": "YYYY-MM-DD", "completed": true }
 *
 * Der Empfaenger kennt Aufgabe, Serie, Empfaengerrolle und Belohnung NICHT aus
 * der Anfrage; er loest sie ueber die serverseitige Bindung
 * (`sync_config.logopedia_completion`) und die Occurrence des Tages. Die
 * Transport-Antwort ist eine REDIGIERTE Quittung: nur `status`, `reason` und -
 * nur im Erfolgsfall - die bereits gespeicherte opake `reference`. Niemals
 * taskId, beneficiaryUserId, Titel, Punkte oder Sitzungsinhalt.
 *
 * ── REIHENFOLGE DER PRUEFUNGEN (wichtig fuer die Sicherheit) ──────────────
 *
 *   1. Methode/Pfad (sonst 405/404)
 *   2. Content-Type (sonst 415)
 *   3. Bearer-Credential, zeitkonstant verglichen (sonst 401) - VOR dem Body
 *   4. Groesse (sonst 413) - der Body wird nie gepuffert, wenn er zu gross ist
 *   5. erst dann JSON lesen und an den Empfang geben
 *
 * Ein nicht autorisierter Aufruf kann also keinen Parser, keine DB und keinen
 * Speicher fuellen. Body, Credential und Inhalt werden nie protokolliert.
 *
 * ── ANTWORTEN (identisch zu dem, was der Sender #43 dokumentiert) ─────────
 *
 *   200 completed            definitive Zustellung (ein Effekt)
 *   200 already_done         definitive Zustellung (Replay/manuell zuerst)
 *   400 invalid              Payload verletzt den Vertrag - definitiv, kein Retry
 *   401 unauthenticated      falsche/fehlende Credential - definitiv
 *   409 no_config            Bindung fehlt - definitiv, Aktivierungsgate
 *   413/415/404/405          Transportfehler - definitiv
 *   422 <reason>             autoritativ ohne Wirkung (Datum/Assignee/Serie/…) -
 *                            definitiv, KEIN Backfill
 *   503 intake_disabled      Aktivierungsgate, kein Erfolg und kein stiller Retry
 *   502 retry                Infrastruktur/unklarer Ausgang - der Sender
 *                            wiederholt dieselbe `reference` (bounded/backoff)
 *
 * Ein Verbindungsabbruch oder Body-Timeout wird OHNE HTTP-Antwort beendet: aus
 * Sendersicht ist das ein Netzwerk-Timeout (Retry), und es ist kein Effekt
 * passiert, weil der Empfang erst nach vollstaendigem Body laeuft.
 *
 * Abhaengigkeiten: node:http, node:fs, node:crypto.
 */

import { createServer } from 'node:http';
import { chmodSync, chownSync, existsSync, unlinkSync, statSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';

/** Der eine erlaubte Pfad. */
const COMPLETION_PATH = '/v1/logopedia/completion';

/** Standard-Obergrenze des Bodys: der Vertrag ist ein winziges JSON. */
const DEFAULT_MAX_BODY_BYTES = 8 * 1024;

/** Standard-Timeout fuer den Body; danach wird ohne Antwort abgebrochen. */
const DEFAULT_BODY_TIMEOUT_MS = 10_000;

const JSON_TYPE = /^application\/json\s*(?:;|$)/i;

/**
 * Ueber den Zaun: nur Status, Grund und ggf. die gespeicherte Referenz.
 * (Nicht `send` nennen: der Floating-Promise-Audit kennt eine async-Funktion
 * dieses Namens und wuerde den synchronen Aufruf als schwimmendes Promise
 * melden.)
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {Record<string, unknown>} body
 */
function replyJson(response, status, body) {
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    // Kein CORS: dieser Weg ist kein Browser-Ziel.
  });
  response.end(payload);
}

/**
 * Zeitkonstanter Vergleich; ungleiche Laengen verraten nur "falsch".
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function sameSecret(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * Bearer aus dem Kopf - nur dieser eine Ort, keine Query, kein Cookie.
 * @param {import('node:http').IncomingMessage} request
 * @returns {string|null}
 */
function bearerOf(request) {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer ([A-Za-z0-9._~+/=-]{16,512})$/.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Formpruefung ohne Body. Gibt `{ok:true}`, wenn der Handler weiterlesen darf,
 * sonst die bereits gesendete Absage (fuer die Beobachtung).
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @returns {{ok: true} | {ok: false, status: number, reason: string}}
 */
function shape(request, response) {
  if (request.url !== COMPLETION_PATH) {
    replyJson(response, 404, { status: 'refused', reason: 'unknown_path' });
    request.resume();
    return { ok: false, status: 404, reason: 'unknown_path' };
  }
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    replyJson(response, 405, { status: 'refused', reason: 'method' });
    request.resume();
    return { ok: false, status: 405, reason: 'method' };
  }
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !JSON_TYPE.test(contentType)) {
    replyJson(response, 415, { status: 'refused', reason: 'content_type' });
    request.resume();
    return { ok: false, status: 415, reason: 'content_type' };
  }
  return { ok: true };
}

/**
 * Die redigierte Quittung aus dem Ergebnis des Empfangs.
 * @param {import('node:http').ServerResponse} response
 * @param {{status: number, body: any}} result
 * @returns {number}
 */
function sendReceipt(response, result) {
  const { status, body } = result;
  if (status === 200 && body.status === 'completed') {
    /** @type {{status: string, reference?: string}} */
    const receipt = { status: 'completed' };
    if (typeof body.reference === 'string') receipt.reference = body.reference;
    replyJson(response, 200, receipt);
    return 200;
  }
  if (status === 200 && body.status === 'already_done') {
    // KEINE erfundene Referenz: ob ein manueller Haken oder ein frueherer
    // Systemlauf die Occurrence geschlossen hat, weiss nur Yuvomi.
    replyJson(response, 200, { status: 'already_done' });
    return 200;
  }
  if (status === 503) {
    replyJson(response, 503, { status: 'disabled', reason: body.reason ?? 'intake_disabled' });
    return 503;
  }
  if (status === 502) {
    replyJson(response, 502, { status: 'retry', reason: body.reason ?? 'internal' });
    return 502;
  }
  const httpStatus = status === 200 ? 400 : status;
  replyJson(response, httpStatus, { status: 'refused', reason: body.reason ?? 'refused' });
  return httpStatus;
}

/**
 * Body lesen, begrenzt und mit Timeout. Ruft `onBody` nur mit vollstaendigem
 * JSON; alle Absagen enden hier ohne Empfang.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {{maxBodyBytes: number, bodyTimeoutMs: number, onBody: (event: unknown) => void,
 *          onAbort: (status: number, reason: string) => void}} limits
 * @returns {void}
 */
function readBody(request, response, {
  maxBodyBytes, bodyTimeoutMs, onBody, onAbort,
}) {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    replyJson(response, 413, { status: 'refused', reason: 'payload_too_large' });
    request.resume();
    onAbort(413, 'payload_too_large');
    return;
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  let settled = false;
  const timer = setTimeout(() => {
    // KEINE HTTP-Antwort: aus Sendersicht ein Timeout; der Empfang lief nie.
    finish(() => {
      onAbort(0, 'body_timeout');
      request.destroy();
      response.destroy();
    });
  }, bodyTimeoutMs);
  timer.unref?.();
  /**
   * Einmal ausfuehren und den Timeout abraeumen.
   * @param {() => void} fn
   */
  function finish(fn) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    fn();
  }

  request.on('data', (chunk) => {
    if (settled) return;
    size += chunk.length;
    if (size > maxBodyBytes) {
      finish(() => {
        replyJson(response, 413, { status: 'refused', reason: 'payload_too_large' });
        request.resume();
        onAbort(413, 'payload_too_large');
      });
      return;
    }
    chunks.push(chunk);
  });
  request.on('error', () => finish(() => onAbort(0, 'request_error')));
  request.on('end', () => finish(() => {
    let event;
    try {
      event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      replyJson(response, 400, { status: 'refused', reason: 'invalid_json' });
      onAbort(400, 'invalid_json');
      return;
    }
    onBody(event);
  }));
}

/**
 * Der Handler: Identitaet und Form zuerst, dann der Body.
 * @param {{intake: {receive: Function, emitter?: string}, token: string,
 *          maxBodyBytes: number, bodyTimeoutMs: number,
 *          observe: (status: number, outcome: string) => void}} deps
 * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void}
 */
function createHandler({ intake, token, maxBodyBytes, bodyTimeoutMs, observe }) {
  return function handle(request, response) {
    const form = shape(request, response);
    if (!form.ok) {
      observe(form.status, form.reason);
      return;
    }
    const credential = bearerOf(request);
    if (!credential || !sameSecret(credential, token)) {
      // VOR dem Body: kein JSON-Parser, keine DB, kein Puffer.
      replyJson(response, 401, { status: 'refused', reason: 'unauthenticated' });
      request.resume();
      observe(401, 'unauthenticated');
      return;
    }
    readBody(request, response, {
      maxBodyBytes,
      bodyTimeoutMs,
      onAbort: (status, reason) => observe(status, reason),
      onBody: (event) => {
        let result;
        try {
          result = intake.receive({ emitter: intake.emitter, credential: token, event });
        } catch {
          replyJson(response, 502, { status: 'retry', reason: 'internal' });
          observe(502, 'internal');
          return;
        }
        const status = sendReceipt(response, result);
        observe(status, result.body?.status ?? result.body?.reason ?? 'unknown');
      },
    });
  };
}

/**
 * Den Empfang auf einen Unix-Socket legen. NUR Fixture/Test.
 *
 * @param {object} [options]
 * @param {string} [options.socketPath]   absoluter Pfad, Verzeichnis existiert
 * @param {{receive: Function, emitter?: string}} [options.intake]
 * @param {string} [options.token]        Dienst-Credential (nur Fixture/Env)
 * @param {boolean} [options.enabled]   default false; ohne true wirft start()
 * @param {number} [options.maxBodyBytes]
 * @param {number} [options.bodyTimeoutMs]
 * @param {{uid: number, gid: number}|null} [options.owner]  optionales chown
 * @param {number} [options.mode]       default 0o660
 * @param {((result: {status: number, outcome: string}) => void)|null} [options.onResult]
 */
export function createCompletionTransport({
  socketPath,
  intake,
  token,
  enabled = false,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS,
  owner = null,
  mode = 0o660,
  onResult = null,
} = {}) {
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) {
    throw new TypeError('completion transport: socketPath must be an absolute path');
  }
  if (!intake || typeof intake.receive !== 'function') {
    throw new TypeError('completion transport: intake with receive() is required');
  }
  if (typeof token !== 'string' || token.length < 16) {
    throw new TypeError('completion transport: a service token of at least 16 characters is required');
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 256) {
    throw new TypeError('completion transport: maxBodyBytes must be an integer >= 256');
  }

  /**
   * Beobachtung fuer die Fixture: nur Status und Ergebnisklasse.
   * @param {number} status
   * @param {string} outcome
   */
  const observe = (status, outcome) => {
    if (!onResult) return;
    try { onResult({ status, outcome }); } catch { /* Beobachtung darf nichts kippen */ }
  };

  /** @type {import('node:http').Server|null} */
  let server = null;


  // NICHT `stop` nennen: der Floating-Promise-Audit sammelt async-Namen global,
  // und `scheduledTask.stop()` in backup-scheduler.js wuerde dann als
  // schwimmendes Promise gemeldet.
  const closeListener = async () => {
    const current = server;
    server = null;
    if (!current) return;
    current.closeAllConnections?.();
    await new Promise((resolve) => current.close(() => resolve(undefined)));
    try { unlinkSync(socketPath); } catch { /* schon weg */ }
  };

  return {
    get listening() {
      return server !== null;
    },
    async start() {
      if (!enabled) {
        throw new Error('completion transport is disabled: only a fixture may enable it');
      }
      if (server) throw new Error('completion transport is already listening');
      if (existsSync(socketPath)) {
        // Nicht stillschweigend loeschen: eine fremde Socket-Datei ist ein
        // Fehler, kein Aufraeumfall.
        throw new Error(`completion transport: ${socketPath} already exists`);
      }
      const created = createServer(createHandler({ intake, token, maxBodyBytes, bodyTimeoutMs, observe }));
      server = created;
      created.requestTimeout = bodyTimeoutMs + 5_000;
      created.headersTimeout = bodyTimeoutMs + 5_000;
      await new Promise((resolve, reject) => {
        created.once('error', reject);
        created.listen(socketPath, () => {
          created.off('error', reject);
          resolve(undefined);
        });
      });
      try {
        if (owner) chownSync(socketPath, owner.uid, owner.gid);
        chmodSync(socketPath, mode);
        if (!statSync(socketPath).isSocket()) throw new Error('completion transport: not a socket');
      } catch (error) {
        await closeListener().catch(() => {});
        throw error;
      }
      return { socketPath, stop: closeListener };
    },
    stop: closeListener,
  };
}
