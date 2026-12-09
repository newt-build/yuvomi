/**
 * Modul: Fuer wen ein Wandtablett handelt (#1209)
 * Zweck: Die eine Pruefung, die beide Display-Handlungen teilen - abhaken und
 *        eine Einloesung beantragen -, bevor sie in die jeweilige Route laufen.
 * Abhaengigkeiten: household-members (das Mitglieder-Praedikat aus #1207),
 *        permissions (die Modulrechte der GEWAEHLTEN Person).
 *
 * WARUM DIESE DATEI NEBEN display-scopes.js UND display-accounts.js STEHT.
 * `display-scopes.js` sagt, welche Pfade ein Display erreicht - eine Tatsache
 * ueber das Produkt, ohne eine einzige Abfrage. `display-accounts.js` haelt die
 * Kopplung: Codes, Credentials, Widerruf. Hier steht die dritte Frage, und sie
 * ist keine von beiden: FUER WEN handelt dieses Geraet gerade, und darf diese
 * Person das ueberhaupt.
 *
 * DIE ANTWORT HAENGT NICHT AM GERAET, SONDERN AM REQUEST. Ein Display hat keine
 * Sitzung je Person und soll keine bekommen: an der Kuechenwand tippt mal die
 * eine, mal der andere, und ein gespeicherter „aktueller Nutzer" waere genau
 * die Zeile, die nach dem Abendessen noch die falsche Person zeigt. Die Wahl
 * geht deshalb in jedem Aufruf mit und gilt nur fuer ihn.
 */

import { isHouseholdMember, nonMemberMessage } from './household-members.js';
import { resolvePermissions } from '../permissions.js';
import * as dbModule from '../db.js';

/**
 * Handelt dieser Request als gekoppeltes Display?
 *
 * EINE FRAGE AN `req`, KEINE AN DIE DATENBANK. `requireAuth()` hat die Antwort
 * beim Anmelden schon gehabt und in `req.authMethod` hinterlegt; sie hier
 * nachzuschlagen hiesse, jede Route an die `display_accounts`-Tabelle zu
 * binden - genau der Fehler, den `permissions.js` im Kommentar zu `isDisplay`
 * beschreibt (fuenf Suiten mit handgebautem Schema fielen daran um).
 */
export function isDisplayRequest(req) {
  return req?.authMethod === 'display';
}

/**
 * Fuer welche Person handelt dieses Display, und darf sie es?
 *
 * Gibt entweder `{ ok: true, userId }` zurueck oder eine fertige Absage. KEIN
 * WURF: beide Aufrufer stehen in einem `try`, das jeden Fehler zu einer 500
 * macht - eine 400, die als 500 herauskommt, ist die Absage, die niemandem
 * sagt, was zu tun ist.
 *
 * DIE DREI PRUEFUNGEN, und warum es genau diese sind (#1209):
 *
 * 1. EINE PERSON MUSS BENANNT SEIN. Ohne Angabe gaebe es einen stillen
 *    Rueckfall auf das Display-Konto selbst - und damit eine Erledigung, die
 *    niemand getan hat, und eine Einloesung fuer ein Konto, das an Belohnungen
 *    gar nicht teilnimmt. Der Rueckfall ist deshalb KEINE Freundlichkeit,
 *    sondern ein Datenfehler, und wird abgelehnt.
 *
 * 2. SIE MUSS EIN HAUSHALTSMITGLIED SEIN - dasselbe Praedikat, das auch das
 *    Zuweisen zieht (#1207, DECISIONS 4), und derselbe Fehlertext. Das schliesst
 *    Gaeste, Hauspersonal und - ausdruecklich - andere Display-Konten aus:
 *    `householdMemberSql()` nimmt sie aus den Mitgliederlisten, also beantwortet
 *    diese eine Frage auch „ein Tablett hakt nicht fuer ein Tablett ab".
 *
 * 3. SIE MUSS DAS MODUL SCHREIBEN DUERFEN. Das Ticket sagt es als Satz („the
 *    chosen person must be allowed to do it"), und ohne diese Zeile waere das
 *    Tablett der Weg an den Modulrechten vorbei: ein Kind mit `tasks: read`
 *    haekt an seinem eigenen Geraet nichts ab, an der Kuechenwand aber schon.
 *    Gefragt wird nach `write`, nicht nach `read` - abhaken ist ein Schreiben.
 *
 * Die Sichtbarkeit des einzelnen Datensatzes steht NICHT hier: sie braucht die
 * Zeile, die nur die Route hat, und ihre Absage ist eine andere (404 statt 403,
 * damit eine private Aufgabe nicht durch die Art der Absage bestaetigt wird).
 *
 * @param {object} req
 * @param {*} rawId  die gewaehlte Person, wie sie im Rumpf ankam
 * @param {'tasks'|'rewards'} moduleKey
 * @param {{ db?: object }} [options]
 * @returns {{ ok: true, userId: number } | { ok: false, status: number, error: string }}
 */
export function displayActingPerson(req, rawId, moduleKey, { db } = {}) {
  const database = db || dbModule.get();
  const userId = rawId == null || rawId === '' ? null : Number(rawId);
  if (!Number.isInteger(userId)) {
    return { ok: false, status: 400, error: 'A paired display must name the person it is acting for.' };
  }
  if (!isHouseholdMember(userId, { db: database })) {
    return { ok: false, status: 400, error: nonMemberMessage([userId]) };
  }
  const user = database
    .prepare('SELECT id, role, family_role FROM users WHERE id = ?')
    .get(userId);
  // Die Zeile GIBT es - `isHouseholdMember` hat sie eben gefunden. Der Guard
  // steht trotzdem: zwischen beiden Abfragen liegt kein `await` und damit kein
  // Yield-Punkt, aber ein `user` von `undefined` liefe hier in einen
  // TypeError und damit in eine 500, und das ist eine schlechtere Absage als
  // die richtige.
  if (!user) {
    return { ok: false, status: 400, error: nonMemberMessage([userId]) };
  }
  const { admin, modules } = resolvePermissions(database, user);
  if (!admin && modules[moduleKey] !== 'write') {
    return {
      ok: false,
      status: 403,
      error: 'The selected person does not have access to this module.',
      reason: 'acting_person_no_access',
    };
  }
  return { ok: true, userId };
}

/**
 * Darf dieses Display die Aufgabe fuer die gewaehlte Person abhaken? (#1209,
 * Entscheidung Gabry 2026-11-19)
 *
 * DIE ZUWEISUNG IST AM KIOSK DIE ZUSTAENDIGKEIT. Ein Wandtablett waehlt die
 * Person nicht aus einem Kontenverzeichnis, sondern aus den Menschen, die vor
 * ihm stehen - und bisher konnte jedes Kind dort die Aufgabe jedes anderen
 * loesen. Das ist keine Bedienfrage, sondern eine Frage der Zurechnung: der
 * Verlauf und die Punkte tragen danach einen Namen, der die Aufgabe nicht
 * hatte.
 *
 * DREI FAELLE, IN DIESER REIHENFOLGE - dieselbe, die die Anzeige anbietet:
 *
 * 1. EINE UNTERAUFGABE FOLGT DEM VATER (Entscheidung des Eigentuemers,
 *    2026-12-08). Hat die Elternaufgabe Zugewiesene, sind SIE die
 *    Zustaendigkeit; die Zuweisung der Zeile ist der Rueckfall, nicht die
 *    erste Frage. Die Anzeige bietet am Kiosk genau diese Menge an - stünde
 *    hier die alte Regel (nur die Zeile), waere die angebotene Wahl eine 403
 *    und „Alle abhaken" braeche mitten im Lauf ab. Hat der Vater keine, gilt
 *    die Zeile.
 * 2. SONST (Aufgabe ohne Vater, oder keine Zugewiesenen auf beiden Ebenen):
 *    hat die Zeile Zugewiesene, darf sie nur eine von ihnen abhaken. Jede
 *    andere Person bekommt eine eigene 403 mit `display_not_assignee` - nicht
 *    die 404 der Sichtbarkeit (die Aufgabe existiert fuer dieses Geraet) und
 *    nicht die 400 der fehlenden Person (es ist eine da, sie ist nur nicht
 *    gemeint). Der Zustand bleibt unveraendert: die Pruefung steht VOR jeder
 *    Buchung.
 * 3. GAR KEINE Zugewiesenen (weder Vater noch Zeile): jede Person mit
 *    `tasks: write` darf abhaken, wie bisher. Ohne diesen Zweig blieben an der
 *    Wand Aufgaben stehen, die niemand schliessen kann.
 *
 * NICHT WEITER: wer weder am Vater noch an der Zeile steht, bekommt 403. Die
 * Regel ist bewusst NICHT „jeder Haushaltsangehoerige mit tasks: write", denn
 * dann waere die Zuweisung an der Wand bedeutungslos.
 *
 * DIE REGEL GILT NUR FUER EIN DISPLAY (`isDisplayRequest`). Fuer Menschen
 * bleibt alles wie es war: wer `tasks: write` hat, hakt die sichtbaren
 * Aufgaben ab, auch die der anderen. Deshalb steht sie hier und nicht in
 * `permissions.js` oder `scopes.js` - das sind die Rechte einer PERSON, dies
 * ist die Grenze eines GERAETS.
 *
 * @param {object} database
 * @param {number|string} taskId  die Aufgabe ODER Unteraufgabe, die abgehakt wird
 * @param {number} userId  die am Geraet gewaehlte Person (schon geprueft)
 * @returns {{ ok: true } | { ok: false, status: number, error: string, reason: string }}
 */
export function displayAssigneeGate(database, taskId, userId) {
  const assignees = displayAssigneeIds(database, taskId);
  // LEER HEISST „NIEMAND ZUSTAENDIG", nicht „alle duerfen": der Aufrufer hat
  // die Person schon als Haushaltsmitglied mit `tasks: write` geprueft, und
  // ohne Zugewiesene bleibt es bei der Regel von heute.
  if (assignees.length === 0) return { ok: true };
  if (assignees.includes(Number(userId))) return { ok: true };
  return {
    ok: false,
    status: 403,
    error: 'Only the people assigned to this task can tick it off here.',
    reason: 'display_not_assignee',
  };
}

/**
 * Wen dieses Geraet fuer die Zeile annehmen darf - die EINE Regel, aus der
 * `displayAssigneeGate()` und die Anzeige (public/utils/task-doers.js)
 * dieselbe Reihenfolge lesen:
 *
 *   Vater -> Zeile -> niemand (leere Liste = keine Zustaendigen).
 *
 * Eine leere Liste ist die Antwort „keine Zustaendigen" und nicht „alle": die
 * Aufrufer entscheiden, dass dann jede Person mit `tasks: write` darf.
 *
 * @param {any} database
 * @param {number|string} taskId
 * @returns {number[]} user_ids, aufsteigend; leer ohne Zugewiesene
 */
function displayAssigneeIds(database, taskId) {
  /** @param {number|string} id */
  const idsOf = (id) => database
    .prepare('SELECT user_id FROM task_assignments WHERE task_id = ? ORDER BY user_id')
    .all(id)
    .map((/** @type {any} */ row) => row.user_id);
  const own = idsOf(taskId);
  const parentId = /** @type {any} */ (database
    .prepare('SELECT parent_task_id FROM tasks WHERE id = ?')
    .get(taskId))?.parent_task_id;
  if (parentId == null) return own;
  const fromParent = idsOf(parentId);
  return fromParent.length ? fromParent : own;
}
