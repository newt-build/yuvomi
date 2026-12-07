/**
 * Modul: Aufnahme eines autoritativen Logopedia-Abschlusses (AG-52, item 42)
 * Zweck: Die eine Stelle, die einen Abschluss eines MASCHINELLEN Emitters
 *        entgegennimmt und an die Transitionsfunktion reicht - ohne Route, ohne
 *        Scheduler, ohne Browser-Trigger und standardmaessig AUS.
 *
 * ── WAS HIER NICHT PASSIERT, UND WARUM ES WICHTIG IST ──────────────────────
 *
 * Diese Datei ist KEIN HTTP-Endpunkt. Sie wird nirgends gemountet; solange
 * niemand sie mit `enabled: true` und einer echten Credential-Pruefung
 * instanziiert, ist sie ein Objekt, das jede Anfrage mit 503 abweist. Der
 * einzige Aufrufer heute ist die Testsuite, die einen Emitter-Stub darstellt.
 *
 * Der FAKT, den sie verarbeitet, ist der bereits persistierte Abschluss im
 * AgentOS-Domoin - nicht eine Behauptung des Kiosk-Browsers. Der Browser kann
 * diese Funktion nicht erreichen: es gibt keinen Pfad von einer Route hierher.
 * Die Glaubwuerdigkeit haengt an einer DINSTLICHEN Identitaet (Emitter +
 * Credential), die der Betreiber bei der Aktivierung setzt; die Fixture setzt
 * einen erklaerten Stub.
 *
 * ── DER VERTRAG NACH OBEN (minimal) ───────────────────────────────────────
 *
 * Ein Ereignis traegt NUR:
 *   - `reference`  opake Sitzungsreferenz (Form wie die Logopedia-Session-ID);
 *   - `occurredOn` kanonischer Kalendertag Europe/Rome (YYYY-MM-DD);
 *   - `completed`  der Fakt `true`.
 *
 * Verboten (und mit 400 abgewiesen, nicht still ignoriert): `assigneeUserId`,
 * `seriesTaskId`, `taskId`, `title`, `points`, `progress`, klinische Felder -
 * der Aufrufer waehlt weder Aufgabe noch Empfaenger noch Inhalt.
 *
 * ── ANTWORTEN ─────────────────────────────────────────────────────────────
 *
 *   200 completed     - die Occurrence wurde geschlossen (oder war es schon)
 *   200 already_done  - Replay/zweite Zustellung: kein zweiter Effekt
 *   400 invalid       - Nutzlast verletzt den Vertrag (kein Effekt)
 *   401 unauthenticated - falscher Emitter/keine gueltige Credential
 *   409 no_config     - keine geschuetzte Bindung konfiguriert (kein Effekt)
 *   422 <reason>      - autoritativ, aber ohne Wirkung: Datum anders,
 *                       Assignee anders, Serie unbekannt, mehrdeutig,
 *                       nicht abgeschlossen. KEIN Nachtrag, kein Backfill:
 *                       der Emitter muss den Grund in seinem eigenen Lauf
 *                       melden (Retry-Ledger/Alert), Yuvomi schreibt nichts.
 *   502 internal      - Infrastrukturfehler; der Aufrufer darf wiederholen.
 *
 * Abhaengigkeiten: logopedia-system-completion.js (die Transition),
 *   task-completions/rewards/recurrence ueber sie.
 */

import { applyLogopediaSystemCompletion, readLogopediaCompletionConfig } from './logopedia-system-completion.js';
import { utcDateKey } from '../utils/timezone.js';

/** Format der opaken Referenz - dieselbe Form wie die Logopedia-Session-ID. */
const REFERENCE = /^[a-z0-9][a-z0-9._:-]{1,96}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Ein Tag, den es im Kalender gibt (kein 30. Februar, kein Monat 13).
 * @param {unknown} value
 * @returns {boolean}
 */
function realDay(value) {
  if (!DAY.test(String(value || ''))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && utcDateKey(date) === value;
}

/** Die Felder, die ein Ereignis tragen DARF. Alles andere ist ein Fehler. */
const EVENT_FIELDS = new Set(['schemaVersion', 'reference', 'occurredOn', 'completed']);
/** Felder, die ein Aufrufer typischerweise faelschlich mitschickt. */
const FORBIDDEN_FIELDS = [
  'sessionId', 'assigneeUserId', 'seriesTaskId', 'taskId', 'title', 'points',
  'progress', 'parent', 'focus', 'story', 'words', 'stages', 'userId', 'actor',
  'beneficiaryUserId', 'reward', 'clinical',
];

/**
 * @param {number} status
 * @param {string} reason
 * @returns {{status: number, body: {status: string, reason: string}}}
 */
function refuse(status, reason) {
  return { status, body: { status: 'refused', reason } };
}

/**
 * Prueft die Nutzlast, ohne sie zu interpretieren.
 * @param {unknown} raw
 * @returns {{ok: true, event: {reference: string, occurredOn: string, completed: true}}
 *          |{ok: false, status: number, reason: string}}
 */
export function validateCompletionEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, reason: 'invalid_event' };
  }
  const body = /** @type {Record<string, unknown>} */ (raw);
  const keys = Object.keys(body);
  if (keys.some((key) => FORBIDDEN_FIELDS.includes(key))) {
    return { ok: false, status: 400, reason: 'forbidden_field' };
  }
  if (keys.some((key) => !EVENT_FIELDS.has(key))) {
    return { ok: false, status: 400, reason: 'unknown_field' };
  }
  if (body.schemaVersion !== undefined && body.schemaVersion !== 'logopedia.completion.v1') {
    return { ok: false, status: 400, reason: 'invalid_event' };
  }
  if (typeof body.reference !== 'string' || !REFERENCE.test(body.reference)) {
    return { ok: false, status: 400, reason: 'invalid_reference' };
  }
  if (typeof body.occurredOn !== 'string' || !realDay(body.occurredOn)) {
    return { ok: false, status: 400, reason: 'invalid_day' };
  }
  if (body.completed !== true) {
    // Ein "nicht abgeschlossen" ist kein Ereignis: es darf nie eine Wirkung
    // ausloesen, auch nicht indirekt ueber einen spaeteren Replay.
    return { ok: false, status: 422, reason: 'not_completed' };
  }
  return { ok: true, event: { reference: body.reference, occurredOn: body.occurredOn, completed: true } };
}

/**
 * Die Aufnahme. Standardmaessig AUS, ohne Emitter und ohne Credential-Pruefung.
 *
 * @param {object} options
 * @param {object} options.database        better-sqlite3-Verbindung
 * @param {boolean} [options.enabled]      default false - ohne true passiert NICHTS
 * @param {string} [options.emitter]       erwartete Emitter-Identitaet, z. B. 'agentos.logopedia'
 * @param {(credential: unknown) => boolean} [options.verifyCredential]
 *        die dienstliche Pruefung; default: alles falsch. Die Fixture setzt einen
 *        erklaerten Stub, der Produktionspfad hat keine.
 * @param {() => Date} [options.now]       ersetzbar fuer Tests
 */
/**
 * @param {object} [options]
 * @param {any} [options.database]
 * @param {boolean} [options.enabled]
 * @param {string|null} [options.emitter]
 * @param {(credential: unknown) => boolean} [options.verifyCredential]
 * @param {() => Date} [options.now]
 */
export function createLogopediaCompletionIntake({
  database = null,
  enabled = false,
  emitter = null,
  verifyCredential = () => false,
  now = () => new Date(),
} = {}) {
  /**
   * Ein Ereignis annehmen. Kein HTTP, kein Seiteneffekt ausser der Transition.
   *
   * @param {object} request
   * @param {string} request.emitter     wer ruft (muss der konfigurierte Emitter sein)
   * @param {unknown} request.credential dienstliche Credential
   * @param {unknown} request.event      die Nutzlast
   */
  /**
   * @param {{emitter?: string, credential?: unknown, event?: unknown}} [request]
   * @returns {{status: number, body: any}}
   */
  function receive({ emitter: caller, credential, event: raw } = {}) {
    if (!enabled) return refuse(503, 'intake_disabled');
    if (!emitter || caller !== emitter) return refuse(401, 'unauthenticated');
    let credentialOk = false;
    try { credentialOk = verifyCredential(credential) === true; } catch { credentialOk = false; }
    if (!credentialOk) return refuse(401, 'unauthenticated');

    const validated = validateCompletionEvent(raw);
    if (!validated.ok) return refuse(validated.status, validated.reason);

    const config = readLogopediaCompletionConfig(database);
    if (!config) return refuse(409, 'no_config');

    let outcome;
    try {
      outcome = applyLogopediaSystemCompletion({
        database,
        config,
        event: {
          sessionId: validated.event.reference,
          occurredOn: validated.event.occurredOn,
          completed: true,
        },
        now: now(),
      });
    } catch {
      // Infrastruktur: der Aufrufer darf wiederholen. Kein Halbzustand, weil
      // die Transition in EINER Transaktion arbeitet.
      return { status: 502, body: { status: 'retry', reason: 'internal' } };
    }

    if (outcome.ok) {
      return {
        status: 200,
        body: {
          status: 'completed',
          reference: outcome.reference,
          taskId: outcome.taskId,
          beneficiaryUserId: outcome.beneficiaryUserId,
        },
      };
    }
    if (outcome.reason === 'already_done') {
      return { status: 200, body: { status: 'already_done' } };
    }
    // Alles andere ist autoritativ, aber ohne Wirkung. Kein Backfill: der
    // Grund geht zurueck, damit der Emitter ihn in seinem Lauf melden kann.
    if (outcome.reason === 'no_config' || outcome.reason === 'foreign_series') {
      return refuse(409, outcome.reason);
    }
    return refuse(422, outcome.reason);
  }

  return { enabled, emitter, receive };
}
