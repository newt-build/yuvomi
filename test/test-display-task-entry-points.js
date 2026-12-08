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

test('am Display bietet der Waehler nur die Zugewiesenen an', () => {
  // FASE 2 (2026-11-19): hat die Zeile Zugewiesene, ist die Zuweisung die
  // Zustaendigkeit. Der Waehler zeigt nur sie; die Regel selbst haelt der
  // Server (test:display-actions), hier steht die ANZEIGE.
  const zugewiesen = {
    ...AUFGABE,
    assigned_users: [{ id: 11, display_name: 'Lea' }],
    subtasks: [{ id: 71, title: 'Teller', status: 'open', assigned_user_ids: [11] }],
  };
  const html = alsRolleMitLeuten('display',
    [{ id: 11, display_name: 'Lea' }, { id: 12, display_name: 'Max' }],
    () => tasks.renderTaskCard(zugewiesen));
  assert.match(html, /data-action="pick-doer" data-id="11"/, 'Lea steht in der Auswahl');
  assert.ok(!html.includes('data-action="pick-doer" data-id="12"'),
    'Max nicht - die Aufgabe ist Lea zugewiesen');
  assert.match(html, /data-action="pick-subtask-doer" data-id="11"/, 'die Zeile ebenso');
  assert.ok(!html.includes('data-action="pick-subtask-doer" data-id="12"'),
    'und die Unteraufgabe fragt nach IHRER Zuweisung, nicht nach der des Vaters');

  // Weicht die Zuweisung der Unteraufgabe von der der Aufgabe ab, gewinnt die
  // Zeile: sie ist die, an der getippt wird.
  const eigeneZeile = {
    ...zugewiesen,
    subtasks: [{ id: 71, title: 'Teller', status: 'open', assigned_user_ids: [12] }],
  };
  const htmlZeile = alsRolleMitLeuten('display',
    [{ id: 11, display_name: 'Lea' }, { id: 12, display_name: 'Max' }],
    () => tasks.renderTaskCard(eigeneZeile));
  assert.match(htmlZeile, /data-action="pick-subtask-doer" data-id="12"/);
  assert.ok(!htmlZeile.includes('data-action="pick-subtask-doer" data-id="11"'));

  // Kein Zugewiesener mit Schreibrecht: der Waehler faellt weg, der Zustand
  // bleibt - am Display und an der Zeile.
  const niemand = {
    ...zugewiesen,
    assigned_users: [{ id: 99, display_name: 'Gast' }],
    subtasks: [{ id: 71, title: 'Teller', status: 'open', assigned_user_ids: [99] }],
  };
  const htmlNiemand = alsRolleMitLeuten('display',
    [{ id: 11, display_name: 'Lea' }],
    () => tasks.renderTaskCard(niemand));
  assert.ok(!htmlNiemand.includes('data-action="pick-doer"'),
    'niemand Waehlbares: kein Waehler an der Aufgabe');
  assert.ok(!htmlNiemand.includes('data-action="pick-subtask-doer"'),
    'und keiner an der Zeile');
  assert.match(htmlNiemand, /task-status-btn--static/, 'der Zustandskreis steht trotzdem da');
  assert.match(htmlNiemand, /subtask-item__checkbox--static/);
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

/** @type {any} */
const detailAny = detail;
/** @type {any} */
const globalAny = globalThis;

const DETAIL_TASK = () => ({
  id: 7, title: 'Zaehne putzen', status: 'open', category: 'household',
  visibility: 'all', created_by: 1, locked: 0, archived_at: null,
  assigned_users: [], subtasks: [
    { id: 71, title: 'Teller', status: 'open', assigned_user_ids: [] },
    { id: 72, title: 'Becher', status: 'done', assigned_user_ids: [] },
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

    // Die erledigte Zeile bleibt ein Zustandszeichen - das Tablett nimmt
    // nichts zurueck - und traegt kein Panel.
    const doneRow = wrap.childNodes[2];
    assert.equal(doneRow.tagName, 'span');
    assert.equal(doneRow.getAttribute('popovertarget'), null);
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
