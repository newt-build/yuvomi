/**
 * Test: Am Wandtablett fuehrt genau EIN Weg zum Abhaken (#1209)
 *
 * Zweck: `PATCH /tasks/:id/status` ist in der Schreib-Allowlist eines Displays,
 *        und die Aufgabenseite bietet DREI Wege dorthin an: den Statusknopf,
 *        die Wischgeste und die Teilaufgaben-Checkbox. Nur der erste kann nach
 *        der Person fragen - am Display ersetzt ihn die Personenauswahl. Die
 *        beiden anderen haken sofort ab, ohne jemanden zu benennen, und liefen
 *        dort in die 400 des Servers („A paired display must name the person it
 *        is acting for.") - englischer Rohtext auf deutscher Oberflaeche.
 *
 * WARUM DAS EINE EIGENE SUITE IST. `test:display-actions` misst den Server und
 * ist dort vollstaendig: die Route WEIST diese Aufrufe korrekt ab. Genau
 * deshalb sieht sie den Fehler nicht - er besteht darin, dass die Oberflaeche
 * eine Handlung ANBIETET, die der Server zu Recht verweigert. Das ist dieselbe
 * Klasse wie der Undo-Rueckruf im Toast und der Statusknopf selbst, und sie
 * laesst sich nur an der Seite messen, nicht an der Route.
 *
 * Ausfuehren: npm run test:display-task-entry-points
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync as fsRead } from 'node:fs';

globalThis.HTMLElement = globalThis.HTMLElement ?? class {};
globalThis.customElements = globalThis.customElements ?? { define() {}, get() {} };
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear(),
};
globalThis.document = globalThis.document ?? {
  documentElement: { classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } } },
};

// Die Detailansicht BESCHAEFTIGT Knoten (Teilaufgabenzeile + Personenmenue).
// mini-dom stellt gerade genug `document`/`window` dafuer bereit; es ist
// dieselbe Hilfe wie in test:module-readonly-ui.
import { installMiniDom } from './mini-dom.js';
installMiniDom();

const { setPermissions, clearPermissions } = await import('../public/permissions.js');
const { openTaskById, __test: tasks } = await import('../public/pages/tasks.js');
const { openTaskDetail, __test: detail } = await import('../public/components/task-detail.js');

const AUFGABE = {
  id: 7, title: 'Tisch decken', status: 'open', visibility: 'all', points: 5,
  subtasks: [{ id: 71, title: 'Teller', status: 'open' }],
  subtask_total: 1, subtask_done: 0,
};

/** @type {any} */
const detailAny = detail;
/** @type {any} */
const globalAny = globalThis;

const DETAIL_TASK = () => ({
  id: 7, title: 'Zaehne putzen', status: 'open', category: 'household',
  visibility: 'all', created_by: 1, locked: 0, archived_at: null,
  assigned_users: [], subtasks: [
    { id: 71, title: 'Teller', status: 'open', assigned_user_ids: [] },
    // Erledigt UND mit Absender: nur diese Person darf zuruecknehmen (2026-12-09).
    { id: 72, title: 'Becher', status: 'done', assigned_user_ids: [], done_by_user_id: 11, done_completion_id: 900 },
  ],
});

/** @param {any} action */
const actionId = (action) => action.id;

/** `tasks: read` - der Stand, den ein Wandtablett aus DISPLAY_SCOPES hat.
 *  @param {() => any} fn */
function mitLeserecht(fn) {
  setPermissions({ admin: false, modules: { tasks: 'read' }, widgets: {}, capabilities: {} });
  try { return fn(); } finally { clearPermissions(); }
}

/** Die Seite in eine Rolle versetzen und danach sauber zuruecklassen. */
function alsRolle(scope, fn) {
  const vorher = tasks.state.user;
  tasks.state.user = scope ? { id: 4, access_scope: scope } : { id: 2 };
  try { return fn(); } finally { tasks.state.user = vorher; }
}

// --------------------------------------------------------
// Fase 1: die Teilaufgabe ist am Tablett AUCH zu tippen - ueber die
// Personenwahl (Entscheidung Gabry 2026-11-19, loest die Folgeentscheidung
// aus #1209 ein).
// --------------------------------------------------------

/** Die Seite in eine Rolle versetzen, samt Personauswahl des Geraets. */
function alsRolleMitLeuten(scope, people, fn) {
  const vorher = { user: tasks.state.user, people: tasks.state.displayPeople };
  tasks.state.user = scope ? { id: 4, access_scope: scope } : { id: 2 };
  tasks.state.displayPeople = people;
  try { return fn(); } finally {
    tasks.state.user = vorher.user;
    tasks.state.displayPeople = vorher.people;
  }
}

test('die Teilaufgabe behaelt beim Menschen ihren Haken und bekommt am Display einen Waehler', () => {
  // Der Mensch: unveraendert der direkte Haken, ohne Personenwahl.
  const alsMensch = alsRolleMitLeuten(null, [], () => tasks.renderTaskCard(AUFGABE));
  assert.match(alsMensch, /data-action="toggle-subtask"/, 'der Mensch behaelt die Checkbox');
  assert.match(alsMensch, /subtaskMarkDone/, 'und ihre Beschriftung nennt die Handlung');

  // Das Display MIT waehlbarer Person: derselbe Weg wie die Elternaufgabe,
  // derselbe Waehler - aber KEIN zweiter Schreibweg ohne Person.
  const mitLeuten = alsRolleMitLeuten('display',
    [{ id: 11, display_name: 'Lea' }, { id: 12, display_name: 'Max' }],
    () => tasks.renderTaskCard(AUFGABE));
  assert.ok(!mitLeuten.includes('data-action="toggle-subtask"'),
    'am Display gibt es keinen Haken ohne Person');
  assert.match(mitLeuten, /popovertarget="subtask-doer-71"/,
    'die Zeile oeffnet die Personenwahl der Unteraufgabe');
  assert.match(mitLeuten, /data-action="pick-subtask-doer"/,
    'deren Eintraege schreiben ueber dieselbe Route mit Person');
  assert.match(mitLeuten, /data-action="pick-subtask-doer" data-id="11"/, 'Lea steht drin');
  assert.match(mitLeuten, /data-action="pick-subtask-doer" data-id="12"/, 'Max auch - die Aufgabe hat keine Zugewiesenen');
  assert.match(mitLeuten, /id="subtask-doer-71"/, 'das Panel gehoert zur Unteraufgabe');

  // OHNE waehlbare Person bleibt die Zeile ein Zustandszeichen: kein Knopf,
  // der in eine 403 liefe, und die Beschriftung nennt den Zustand.
  const ohneLeute = alsRolleMitLeuten('display', [], () => tasks.renderTaskCard(AUFGABE));
  assert.ok(!/<button[^>]*subtask-item__checkbox/.test(ohneLeute),
    'am Display ohne Person steht dort kein button');
  assert.match(ohneLeute, /subtask-item__checkbox--static/,
    'sondern das Zustandszeichen');
  const label = ohneLeute.match(/aria-label="Teller: [^"]*"/)?.[0] ?? '';
  assert.ok(!label.includes('subtaskMarkDone'),
    `am Display verspricht die Beschriftung keine Handlung, war: ${label}`);
  assert.match(label, /Teller: tasks\.status/, `sie nennt den Zustand, war: ${label}`);
});

test('am Display folgt der Waehler dem Zugewiesenen des VATERS', () => {
  // ENTSCHEIDUNG DES EIGENTUEMERS (2026-12-08): wer die grosse Aufgabe fuer
  // Francesco abschliessen darf, darf auch ihre Schritte abhaken. Die
  // Zuweisung der Zeile ist der RUECKFALL, nicht die erste Frage. Reihenfolge:
  // Vater -> Zeile -> alle (Aufgabe ohne Zustaendige gehoert allen).
  const menschen = [
    { id: 11, display_name: 'Lea' },
    { id: 12, display_name: 'Max' },
    { id: 13, display_name: 'Ada' },
  ];
  /** @param {any[]} vater @param {any[]} zeile @returns {any} */
  const karte = (vater, zeile) => ({
    ...AUFGABE,
    assigned_users: vater.map((/** @type {any} */ id) => ({ id, display_name: `P${id}` })),
    subtasks: [{ id: 71, title: 'Teller', status: 'open', assigned_user_ids: zeile }],
  });
  /** @param {any} task */
  /** @param {any} task */
  const html = (task) => alsRolleMitLeuten('display', menschen, () => tasks.renderTaskCard(task));

  // 1. Vater an EINE Person; die Zeile traegt eine ANDERE - der Vater gewinnt.
  const eins = html(karte([11], [12]));
  assert.match(eins, /data-action="pick-subtask-doer" data-id="11"/, 'Lea (Vater) steht in der Auswahl');
  assert.ok(!eins.includes('data-action="pick-subtask-doer" data-id="12"'),
    'Max (Zeile) nicht - die Zustaendigkeit steht am Vater');
  assert.ok(!eins.includes('data-action="pick-subtask-doer" data-id="13"'));

  // 2. Vater an ZWEI Personen - beide stehen da.
  const zwei = html(karte([11, 12], [13]));
  assert.match(zwei, /data-action="pick-subtask-doer" data-id="11"/);
  assert.match(zwei, /data-action="pick-subtask-doer" data-id="12"/);
  assert.ok(!zwei.includes('data-action="pick-subtask-doer" data-id="13"'));

  // 3. Vater OHNE Zugewiesene - Rueckfall auf die Zeile.
  const rueckfall = html(karte([], [13]));
  assert.match(rueckfall, /data-action="pick-subtask-doer" data-id="13"/);
  assert.ok(!rueckfall.includes('data-action="pick-subtask-doer" data-id="11"'));

  // 4. Keiner von beiden - alle waehlbaren Menschen (Verhalten wie bisher).
  const alle = html(karte([], []));
  for (const id of [11, 12, 13]) {
    assert.match(alle, new RegExp(`data-action="pick-subtask-doer" data-id="${id}"`),
      `ohne Zustaendige bleibt die ganze Liste (${id})`);
  }

  // 5. Zugewiesen, aber am Geraet NICHT waehlbar (kein tasks: write): der
  //    Waehler faellt weg, der Zustand bleibt - und NICHT die ganze Familie.
  const niemand = html(karte([99], []));
  assert.ok(!niemand.includes('data-action="pick-subtask-doer"'),
    'niemand Waehlbares: kein Waehler an der Zeile');
  assert.match(niemand, /subtask-item__checkbox--static/, 'die Zeile nennt den Zustand');
  assert.ok(!niemand.includes('data-action="pick-doer"'), 'auch am Vater keiner');
});

test('das Detailblatt folgt derselben Reihenfolge (Vater, Zeile, alle)', () => {
  const people = [
    { id: 11, display_name: 'Lea' },
    { id: 12, display_name: 'Max' },
    { id: 13, display_name: 'Ada' },
  ];
  const ctx = () => ({
    displayMode: true, displayPeople: people, users: [], currentUserId: 1,
    isAdmin: false, categories: [], container: null, onChanged: () => {},
  });
  /** @param {any[]} vater @param {any[]} zeile @returns {any} */
  const werkzeug = (vater, zeile) => ({
    ...DETAIL_TASK(),
    assigned_users: vater.map((/** @type {any} */ id) => ({ id, display_name: `P${id}` })),
    subtasks: [{ id: 71, title: 'Teller', status: 'open', assigned_user_ids: zeile }],
  });
  /** Die Personen-Eintraege des Panels, in Reihenfolge.
   *  @param {any} panel @returns {string[]} */
  const ids = (panel) => panel.childNodes
    .filter((/** @type {any} */ node) => node.tagName === 'button')
    .map((/** @type {any} */ node) => node.dataset.id);

  // 1. Vater an einer Person, Zeile an einer anderen: Vater gewinnt.
  const eins = detailAny.subtaskListNode(werkzeug([11], [12]), ctx());
  assert.deepEqual(ids(eins.childNodes[1]), ['11']);
  // Und das Menue des VATERS selbst folgt der eigenen Zuweisung.
  assert.deepEqual(detailAny.doerChoices(werkzeug([11], [12]), ctx(), false).map((/** @type {any} */ p) => p.id), [11]);

  // 2. Vater an zwei.
  const zwei = detailAny.subtaskListNode(werkzeug([11, 12], [13]), ctx());
  assert.deepEqual(ids(zwei.childNodes[1]), ['11', '12']);

  // 3. Vater ohne: Rueckfall auf die Zeile.
  const rueckfall = detailAny.subtaskListNode(werkzeug([], [13]), ctx());
  assert.deepEqual(ids(rueckfall.childNodes[1]), ['13']);

  // 4. Keiner: alle.
  const alle = detailAny.subtaskListNode(werkzeug([], []), ctx());
  assert.deepEqual(ids(alle.childNodes[1]), ['11', '12', '13']);

  // 5. Zugewiesen, aber nicht waehlbar: Zustandszeichen, kein Panel.
  const niemand = detailAny.subtaskListNode(werkzeug([99], []), ctx());
  assert.equal(niemand.childNodes.length, 1, 'kein Panel ohne waehlbare Person');
  assert.equal(niemand.childNodes[0].tagName, 'span');
  assert.equal(detailAny.doerChoices(werkzeug([99], []), ctx(), false).length, 0);
});

test('la spunta della sottoattività compare SUBITO, senza chiudere il foglio', async () => {
  // ENTSCHEIDUNG DES EIGENTUEMERS (2026-12-08): der Waehler schrieb und rief
  // `ctx.onChanged()`, aber die ZEILE im Blatt blieb offen, bis jemand die
  // Seite neu lud. Gemalt wird optimistisch (wie toggleSubtaskStatus), mit
  // Ruecknahme bei einer Absage des Servers.
  const task = /** @type {any} */ (DETAIL_TASK());
  // WIE DIE ANTWORT VON `GET /tasks/:id`: `subtasks`, aber KEINE Zaehler. Ein
  // optimistischer Zaehler startete hier frueher bei `1/undefined` (Review).
  assert.equal(task.subtask_total, undefined, 'Vorbedingung: die Antwort nennt keinen Zaehler');
  assert.equal(task.subtask_done, undefined);
  /** @type {any[]} */
  const calls = [];
  globalAny.__apiStub = {
    patch: (/** @type {string} */ path, /** @type {any} */ body) => new Promise((resolve, reject) => {
      calls.push({ path, body, resolve, reject });
    }),
  };
  /** @type {any[]} */
  const toasts = [];
  const vorherToast = globalAny.window.yuvomi.showToast;
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  let changed = 0;
  const ctx = {
    displayMode: true, displayPeople: [{ id: 11, display_name: 'Lea' }], users: [],
    currentUserId: 1, isAdmin: false, categories: [], container: null,
    onChanged: async () => { changed += 1; },
  };

  try {
    const wrap = detailAny.subtaskListNode(task, ctx);
    const row = wrap.childNodes[0];
    const panel = wrap.childNodes[1];
    /** @param {any} node */
    const istPerson = (node) => node.dataset?.id === '11';
    const item = panel.childNodes.find(istPerson);
    const pending = item.click();

    // VOR der Antwort des Servers: die Zeile ist erledigt, der Zaehler steht -
    // und zwar aus den ZEILEN abgeleitet (2 Zeilen, beide erledigt), nicht aus
    // einem Feld, das diese Antwort nicht kennt.
    assert.match(row.className, /detail-subtask--done/, 'die Zeile ist sofort erledigt gemalt');
    assert.match(row.className, /detail-subtask--static/, 'und keine Handlung mehr');
    assert.equal(row.getAttribute('role'), 'img');
    assert.equal(row.disabled, true, 'kein zweiter Tipp auf dieselbe Zeile');
    assert.equal(task.subtasks[0].status, 'done', 'der lokale Stand folgt');
    assert.equal(task.subtask_total, 2, 'das Total kommt aus den Zeilen');
    assert.equal(task.subtask_done, 2, 'und die Erledigten ebenso (kein 1/undefined)');

    calls[0].resolve({ data: { id: 71, status: 'done' } });
    await pending;

    assert.equal(changed, 1, 'ctx.onChanged() riconcilia, es annulliert die Spunta nicht');
    assert.equal(calls[0].path, '/tasks/71/status');
    assert.deepEqual(calls[0].body, { status: 'done', done_by_user_id: 11 });
    assert.match(row.className, /detail-subtask--done/, 'nach dem Erfolg bleibt sie erledigt');
    assert.equal(task.subtasks[0].status, 'done');
    assert.equal(toasts.length, 1, 'eine Quittung, kein zweiter Toast');
    assert.match(String(toasts[0].message), /tasks\.doneByToast/, 'die Quittung nennt die Person');
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
  }
});

test('una sottoattività rifiutata dal server torna indietro', async () => {
  const task = /** @type {any} */ (DETAIL_TASK());
  task.subtask_total = 2;
  task.subtask_done = 1;
  /** @type {any[]} */
  const calls = [];
  globalAny.__apiStub = {
    patch: (/** @type {string} */ path, /** @type {any} */ body) => new Promise((resolve, reject) => {
      calls.push({ path, body, resolve, reject });
    }),
  };
  /** @type {any[]} */
  const toasts = [];
  const vorherToast = globalAny.window.yuvomi.showToast;
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  let changed = 0;
  const ctx = {
    displayMode: true, displayPeople: [{ id: 11, display_name: 'Lea' }], users: [],
    currentUserId: 1, isAdmin: false, categories: [], container: null,
    onChanged: async () => { changed += 1; },
  };
  try {
    const wrap = detailAny.subtaskListNode(task, ctx);
    const row = wrap.childNodes[0];
    const panel = wrap.childNodes[1];
    /** @param {any} node */
    const istPerson = (node) => node.dataset?.id === '11';
    const pending = panel.childNodes.find(istPerson).click();
    calls[0].reject(Object.assign(new Error('nope'), { status: 403 }));
    await pending;

    assert.doesNotMatch(row.className, /detail-subtask--done/, 'die Zeile ist wieder offen');
    assert.equal(row.getAttribute('role'), null);
    assert.equal(row.disabled, false);
    assert.equal(task.subtasks[0].status, 'open');
    assert.equal(task.subtask_done, 1, 'der Zaehler steht wieder auf 1');
    assert.equal(changed, 0, 'kein Nachladen fuer einen Schreibversuch, der nicht stattfand');
    assert.equal(toasts.at(-1)?.tone, 'danger');
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
  }
});

const { createKioskRefresh } = await import('../public/components/kiosk-refresh.js');
/**
 * Der Knopf mit den Test-Haken (`reload`, `setTimeout`). EINE Stelle, damit die
 * Wall-Mode-Faelle denselben Bauteil messen wie der Produktionspfad.
 * @param {any} [options]
 * @returns {any}
 */
const createKioskRefreshForTest = (options = {}) => createKioskRefresh(options);

test('il comando di aggiornamento del kiosk riusa reloadToLatest', async () => {
  let calls = 0;
  /** @type {any} */
  let release = null;
  const pending = new Promise((resolve) => { release = resolve; });
  const button = createKioskRefreshForTest({ reload: () => { calls += 1; return pending; } });

  assert.equal(button.id, 'kiosk-refresh');
  assert.equal(button.className, 'kiosk-refresh');
  assert.equal(button.getAttribute('aria-label'), 'common.refreshInterface',
    'Beschriftung aus i18n, nicht getippt');
  assert.equal(button.getAttribute('title'), 'common.refreshInterface');
  const icon = Array.from(button.childNodes).find((/** @type {any} */ node) => node.tagName === 'i');
  assert.equal(/** @type {any} */ (icon)?.dataset.lucide, 'refresh-cw');

  const first = button.click();
  assert.equal(calls, 1, 'ein Tipp loest genau einen Reload-Weg aus');
  assert.match(button.className, /kiosk-refresh--busy/);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  // Ein zweiter Tipp waehrend des Ladens ist kein zweiter Reload.
  button.click();
  assert.equal(calls, 1);

  release('reloaded');
  await first;
  assert.doesNotMatch(button.className, /kiosk-refresh--busy/,
    'bleibt der Reload aus, wird der Knopf wieder benutzbar');
  assert.equal(button.getAttribute('aria-busy'), null);
});

test('in der Wand ist der Aktualisieren-Knopf unsichtbar, aber ein Ziel', () => {
  // BEFUND VOM MAUER-TEST (2026-12-09): die CSS-Regel
  // `[data-wall-mode] .kiosk-refresh { display: none }` blendete den Knopf
  // genau dort aus, wo er der einzige Weg zu einer frischen Shell ist. Jetzt
  // bleibt ein 44x44-Ziel; ein Tipp deckt auf, ein zweiter laedt.
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.setAttribute('data-wall-mode', '');
  try {
    let calls = 0;
    const button = createKioskRefreshForTest({ reload: () => { calls += 1; return Promise.resolve('reloaded'); } });
    assert.equal(button.getAttribute('hidden'), null, 'das NODE ist da - es ist das Ziel');
    assert.match(button.className, /kiosk-refresh--concealed/, 'unsichtbar, aber treffbar');
    assert.doesNotMatch(button.className, /kiosk-refresh--revealed/);
    assert.equal(calls, 0, 'Vorbedingung: noch kein Reload');

    // (b) EIN Tipp deckt auf und laedt NICHT.
    button.click();
    assert.equal(calls, 0, 'der Aufdeck-Tipp laedt nichts');
    assert.match(button.className, /kiosk-refresh--revealed/, 'jetzt sichtbar');
    assert.doesNotMatch(button.className, /kiosk-refresh--concealed/);
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

test('der zweite Tipp in der Wand laedt genau einmal', async () => {
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.setAttribute('data-wall-mode', '');
  try {
    let calls = 0;
    const button = createKioskRefreshForTest({ reload: () => { calls += 1; return Promise.resolve('reloaded'); } });
    button.click();
    assert.equal(calls, 0);
    const pending = button.click();
    assert.equal(calls, 1, 'erst der zweite Tipp laedt');
    await pending;
    assert.doesNotMatch(button.className, /kiosk-refresh--busy/);
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

test('die Aufdeckung geht nach der Frist von selbst zurueck', () => {
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.setAttribute('data-wall-mode', '');
  /** @type {any[]} */
  const timerFns = [];
  try {
    const button = createKioskRefreshForTest({
      reload: () => Promise.resolve('reloaded'),
      setTimeout: (/** @type {any} */ fn) => { timerFns.push(fn); return timerFns.length; },
      clearTimeout: () => {},
    });
    button.click();
    assert.match(button.className, /kiosk-refresh--revealed/);
    assert.equal(timerFns.length, 1, 'die Frist steht');
    timerFns[0]();
    assert.match(button.className, /kiosk-refresh--concealed/, 'danach wieder unsichtbar');
    assert.doesNotMatch(button.className, /kiosk-refresh--revealed/);
    // Und der Knopf ist wieder ein blosses Ziel: der naechste Tipp deckt auf.
    let calls = 0;
    const second = createKioskRefreshForTest({ reload: () => { calls += 1; return Promise.resolve('x'); } });
    second.click();
    assert.equal(calls, 0);
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

test('in der Wand haengt der Knopf im reservierten Platz des Fusses, nicht darueber', () => {
  // BEFUND DER ZWEITEN REVIEW (2026-12-09): das fixierte 44x44-Ziel lag UEBER
  // Fuss, Timer und "Esci" und fing deren Tipps ab. Der Platz ist jetzt ein
  // Slot in der Knopfreihe des Fusses; die Wand zeichnet ihn (dashboard.js),
  // die Shell zieht den Knopf hinein, sobald die Wand steht.
  const fs = fsRead(new URL('../public/pages/dashboard.js', import.meta.url), 'utf8');
  assert.match(fs, /<div class="wall__foot-slot" data-kiosk-refresh-slot><\/div>/,
    'die Wand reserviert den Platz im Fuss');
  const footEnd = fs.slice(fs.indexOf('<div class="wall__foot-end">'), fs.indexOf('data-kiosk-refresh-slot'));
  assert.match(footEnd, /id="wall-exit"/, 'der Slot sitzt in der Knopfreihe mit dem Ausstieg');
  const css = fsRead(new URL('../public/styles/layout.css', import.meta.url), 'utf8');
  assert.match(css, /\.kiosk-refresh--slotted \{[^}]*position: static/,
    'im Slot ist der Knopf NICHT fixiert');
  assert.match(css, /\.wall__foot-slot \{[^}]*display: inline-flex/);

  // Und die Shell zieht ihn wirklich hinein (gemessen am Aufbau, mit einem
  // nachgebauten Slot: mini-dom kennt keine Layout-Engine).
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.setAttribute('data-wall-mode', '');
  const slot = doc.createElement('div');
  slot.setAttribute('data-kiosk-refresh-slot', '');
  const vorherQuery = doc.querySelector;
  doc.querySelector = (/** @type {string} */ sel) => (sel === '[data-kiosk-refresh-slot]' ? slot : null);
  try {
    const button = createKioskRefreshForTest({ reload: () => Promise.resolve('x') });
    assert.equal(button.parentNode, slot, 'der Knopf wohnt im reservierten Platz des Fusses');
    assert.match(button.className, /kiosk-refresh--slotted/);
  } finally {
    doc.querySelector = vorherQuery;
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

test('der dritte Tipp in der Wand loest keinen zweiten Reload aus', async () => {
  // Der zweite Tipp VERBRAUCHT die Aufdeckung: danach ist der Knopf wieder
  // occult, und ein dritter Tipp deckt nur auf (er laedt nicht erneut), falls
  // die Navigation noch laeuft.
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.setAttribute('data-wall-mode', '');
  let calls = 0;
  /** @type {any} */
  let release = null;
  const pending = new Promise((resolve) => { release = resolve; });
  try {
    const button = createKioskRefreshForTest({ reload: () => { calls += 1; return pending; } });
    button.click(); // aufdecken
    assert.equal(calls, 0);
    const second = button.click(); // laden
    assert.equal(calls, 1);
    assert.doesNotMatch(button.className, /kiosk-refresh--revealed/, 'die Aufdeckung ist verbraucht');
    button.click(); // dritter Tipp: deckt nur auf
    assert.equal(calls, 1, 'kein zweiter Reload');
    assert.match(button.className, /kiosk-refresh--revealed/);
    release('reloaded');
    await second;
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

test('occult ist der Knopf nicht im Tab-Gang, aufgedeckt schon - mit Fokusring', () => {
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.setAttribute('data-wall-mode', '');
  try {
    const button = createKioskRefreshForTest({ reload: () => Promise.resolve('x') });
    assert.equal(button.getAttribute('tabindex'), '-1', 'occult wird uebersprungen');
    assert.equal(button.getAttribute('aria-hidden'), 'true', 'und ist fuer die Sprachausgabe weg');
    button.click();
    assert.equal(button.getAttribute('tabindex'), null, 'aufgedeckt ist er ein gewoehnlicher Knopf');
    assert.equal(button.getAttribute('aria-hidden'), null);
    const css = fsRead(new URL('../public/styles/layout.css', import.meta.url), 'utf8');
    assert.match(css, /\[data-wall-mode\] \.kiosk-refresh--revealed:focus-visible \{[^}]*color: var\(--color-text-primary\)/,
      'der Fokus ist sichtbar, auch in der Wand');
  } finally {
    doc.documentElement.removeAttribute('data-wall-mode');
  }
});

test('ausserhalb der Wand ist der Knopf sofort sichtbar', () => {
  const doc = /** @type {any} */ (globalThis.document);
  doc.documentElement.removeAttribute('data-wall-mode');
  let calls = 0;
  const button = createKioskRefreshForTest({ reload: () => { calls += 1; return Promise.resolve('x'); } });
  assert.doesNotMatch(button.className, /kiosk-refresh--concealed/);
  assert.doesNotMatch(button.className, /kiosk-refresh--revealed/);
  button.click();
  assert.equal(calls, 1, 'dort laedt schon der erste Tipp');
});

test('am Display faellt nur die SCHREIB-Seite der Wischgeste weg, die Lese-Seite bleibt', () => {
  // GEMESSEN AN DEN VERDRAHTETEN SEITEN. Die Wischgeste hat kein Markup, das
  // sich pruefen liesse, und ein Zaehler auf dem Aufruf beantwortet nur, DASS
  // verdrahtet wurde - nicht WELCHE Seite, und genau das ist hier die Regel.
  //
  // ZWEI ANLAEUFE STANDEN VORHER HIER, und beide waren falsch. Der erste
  // zaehlte `addEventListener` auf der Liste und war in BEIDEN Rollen null,
  // weil `wireSwipeRows` an den einzelnen Zeilen haengt. Der zweite zaehlte
  // den Aufruf und verlangte am Display null - er war gruen, als die Geste
  // dort KOMPLETT wegfiel, und hat damit uebersehen, dass mit der Schreib-Seite
  // auch das Oeffnen der Detailansicht verschwand: reines Lesen, das ein
  // Display ueberall sonst darf.
  const liste = () => ({ querySelectorAll: () => [], querySelector: () => null, addEventListener() {} });

  const amDisplay = alsRolle('display', () => tasks.wireSwipeGestures({ querySelector: liste }));
  assert.equal(amDisplay.leading, null, 'am Display keine Schreib-Seite');
  assert.ok(amDisplay.trailing, 'aber die Lese-Seite bleibt - sie oeffnet nur die Detailansicht');

  const alsMensch = alsRolle(null, () => tasks.wireSwipeGestures({ querySelector: liste }));
  assert.ok(alsMensch.leading, 'beim Menschen bleiben beide Seiten');
  assert.ok(alsMensch.trailing);
});

// --------------------------------------------------------
// Die Darstellung dahinter - ein Guard, weil CSS still versagt
// --------------------------------------------------------

const { eachRule } = await import('./css-rules.js');
const { readFileSync } = await import('node:fs');
const TASKS_CSS = readFileSync(new URL('../public/styles/tasks.css', import.meta.url), 'utf8');

/** Die Regeln zu einem Selektor, in Quellreihenfolge, mit ihrer At-Kette. */
function regelnFuer(muster) {
  const out = [];
  let n = 0;
  for (const regel of eachRule(TASKS_CSS)) {
    n += 1;
    if (muster.test(regel.selector)) out.push({ ...regel, nr: n });
  }
  return out;
}

test('das Zustandszeichen steht dort, wo es die Basisregeln ueberhaupt schlagen kann', () => {
  // WARUM DAS EIN EIGENER FALL IST. Die drei Regeln haben DIESELBE
  // Spezifitaet wie die Basisregeln der Checkbox. Stehen sie davor, verlieren
  // sie nach Quellreihenfolge - und zwar lautlos: das Markup stimmt, die Regel
  // existiert, und der Kasten sieht trotzdem weiter aus wie ein Knopf. Genau
  // das ist beim ersten Anlauf passiert, als der Block versehentlich in der
  // `prefers-reduced-motion`-Abfrage landete. Ein Guard auf die POSITION ist
  // hier die einzige Messung, die das findet.
  const basis = regelnFuer(/^\.subtask-item__checkbox(:hover|::before)?$/);
  // NUR die Regeln mit EINER Klasse. Genau sie haengen an der Position - und
  // nur um sie geht es hier. Der Ausdruck stand einmal offener
  // (`/\.subtask-item__checkbox--static/`) und fing damit auch die
  // Kombinations-Regel darunter, die ihre Wirkung ueber die Spezifitaet holt
  // und nicht ueber die Reihenfolge: er zaehlte vier statt drei und meldete
  // eine richtige Ergaenzung als Fehler (PR #1252).
  const statisch = regelnFuer(/^\.subtask-item__checkbox--static(::before)?$/);

  assert.equal(basis.length, 2, 'Basis und ::before - die Hover-Regel nimmt das Zeichen selbst aus');
  assert.equal(statisch.length, 2, 'cursor und ::before des Zustandszeichens');

  const letzteBasis = Math.max(...basis.map((r) => r.nr));
  for (const regel of statisch) {
    assert.ok(regel.nr > letzteBasis,
      `${regel.selector} muss nach den Basisregeln stehen (ist ${regel.nr}, Basis endet ${letzteBasis})`);
    // UND AUF DER BASISEBENE. In einer At-Abfrage gaelte sie nur fuer die
    // Nutzer, die deren Bedingung erfuellen - am Wandtablett haengt das an
    // niemandes Systemeinstellung.
    assert.deepEqual(regel.at, [],
      `${regel.selector} darf in keinem At-Block stehen, steht aber in ${JSON.stringify(regel.at)}`);
  }
});

test('die Hover-Reaktion nimmt das Zeichen aus, statt gegen es anzuschreiben', () => {
  // HIER STAND EINE GEGENREGEL, UND SIE WAR EINE FARBAUSSAGE.
  // `.subtask-item__checkbox--static:hover { border-color: var(--color-border) }`
  // trug (0,2,0) und schlug damit `--done` (0,1,0): beim Ueberfahren wurde der
  // gruene Rahmen einer erledigten Teilaufgabe grau - genau die Hover-Reaktion,
  // die das Zeichen nicht haben soll, nur in einer anderen Farbe (Review zu
  // PR #1252). Ein `:not()` an der Basisregel sagt stattdessen, was gemeint
  // ist, und laesst den Zustandsring in Ruhe.
  assert.equal(regelnFuer(/^\.subtask-item__checkbox--static:hover$/).length, 0,
    'keine eigene Hover-Farbe fuer das Zeichen');
  // Seit R23 (D7) ist das Zeichen der geteilte Ring (`.check-ring--sm`): die
  // Hover-Regel steht EINMAL in list-row.css und nimmt `--static` aus.
  assert.equal(regelnFuer(/^\.subtask-item__checkbox[^,]*:hover$/).length, 0, 'keine eigene Hover-Regel mehr');
  const ring = readFileSync(new URL('../public/styles/list-row.css', import.meta.url), 'utf8');
  assert.match(ring, /\.check-ring:not\(\.check-ring--static\):hover::after\s*\{/,
    'die Hover-Regel des Rings muss das Zeichen ausdruecklich ausnehmen');
});

test('kein Abhak-Zeichen animiert aus dem Stylesheet heraus', () => {
  // R18: die Quittung startet der Klick-Handler (`acknowledgeCheck`,
  // utils/ux.js). Vorher hing `check-pop` an `--done`, und zwei Gegenregeln
  // (`--done.--static { animation: none }`, dazu ein Block unter reduzierter
  // Bewegung) mussten sie dort wieder ausschalten, wo niemand etwas beruehrt
  // hatte - eine davon war schon einmal wirkungslos (Review zu PR #1252), die
  // andere schon einmal versehentlich abgetrennt (Audit F-07). Ohne die
  // Animation an der Zustandsklasse gibt es nichts mehr auszuschalten: das
  // Zeichen ist ein `span` ohne Handler, und unter reduzierter Bewegung startet
  // der Helfer nichts. Hier steht die Zusicherung fuer dieses Blatt; fuer alle
  // Blaetter haelt sie test:motion.
  const animiert = [...eachRule(TASKS_CSS)].filter((r) => /(?:^|[.\s,])\.?(?:task-status-btn|subtask-item__checkbox)/.test(r.selector)
    && /(?:^|;)\s*animation(?:-name)?\s*:\s*(?!none)/.test(r.body));
  assert.deepEqual(animiert.map((r) => r.selector), []);
});

// --------------------------------------------------------
// #1808: der Hinweis in den Einstellungen zaehlt die Bereiche auf
// --------------------------------------------------------
test('der Bereichssatz entsteht aus der Liste des Servers, in der Sprache der App verbunden', async () => {
  const { __test: seite } = await import('../public/settings/pages/admin-displays.js');
  const vorher = globalThis.__locale;
  try {
    // Der i18n-Stub gibt Schluessel zurueck: sichtbar wird also, WELCHE Namen
    // geholt werden und womit der Satz gefuellt wird - nicht der Wortlaut.
    globalThis.__locale = 'de';
    assert.equal(seite.displayAreasText(['calendar', 'tasks', 'weather']),
      'settings.displaysAreasHint' + JSON.stringify({
        areas: 'settings.apiTokenScopeModules.calendar, settings.apiTokenScopeModules.tasks und settings.apiTokenScopeModules.weather',
      }), 'die Namen sind die der Scope-Module, verbunden wie eine deutsche Aufzaehlung');
    globalThis.__locale = 'en';
    assert.match(seite.displayAreasText(['calendar', 'tasks', 'weather']), /tasks, and settings\.apiTokenScopeModules\.weather/,
      'die Verbindung folgt der App-Sprache, nicht einer festen');
    // Eine Liste mehr oder weniger aendert den Satz - es gibt keine zweite im Browser.
    assert.match(seite.displayAreasText(['rewards']), /"areas":"settings\.apiTokenScopeModules\.rewards"/);
    // Ohne Liste (alte Antwort aus dem Cache): kein halber Satz.
    assert.equal(seite.displayAreasText(undefined), '');
    assert.equal(seite.displayAreasText([]), '');
  } finally {
    globalThis.__locale = vorher;
  }
});

// --------------------------------------------------------
// #1808: der SEITENAUFBAU ruft den Leser fuer „Mir zugewiesen"
// --------------------------------------------------------
// `restoreAssignedToMe()` ist in test:task-filters und test:calendar einzeln
// gemessen. Das belegt den Leser, nicht seinen Aufruf: ein tot gestellter
// Aufruf oder die alte Zeile (`localStorage.getItem(...) === '1'`) bestuende
// beide Suiten. Hier laeuft deshalb das echte `render()` beider Seiten.
//
// DAS MINI-DOM TRAEGT DEN AUFBAU NICHT BIS ZUM ENDE - es parst kein Markup,
// und spaetere Schritte (Hoehenmessung, Periodenknopf) werfen. Das ist
// hingenommen und wird abgefangen: der Leser laeuft VOR dem ersten Zeichnen,
// gemessen wird der Zustand danach. Der Mensch steht zuerst, damit ein Aufbau,
// der kuenftig schon VOR dem Leser abbricht, hier rot wird statt still gruen.
test('der Seitenaufbau von Aufgaben und Kalender uebergeht am Display ein gespeichertes „Mir zugewiesen"', async () => {
  const { installMiniDom, MiniElement } = await import('./mini-dom.js');
  const restoreDom = installMiniDom();
  const hadWindow = 'window' in globalThis;
  const prevWindow = globalThis.window;
  globalThis.window = {
    ...(prevWindow ?? {}),
    location: { search: '', pathname: '/' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {}, removeEventListener() {},
  };
  // Jede Abfrage findet einen Knoten: die Seiten suchen nach dem, was sie eben
  // als Markup eingesetzt haben, und das Mini-DOM kennt dieses Markup nicht.
  class Wurzel extends MiniElement {
    querySelector() { return new Wurzel('div'); }
    querySelectorAll() { return []; }
  }
  const aufbauen = async (page, user) => {
    try { await page.render(new Wurzel('div'), { user }); } catch { /* siehe oben */ }
  };
  const MENSCH = { id: 1 };
  const WAND = { id: 9, access_scope: 'display' };
  const { render: renderCalendar, __test: calendar } = await import('../public/pages/calendar.js');
  const tasksPage = await import('../public/pages/tasks.js');
  const vorher = { user: tasks.state.user, currentUserId: tasks.state.currentUserId, assigned: tasks.state.filters.assigned_to };
  try {
    // Aufgaben: der Schluessel setzt die eigene Id in den Personenfilter.
    for (const [user, erwartet, text] of [
      [MENSCH, ['1'], 'Gegenfall: beim Menschen stellt der Aufbau die Wahl wieder her'],
      [WAND, [], 'am Display uebergeht der Aufbau den gespeicherten Wert'],
    ]) {
      store.clear();
      store.set('yuvomi:taskAssignedToMe', '1');
      tasks.state.filters.assigned_to = [];
      await aufbauen(tasksPage, user);
      assert.equal(tasks.state.currentUserId, user.id, 'Vorbedingung: der Aufbau hat dieses Konto uebernommen');
      assert.deepEqual(tasks.state.filters.assigned_to, erwartet, `Aufgaben: ${text}`);
    }
    // Die Gruppierung (D#2397): der Aufbau liest sie, sonst startet jede
    // Sitzung wieder bei „Kategorie". Der Leser selbst steht in test:task-filters.
    store.clear();
    store.set('yuvomi-tasks-group', 'due');
    tasks.state.groupMode = 'category';
    await aufbauen(tasksPage, MENSCH);
    assert.equal(tasks.state.groupMode, 'due', 'Aufgaben: der Aufbau stellt die gemerkte Gruppierung wieder her');
    tasks.state.groupMode = 'category';
    // Kalender: der Schluessel wird zum Zustand `assignedToMe`.
    for (const [user, erwartet, text] of [
      [MENSCH, true, 'Gegenfall: beim Menschen stellt der Aufbau die Wahl wieder her'],
      [WAND, false, 'am Display uebergeht der Aufbau den gespeicherten Wert'],
    ]) {
      store.clear();
      store.set('yuvomi:calendar:assignedToMe', '1');
      calendar.state.assignedToMe = null;
      await aufbauen({ render: renderCalendar }, user);
      assert.equal(calendar.state.currentUserId, user.id, 'Vorbedingung: der Aufbau hat dieses Konto uebernommen');
      assert.equal(calendar.state.assignedToMe, erwartet, `Kalender: ${text}`);
    }
  } finally {
    store.clear();
    tasks.state.user = vorher.user;
    tasks.state.currentUserId = vorher.currentUserId;
    tasks.state.filters.assigned_to = vorher.assigned;
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
    restoreDom();
  }
});

// --------------------------------------------------------
// Das DETAILBLATT: dieselbe Ausnahme, eine Ebene weiter (#1209)
//
// Die Liste war gemessen, das Blatt nicht. Genau dort stand die Modulregel
// VOR der Display-Ausnahme: `isNavModuleReadOnly('tasks')` ist am Tablett
// wahr (seine Schreibwege sind benannte Routen, kein Modulrecht), und damit
// wurde die Teilaufgabe zum Zustandszeichen und die Aufgaben-Aktionen blieben
// ganz leer. Ein Tipp am Kiosk tat nichts.
// --------------------------------------------------------

test('das Detailblatt am Tablett gibt der Teilaufgabe ihre Personenwahl', () => {
  const people = [{ id: 11, display_name: 'Lea' }, { id: 12, display_name: 'Max' }];
  mitLeserecht(() => {
    const ctx = {
      users: [], currentUserId: 12, isAdmin: false, categories: [], container: null,
      onChanged: () => {}, displayMode: true, displayPeople: people,
    };
    const wrap = detailAny.subtaskListNode(DETAIL_TASK(), ctx);
    const row = wrap.childNodes[0];
    assert.equal(row.tagName, 'button',
      'am Tablett ist die offene Zeile der Personenwaehler, kein Zustandszeichen');
    assert.equal(row.getAttribute('popovertarget'), 'detail-subtask-doer-71');
    const panel = wrap.childNodes[1];
    assert.equal(panel?.id, 'detail-subtask-doer-71',
      'das Panel liegt NEBEN der Zeile - ein popovertarget ohne Ziel tut nichts');
    // Die Eintraege tragen die Person - gelesen am DATENSATZ der Knoepfe, weil
    // mini-dom `dataset` nicht in Attribute zurueckschreibt (der Browser tut
    // es; die Zusicherung ist dieselbe).
    /** @param {any} node */
    const istKnopf = (node) => node.tagName === 'button';
    /** @param {any} node */
    const personPaar = (node) => [node.dataset.action, node.dataset.id];
    const eintraege = panel.childNodes.filter(istKnopf);
    assert.deepEqual(eintraege.map(personPaar), [
      ['pick-subtask-doer', '11'], ['pick-subtask-doer', '12'],
    ], 'die Zeile waehlt ueber dieselbe Route wie die Liste, mit Person');

    // 2026-12-09: EINE ERLEDIGTE ZEILE IST ZURUECKNEHMBAR. Sie ist ein Knopf,
    // der das Panel «Rimuovi la spunta» oeffnet - ein Fehltipp an der Wand war
    // vorher unumkehrbar. Ohne waehlbare Person bleibt sie ein Zeichen (siehe
    // der naechste Fall).
    const doneRow = wrap.childNodes[2];
    assert.equal(doneRow.tagName, 'button');
    assert.equal(doneRow.getAttribute('popovertarget'), 'detail-subtask-undo-72');
    const undoPanel = wrap.childNodes[3];
    assert.equal(undoPanel?.id, 'detail-subtask-undo-72');
    assert.match(undoPanel.outerHTML, /tasks\.undoSubtask/, 'die ausdrueckliche Stimme steht drin');
  });
});

test('ohne Display bleibt die Detailzeile bei tasks: read ein Zustandszeichen', () => {
  mitLeserecht(() => {
    const ctx = {
      users: [], currentUserId: 12, isAdmin: false, categories: [], container: null,
      onChanged: () => {}, displayMode: false, displayPeople: [],
    };
    const wrap = detailAny.subtaskListNode(DETAIL_TASK(), ctx);
    assert.equal(wrap.childNodes[0].tagName, 'span', 'der Mensch mit Leserecht bekommt keine Handlung');
    assert.equal(wrap.childNodes.length, 2, 'zwei Zeilen, kein Panel');
    assert.equal(wrap.childNodes[0].getAttribute('popovertarget'), null);
  });
});

test('niemand Waehlbares: die Detailzeile bleibt ein Zustandszeichen', () => {
  const task = /** @type {any} */ (DETAIL_TASK());
  task.subtasks = [{ id: 71, title: 'Teller', status: 'open', assigned_user_ids: [99] }];
  mitLeserecht(() => {
    const ctx = {
      users: [], currentUserId: 12, isAdmin: false, categories: [], container: null,
      onChanged: () => {}, displayMode: true, displayPeople: [{ id: 11, display_name: 'Lea' }],
    };
    const wrap = detailAny.subtaskListNode(task, ctx);
    assert.equal(wrap.childNodes[0].tagName, 'span',
      'die zugewiesene Person ist nicht waehlbar: kein Knopf, der in eine 403 liefe');
    assert.equal(wrap.childNodes.length, 1);
  });
});

test('das Detailblatt am Tablett bietet den Erledigen-Waehler der Aufgabe an', () => {
  mitLeserecht(() => {
    /** @type {any} */
    let seen = null;
    /** @param {any} options */
    const merke = (options) => { seen = options; };
    globalAny.__openDetailView = merke;
    try {
      openTaskDetail({
        task: DETAIL_TASK(), currentUserId: 12, categories: [{ key: 'household' }],
        displayMode: true, displayPeople: [{ id: 11, display_name: 'Lea' }],
      });
    } finally {
      delete globalAny.__openDetailView;
    }
    assert.ok(seen, 'die Leseansicht wurde gar nicht geoeffnet');
    /** @type {any[]} */
    const actions = seen.actions ?? [];
    const ids = actions.map(actionId);
    assert.ok(ids.includes('task-detail-done-by'),
      `am Tablett fehlt der Personenwaehler der Aufgabe, gefunden: ${ids.join(', ')}`);
    assert.ok(!ids.includes('task-detail-finish'), 'kein Statusknopf ohne Person (400 am Server)');
    assert.ok(!ids.includes('task-detail-start'), 'und kein Starten, das der Server verweigert');
  });
});

test('ein Mensch mit tasks: read bekommt im Detailblatt keine Aktionsliste', () => {
  mitLeserecht(() => {
    /** @type {any} */
    let seen = null;
    /** @param {any} options */
    const merke = (options) => { seen = options; };
    globalAny.__openDetailView = merke;
    try {
      openTaskDetail({
        task: DETAIL_TASK(), currentUserId: 12, categories: [{ key: 'household' }],
        displayMode: false, displayPeople: [],
      });
    } finally {
      delete globalAny.__openDetailView;
    }
    /** @type {any[]} */
    const actions = seen?.actions ?? [];
    const ids = actions.map(actionId);
    assert.ok(!ids.includes('task-detail-done-by'));
    assert.ok(!ids.includes('task-detail-finish'));
  });
});

test('von der Uebersicht geoeffnet bleibt ein Display ein Display', async () => {
  const people = [{ id: 11, display_name: 'Lea', can_tick_off: true }, { id: 12, display_name: 'Max', can_tick_off: true }];
  const task = /** @type {any} */ (DETAIL_TASK());
  const state = /** @type {any} */ (tasks.state);
  const doc = /** @type {any} */ (globalThis.document);
  const vorher = {
    users: state.users,
    categories: state.categories,
    displayPeople: state.displayPeople,
    user: state.user,
    currentUserId: state.currentUserId,
    isAdmin: state.isAdmin,
    sheets: doc.styleSheets,
  };
  state.users = [];
  state.categories = [];
  state.displayPeople = [];
  // Das Seiten-Blatt gilt als geladen - sonst wartet openTaskById() auf ein
  // `load`-Ereignis, das mini-dom nicht feuert.
  doc.styleSheets = [{ href: 'https://family.invalid/styles/tasks.css' }];
  /** @type {any} */
  let seen = null;
  /** @param {any} options */
  const merke = (options) => { seen = options; };
  globalAny.__openDetailView = merke;
  /** @param {string} path */
  const stubGet = async (path) => {
    if (path === `/tasks/${task.id}`) return { data: task };
    if (path === '/displays/people') return { data: people };
    return { data: null };
  };
  const stubGetWithSource = async () => ({
    data: { users: [], categories: [{ key: 'household' }], tags: [] }, fromCache: false,
  });
  globalAny.__apiStub = { get: stubGet, getWithSource: stubGetWithSource };
  setPermissions({ admin: false, modules: { tasks: 'read' }, widgets: {}, capabilities: {} });
  try {
    await openTaskById(task.id, {
      user: { id: 8, role: 'member', access_scope: 'display' }, container: null, onChanged: () => {},
    });
  } finally {
    clearPermissions();
    delete globalAny.__openDetailView;
    delete globalAny.__apiStub;
    doc.styleSheets = vorher.sheets;
    Object.assign(state, {
      users: vorher.users, categories: vorher.categories, displayPeople: vorher.displayPeople,
      user: vorher.user, currentUserId: vorher.currentUserId, isAdmin: vorher.isAdmin,
    });
  }
  assert.ok(seen, 'die Leseansicht wurde gar nicht geoeffnet');
  // Der Waehler beweist beides: `displayMode` kam aus dem uebergebenen Konto
  // (actingAsDisplay() ist auf der Uebersicht falsch) UND die Personenliste
  // wurde ueber /displays/people nachgeladen. Ohne eines von beiden faellt der
  // Knopf weg.
  /** @type {any[]} */
  const actions = seen.actions ?? [];
  const ids = actions.map(actionId);
  assert.ok(ids.includes('task-detail-done-by'),
    `von der Uebersicht geoeffnet fehlt der Personenwaehler, gefunden: ${ids.join(', ')}`);
  assert.ok(!ids.includes('task-detail-finish'), 'kein Statusknopf ohne Person');
});

test('una vista che non si aggiorna NON annulla la spunta', async () => {
  // REVIEW (2026-12-09): l'espressione stava in un solo try; un `onChanged`
  // respinto faceva tornare la riga «aperta» pur essendo il PATCH riuscito, e
  // due toast si contraddicevano. Ora: errore di scrittura = rollback; errore
  // di aggiornamento vista = avviso, spunta resta.
  const task = /** @type {any} */ (DETAIL_TASK());
  /** @type {any[]} */
  const calls = [];
  globalAny.__apiStub = {
    patch: (/** @type {any} */ path, /** @type {any} */ body) => {
      calls.push({ path, body });
      return Promise.resolve({ data: { id: 71, status: 'done' } });
    },
  };
  /** @type {any[]} */
  const toasts = [];
  const vorherToast = globalAny.window.yuvomi.showToast;
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  const vorherWarn = console.warn;
  console.warn = () => {};
  const ctx = {
    displayMode: true, displayPeople: [{ id: 11, display_name: 'Lea' }], users: [],
    currentUserId: 1, isAdmin: false, categories: [], container: null,
    onChanged: async () => { throw new Error('rete'); },
  };
  try {
    const wrap = detailAny.subtaskListNode(task, ctx);
    const row = wrap.childNodes[0];
    const panel = wrap.childNodes[1];
    /** @param {any} node */
    const istPerson = (node) => node.dataset?.id === '11';
    await panel.childNodes.find(istPerson).click();

    assert.equal(calls.length, 1, 'il PATCH e stato fatto una volta');
    assert.match(row.className, /detail-subtask--done/, 'la spunta RESTA: il server l ha accettata');
    assert.equal(task.subtasks[0].status, 'done');
    assert.equal(toasts.length, 2, 'la quittanza + un avviso, non due errori');
    assert.match(String(toasts[0].message), /tasks\.doneByToast/);
    assert.equal(toasts[1].tone, 'warning', 'aggiornamento vista = avviso, non errore');
    assert.match(String(toasts[1].message), /common\.savedReloadFailed/);
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
    console.warn = vorherWarn;
  }
});

test('la lista dipinge il RING della riga, non la voce nascosta del popover', () => {
  // REVIEW (2026-12-09): `[data-action="pick-subtask-doer"]` findet den
  // verborgenen Menueeintrag (der sichtbare Knopf traegt kein data-action), und
  // „der erste span" konnte Prioritaet oder Faelligkeit sein. Beides gemessen:
  // hier stehen absichtlich ein Priority-span VOR dem Zaehler und der
  // Menueeintrag VOR dem Ring im Baum.
  const doc = /** @type {any} */ (globalThis.document);
  const card = doc.createElement('div');
  card.className = 'task-card';
  card.dataset.taskId = '7';
  const meta = doc.createElement('div');
  const prio = doc.createElement('span');
  prio.className = 'priority-badge';
  prio.textContent = 'hoch';
  const count = doc.createElement('span');
  count.className = 'subtask-toggle__count';
  count.textContent = '1/2';
  meta.append(prio, count);
  card.appendChild(meta);

  const item = doc.createElement('div');
  item.className = 'subtask-item';
  item.dataset.subtaskId = '71';
  const menuItem = doc.createElement('button');
  menuItem.className = 'popover-menu__item';
  menuItem.dataset.action = 'pick-subtask-doer';
  menuItem.dataset.id = '11';
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'subtask-item__checkbox check-ring check-ring--sm popover-menu__trigger';
  trigger.setAttribute('popovertarget', 'subtask-doer-71');
  item.append(menuItem, trigger);
  card.appendChild(item);

  // mini-dom hat keinen Selektor-Resolver; hier wird der Baum explizit
  // verdrahtet, damit der Test die AUSWAHL misst und nicht einen Stub.
  item.closest = (/** @type {string} */ sel) => (sel === '.task-card' ? card : null);
  item.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-item__checkbox.popover-menu__trigger' ? trigger : null);
  card.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-toggle__count' ? count : null);
  const clicked = { closest: (/** @type {string} */ sel) => (sel === '.subtask-item' ? item : null) };

  const state = /** @type {any} */ (tasks.state);
  const vorherTasks = state.tasks;
  const fakeTask = {
    id: 7, subtask_total: 2, subtask_done: 1,
    subtasks: [{ id: 71, title: 'Teller', status: 'open' }],
  };
  state.tasks = [fakeTask];
  try {
    const undo = tasks.paintSubtaskDone(clicked, 71, true);
    assert.ok(undo, 'die Zeile wurde gemalt');
    assert.match(trigger.className, /check-ring--done/, 'der sichtbare RING traegt die Spunta');
    assert.match(trigger.className, /subtask-item__checkbox--static/);
    assert.equal(menuItem.className, 'popover-menu__item', 'der Menueeintrag bleibt unberuehrt');
    assert.match(item.className, /subtask-item--done/);
    assert.equal(count.textContent, '2/2', 'der Zaehler, nicht die Prioritaet');
    assert.equal(prio.textContent, 'hoch', 'die Prioritaet bleibt, wie sie war');
    assert.equal(fakeTask.subtask_done, 2);

    undo?.();
    assert.doesNotMatch(trigger.className, /check-ring--done/);
    assert.equal(count.textContent, '1/2');
    assert.equal(fakeTask.subtask_done, 1);

    // GUARD: ein Zustandszeichen (kein Knopf mit popovertarget) wird nie gemalt.
    const staticTrigger = doc.createElement('span');
    staticTrigger.className = 'subtask-item__checkbox popover-menu__trigger';
    item.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-item__checkbox.popover-menu__trigger' ? staticTrigger : null);
    assert.equal(tasks.paintSubtaskDone(clicked, 71, true), null,
      'ohne offene Zeile gibt es nichts zu malen');
  } finally {
    state.tasks = vorherTasks;
  }
});

test('das Aufklappen einer Zeile ueberlebt das Neuladen UND schlaegt die Vorgabe', () => {
  // REVIEW (2026-12-09, zweiter Durchgang): nach dem Abhaken laedt die Liste neu
  // und die eben aufgeklappte Karte fiel auf den Standard zurueck. Und mit
  // „standardmaessig aufgeklappt" verschwand ein bewusstes ZUKLAPPEN in der
  // naechsten Zeichnung. Der Zustand ist deshalb ein EXPLIZITER Wert je Zeile
  // (`true`/`false`), der die Vorgabe schlaegt.
  const state = /** @type {any} */ (tasks.state);
  const vorher = {
    tasks: state.tasks,
    overrides: state.subtaskOpenOverrides,
    byDefault: state.subtasksExpandedByDefault,
  };
  const task = {
    id: 7, title: 'Zaehne', status: 'open', priority: 'none', category: 'household',
    visibility: 'all', created_by: 1, subtask_total: 1, subtask_done: 0,
    subtasks: [{ id: 71, title: 'Teller', status: 'open' }],
  };
  state.tasks = [task];
  state.subtaskOpenOverrides = new Map();
  state.subtasksExpandedByDefault = false;
  try {
    assert.doesNotMatch(tasks.renderTaskGroups([task], 'none'), /subtask-list--visible/,
      'ohne Merker bleibt die Zeile zu');

    // Vorgabe AUS, von Hand geoeffnet: bleibt offen (auch nach einem Neuladen).
    state.subtaskOpenOverrides.set('7', true);
    const offen = tasks.renderTaskGroups([task], 'none');
    assert.match(offen, /subtask-list--visible/, 'mit Merker bleibt sie offen');
    assert.match(offen, /aria-expanded="true"/);

    // Vorgabe AN, von Hand GESCHLOSSEN: bleibt zu - das ist der neue Fall.
    state.subtasksExpandedByDefault = true;
    state.subtaskOpenOverrides.clear();
    assert.match(tasks.renderTaskGroups([task], 'none'), /subtask-list--visible/,
      'Vorbedingung: die Vorgabe oeffnet die Zeile');
    state.subtaskOpenOverrides.set('7', false);
    const zu = tasks.renderTaskGroups([task], 'none');
    assert.doesNotMatch(zu, /subtask-list--visible/, 'der explizite Zustand schlaegt die Vorgabe');
    assert.match(zu, /aria-expanded="false"/);
  } finally {
    state.tasks = vorher.tasks;
    state.subtaskOpenOverrides = vorher.overrides;
    state.subtasksExpandedByDefault = vorher.byDefault;
  }
});

test('zwei schnelle Tipps auf dieselbe Zeile sind EINE Anfrage', async () => {
  // REVIEW (2026-12-09, zweiter Durchgang): der Trigger blieb waehrend des
  // PATCH bedienbar, die Sperre schuetzte nur die Malerei. Zwei Tipps mit einem
  // Finger (am Kiosk der Normalfall) schrieben ZWEIMAL und der Zaehler sprang
  // 0/3 -> 2/3. Die Sperre haengt jetzt an der ID der Zeile.
  const doc = /** @type {any} */ (globalThis.document);
  const card = doc.createElement('div');
  card.className = 'task-card';
  card.dataset.taskId = '7';
  const count = doc.createElement('span');
  count.className = 'subtask-toggle__count';
  count.textContent = '0/3';
  card.appendChild(count);
  const item = doc.createElement('div');
  item.className = 'subtask-item';
  item.dataset.subtaskId = '71';
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'subtask-item__checkbox check-ring check-ring--sm popover-menu__trigger';
  trigger.setAttribute('popovertarget', 'subtask-doer-71');
  item.appendChild(trigger);
  card.appendChild(item);
  item.closest = (/** @type {string} */ sel) => (sel === '.task-card' ? card : null);
  item.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-item__checkbox.popover-menu__trigger' ? trigger : null);
  card.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-toggle__count' ? count : null);
  const clicked = { closest: (/** @type {string} */ sel) => (sel === '.subtask-item' ? item : null) };

  const state = /** @type {any} */ (tasks.state);
  const vorher = state.tasks;
  const fakeTask = {
    id: 7, subtask_total: 3, subtask_done: 0,
    subtasks: [{ id: 71, title: 'Teller', status: 'open' }],
  };
  state.tasks = [fakeTask];
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  let resolvePatch = null;
  globalAny.__apiStub = {
    patch: (/** @type {any} */ path, /** @type {any} */ body) => new Promise((resolve) => {
      calls.push({ path, body });
      resolvePatch = resolve;
    }),
  };
  /** @type {any[]} */
  const toasts = [];
  const vorherToast = globalAny.window.yuvomi.showToast;
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  try {
    const first = tasks.completeSubtaskFor(null, 71, 11, clicked);
    const second = tasks.completeSubtaskFor(null, 71, 11, clicked);
    assert.equal(calls.length, 1, 'der zweite Tipp oeffnet keine zweite Anfrage');
    assert.equal(await second, undefined, 'der zweite Aufruf kehrt sofort zurueck');
    assert.equal(count.textContent, '1/3', 'der Zaehler geht um EINS hoch');
    assert.equal(fakeTask.subtask_done, 1);
    assert.equal(trigger.disabled, true, 'der Ausloeser ist stumm, solange die Antwort aussteht');
    assert.equal(trigger.getAttribute('popovertarget'), null, 'und oeffnet kein Menue mehr');
    assert.equal(trigger.getAttribute('aria-disabled'), 'true');

    resolvePatch({ data: { id: 71, status: 'done' } });
    await first;
    assert.equal(calls.length, 1, 'es bleibt bei einer Anfrage');
    assert.equal(trigger.disabled, false, 'nach der Antwort ist der Ausloeser wieder bedienbar');
    assert.equal(trigger.getAttribute('popovertarget'), 'subtask-doer-71');
    assert.equal(toasts.length >= 1, true);
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
    state.tasks = vorher;
  }
});

test('eine abgelehnte Zeile kehrt in IHREN Stand zurueck, nicht auf „offen"', async () => {
  // REVIEW (2026-12-09, zweiter Durchgang): der Rueckweg setzte stur `open`.
  // Eine Zeile, die schon `in_progress` war, stand danach als „zu tun" da.
  const task = /** @type {any} */ (DETAIL_TASK());
  task.subtasks = [{ id: 71, title: 'Teller', status: 'in_progress', assigned_user_ids: [] }];
  task.subtask_total = 1;
  task.subtask_done = 0;
  /** @type {any[]} */
  const calls = [];
  globalAny.__apiStub = {
    patch: (/** @type {any} */ path, /** @type {any} */ body) => new Promise((resolve, reject) => {
      calls.push({ path, body, reject });
    }),
  };
  /** @type {any[]} */
  const toasts = [];
  const vorherToast = globalAny.window.yuvomi.showToast;
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  const ctx = {
    displayMode: true, displayPeople: [{ id: 11, display_name: 'Lea' }], users: [],
    currentUserId: 1, isAdmin: false, categories: [], container: null,
    onChanged: async () => {},
  };
  try {
    const wrap = detailAny.subtaskListNode(task, ctx);
    const row = wrap.childNodes[0];
    const panel = wrap.childNodes[1];
    /** @param {any} node */
    const istPerson = (node) => node.dataset?.id === '11';
    const pending = panel.childNodes.find(istPerson).click();
    calls[0].reject(Object.assign(new Error('no'), { status: 403 }));
    await pending;

    assert.equal(task.subtasks[0].status, 'in_progress', 'der Stand von vorher bleibt');
    assert.equal(row.dataset.status, 'in_progress', 'die Zeile traegt wieder IHREN Stand');
    assert.doesNotMatch(row.className, /detail-subtask--done/);
    assert.equal(row.getAttribute('popovertarget'), 'detail-subtask-doer-71',
      'und ist wieder der Personenwaehler');
    assert.equal(toasts.at(-1)?.tone, 'danger');
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
  }
});

test('eine erledigte Zeile bietet am Tablet «Rimuovi la spunta» an, eine offene nicht', () => {
  // 2026-12-09: ein Fehltipp an der Wand war unumkehrbar. Der Ring der
  // erledigten Zeile oeffnet DASSELBE Panel - mit den Menschen und der
  // ausdruecklichen Stimme als Gruppe (die Trennlinie ist der Gruppenkopf,
  // weil das Zuruecknehmen eine benannte Person braucht: der Gate prueft sie).
  const menschen = [{ id: 11, display_name: 'Lea' }, { id: 12, display_name: 'Max' }];
  /** @param {string} status @returns {any} */
  const karte = (status, ticker = 11) => ({
    ...AUFGABE,
    assigned_users: [{ id: 11, display_name: 'Lea' }],
    subtasks: [{
      id: 71, title: 'Teller', status, assigned_user_ids: [11],
      // Absender UND Rechnung (Review 2026-12-09): ohne beide bietet der Kiosk
      // kein Zuruecknehmen an.
      done_by_user_id: ticker, done_completion_id: status === 'done' ? 900 + ticker : null,
    }],
  });
  /** @param {any} task */
  const html = (task) => alsRolleMitLeuten('display', menschen, () => tasks.renderTaskCard(task));

  const erledigt = html(karte('done'));
  assert.match(erledigt, /id="subtask-undo-71"/, 'das Panel der erledigten Zeile');
  assert.match(erledigt, /tasks\.undoSubtask\b/, 'die ausdrueckliche Stimme steht drin');
  assert.match(erledigt, /data-action="unpick-subtask-doer" data-id="11"/, 'und die Person, die handelt');
  assert.match(erledigt, /check-ring--done/, 'der Ring bleibt als erledigt gezeichnet');

  const offen = html(karte('open'));
  assert.ok(!offen.includes('unpick-subtask-doer'), 'eine offene Zeile bietet kein Zuruecknehmen an');
  assert.ok(!offen.includes('subtask-undo-71'));
  assert.match(offen, /data-action="pick-subtask-doer"/, 'sie bietet das Abhaken an');

  // NUR DER ABSENDER STEHT IM PANEL (Review 2026-12-09): hat Max (12)
  // abgehakt, bietet die Zeile Max an und Lea nicht; ein Absender, der am
  // Geraet gar nicht waehlbar ist, laesst die Zeile ein Zustandszeichen sein.
  const vonMax = html(karte('done', 12));
  assert.match(vonMax, /id="subtask-undo-71"/, 'das Zuruecknehmen wird angeboten');
  assert.match(vonMax, /data-action="unpick-subtask-doer" data-id="12"/, 'mit dem Absender');
  assert.ok(!vonMax.includes('data-action="unpick-subtask-doer" data-id="11"'),
    'und nicht mit einer anderen Person');
  const unbekannt = html(karte('done', 99));
  assert.ok(!unbekannt.includes('unpick-subtask-doer'),
    'Absender nicht waehlbar: kein Zuruecknehmen');
  assert.match(unbekannt, /check-ring--done/, 'die Zeile bleibt ein Zustandszeichen');
});

test('das Zuruecknehmen malt die Zeile sofort und schreibt genau einmal', async () => {
  const doc = /** @type {any} */ (globalThis.document);
  const card = doc.createElement('div');
  card.className = 'task-card';
  card.dataset.taskId = '7';
  const count = doc.createElement('span');
  count.className = 'subtask-toggle__count';
  count.textContent = '1/3';
  card.appendChild(count);
  const item = doc.createElement('div');
  item.className = 'subtask-item subtask-item--done';
  item.dataset.subtaskId = '71';
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'subtask-item__checkbox check-ring check-ring--sm check-ring--done popover-menu__trigger';
  trigger.setAttribute('popovertarget', 'subtask-undo-71');
  item.appendChild(trigger);
  card.appendChild(item);
  item.closest = (/** @type {string} */ sel) => (sel === '.task-card' ? card : null);
  item.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-item__checkbox.popover-menu__trigger' ? trigger : null);
  card.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-toggle__count' ? count : null);
  const clicked = { closest: (/** @type {string} */ sel) => (sel === '.subtask-item' ? item : null) };

  const state = /** @type {any} */ (tasks.state);
  const vorher = state.tasks;
  const fakeTask = {
    id: 7, subtask_total: 3, subtask_done: 1,
    subtasks: [{ id: 71, title: 'Teller', status: 'done' }],
  };
  state.tasks = [fakeTask];
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  let release = null;
  globalAny.__apiStub = {
    patch: (/** @type {any} */ path, /** @type {any} */ body) => new Promise((resolve) => {
      calls.push({ path, body });
      release = resolve;
    }),
  };
  const vorherToast = globalAny.window.yuvomi.showToast;
  /** @type {any[]} */
  const toasts = [];
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  try {
    const first = tasks.undoSubtaskDone(null, 71, 11, clicked);
    // ZWEI Tipps sind EINE Anfrage (dieselbe Sperre wie beim Abhaken).
    const second = tasks.undoSubtaskDone(null, 71, 11, clicked);
    assert.equal(calls.length, 1, 'eine Anfrage');
    assert.equal(await second, undefined);
    assert.deepEqual(calls[0].body, { status: 'open', previous_status: 'open', done_by_user_id: 11 });
    // SOFORT: Ring und Zaehler zeigen den zurueckgenommenen Stand.
    assert.doesNotMatch(trigger.className, /check-ring--done/);
    assert.match(item.className, /subtask-item/);
    assert.doesNotMatch(item.className, /subtask-item--done/);
    assert.equal(count.textContent, '0/3', 'der Zaehler geht um eins zurueck');
    assert.equal(fakeTask.subtask_done, 0);
    assert.equal(fakeTask.subtasks[0].status, 'open');
    assert.equal(trigger.disabled, true, 'waehrend des Schreibens stumm');

    release({ data: { id: 71, status: 'open' } });
    await first;
    assert.equal(trigger.disabled, false);
    assert.match(String(toasts.at(-1)?.message), /tasks\.undoSubtaskToast/);
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
    state.tasks = vorher;
  }
});

test('ein abgelehntes Zuruecknehmen bringt die Spunta zurueck', async () => {
  const doc = /** @type {any} */ (globalThis.document);
  const card = doc.createElement('div');
  card.className = 'task-card';
  card.dataset.taskId = '7';
  const item = doc.createElement('div');
  item.className = 'subtask-item subtask-item--done';
  item.dataset.subtaskId = '71';
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'subtask-item__checkbox check-ring check-ring--sm check-ring--done popover-menu__trigger';
  trigger.setAttribute('popovertarget', 'subtask-undo-71');
  item.appendChild(trigger);
  card.querySelector = () => null;
  item.closest = (/** @type {string} */ sel) => (sel === '.task-card' ? card : null);
  item.querySelector = (/** @type {string} */ sel) => (sel === '.subtask-item__checkbox.popover-menu__trigger' ? trigger : null);
  const clicked = { closest: (/** @type {string} */ sel) => (sel === '.subtask-item' ? item : null) };

  const state = /** @type {any} */ (tasks.state);
  const vorher = state.tasks;
  const fakeTask = { id: 7, subtask_total: 3, subtask_done: 1, subtasks: [{ id: 71, title: 'Teller', status: 'done' }] };
  state.tasks = [fakeTask];
  globalAny.__apiStub = {
    patch: () => Promise.reject(Object.assign(new Error('no'), { status: 403 })),
  };
  const vorherToast = globalAny.window.yuvomi.showToast;
  /** @type {any[]} */
  const toasts = [];
  globalAny.window.yuvomi.showToast = (/** @type {any} */ message, /** @type {any} */ tone) => toasts.push({ message, tone });
  try {
    await tasks.undoSubtaskDone(null, 71, 11, clicked);
    assert.match(trigger.className, /check-ring--done/, 'die Spunta ist wieder da');
    assert.match(item.className, /subtask-item--done/);
    assert.equal(fakeTask.subtasks[0].status, 'done');
    assert.equal(toasts.at(-1)?.tone, 'danger', 'mit einer klaren Meldung');
  } finally {
    delete globalAny.__apiStub;
    globalAny.window.yuvomi.showToast = vorherToast;
    state.tasks = vorher;
  }
});
