/**
 * Test: Was ein Wandtablett TUT (#1209, entschieden in #913)
 *
 * Zweck: Ein gekoppeltes Display war bis #1208 ein Schaufenster. Jetzt darf es
 *        genau zwei Dinge, stellvertretend fuer eine am Geraet gewaehlte Person:
 *        eine Aufgabe abhaken und eine Einloesung beantragen. Diese Suite misst
 *        die Grenzen dieser zwei Handlungen, nicht ihre Bequemlichkeit:
 *          - ohne benannte Person geht nichts;
 *          - benannt werden koennen nur Haushaltsmitglieder (#1207);
 *          - die GEWAEHLTE Person muss das Modul selbst schreiben duerfen;
 *          - nur der Uebergang nach 'done' (und, seit 2026-12-11, die Ruecknahme
 *            eines Hakens, den DIESES Geraet aus `open` gesetzt hat - mit
 *            Rechnung, mit genau einer Poste, sonst fail-closed), kein Ablegen;
 *          - nur haushaltssichtbare Aufgaben, und die Absage darauf ist 404;
 *          - jede andere Schreibroute der beiden Module bleibt zu.
 *
 * WARUM DER ECHTE SERVER UND KEIN NACKTER ROUTER - derselbe Grund wie in
 * test-display-account.js: die Erlaubnis entsteht in den GLOBALEN Gates von
 * server/index.js, und es sind ZWEI hintereinander. Ein Router, den die Suite
 * selbst einhaengt, sieht keinen von beiden; sie waere eine Kopie der Kette,
 * und eine Kopie kann nicht belegen, dass das Original sperrt. Genau dieser
 * Fall ist hier kein Gedankenspiel: das erste Gate durchzulassen und am zweiten
 * zu scheitern sah im Browser aus wie „das Tablett hakt nicht ab".
 *
 * Ausfuehren: node --test test/test-display-actions.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer, cookieHeader } from './server-ready.js';

const { baseUrl: BASE } = await startTestServer({
  name: 'display-actions',
  env: {
    SESSION_SECRET: 'test-display-actions-secret-min32chars',
    RATE_LIMIT_MAX_ATTEMPTS: '40',
    RATE_LIMIT_WINDOW_MS: '60000',
  },
});
const dbmod = await import('../server/db.js');
const db = dbmod.get();
const { DISPLAY_COOKIE } = await import('../server/services/display-accounts.js');

await fetch(`${BASE}/api/v1/auth/setup`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', display_name: 'Admin', password: 'adminpass123' }),
});

async function login(username, password) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const cookie = cookieHeader(res.headers.get('set-cookie'));
  const me = await (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Cookie: cookie } })).json();
  return { cookie, csrfToken: me.csrfToken };
}

function as(session) {
  const headers = { 'Content-Type': 'application/json', Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken };
  return async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

/**
 * Ein Request, wie ihn das Tablett stellt - und zwar wie ein BROWSER ihn stellt.
 *
 * WARUM HIER EIN COOKIE-GLAS STEHT UND NICHT NUR DAS GERAETE-COOKIE. Ein
 * Display hat keine Sitzung: `requireAuth` erkennt es am Credential und kehrt
 * zurueck, und das Koppeln zerstoert eine vorhandene Sitzung ausdruecklich.
 * Der CSRF-Schutz haengt aber genau daran - `csrfMiddleware` legt seinen Token
 * in `req.session` ab (server/middleware/csrf.js:33-35) und laesst nur
 * `api_method === 'api_token'` daran vorbei. Fuer ein Display heisst das: der
 * erste Request erzeugt eine leere Sitzung NUR fuer den Token, der Server
 * schickt `yuvomi.sid` und `X-CSRF-Token` mit, und der Browser fuehrt beides
 * ab da mit. Ohne dieses Mitfuehren bekommt jeder Request eine neue Sitzung mit
 * neuem Token, und jeder Schreibversuch endet in 403.
 *
 * DAS IST KEINE TESTKULISSE, SONDERN DER ECHTE WEG. Bis #1208 fiel es nicht
 * auf, weil ein Display nur GET stellte und `csrfMiddleware` sichere Methoden
 * durchwinkt. #1209 ist der erste Schreibpfad eines Tabletts, und er laeuft
 * ueber diese leere Sitzung. Ein Test, der den Token von Hand daneben legt,
 * haette die Abhaengigkeit verdeckt statt sie zu belegen - deshalb steht sie
 * hier nachgebaut, mit einem eigenen Test darauf.
 */
function asDisplay(token) {
  const jar = new Map([[DISPLAY_COOKIE, token]]);
  let csrf = null;
  const send = async (method, path, body) => {
    const headers = {
      'Content-Type': 'application/json',
      Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    const fresh = res.headers.get('x-csrf-token');
    if (fresh) csrf = fresh;
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  // DER VORLAUF-GET IST DER START DER APP, nicht eine Bequemlichkeit des Tests.
  // Ein Tablett laedt seine Seite, und dabei faellt die leere Sitzung samt
  // Token an. Erst danach kann jemand etwas antippen. Ohne diesen Schritt
  // haette der erste Schreibversuch je Test 403 gemessen, und welcher Test das
  // trifft, haenge an der Reihenfolge der Tests: genau die versteckte Kopplung,
  // die eine Suite spaeter zufaellig gruen oder rot macht.
  //
  // UND ER GEHT NICHT AUF `/auth/me`, SO NAHELIEGEND DAS WAERE. Der Auth-Router
  // ist auf `/api/v1/auth` montiert und haengt damit VOR den globalen Gates und
  // vor `csrfMiddleware` - eine Antwort von dort traegt weder Token noch
  // Sitzungs-Cookie. Der erste Anlauf hier tat genau das und mass 403, waehrend
  // jeder andere Test gruen war, weil der erste von ihnen den Token zufaellig
  // schon geholt hatte. `/preferences` liegt hinter den Gates und ist
  // ohnehin einer der drei Pfade, die ein Display beim Start liest.
  return async (method, path, body) => {
    if (!csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) await send('GET', '/preferences');
    return send(method, path, body);
  };
}

const admin = as(await login('admin', 'adminpass123'));

// --------------------------------------------------------
// Der Haushalt: ein Tablett, zwei Mitglieder, ein Gast.
// --------------------------------------------------------
const createdDisplay = await admin('POST', '/displays', { display_name: 'Kueche' });
const displayId = createdDisplay.body.data.id;
const issued = await admin('POST', `/displays/${displayId}/pairing-code`, {});
const paired = await fetch(`${BASE}/api/v1/displays/pair`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ code: issued.body.data.code }),
});
const displayToken = decodeURIComponent(
  String(paired.headers.get('set-cookie') || '').match(new RegExp(`${DISPLAY_COOKIE}=([^;]+)`))[1],
);
const display = asDisplay(displayToken);

function addMember(username, name, familyRole = 'child') {
  return Number(db.prepare(`
    INSERT INTO users(username, display_name, password_hash, role, family_role)
    VALUES (?, ?, '$argon2id$v=19$m=1,t=1,p=1$c2FsdA$aGFzaA', 'member', ?) RETURNING id
  `).get(username, name, familyRole).id);
}

const LEA = addMember('lea', 'Lea');
const MAX = addMember('max', 'Max');
// Ein weiteres Haushaltsmitglied MIT Schreibrecht, das nirgends zugewiesen
// ist: die „Estranea", die auf beiden Wegen 403 sehen muss.
const GINA = addMember('gina', 'Gina');
// Ein Gast der geteilten Ausgaben ist ausdruecklich KEIN Haushaltsmitglied.
const GAST = addMember('gast', 'Gast');
db.prepare('INSERT INTO split_expense_guest_users(user_id) VALUES (?)').run(GAST);

db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(LEA);
db.prepare('INSERT INTO reward_participants (user_id, enabled) VALUES (?, 1)').run(MAX);

/** Eine Aufgabe anlegen, ohne den Umweg ueber die Route - die Sichtbarkeit ist hier das Thema. */
function addTask(title, visibility = 'all', points = 5) {
  return Number(db.prepare(`
    INSERT INTO tasks(title, status, visibility, points, created_by)
    VALUES (?, 'open', ?, ?, 1) RETURNING id
  `).get(title, visibility, points).id);
}

// --------------------------------------------------------
// Die Naht, an der der Schreibweg ueberhaupt haengt
// --------------------------------------------------------

test('der Schreibweg eines Tabletts laeuft ueber eine leere Sitzung, und nur darueber', async () => {
  // DIESER TEST HAELT EINE ABHAENGIGKEIT FEST, DIE NIRGENDS AUSGESPROCHEN IST.
  // Ein Display hat bewusst keine Sitzung - das Koppeln zerstoert sogar eine
  // vorhandene. Der CSRF-Schutz haengt aber an genau ihr: `csrfMiddleware`
  // legt seinen Token in `req.session` und laesst nur `api_token` daran vorbei.
  // Bis #1208 fiel das nicht auf, weil ein Tablett nur las und sichere Methoden
  // durchgewunken werden. Hier ist der erste Schreibpfad, und er funktioniert
  // nur, weil der Browser die leere Sitzung mitfuehrt.
  //
  // Ohne sie ist die Absage 403 - und zwar dieselbe 403 wie bei einer fehlenden
  // Berechtigung. Wer das einmal an der Wand sieht, sucht an der falschen
  // Stelle; deshalb steht die Unterscheidung hier als Messung.
  const id = addTask('Naht');
  const nackt = await fetch(`${BASE}/api/v1/tasks/${id}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: `${DISPLAY_COOKIE}=${displayToken}` },
    body: JSON.stringify({ status: 'done', done_by_user_id: LEA }),
  });
  assert.equal(nackt.status, 403, 'ohne den CSRF-Token der Sitzung: abgewiesen');
  assert.equal((await nackt.json()).error, 'Invalid CSRF token.', 'und zwar genau daran');

  // Derselbe Aufruf mit dem Weg, den ein Browser geht, kommt durch.
  assert.equal((await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA })).status, 200);
});

// --------------------------------------------------------
// Die Personenliste des Pickers
// --------------------------------------------------------

test('GET /displays/people liefert die Mitglieder, ohne ihre Kontaktdaten', async () => {
  const res = await display('GET', '/displays/people');
  assert.equal(res.status, 200);
  const names = res.data ?? res.body.data;
  const ids = names.map((p) => p.id);
  assert.ok(ids.includes(LEA) && ids.includes(MAX), 'beide Mitglieder stehen drin');
  assert.ok(!ids.includes(GAST), 'ein Gast ist kein Haushaltsmitglied');
  assert.ok(!ids.includes(displayId), 'und das Tablett waehlt sich nicht selbst');

  // DIE SPALTENLISTE IST DER PUNKT. `/family/members` liefert Telefon, E-Mail
  // und Geburtsdatum gleich mit; an einer Kuechenwand ist das eine Auskunft an
  // jeden, der vorbeigeht. Diese Antwort traegt genau das, was ein Knopf mit
  // einem Gesicht darauf braucht.
  const lea = names.find((p) => p.id === LEA);
  assert.deepEqual(
    Object.keys(lea).sort(),
    ['avatar_color', 'avatar_data', 'can_rate', 'can_redeem', 'can_tick_off', 'display_name', 'id'],
    'keine Spalte mehr als diese sechs',
  );
});

test('ein Mensch bekommt die Display-Personenliste nicht', async () => {
  // Sie traegt display-eigene Felder, die anderswo nichts bedeuten - ein Mensch
  // hat /family/members. 403 und nicht 404: den Pfad gibt es.
  assert.equal((await admin('GET', '/displays/people')).status, 403);
});

// --------------------------------------------------------
// Abhaken
// --------------------------------------------------------

test('das Tablett hakt fuer eine benannte Person ab - und der Verlauf trennt beide', async () => {
  const id = addTask('Tisch decken');
  const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(res.status, 200);

  const row = db.prepare('SELECT user_id, done_by_user_id FROM task_completions WHERE task_id = ?').get(id);
  assert.equal(row.done_by_user_id, LEA, 'getan hat es Lea');
  assert.equal(row.user_id, displayId, 'abgehakt hat es das Tablett');

  // Und die Punkte folgen der Person, nicht dem Geraet: das Display nimmt am
  // Belohnungssystem gar nicht teil, eine Buchung auf seinen Namen waere ein
  // Punktestand, den niemand einloesen kann.
  const ledger = db.prepare('SELECT user_id, delta FROM reward_ledger WHERE task_id = ?').all(id);
  assert.deepEqual(ledger.map((l) => l.user_id), [LEA]);
  assert.equal(ledger[0].delta, 5);
});

test('ohne benannte Person hakt das Tablett nichts ab', async () => {
  // KEIN STILLER RUECKFALL AUF DAS GERAET. Er waere eine Erledigung, die
  // niemand getan hat - und der Verlauf truege sie als Tatsache.
  const id = addTask('Muell rausbringen');
  const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done' });
  assert.equal(res.status, 400);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'open');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(id).n, 0);
});

test('benannt werden koennen nur Haushaltsmitglieder', async () => {
  const id = addTask('Spuelmaschine');
  for (const wer of [GAST, displayId, 999999]) {
    const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: wer });
    assert.equal(res.status, 400, `abgelehnt: ${wer}`);
  }
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'open');
});

test('die gewaehlte Person muss das Modul selbst schreiben duerfen', async () => {
  // OHNE DIESE ZEILE WAERE DAS TABLETT DER WEG AN DEN MODULRECHTEN VORBEI: ein
  // Kind mit `tasks: read` hakt an seinem eigenen Geraet nichts ab, an der
  // Kuechenwand aber schon.
  db.prepare(`
    INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('user', ?, 'module', 'tasks', 'read')
  `).run(String(MAX));

  const id = addTask('Waesche');
  const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(res.status, 403);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'open');

  db.prepare("DELETE FROM access_permissions WHERE subject_id = ? AND resource_key = 'tasks'").run(String(MAX));
  const nochmal = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(nochmal.status, 200, 'mit Schreibrecht geht dieselbe Aufgabe durch');
});

test('das Tablett hakt ab - es nimmt nichts zurueck und legt nichts ab', async () => {
  // Zuruecknehmen storniert Punkte und verwirft die Folgeinstanz einer Serie.
  // Das ist eine Korrektur, und Korrekturen bleiben beim Haushalt.
  const id = addTask('Blumen giessen');
  await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA });

  for (const status of ['open', 'in_progress', 'archived']) {
    const res = await display('PATCH', `/tasks/${id}/status`, { status, done_by_user_id: LEA });
    assert.equal(res.status, 403, `abgelehnt: ${status}`);
  }
  const row = db.prepare('SELECT status, archived_at FROM tasks WHERE id = ?').get(id);
  assert.equal(row.status, 'done', 'die Aufgabe steht unveraendert');
  assert.equal(row.archived_at, null, 'und liegt nicht in der Ablage');
});

test('eine Serie aus einer anderen App hakt auch das Tablett nicht ab (#2506)', async () => {
  // Die Regel fuehrt iOS Erinnerungen oder Tasks.org. Ein Haken hier schickte
  // COMPLETED auf den Master, und die andere App beendete die ganze Serie.
  const id = addTask('Muell (Telefon)');
  db.prepare("UPDATE tasks SET external_source = 'caldav', external_uid = 'muell@phone', external_rrule = 'FREQ=WEEKLY' WHERE id = ?").run(id);
  const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(res.status, 409);
  assert.equal(res.body.reason, 'task_foreign_series');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'open');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(id).n, 0, 'keine Punkte');
});

test('eine unsichtbare Aufgabe antwortet auf JEDE Nutzlast gleich - und wie eine, die es nie gab', async () => {
  // Die Liste zieht die Sichtbarkeit schon - aber die Liste ist eine Antwort,
  // kein Riegel: diese Route nimmt eine ID aus dem Pfad, und eine ID kann jeder
  // hinschreiben. 404 und nicht 403, sonst ist die Absage die Auskunft, dass es
  // die Aufgabe gibt.
  //
  // ALS MATRIX, UND DAS IST DER PUNKT. Die erste Fassung prueft zwei Faelle
  // einzeln: Nicht-`done`-Status gegen eine SICHTBARE Aufgabe, und Sichtbarkeit
  // nur mit `status: 'done'`. Genau die Kombination dazwischen fehlte - und
  // genau dort lag der Fehler: die Statuspruefung stand vor der
  // Sichtbarkeitspruefung, also beantwortete `{"status":"open"}` auf eine
  // private Aufgabe ein 403 („darf nur abhaken") und auf eine erfundene
  // Kennung ein 404. Der Unterschied zwischen beiden Antworten war die
  // Auskunft, die diese Route verweigern soll: eine private Aufgabe liess sich
  // ueber ihre blosse Kennung nachweisen. Zwei gruene Einzelfaelle, deren
  // Kreuzung niemand einsetzt, messen die Regel nicht.
  //
  // Die ERFUNDENE Kennung steht als Vergleichswert daneben, denn die Zusage
  // lautet nicht „404", sondern „nicht unterscheidbar von einer, die es nicht
  // gibt". Ohne sie waere auch ein durchgaengiges 403 gruen zu bekommen.
  const erfunden = 999999;
  for (const sichtbarkeit of ['private', 'assignees']) {
    const id = addTask(`Geheim ${sichtbarkeit}`, sichtbarkeit);
    for (const status of ['done', 'open', 'in_progress', 'archived']) {
      const unsichtbar = await display('PATCH', `/tasks/${id}/status`, { status, done_by_user_id: LEA });
      const gibtEsNicht = await display('PATCH', `/tasks/${erfunden}/status`, { status, done_by_user_id: LEA });
      assert.equal(unsichtbar.status, 404, `${sichtbarkeit} + ${status}`);
      assert.deepEqual(unsichtbar.body, gibtEsNicht.body,
        `${sichtbarkeit} + ${status}: die Antwort muss der auf eine erfundene Kennung gleichen`);
    }
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'open');
    assert.equal(db.prepare('SELECT archived_at FROM tasks WHERE id = ?').get(id).archived_at, null);
  }
});

test('jede andere Schreibroute der beiden Module bleibt zu', async () => {
  // DIE EIGENTLICHE ZUSAGE DES TICKETS: „no creating, editing or deleting, and
  // no settings". Sie haengt daran, dass die Erlaubnis eine Liste von zwei
  // Routen ist und kein Modul-Scope - mit `tasks:write` waeren alle diese hier
  // offen gewesen.
  const id = addTask('Unantastbar');
  const zu = [
    ['POST', '/tasks', { title: 'Neu' }],
    ['PUT', `/tasks/${id}`, { title: 'Umbenannt' }],
    ['DELETE', `/tasks/${id}`, null],
    ['PATCH', `/tasks/${id}/archive`, { archived: true }],
    ['PATCH', `/tasks/${id}/check`, { line: 0 }],
    ['POST', '/tasks/categories', { key: 'neu', name: 'Neu' }],
    ['POST', `/tasks/${id}/comments`, { body: 'hallo' }],
    ['POST', '/rewards/catalog', { name: 'Eis', cost: 5 }],
    ['POST', '/rewards/bonus', { user_id: LEA, points: 100 }],
  ];
  for (const [method, path, body] of zu) {
    const res = await display(method, path, body);
    assert.equal(res.status, 403, `${method} ${path}`);
  }
  const row = db.prepare('SELECT title, archived_at FROM tasks WHERE id = ?').get(id);
  assert.equal(row.title, 'Unantastbar');
  assert.equal(row.archived_at, null);
});

// --------------------------------------------------------
// Einloesung beantragen
// --------------------------------------------------------

const KATALOG = await admin('POST', '/rewards/catalog', { name: 'Eis', cost: 3 });
const EIS = KATALOG.body.data.id;

test('das Tablett beantragt eine Einloesung fuer die gewaehlte Person', async () => {
  const res = await display('POST', '/rewards/redemptions', { catalog_id: EIS, user_id: LEA });
  assert.equal(res.status, 201);
  const row = db.prepare('SELECT user_id, requested_by FROM reward_redemptions WHERE id = ?').get(res.body.data.id);
  assert.equal(row.user_id, LEA, 'bekommen hat es Lea');
  assert.equal(row.requested_by, displayId, 'beantragt hat es das Tablett');
});

test('ohne benannte Person beantragt das Tablett nichts', async () => {
  // Der Rueckfall auf das Geraet waere hier besonders irrefuehrend: das
  // Display-Konto nimmt an Belohnungen gar nicht teil, die Absage kaeme also
  // von `isEnrolled` und spraeche von einem Tippfehler statt von einer
  // fehlenden Angabe.
  const vorher = db.prepare('SELECT COUNT(*) AS n FROM reward_redemptions').get().n;
  const res = await display('POST', '/rewards/redemptions', { catalog_id: EIS });
  assert.equal(res.status, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_redemptions').get().n, vorher);
});

test('die Einloesung folgt denselben Grenzen wie das Abhaken', async () => {
  for (const wer of [GAST, displayId, 999999]) {
    assert.equal(
      (await display('POST', '/rewards/redemptions', { catalog_id: EIS, user_id: wer })).status,
      400,
      `abgelehnt: ${wer}`,
    );
  }
  db.prepare(`
    INSERT INTO access_permissions (subject_type, subject_id, resource_type, resource_key, access)
    VALUES ('user', ?, 'module', 'rewards', 'read')
  `).run(String(MAX));
  assert.equal(
    (await display('POST', '/rewards/redemptions', { catalog_id: EIS, user_id: MAX })).status,
    403,
    'ohne Schreibrecht auf Belohnungen geht es nicht',
  );
  db.prepare("DELETE FROM access_permissions WHERE subject_id = ? AND resource_key = 'rewards'").run(String(MAX));
});

test('das Entscheiden bleibt, wo der Haushalt es hingelegt hat', async () => {
  // Beantragen ja, freigeben nein - `PATCH /rewards/redemptions/:id` steht
  // ausdruecklich NICHT in der Route-Allowlist.
  const beantragt = await display('POST', '/rewards/redemptions', { catalog_id: EIS, user_id: MAX });
  assert.equal(beantragt.status, 201);
  const id = beantragt.body.data.id;
  for (const action of ['fulfill', 'reject', 'cancel']) {
    assert.equal((await display('PATCH', `/rewards/redemptions/${id}`, { action })).status, 403, action);
  }
  assert.equal(db.prepare('SELECT status FROM reward_redemptions WHERE id = ?').get(id).status, 'pending');
});

// --------------------------------------------------------
// Zustaendigkeit am Kiosk (#1209, Gabry 2026-11-19)
//
// DIE ENTSCHEIDUNG: hat eine Aufgabe Zugewiesene, darf das Wandtablett sie nur
// fuer eine von ihnen abhaken. Ohne Zugewiesene bleibt es bei jedem Mitglied
// mit `tasks: write`; fuer MENSCHEN aendert sich nichts. Dazu Fase 1: die
// Unteraufgabe ist am Tablett ueber dieselbe Personenwahl abhakbar, und ihre
// Punkte bleiben beim Vater.
// --------------------------------------------------------

function assign(taskId, userId) {
  db.prepare('INSERT OR IGNORE INTO task_assignments(task_id, user_id) VALUES (?, ?)').run(taskId, userId);
}

function addSubtask(parentId, title, { points = 0, visibility = 'all' } = {}) {
  return Number(db.prepare(`
    INSERT INTO tasks(title, status, visibility, points, created_by, parent_task_id)
    VALUES (?, 'open', ?, ?, 1, ?) RETURNING id
  `).get(title, visibility, points, parentId).id);
}

test('das Tablett hakt eine Unteraufgabe fuer die zugewiesene Person ab, die Punkte bleiben beim Vater', async () => {
  const parent = addTask('Koffer packen', 'all', 10);
  const subtask = addSubtask(parent, 'Zahnbuerste');
  assign(subtask, LEA);

  const res = await display('PATCH', `/tasks/${subtask}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(res.status, 200, 'die Unteraufgabe geht durch dieselbe Route');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(subtask).status, 'done');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(parent).status, 'open',
    'der Vater bleibt offen');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(subtask).n, 0,
    'die Unteraufgabe bucht keine Punkte');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(parent).n, 0,
    'und der Vater auch nicht, solange er offen ist');
  // SEIT 2026-12-09 EXISTIERT DIE ZEILE - UND ZAEHLT NICHT ALS VERLAUF: sie
  // ist der Beweis, wer abgehakt hat (der Gate der Ruecknahme liest sie), und
  // `completionHistoryCond()` haelt sie aus Verlauf und Serien heraus. Der
  // Test ist deshalb umgedreht, nicht geloescht.
  const tick = db.prepare('SELECT user_id, done_by_user_id FROM task_completions WHERE task_id = ?').all(subtask);
  assert.equal(tick.length, 1, 'eine Spunta-Zeile, und nur eine');
  assert.equal(tick[0].done_by_user_id, LEA, 'mit der Person, die abgehakt hat');
  const feed = db.prepare(`SELECT COUNT(*) AS n FROM task_completions c JOIN tasks t ON t.id = c.task_id
    WHERE c.task_id = ? AND t.parent_task_id IS NULL`).get(subtask).n;
  assert.equal(feed, 0, 'und NICHT im Haushaltsverlauf (der haengt am Vater)');

  // Erst der Vater selbst bringt seine Punkte - der Haken an der Zeile hat sie
  // nicht verschoben.
  const done = await display('PATCH', `/tasks/${parent}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(done.status, 200);
  const ledger = db.prepare('SELECT user_id, delta FROM reward_ledger WHERE task_id = ?').all(parent);
  assert.deepEqual(ledger.map((/** @type {any} */ row) => [row.user_id, row.delta]), [[LEA, 10]]);
});

test('das Tablett hakt eine zugewiesene Aufgabe NICHT fuer eine andere Person ab', async () => {
  const id = addTask('Zimmer aufraeumen');
  assign(id, LEA);

  for (const wer of [MAX, GAST]) {
    const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: wer });
    if (wer === GAST) {
      // Ein Gast ist schon keine benennbare Person - die Absage bleibt die alte.
      assert.equal(res.status, 400, 'Gast: 400 wie bisher');
      continue;
    }
    assert.equal(res.status, 403, 'die falsche Person: eigene 403');
    assert.equal(res.body.reason, 'display_not_assignee', 'mit eigenem Grund');
    assert.equal(res.body.code, 403, 'und ihrem Code');
    assert.match(res.body.error, /assigned/i, 'der Satz nennt die Zuweisung');
  }
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(id);
  assert.equal(row.status, 'open', 'der Zustand bleibt unveraendert');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(id).n, 0,
    'kein Verlauf');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(id).n, 0,
    'keine Punkte');

  // Die zugewiesene Person selbst geht durch - die Absage galt der Person,
  // nicht der Aufgabe.
  assert.equal((await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA })).status, 200);
});

/**
 * Eine Zeile abhaken und die RECHNUNG (id der Spunta-Zeile) zurueckgeben.
 * @param {any} sub @param {number} user
 */
async function tickSub(sub, user) {
  const res = await display('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: user });
  assert.equal(res.status, 200, 'die Spunta geht durch');
  assert.ok(Number.isInteger(res.body.data.completion_id), 'und sie liefert ihre Rechnung');
  return res.body.data.completion_id;
}

/**
 * Zuruecknehmen mit Rechnung - der Normalfall.
 * @param {any} sub @param {any} user @param {any} receipt @param {any} [extra]
 */
function undoSub(sub, user, receipt, extra = {}) {
  return display('PATCH', `/tasks/${sub}/status`, {
    status: 'open', previous_status: 'open', done_by_user_id: user, previous_completion_id: receipt, ...extra,
  });
}

/**
 * Das Tablet nimmt eine Unteraufgabe zurueck - mit Rechnung.
 *
 * Entscheidung des Eigentuemers (2026-12-09); seit der zweiten Review ist die
 * RECHNUNG Pflicht (previous_completion_id, vom PATCH der Spunta zurueckgegeben).
 */
test('das Tablet nimmt eine Unteraufgabe zurueck - mit dem genannten Vorher-Stand', async () => {
  const parent = addTask('Ruecknahme Vater');
  const sub = addSubtask(parent, 'Schritt');
  assign(sub, LEA);

  // (a) zurueck nach `open`
  const receipt = await tickSub(sub, LEA);
  const open = await undoSub(sub, LEA, receipt);
  assert.equal(open.status, 200, 'das Zuruecknehmen geht durch');
  assert.equal(open.body.data.status, 'open');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'open');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(parent).status, 'open',
    'der Vater bleibt offen');
  // DIE WIEDERHOLUNG ist derselbe Stand ohne Schreibung (idempotent).
  const repeated = await undoSub(sub, LEA, receipt);
  assert.equal(repeated.status, 200, 'der Stand ist erreicht');
  assert.equal(repeated.body.data.status, 'open');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(sub).n, 0,
    'aktiv bleibt keine Quittung - die entwertete Zeile bleibt als Spur stehen');

  // (b) `in_progress` ist KEIN belegbarer Vorher-Stand: der Haken eines
  // Geraets aus `in_progress` hinterlaesst keinen Beweis, und eine Ruecknahme,
  // die ihn behauptet, wird abgewiesen statt geraten.
  db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(sub);
  const fromProgress = await display('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(fromProgress.status, 200, 'abhaken aus `in_progress` bleibt erlaubt');
  assert.equal(fromProgress.body.data.completion_id, null, 'aber ohne Rechnung');
  const noProof = await undoSub(sub, LEA, receipt);
  assert.equal(noProof.status, 409);
  assert.equal(noProof.body.reason, 'display_undo_stale', 'keine Zeile, also keine Rechnung');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'Zustand bleibt');

  // (c) eine Fremde: 403, Zustand unveraendert
  db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(sub);
  const receipt3 = await tickSub(sub, LEA);
  const fremd = await display('PATCH', `/tasks/${sub}/status`, {
    status: 'open', previous_status: 'open', done_by_user_id: GINA, previous_completion_id: receipt3,
  });
  assert.equal(fremd.status, 403);
  assert.equal(fremd.body.reason, 'display_not_assignee', 'erst die Zustaendigkeit, dann der Rest');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done',
    'die Absage laesst den Zustand stehen');

  // (e) `done` funktioniert weiter wie bisher
  assert.equal((await undoSub(sub, LEA, receipt3)).status, 200);
  assert.equal((await display('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: LEA })).status, 200,
    'abhaken bleibt unveraendert');
});

test('ein Haken aus `in_progress` ist nicht ruecknehmbar - und behauptet keinen Vorher-Stand', async () => {
  // DIE REGEL, DIE DEN VORHER-STAND BELEGT (2026-12-11): ein Geraet legt die
  // Beweiszeile nur fuer `open` -> `done` an. Aus `in_progress` gibt es keine
  // Zeile, also auch keine Rechnung - und der Client bietet nichts an
  // (`done_undoable: false`).
  const parent = addTask('Aus in_progress');
  const sub = addSubtask(parent, 'Schritt');
  assign(sub, LEA);
  db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(sub);

  const tick = await display('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(tick.status, 200);
  assert.equal(tick.body.data.completion_id, null, 'keine Rechnung, also kein Zuruecknehmen');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(sub).n), 0,
    'und keine Beweiszeile');

  // Selbst mit einer geratenen Kennung: keine Zeile -> 409, nichts geschrieben.
  const guessed = await undoSub(sub, LEA, 12345);
  assert.equal(guessed.status, 409);
  assert.equal(guessed.body.reason, 'display_undo_stale');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done');

  // Und die Liste sagt dasselbe: `done_undoable` ist false.
  const listed = await display('GET', '/tasks');
  const row = listed.body.data.flatMap((/** @type {any} */ task) => task.subtasks ?? []).find((/** @type {any} */ entry) => entry.id === sub);
  assert.equal(row.done_undoable, false, 'die Anzeige bietet nichts an, was die Route verweigert');
});

test('ein `previous_status`, das der Beweis nicht deckt, wird abgewiesen (400)', async () => {
  // `open` ist der einzige Stand, den eine Kiosk-Spunta belegt. Eine
  // Ruecknahme, die `in_progress` behauptet, ist keine Korrektur, sondern eine
  // Erfindung der Vergangenheit - der Server setzt sie nicht.
  const parent = addTask('Vorher-Stand erfunden');
  const sub = addSubtask(parent, 'Schritt');
  assign(sub, LEA);
  const receipt = await tickSub(sub, LEA);

  for (const previous of [undefined, 'in_progress', 'done', 'offen']) {
    const res = await display('PATCH', `/tasks/${sub}/status`, {
      status: 'open', previous_status: previous, done_by_user_id: LEA, previous_completion_id: receipt,
    });
    assert.equal(res.status, 400, `abgewiesen: ${String(previous)}`);
    assert.equal(res.body.reason, 'display_undo_status');
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'nichts geschrieben');
  }
  assert.equal((await undoSub(sub, LEA, receipt)).status, 200, 'mit `open` geht es');
});

test('eine MENSCHLICHE Spunta mit benannter Person ist kein Kiosk-Beweis', async () => {
  // DIE MANDATSZEILE: `done_by_user_id IS NOT NULL` beweist NICHT, dass das
  // Kiosk geschrieben hat. Ein Mensch darf dieselbe Person benennen - die Zeile
  // traegt dann einen Absender, aber der Schreiber ist ein Mensch, nicht das
  // Geraet. Der Kiosk nimmt sie nicht zurueck.
  const parent = addTask('Mensch mit Namen', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 5 });
  assign(sub, LEA);
  const before = pointsOf(LEA);
  const human = await admin('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(human.status, 200, 'der Mensch darf fuer Lea abhaken');
  const receipt = Number(db.prepare('SELECT id FROM task_completions WHERE task_id = ?').get(sub).id);
  assert.equal(pointsOf(LEA) - before, 5, 'und Gutschrift bucht');

  const kiosk = await undoSub(sub, LEA, receipt);
  assert.equal(kiosk.status, 409);
  assert.equal(kiosk.body.reason, 'display_undo_not_kiosk');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done');
  assert.equal(pointsOf(LEA) - before, 5, 'Leas Kredit bleibt unangetastet');

  // Dieselbe Zeile von der Anzeige: `done_undoable` ist false.
  const listed = await display('GET', '/tasks');
  const row = listed.body.data.flatMap((/** @type {any} */ task) => task.subtasks ?? []).find((/** @type {any} */ entry) => entry.id === sub);
  assert.equal(row.done_undoable, false, 'und die Anzeige bietet es nicht an');
});

test('eine offene Poste, die nicht als Gutschrift lesbar ist, blockiert (409 display_undo_mixed)', async () => {
  // DER RIEGEL FRAGT NICHT, WEM DIE POSTE GEHOERT (Review-NO-GO 2026-12-11):
  // der Kiosk storniert NICHTS, also darf er auch keine Poste "auswaehlen".
  // Hier liegt eine Buchung, die keine Gutschrift dieser Spunta ist (ein
  // Bonus auf dieselbe Aufgabe) - der Haken bleibt stehen.
  const parent = addTask('Bonus auf der Zeile', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 0 });
  assign(sub, LEA);
  const receipt = await tickSub(sub, LEA);
  const before = pointsOf(LEA);
  db.prepare(`INSERT INTO reward_ledger (user_id, delta, type, reason, task_id, created_by)
    VALUES (?, 3, 'bonus', 'Bonus', ?, 1)`).run(LEA, sub);

  const mixed = await undoSub(sub, LEA, receipt);
  assert.equal(mixed.status, 409);
  assert.equal(mixed.body.reason, 'display_undo_mixed');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done');
  assert.equal(pointsOf(LEA), before + 3, 'der Bonus bleibt stehen');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(sub).n, 1,
    'und die Beweiszeile auch');
});

test('CalDAV-Riapertura, neue Spunta OHNE neue Gutschrift: der Kiosk storniert die ALTE Poste nicht', async () => {
  // DER FALL DER REVIEW (2026-12-11). Der Sync oeffnet die Aufgabe und bucht
  // KEINE Punkte gegen; die Gutschrift der ersten Spunta bleibt offen. Die
  // zweite Spunta zahlt nicht noch einmal (Netto > 0). Die offene Poste traegt
  // noch dasselbe Geraet und denselben Empfaenger - und GENAU DESHALB darf sie
  // nicht ueber die neue Rechnung storniert werden: die Kennung der Rechnung
  // bindet keine Ledger-Zeile. Ergebnis: 409, nichts geschrieben, die alte
  // Poste bleibt stehen.
  const parent = addTask('Alte Poste', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 5 });
  assign(sub, LEA);
  const start = pointsOf(LEA);

  const first = await tickSub(sub, LEA);
  assert.equal(pointsOf(LEA) - start, 5, 'die erste Spunta zahlt');
  // CalDAV-Riapertura: Status zurueck, Beweiszeile weg, Ledger bleibt offen.
  db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(sub);
  db.prepare('DELETE FROM task_completions WHERE task_id = ?').run(sub);
  assert.equal(pointsOf(LEA) - start, 5, 'der Sync bucht keine Punkte gegen');

  const second = await tickSub(sub, LEA);
  assert.notEqual(second, first, 'eine neue Rechnung');
  assert.equal(pointsOf(LEA) - start, 5, 'und keine neue Gutschrift (Netto > 0)');

  const undo = await undoSub(sub, LEA, second);
  assert.equal(undo.status, 409);
  assert.equal(undo.body.reason, 'display_undo_mixed');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'nichts geschrieben');
  assert.equal(pointsOf(LEA) - start, 5, 'die alte Poste bleibt intakt');
  assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ? AND type = 'reversal'").get(sub).n), 0,
    'und es gibt keine Gegenbuchung');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(sub).n, 1,
    'die neue Beweiszeile steht');
});

test('CalDAV-Riapertura in derselben Sekunde: keine Ruecknahme auf Verdacht', async () => {
  // ZWEI EREIGNISSE KOENNEN DIESELBE SEKUNDE TREFFEN. Der alte Entwurf verglich
  // Sekundentakte; hier zaehlt die Zeile. Oeffnet der Sync die Aufgabe, ist die
  // Spunta GeSCHICHTE - die alte Rechnung ist veraltet, und die liegen
  // gebliebene Poste wird NICHT angefasst.
  const parent = addTask('Gleiche Sekunde', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 5 });
  assign(sub, LEA);
  const receipt = await tickSub(sub, LEA);
  const at = db.prepare('SELECT completed_at FROM task_completions WHERE task_id = ?').get(sub).completed_at;
  // CalDAV-Riapertura: Status zurueck, Beweiszeile weg, Kredit bleibt (der
  // Sync bucht keine Punkte gegen) - beides in derselben Sekunde.
  db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(sub);
  db.prepare('DELETE FROM task_completions WHERE task_id = ?').run(sub);
  db.prepare("UPDATE reward_ledger SET created_at = ? WHERE task_id = ? AND type = 'earn'").run(at, sub);

  const before = pointsOf(LEA);
  const stale = await undoSub(sub, LEA, receipt);
  assert.equal(stale.status, 409);
  // Die Zeile ist weg UND die Poste steht offen: der Riegel nennt das Kredit,
  // nicht nur die veraltete Rechnung - beides ist derselbe Vorgang.
  assert.equal(stale.body.reason, 'display_undo_mixed');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'open', 'nichts geschrieben');
  assert.equal(pointsOf(LEA), before, 'die Poste bleibt, wie sie war');
});

test('ohne Rechnung gibt es keine Ruecknahme (400)', async () => {
  const parent = addTask('Ruecknahme ohne Rechnung');
  const sub = addSubtask(parent, 'Schritt');
  assign(sub, LEA);
  await tickSub(sub, LEA);
  for (const extra of [{}, { previous_completion_id: null }, { previous_completion_id: 'abc' }, { previous_completion_id: 1.5 }]) {
    const res = await display('PATCH', `/tasks/${sub}/status`, {
      status: 'open', previous_status: 'open', done_by_user_id: LEA, ...extra,
    });
    assert.equal(res.status, 400, `ohne gueltige Rechnung: ${JSON.stringify(extra)}`);
    assert.equal(res.body.reason, 'display_undo_receipt');
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'Zustand unveraendert');
  }
});

test('das Zuruecknehmen verlangt den passenden Vorher-Stand und nur Unteraufgaben', async () => {
  const parent = addTask('Ruecknahme Grenzen');
  const sub = addSubtask(parent, 'Schritt');
  assign(sub, LEA);
  const receipt = await tickSub(sub, LEA);

  // Ohne Vorher-Stand, mit einem unbekannten Wert oder mit einem anderen als
  // dem genannten Ziel: keine stillschweigende Korrektur.
  for (const body of [
    { status: 'open', previous_completion_id: receipt, done_by_user_id: LEA },
    { status: 'open', previous_status: 'done', previous_completion_id: receipt, done_by_user_id: LEA },
    { status: 'open', previous_status: 'archived', previous_completion_id: receipt, done_by_user_id: LEA },
    { status: 'open', previous_status: 'private', previous_completion_id: receipt, done_by_user_id: LEA },
    { status: 'archived', previous_status: 'open', previous_completion_id: receipt, done_by_user_id: LEA },
  ]) {
    const res = await display('PATCH', `/tasks/${sub}/status`, body);
    assert.ok(res.status === 400 || res.status === 403,
      `abgewiesen: ${JSON.stringify(body)} -> ${res.status}`);
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done',
      'und der Zustand bleibt abgehakt');
  }

  // Das Ziel muss der genannte Vorher-Stand sein.
  const mismatch = await display('PATCH', `/tasks/${sub}/status`, {
    status: 'open', previous_status: 'in_progress', previous_completion_id: receipt, done_by_user_id: LEA,
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.reason, 'display_undo_status');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done');

  // NUR Unteraufgaben: eine ganze Aufgabe dreht das Tablet nicht zurueck.
  const ganz = addTask('Ganze Aufgabe');
  assign(ganz, LEA);
  const ganzReceipt = await tickSub(ganz, LEA);
  const ganzBack = await display('PATCH', `/tasks/${ganz}/status`, {
    status: 'open', previous_status: 'open', done_by_user_id: LEA, previous_completion_id: ganzReceipt,
  });
  assert.equal(ganzBack.status, 403, 'kein Zuruecknehmen einer Aufgabe am Tablet');
  assert.equal(ganzBack.body.reason, 'display_action');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(ganz).status, 'done');
});

test('eine private Unteraufgabe bleibt beim Zuruecknehmen 404 wie beim Abhaken', async () => {
  const parent = addTask('Privater Vater');
  const sub = addSubtask(parent, 'Privater Schritt', { visibility: 'private' });
  assign(sub, LEA);
  // Der Zustand wird direkt gesetzt (das Tablet soll die private Zeile nie
  // gesehen haben; hier interessiert nur die Absage der Route).
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(sub);
  const res = await display('PATCH', `/tasks/${sub}/status`, {
    status: 'open', previous_status: 'open', done_by_user_id: LEA, previous_completion_id: 1,
  });
  assert.equal(res.status, 404, 'dieselbe 404 wie beim Abhaken');
  assert.equal(res.body.reason, 'tasks_task_not_found');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done');
});

test('ein Haken MIT Gutschrift ist ruecknehmbar - storniert wird NUR die kausal gebundene Poste', async () => {
  // FAM-11 / e1508: Die #14-Guardia bleibt fuer alles, was sich NICHT kausal
  // zuordnen laesst (Altbestand ohne `completion_id`, Bonuskorrekturen, eine
  // CalDAV-Riapertura ohne Gegenbuchung). Was AUS GENAU DIESER Spunta stammt,
  // ist seit Migration 298 belegt und wird beim Undo GENAU EINMAL storniert -
  // nicht irgendeine Poste "die einzige", sondern die mit dieser Kennung.
  const parent = addTask('Ruecknahme Punkte', 'all', 0);
  const sub = addSubtask(parent, 'Punkte-Schritt', { points: 10 });
  assign(sub, LEA);
  const before = pointsOf(LEA);

  const receipt = await tickSub(sub, LEA);
  const earned = pointsOf(LEA);
  assert.equal(earned - before, 10, 'die Spunta hat gutgeschrieben');
  const linked = db.prepare('SELECT completion_id FROM reward_ledger WHERE task_id = ? AND type = \'earn\'').get(sub);
  assert.equal(Number(linked.completion_id), Number(receipt), 'die Gutschrift nennt ihre Quittung');

  const undo = await undoSub(sub, LEA, receipt);
  assert.equal(undo.status, 200, 'die Ruecknahme geht jetzt durch');
  assert.equal(pointsOf(LEA), before, 'genau die eine Gutschrift ist storniert');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'open');
  const reversals = db.prepare("SELECT delta, completion_id FROM reward_ledger WHERE task_id = ? AND type = 'reversal'").all(sub);
  assert.equal(reversals.length, 1, 'genau eine Gegenbuchung');
  assert.equal(Number(reversals[0].delta), -10);
  assert.equal(Number(reversals[0].completion_id), Number(receipt), 'und sie zeigt auf dieselbe Quittung');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(sub).n, 0,
    'die Quittung ist entwertet, nicht geloescht');

  // Die Wiederholung ist der erreichte Stand: keine zweite Gegenbuchung.
  const twice = await undoSub(sub, LEA, receipt);
  assert.equal(twice.status, 200);
  assert.equal(pointsOf(LEA), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ? AND type = 'reversal'").get(sub).n, 1);

  // UND EIN NEUES ABHAKEN IST EIN NEUES EREIGNIS: neue Quittung, neue
  // Gutschrift, korrekter Saldo - kein Duplikat.
  const again = await tickSub(sub, LEA);
  assert.notEqual(again, receipt);
  assert.equal(pointsOf(LEA), earned, 'der Saldo ist wieder wie nach dem ersten Haken');
  assert.equal(Number(db.prepare('SELECT completion_id FROM reward_ledger WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(sub).completion_id), Number(again));
});

test('nur wer gespuntet hat, nimmt zurueck - auch ein anderer Zustaendiger nicht', async () => {
  const balance = (/** @type {number} */ u) => Number(db.prepare(
    "SELECT COALESCE(SUM(delta), 0) AS n FROM reward_ledger WHERE user_id = ? AND unit = 'points'",
  ).get(u).n);

  // (a) Lea und Max sind BEIDE zustaendig; Lea hakt ab, Max versucht zurueck.
  const parent = addTask('Ruecknahme Absender', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 7 });
  assign(parent, LEA);
  assign(parent, MAX);
  const before = balance(LEA);
  const receipt = await tickSub(sub, LEA);
  const afterTick = balance(LEA);
  assert.equal(afterTick - before, 7, 'die Spunta hat gutgeschrieben');

  const fremd = await undoSub(sub, MAX, receipt);
  assert.equal(fremd.status, 403, 'Max darf Leas Spunta nicht zuruecknehmen');
  assert.equal(fremd.body.reason, 'display_undo_owner');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'Zustand unveraendert');
  assert.equal(balance(LEA), afterTick, 'und Leas Kredit ist unangetastet');
});

test('eine Spunta ohne benannte Person (Mensch/CalDAV) nimmt der Kiosk NICHT zurueck', async () => {
  // (b) und der Kredit-Fall der Review: eine MENSCHLICHE Spunta ohne `done_by`
  // kann MEHRERE Zustaendige gutgeschrieben haben. `reverseTaskEarnings`
  // storniert je Aufgabe alle - deshalb nimmt der Kiosk nur Spunta-Zeilen mit
  // benannter Person zurueck (dort ist der Empfaenger genau diese Person).
  const parent = addTask('Ohne Absender', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 4 });
  assign(sub, LEA);
  assign(sub, MAX);
  const balance = (/** @type {number} */ u) => Number(db.prepare(
    "SELECT COALESCE(SUM(delta), 0) AS n FROM reward_ledger WHERE user_id = ? AND unit = 'points'",
  ).get(u).n);
  const before = { lea: balance(LEA), max: balance(MAX) };
  // Der MENSCH hakt ab (Admin-Sitzung, ohne done_by_user_id) - beide Zustaendigen
  // bekommen ihr Kredit.
  const human = await admin('PATCH', `/tasks/${sub}/status`, { status: 'done' });
  assert.equal(human.status, 200);
  assert.equal(balance(LEA) - before.lea, 4, 'Lea wurde gutgeschrieben');
  assert.equal(balance(MAX) - before.max, 4, 'Max ebenso - zwei Empfaenger');
  const receipt = Number(db.prepare('SELECT id FROM task_completions WHERE task_id = ? ORDER BY id DESC').get(sub).id);

  const kiosk = await undoSub(sub, LEA, receipt);
  assert.equal(kiosk.status, 409, 'der Kiosk nimmt eine Spunta ohne benannte Person nicht zurueck');
  assert.equal(kiosk.body.reason, 'display_undo_not_kiosk');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done');
  assert.equal(balance(LEA), before.lea + 4, 'Leas Kredit bleibt');
  assert.equal(balance(MAX), before.max + 4, 'und Max sein Kredit auch');
});

test('eine FREMDE neue Spunta laesst die alte Ruecknahme veralten (409)', async () => {
  // Ohne Gutschrift (die Zeile traegt keine Punkte): die Ruecknahme geht, und
  // die Rechnung bindet den Vorgang. Eine spaetere Spunta von jemand anderem
  // macht die alte Ruecknahme veraltet, und die neue Rechnung gehoert nicht in
  // die Hand der ersten Person.
  const parent = addTask('Ruecknahme veraltet', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 0 });
  assign(parent, LEA);
  assign(parent, MAX);
  const leasReceipt = await tickSub(sub, LEA);
  assert.equal((await undoSub(sub, LEA, leasReceipt)).status, 200);

  // Max hakt NEU ab; seine Rechnung ist eine andere.
  const maxReceipt = await tickSub(sub, MAX);
  assert.notEqual(maxReceipt, leasReceipt);

  // Die ALTE Ruecknahme von Lea mit der ALTEN Rechnung: 409, keine Wirkung.
  const alt = await undoSub(sub, LEA, leasReceipt);
  assert.equal(alt.status, 409, 'die alte Ruecknahme ist veraltet');
  assert.equal(alt.body.reason, 'display_undo_stale');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'Max bleibt abgehakt');

  // Und OHNE die passende Rechnung bleibt es bei der Besitzfrage: Max' Rechnung
  // mit Leas Namen ist ein Besitzproblem (403), keine stille Korrektur.
  const fremd = await undoSub(sub, LEA, maxReceipt);
  assert.equal(fremd.status, 403);
  assert.equal(fremd.body.reason, 'display_undo_owner');
});

test('die Zustaendigkeit einer Unteraufgabe folgt dem Vater: Vater -> Zeile -> alle', async () => {
  // ENTSCHEIDUNG DES EIGENTUEMERS (2026-12-08), hier am SERVER gemessen: die
  // Anzeige bietet am Kiosk die Zugewiesenen des VATERS an, also muss die
  // Route genau diese Menge annehmen - und NICHT mehr.
  //
  // GEWAEHLTE REGEL: hat der Vater Zugewiesene, GEWINNT DER VATER. Die Zeile
  // ist der Rueckfall. Grund: die Zustaendigkeit steht am grossen Haken (wer
  // „Zaehne putzen fuer Francesco" abschliessen darf, darf es auch an den
  // Schritten), und ein Vater mit eigenen Leuten macht die Zeilen-Zuweisung
  // zur zweiten, widersprechenden Aussage. Wer weder am Vater noch an der
  // Zeile steht, bekommt weiter 403.

  // 1. Vater = Lea, Zeile = Max: Lea wird angenommen, Max abgewiesen.
  const beide = addTask('Vater gewinnt');
  const zeile = addSubtask(beide, 'Zahnpasta');
  assign(beide, LEA);
  assign(zeile, MAX);
  const lea = await display('PATCH', `/tasks/${zeile}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(lea.status, 200, 'Lea steht am Vater und wird angenommen');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(zeile).status, 'done');
  db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(zeile);
  const max = await display('PATCH', `/tasks/${zeile}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(max.status, 403, 'Max steht nur an der Zeile: der Vater gewinnt');
  assert.equal(max.body.reason, 'display_not_assignee');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(zeile).status, 'open',
    'die Absage laesst den Zustand unveraendert');

  // 2. Vater = Lea, Zeile ohne Zugewiesene: Lea wird angenommen.
  const ohneZeile = addTask('Vater ohne Zeile');
  const leer = addSubtask(ohneZeile, 'Schritt');
  assign(ohneZeile, LEA);
  const viaVater = await display('PATCH', `/tasks/${leer}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(viaVater.status, 200, 'ohne Zeilen-Zuweisung gilt der Vater');

  // 3. Vater ohne, Zeile = Max: Max wird angenommen, Lea abgewiesen.
  const ohneVater = addTask('Zeile ohne Vater');
  const nurZeile = addSubtask(ohneVater, 'Schritt');
  assign(nurZeile, MAX);
  const maxOk = await display('PATCH', `/tasks/${nurZeile}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(maxOk.status, 200, 'der Rueckfall auf die Zeile gilt');
  db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(nurZeile);
  const leaNein = await display('PATCH', `/tasks/${nurZeile}/status`, { status: 'done', done_by_user_id: LEA });
  assert.equal(leaNein.status, 403, 'Lea ist weder am Vater noch an der Zeile');

  // 4. „Alle abhaken" (der Fall, der heute mitten im Lauf abbrach): Vater =
  //    Lea, eine Zeile = Max, eine ohne Zugewiesene - der Batch mit Lea
  //    schreibt JEDE Zeile durch, statt an der zweiten zu scheitern.
  const batch = addTask('Alle abhaken');
  const erste = addSubtask(batch, 'Erste');
  const zweite = addSubtask(batch, 'Zweite');
  assign(batch, LEA);
  assign(erste, MAX);
  const batchIds = [erste, zweite];
  for (const id of batchIds) {
    const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA });
    assert.equal(res.status, 200, `Batch-Zeile ${id} geht durch`);
  }
  assert.deepEqual(batchIds.map((id) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status),
    ['done', 'done'], 'der Batch bleibt nicht an der Zeile mit fremder Zuweisung stehen');

  // 5. Eine Haushaltsangehoerige mit Schreibrecht, die NIRGENDS zugewiesen
  //    ist, bleibt auf BEIDEN Wegen abgewiesen - die Regel ist nicht „alle
  //    mit tasks: write".
  for (const id of [beide, zeile]) {
    db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(id);
  }
  for (const id of [beide, zeile]) {
    const fremd = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: GINA });
    assert.equal(fremd.status, 403, `Gina ist an ${id} nicht zustaendig`);
    assert.equal(fremd.body.reason, 'display_not_assignee');
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'open',
      'und der Zustand bleibt stehen');
  }
});

test('ohne Zugewiesene hakt das Tablett fuer jede Person mit Schreibrecht ab', async () => {
  const id = addTask('Muell rausbringen');
  const res = await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(res.status, 200, 'kein Zugewiesener: die Liste von heute gilt');
  assert.equal(db.prepare('SELECT done_by_user_id FROM task_completions WHERE task_id = ?').get(id).done_by_user_id, MAX);
});

test('eine menschliche Sitzung bleibt unveraendert', async () => {
  // DIE REGEL IST EINE DES GERAETS, NICHT DER PERSON: der Admin hakt hier eine
  // Aufgabe ab, die Lea zugewiesen ist, und benennt Max dabei - das ist der
  // Weg von Web und Telefon und war nie gesperrt.
  const id = addTask('Blumen giessen');
  assign(id, LEA);
  const res = await admin('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(res.status, 200);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(id).status, 'done');
  const row = db.prepare('SELECT user_id, done_by_user_id FROM task_completions WHERE task_id = ?').get(id);
  assert.equal(row.done_by_user_id, MAX, 'die genannte Person steht im Verlauf');
});

test('„Alle abhaken" am Tablett traegt die gewaehlte Person in JEDER Schreibung', async () => {
  // DER FLUSS, DEN DIE OBERFLAECHE AUSLOEST: nach dem Abhaken der Mutteraufgabe
  // bietet der Toast an, die offenen Unteraufgaben nachzuziehen - N Aufrufe
  // derselben Route. Ohne Person antwortet der Server 400 (der erste Teil),
  // mit Person geht jede durch (der zweite). Die Zeile, fuer die die Person
  // nicht zustaendig ist, bleibt eine 403 - der Grund, warum die Oberflaeche
  // nur die zustaendigen Zeilen anbietet.
  const parent = addTask('Schulranzen', 'all', 5);
  const leaSub = addSubtask(parent, 'Hefte');
  const maxSub = addSubtask(parent, 'Sportzeug');
  const frei = addSubtask(parent, 'Brotdose');
  assign(leaSub, LEA);
  assign(maxSub, MAX);

  assert.equal((await display('PATCH', `/tasks/${parent}/status`, { status: 'done', done_by_user_id: LEA })).status, 200);

  for (const id of [leaSub, frei]) {
    assert.equal((await display('PATCH', `/tasks/${id}/status`, { status: 'done', done_by_user_id: LEA })).status, 200);
  }
  assert.equal((await display('PATCH', `/tasks/${maxSub}/status`, { status: 'done', done_by_user_id: LEA })).status, 403,
    'die Zeile eines anderen bleibt zu');

  // Die Gegenprobe: derselbe Schwung ohne Person scheitert geschlossen (400) -
  // genau der Fehler, den die alte Sammelaktion am Tablett ausgeloest haette.
  const ohne = addSubtask(parent, 'Turnbeutel');
  const nackt = await display('PATCH', `/tasks/${ohne}/status`, { status: 'done' });
  assert.equal(nackt.status, 400);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(ohne).status, 'open');
});

// --------------------------------------------------------
// Die Posten gehoeren der Spunta (Entscheidung C, 2026-12-09, ohne Migration)
//
// `reverseTaskEarnings` storniert je AUFGABE alle offenen Netto-Staende. Der
// Kiosk nimmt aber EINE Spunta zurueck: steht auf der Zeile irgendeine andere
// offene Poste - eine menschliche Spunta, die mehrere bezahlt hat, ein Rest
// aus einer CalDAV-Riapertura, eine alte Zeile ohne Attribution -, wird
// verweigert (409 `display_undo_mixed`), ohne Schreibung und ohne Storno.
// --------------------------------------------------------

const pointsOf = (/** @type {number} */ u) => Number(db.prepare(
  "SELECT COALESCE(SUM(delta), 0) AS n FROM reward_ledger WHERE user_id = ? AND unit = 'points'",
).get(u).n);

test('fremdes Kredit auf der Zeile: der Kiosk verweigert die Ruecknahme (409 display_undo_mixed)', async () => {
  // DER FALL AUS DER REVIEW: Max bekommt +5 aus einer MENSCHLICHEN Spunta, eine
  // riapertura CalDAV laesst die Poste stehen (der Sync bucht keine Punkte
  // gegen), Lea hakt am Kiosk ab (+5). Die Ruecknahme von Lea darf Max' Kredit
  // NICHT mitnehmen - also verweigert sie.
  const parent = addTask('Gemischte Posten', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 5 });
  assign(sub, LEA);
  assign(sub, MAX);

  // Menschliche Spunta fuer Max: er allein wird bezahlt. (Die Salden sind
  // kumulativ ueber die ganze Suite - gemessen wird der Zuwachs.)
  const start = { lea: pointsOf(LEA), max: pointsOf(MAX) };
  const human = await admin('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: MAX });
  assert.equal(human.status, 200);
  assert.equal(pointsOf(MAX) - start.max, 5, 'Max hat seine Gutschrift');

  // Riapertura CalDAV: der Status geht zurueck und die Spunta-Zeile verschwindet
  // (das tut `syncTaskCompletion`), der LEDGER bleibt stehen - der Sync bucht
  // keine Punkte gegen, und genau das laesst Max' Poste offen.
  db.prepare("UPDATE tasks SET status = 'open' WHERE id = ?").run(sub);
  db.prepare("DELETE FROM task_completions WHERE task_id = ?").run(sub);

  // Lea hakt am Kiosk ab: sie bekommt ihre eigene Poste (ihr Netto war 0).
  const leaTick = await tickSub(sub, LEA);
  assert.equal(pointsOf(LEA) - start.lea, 5, 'Lea hat ihre Gutschrift');
  assert.equal(pointsOf(MAX) - start.max, 5, 'und Max seine immer noch');

  const mixed = await undoSub(sub, LEA, leaTick);
  assert.equal(mixed.status, 409, 'zwei offene Posten: keine Ruecknahme am Kiosk');
  assert.equal(mixed.body.reason, 'display_undo_mixed');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'done', 'Zustand unveraendert');
  assert.equal(pointsOf(LEA) - start.lea, 5, 'Leas Kredit unangetastet');
  assert.equal(pointsOf(MAX) - start.max, 5, 'und Max\' Kredit auch');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ?').get(sub).n, 1,
    'die Beweiszeile bleibt stehen');
});

test('GESCHICHTE blockiert nicht: geschlossene Posten erlauben die Ruecknahme einer Spunta ohne Poste', async () => {
  // Eine bereits zurueckgenommene Gutschrift (earn + reversal) ist GESCHICHTE,
  // keine offene Poste. Eine Spaeter-Spunta, die SELBST nichts bucht (Punkte
  // der Zeile auf 0), darf zurueckgenommen werden - und der Kiosk fasst den
  // Ledger nicht an, auch nicht die alte Gegenbuchung.
  const parent = addTask('Nur Geschichte', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 0 });
  assign(sub, LEA);
  assign(sub, MAX);
  const start = { lea: pointsOf(LEA), max: pointsOf(MAX) };
  await admin('PATCH', `/tasks/${sub}/status`, { status: 'done', done_by_user_id: MAX });
  // Menschliche riapertura: die Route bucht gegen (Max' Poste ist erledigt).
  assert.equal((await admin('PATCH', `/tasks/${sub}/status`, { status: 'open' })).status, 200);
  assert.equal(pointsOf(MAX) - start.max, 0, 'Max\' Gutschrift ist zurueckgenommen');
  const history = Number(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(sub).n);

  // Punkte der Zeile auf 0 (dieselbe Aufgabe, nur ohne neuen Verdienst) - so
  // entsteht beim naechsten Haken KEINE Poste.
  db.prepare('UPDATE tasks SET points = 0 WHERE id = ?').run(sub);
  const receipt = await tickSub(sub, LEA);
  assert.equal(pointsOf(LEA) - start.lea, 0, 'diese Spunta bucht nichts');

  const undo = await undoSub(sub, LEA, receipt);
  assert.equal(undo.status, 200, 'keine offene Poste -> die Ruecknahme geht');
  assert.equal(pointsOf(LEA) - start.lea, 0);
  assert.equal(pointsOf(MAX), start.max, 'Max bleibt unveraendert');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(sub).n), history,
    'der Ledger wird nicht angefasst');
});

test('der schmale Weg ist idempotent: ohne Poste zweimal zuruecknehmen schreibt nichts', async () => {
  // Die Spunta ohne Gutschrift (Punkte 0) ist der nutzbare Weg. Die
  // Wiederholung antwortet mit dem erreichten Stand und schreibt nichts.
  const parent = addTask('Schmaler Weg', 'all', 0);
  const sub = addSubtask(parent, 'Schritt', { points: 0 });
  assign(sub, LEA);
  const receipt = await tickSub(sub, LEA);
  assert.equal((await undoSub(sub, LEA, receipt)).status, 200);
  const ledgerBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(sub).n);
  const again = await undoSub(sub, LEA, receipt);
  assert.equal(again.status, 200, 'idempotent: der Stand ist erreicht');
  assert.equal(again.body.data.status, 'open');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(sub).status, 'open');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM reward_ledger WHERE task_id = ?').get(sub).n), ledgerBefore);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_completions WHERE task_id = ? AND revoked_at IS NULL').get(sub).n, 0,
    'aktiv bleibt keine Beweiszeile');
});
