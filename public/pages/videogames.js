/**
 * Modul: Videogiochi (Familien-Fork, 2026-12-07)
 * Zweck: Katalog der Familienspiele, Gradimento je Person, Zustand, Modi und
 *        Spielerzahl - in der App (Eltern verwalten) und am Wandtablett
 *        (Kiosk: zwei Ansichten, keine Tastatur, kein Loeschen).
 *
 * WAS HIER NICHT PASSIERT, UND DAS IST DIE REGEL: die Wunschliste. Ein
 * gekoppeltes Display bekommt sie vom Server gar nicht (die Route filtert
 * `wished`), und die Oberflaeche baut keine zweite Wahrheit daneben auf. Der
 * Admin-Teil sieht sie, weil ein Elternteil sie pflegt.
 *
 * DIE KIOSK-TABELLE IST EINE TASTATUR-FREIE FLAECHE: jede Zelle ist ein Knopf
 * (Zeile >= 56px, Trefferflaeche >= 44px), ein Tipp oeffnet die Optionen, der
 * zweite bestaetigt. Es gibt kein Eingabefeld, keine Zahl zum Tippen und keinen
 * waagerechten Bildlauf; die Spielerzahl kommt aus den vier Presets.
 */
import { api } from '/api.js';
import { t } from '/i18n.js';
import { esc } from '/utils/html.js';
import { errorSentence } from '/utils/friendly-error.js';
import { attachOverlay, dropOverlay } from '/utils/overlay-history.js';
import { closeModal, captureModalContext, confirmModal } from '/components/modal.js';
import { reloadAfterSave } from '/utils/reload-after-save.js';
import { attachSegmentIndicator } from '/utils/segment-indicator.js';
import { inertOutside } from '/utils/background-inert.js';

const ROOT = '/videogames';
const PLAYER_PRESETS = [
  { key: '1', min: 1, max: 1, label: '1' },
  { key: '2', min: 2, max: 2, label: '2' },
  { key: '3-4', min: 3, max: 4, label: '3-4' },
  { key: '5+', min: 5, max: 99, label: '5+' },
];
const STATUS_LABEL = { active: 'In corso', paused: 'In pausa', abandoned: 'Abbandonato', wished: 'Wishlist' };

const playerLabel = (game) => {
  if (game.players_min === null || game.players_max === null) return 'da completare';
  const preset = PLAYER_PRESETS.find((entry) => entry.min === game.players_min && (entry.max === game.players_max || entry.max === 99));
  return preset?.label ?? `${game.players_min}${game.players_min === game.players_max ? '' : `-${game.players_max}`}`;
};
const modeLabel = (game) => {
  if (game.casual && game.story) return 'Entrambe';
  if (game.casual) return 'Casual';
  if (game.story) return 'Storia';
  return 'da completare';
};
const ratingText = (game) => (game.rating_count ? `${game.rating_average} ★ (${game.rating_count})` : '-');

export async function render(container, context = {}) {
  const { signal } = context;
  const me = context.user ?? null;
  const isDisplay = me?.access_scope === 'display';
  const isAdmin = me?.role === 'admin';
  const state = {
    games: [],
    people: [],
    view: isDisplay ? 'covers' : 'app',
    filter: 'all',
    mode: '',
    players: '',
    q: '',
    personId: null,
    busy: false,
  };
  const alive = () => !signal?.aborted && container.isConnected;

  container.replaceChildren();
  container.insertAdjacentHTML('beforeend',
    `<div class="page-toolbar" data-composition="full"><h1 class="page-toolbar__title">${esc(t('videogames.title'))}</h1></div>
     <div class="app-page__body"><section class="vg" aria-live="polite"><p class="vg__empty">Carico i videogiochi…</p></section></div>`);
  const root = container.querySelector('.vg');

  function toast(message, tone = 'default') { window.yuvomi?.showToast?.(message, tone); }

  function readFilters() {
    const params = new URLSearchParams();
    if (state.filter === 'todo') { /* die Leiste filtert lokal */ }
    else if (state.filter !== 'all') params.set('status', state.filter);
    if (state.mode) params.set('mode', state.mode);
    if (state.players) params.set('players', state.players);
    if (state.q) params.set('q', state.q);
    return params.toString();
  }

  async function load() {
    try {
      const query = readFilters();
      const [gamesAnswer, peopleAnswer] = await Promise.all([
        api.get(`${ROOT}${query ? `?${query}` : ''}`, { signal }),
        isDisplay ? api.get('/displays/people', { signal }) : Promise.resolve({ data: [] }),
      ]);
      if (!alive()) return;
      state.games = gamesAnswer.data ?? [];
      state.people = (peopleAnswer.data ?? []).filter((person) => person.can_rate);
      if (isDisplay) {
        state.personId = state.personId ?? state.people[0]?.id ?? null;
        if (state.filter === 'all' && state.games.some((game) => game.needs_details)) state.filter = 'todo';
      }
      draw();
    } catch (error) {
      if (!alive()) return;
      root.replaceChildren();
      root.insertAdjacentHTML('beforeend', `<p class="vg__empty" role="status">${esc(errorSentence(error, 'loadError'))}</p>`);
    }
  }

  function visibleGames() {
    let games = state.games;
    // "Da completare" ist der Einstieg der TABELLE; die Copertine zeigen alles,
    // sonst verschwaende ein laufendes Spiel hinter dem Arbeitsfilter.
    if (isDisplay && state.view === 'table' && state.filter === 'todo') {
      games = games.filter((game) => game.needs_details);
    }
    return games;
  }

  function badge(game) {
    return `<span class="vg__badge vg__badge--${esc(game.status)}">${esc(STATUS_LABEL[game.status] ?? game.status)}</span>`
      + (game.story ? '<span class="vg__badge">storia</span>' : '')
      + (game.casual ? '<span class="vg__badge">casual</span>' : '')
      + (game.needs_details ? '<span class="vg__badge vg__badge--todo">da completare</span>' : '');
  }

  function gameCard(game) {
    return `<button type="button" class="vg__card" data-open="${game.id}">
      <span class="vg__title">${esc(game.title)}</span>
      <span class="vg__sub">${esc(playerLabel(game))} · ${esc(modeLabel(game))}</span>
      <span class="vg__sub">${esc(ratingText(game))}</span>
      <span class="vg__badges">${badge(game)}</span>
    </button>`;
  }

  function group(title, games) {
    return games.length
      ? `<section class="vg__group"><h2 class="vg__group-title">${esc(title)} <span class="vg__count">${games.length}</span></h2>
           <div class="vg__grid">${games.map(gameCard).join('')}</div></section>`
      : '';
  }

  function coversView() {
    const games = visibleGames();
    if (!games.length) return '<p class="vg__empty">Nessun gioco in questa vista.</p>';
    const by = (status) => games.filter((game) => game.status === status);
    return `<div class="vg__views" role="tablist" aria-label="Viste">
        <button type="button" role="tab" class="vg__view" data-view="covers" aria-selected="true">Copertine</button>
        <button type="button" role="tab" class="vg__view" data-view="table" aria-selected="false">Elenco</button>
      </div>
      ${group('In corso', by('active'))}
      ${group('In pausa', by('paused'))}
      ${by('abandoned').length ? `<section class="vg__group"><h2 class="vg__group-title">Abbandonati</h2>
        <div class="vg__strip">${by('abandoned').map((game) => `<button type="button" class="vg__chip" data-open="${game.id}">${esc(game.title)}</button>`).join('')}</div></section>` : ''}`;
  }

  function tableFilterBar() {
    const count = (filter) => (filter === 'todo'
      ? state.games.filter((game) => game.needs_details).length
      : filter === 'all' ? state.games.length : state.games.filter((game) => game.status === filter).length);
    return `<div class="vg__filters" role="tablist" aria-label="Filtro">
      ${[['todo', 'Da completare'], ['all', 'Tutti'], ['active', 'In corso'], ['paused', 'In pausa'], ['abandoned', 'Abbandonati']]
        .map(([key, label]) => `<button type="button" role="tab" class="vg__filter" data-filter="${key}" aria-selected="${state.filter === key}">${label} <span class="vg__count">${count(key)}</span></button>`).join('')}
    </div>`;
  }

  function personChooser() {
    if (!isDisplay) return '';
    if (!state.people.length) return '<p class="vg__hint">Nessuna persona con accesso ai giochi.</p>';
    const person = state.people.find((entry) => entry.id === state.personId);
    return `<div class="vg__person" role="group" aria-label="Chi sta giocando">
      ${state.people.map((entry) => `<button type="button" class="vg__person-chip" data-person="${entry.id}" aria-pressed="${entry.id === state.personId}">${esc(entry.display_name)}</button>`).join('')}
      <span class="vg__hint">${person ? `Stai agendo come ${esc(person.display_name)}` : 'Scegli chi sei'}</span>
    </div>`;
  }

  function tableView() {
    const games = visibleGames();
    if (!games.length) return `<p class="vg__empty">Nessun gioco da completare.</p>`;
    return `${personChooser()}
      <div class="vg__table" role="table" aria-label="Videogiochi">
        <div class="vg__row vg__row--head" role="row">
          <span role="columnheader">Gioco</span><span role="columnheader">Stato</span>
          <span role="columnheader">Giocatori</span><span role="columnheader">Modalità</span>
          <span role="columnheader">Voto</span>
        </div>
        ${games.map((game) => `<div class="vg__row${game.needs_details ? ' vg__row--todo' : ''}" role="row" data-row="${game.id}">
          <span class="vg__name" role="cell">${esc(game.title)}</span>
          <button type="button" class="vg__cell" role="cell" data-cell="status" data-id="${game.id}">${esc(STATUS_LABEL[game.status] ?? game.status)}</button>
          <button type="button" class="vg__cell" role="cell" data-cell="players" data-id="${game.id}">${esc(playerLabel(game))}</button>
          <button type="button" class="vg__cell" role="cell" data-cell="modes" data-id="${game.id}">${esc(modeLabel(game))}</button>
          <button type="button" class="vg__cell vg__cell--rating" role="cell" data-cell="rating" data-id="${game.id}">${esc(game.my_rating ? `${game.my_rating} ★` : '☆ vota')}</button>
        </div>`).join('')}
      </div>`;
  }

  function appView() {
    const groups = ['active', 'paused', 'abandoned'];
    const label = { active: 'In corso', paused: 'In pausa', abandoned: 'Abbandonati' };
    return `<div class="vg__toolbar">
        <input class="form-input vg__find" type="text" placeholder="Cerca un gioco" aria-label="Cerca un gioco" value="${esc(state.q)}" data-search>
        <button type="button" class="btn btn--secondary" data-mode="">Tutte</button>
        <button type="button" class="btn btn--secondary" data-mode="casual">Casual</button>
        <button type="button" class="btn btn--secondary" data-mode="story">Storia</button>
        ${isAdmin ? '<button type="button" class="btn btn--primary" data-create>Nuovo gioco</button>' : ''}
      </div>
      ${groups.map((status) => group(label[status], state.games.filter((game) => game.status === status))).join('')}
      ${isAdmin ? group('Wishlist', state.games.filter((game) => game.status === 'wished')) : ''}`;
  }

  function draw() {
    if (!alive()) return;
    root.replaceChildren();
    const body = isDisplay
      ? (state.view === 'table' ? tableFilterBar() + tableView() : coversView())
      : appView();
    root.insertAdjacentHTML('beforeend', body);
    // Die geteilte Kapsel der Reiter (DESIGN.md "Komponenten-Kanon"): beide
    // Leisten sind Segmentleisten, keine eigene Unterstreichung.
    const views = root.querySelector('.vg__views');
    if (views) attachSegmentIndicator(views, { key: 'videogames-views' });
    const filters = root.querySelector('.vg__filters');
    if (filters) attachSegmentIndicator(filters, { key: 'videogames-filters' });
    wire();
  }

  /** Die Optionen als Blatt von unten: ein Tipp oeffnet, der zweite schreibt. */
  function openOptions(game, field) {
    let releasePanel = () => {};
    const closeSheet = () => {
      releasePanel();
      panel?.remove();
      if (token != null) { dropOverlay(token); token = null; }
    };
    let token = null;
    const panel = document.createElement('div');
    panel.className = 'vg__sheet';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', `${game.title}: ${field}`);
    const options = [];
    if (field === 'status') {
      options.push(['active', 'In corso'], ['paused', 'In pausa'], ['abandoned', 'Abbandonato']);
    } else if (field === 'players') {
      for (const preset of PLAYER_PRESETS) options.push([preset.key, preset.label]);
    } else if (field === 'modes') {
      options.push(['casual', 'Casual'], ['story', 'Storia'], ['both', 'Entrambe']);
    } else if (field === 'rating') {
      for (const score of [1, 2, 3, 4, 5]) options.push([String(score), '★'.repeat(score)]);
    }
    panel.insertAdjacentHTML('beforeend', `
      <p class="vg__sheet-title">${esc(game.title)} · ${esc(field)}</p>
      <div class="vg__sheet-options">
        ${options.map(([value, label]) => `<button type="button" class="vg__option" data-value="${esc(value)}">${esc(label)}</button>`).join('')}
      </div>
      <button type="button" class="btn btn--secondary vg__sheet-close">Chiudi</button>`);
    document.body.append(panel);
    releasePanel = inertOutside(panel);
    token = attachOverlay(panel, closeSheet);
    panel.querySelector('.vg__sheet-close')?.focus();
    panel.addEventListener('click', async (event) => {
      if (event.target.closest('.vg__sheet-close')) { closeSheet(); return; }
      const button = event.target.closest('[data-value]');
      if (!button || state.busy) return;
      await applyChoice(game, field, button.dataset.value, closeSheet);
    }, { signal });
    panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeSheet(); }, { signal });
  }

  function bodyFor(field, value) {
    // AM TABLETT TRAEGT JEDE SCHREIBUNG DIE PERSON (#1209): ohne sie antwortet
    // der Server 400 und schreibt nichts. Fuer einen Menschen ist das Feld
    // Rauschen - die Route nimmt dort die Sitzung.
    const person = isDisplay ? { user_id: state.personId } : {};
    if (field === 'status') return { status: value, ...person };
    if (field === 'players') return { preset: value, ...person };
    if (field === 'modes') {
      const modes = value === 'both' ? { casual: true, story: true } : { casual: value === 'casual', story: value === 'story' };
      return { ...modes, ...person };
    }
    if (field === 'rating') return { score: Number(value), user_id: state.personId };
    return {};
  }

  function pathFor(game, field) {
    if (field === 'status') return `${ROOT}/${game.id}/status`;
    if (field === 'players') return `${ROOT}/${game.id}/players`;
    if (field === 'modes') return `${ROOT}/${game.id}/modes`;
    return `${ROOT}/${game.id}/rating`;
  }

  function methodFor(field) {
    if (field === 'status' || field === 'rating') return field === 'rating' ? 'put' : 'post';
    return 'patch';
  }

  async function applyChoice(game, field, value, closeSheet) {
    // Der Abbruch ist die einzige Aktion, die nachfragt - und er ist umkehrbar.
    if (field === 'status' && value === 'abandoned') {
      // Die EINE Handlung, die nachfragt - und sie ist umkehrbar: derselbe
      // Knopf holt das Spiel mit "In corso" zurueck.
      const sure = await confirmModal(`Abbandonare «${game.title}»?`, {
        confirmLabel: 'Abbandona', cancelLabel: 'Annulla',
      });
      if (!sure || !alive()) return;
    }
    if (field === 'rating' && (state.personId == null)) { toast('Scegli prima chi sei.', 'danger'); return; }
    const before = { ...game };
    state.busy = true;
    const payload = bodyFor(field, value);
    try {
      const answer = await api[methodFor(field)](pathFor(game, field), payload, { signal });
      const updated = answer?.data;
      if (updated?.id) {
        state.games = state.games.map((entry) => (entry.id === updated.id ? updated : entry));
      } else {
        await refreshGame(game.id);
      }
      closeSheet();
      toast('Salvato.');
      draw();
    } catch (error) {
      state.games = state.games.map((entry) => (entry.id === before.id ? before : entry));
      draw();
      toast(errorSentence(error), 'danger');
    } finally {
      state.busy = false;
    }
  }

  async function refreshGame(id) {
    const answer = await api.get(`${ROOT}/${id}`, { signal });
    if (answer?.data?.id) state.games = state.games.map((entry) => (entry.id === id ? answer.data : entry));
  }

  async function openGameSheet(game) {
    const detail = `${esc(playerLabel(game))} · ${esc(modeLabel(game))} · ${esc(ratingText(game))}`
      + (game.ratings?.length ? `<br>Voti: ${game.ratings.map((entry) => `${esc(entry.display_name)} ${entry.score}★`).join(' · ')}` : '')
      + (game.notes ? `<br><span class="vg__notes">${esc(game.notes)}</span>` : '');
    const sheet = document.createElement('div');
    sheet.className = 'vg__sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', game.title);
    let token = null;
    sheet.insertAdjacentHTML('beforeend', `
      <p class="vg__sheet-title">${esc(game.title)}</p>
      <p class="vg__sub">${detail}</p>
      <div class="vg__sheet-options">
        <button type="button" class="vg__option" data-open-cell="status">Stato: ${esc(STATUS_LABEL[game.status] ?? game.status)}</button>
        <button type="button" class="vg__option" data-open-cell="players">Giocatori: ${esc(playerLabel(game))}</button>
        <button type="button" class="vg__option" data-open-cell="modes">Modalità: ${esc(modeLabel(game))}</button>
        <button type="button" class="vg__option" data-open-cell="rating">Voto: ${esc(game.my_rating ? `${game.my_rating} ★` : 'nessuno')}</button>
      </div>
      <button type="button" class="btn btn--secondary vg__sheet-close">Chiudi</button>`);
    document.body.append(sheet);
    const releaseSheet = inertOutside(sheet);
    const close = () => { releaseSheet(); sheet.remove(); if (token != null) { dropOverlay(token); token = null; } };
    token = attachOverlay(sheet, close);
    sheet.querySelector('.vg__sheet-close')?.focus();
    sheet.addEventListener('click', (event) => {
      if (event.target.closest('.vg__sheet-close')) { close(); return; }
      const cell = event.target.closest('[data-open-cell]');
      if (!cell) return;
      close();
      openOptions(game, cell.dataset.openCell);
    }, { signal });
    sheet.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); }, { signal });
  }

  function wire() {
    root.querySelectorAll('[data-open]').forEach((button) => button.addEventListener('click', () => {
      const game = state.games.find((entry) => String(entry.id) === button.dataset.open);
      if (game) openGameSheet(game);
    }, { signal }));
    root.querySelectorAll('[data-view]').forEach((button) => button.addEventListener('click', () => {
      state.view = button.dataset.view;
      draw();
    }, { signal }));
    root.querySelectorAll('[data-filter]').forEach((button) => button.addEventListener('click', () => {
      state.filter = button.dataset.filter;
      draw();
    }, { signal }));
    root.querySelectorAll('[data-person]').forEach((button) => button.addEventListener('click', () => {
      state.personId = Number(button.dataset.person);
      draw();
    }, { signal }));
    root.querySelectorAll('[data-cell]').forEach((button) => button.addEventListener('click', () => {
      if (isDisplay && button.dataset.cell !== 'rating' && state.personId == null) {
        toast('Scegli prima chi sei.', 'danger');
        return;
      }
      const game = state.games.find((entry) => String(entry.id) === button.dataset.id);
      if (game) openOptions(game, button.dataset.cell);
    }, { signal }));
    root.querySelectorAll('[data-mode]').forEach((button) => button.addEventListener('click', () => {
      state.mode = button.dataset.mode;
      void load();
    }, { signal }));
    const search = root.querySelector('[data-search]');
    search?.addEventListener('input', () => {
      state.q = search.value.trim();
      void load();
    }, { signal });
    root.querySelector('[data-create]')?.addEventListener('click', () => openCreateModal(), { signal });
    root.querySelectorAll('[data-edit]').forEach((button) => button.addEventListener('click', () => {
      const game = state.games.find((entry) => String(entry.id) === button.dataset.edit);
      if (game) openEditModal(game);
    }, { signal }));
  }

  function formHtml(game = null) {
    const modes = { casual: game?.casual ?? true, story: game?.story ?? false };
    return `<form id="vg-form" novalidate>
      <label class="form-label vg__field">Titolo <input class="form-input" name="title" maxlength="200" required value="${esc(game?.title ?? '')}"></label>
      <div class="form-pair vg__field-row">
        <label class="form-label vg__field">Giocatori min <input class="form-input" type="number" name="players_min" min="1" max="99" value="${game?.players_min ?? ''}"></label>
        <label class="form-label vg__field">Giocatori max <input class="form-input" type="number" name="players_max" min="1" max="99" value="${game?.players_max ?? ''}"></label>
      </div>
      <fieldset class="vg__field"><legend>Modalità</legend>
        <label class="vg__check"><input type="checkbox" name="casual" ${modes.casual ? 'checked' : ''}> Casual</label>
        <label class="vg__check"><input type="checkbox" name="story" ${modes.story ? 'checked' : ''}> Storia</label>
      </fieldset>
      <label class="form-label vg__field">Note <textarea class="form-input" name="notes" rows="3" maxlength="4000">${esc(game?.notes ?? '')}</textarea></label>
      ${isAdmin ? `<label class="vg__check"><input type="checkbox" name="wishlist" ${game?.status === 'wished' ? 'checked' : ''}> Wishlist</label>` : ''}
      <p class="vg__hint" data-feedback role="status"></p>
    </form>`;
  }

  function readForm(form) {
    const values = new FormData(form);
    const min = values.get('players_min');
    const max = values.get('players_max');
    return {
      title: String(values.get('title') ?? '').trim(),
      players_min: min === '' ? null : Number(min),
      players_max: max === '' ? null : Number(max),
      casual: values.get('casual') === 'on',
      story: values.get('story') === 'on',
      notes: String(values.get('notes') ?? '').trim() || null,
      ...(isAdmin ? { wishlist: values.get('wishlist') === 'on' } : {}),
    };
  }

  async function submitForm(form, game, context) {
    const body = readForm(form);
    const feedback = form.querySelector('[data-feedback]');
    if (!body.title) { feedback.textContent = 'Il titolo è obbligatorio.'; return; }
    if (!body.casual && !body.story) { feedback.textContent = 'Scegli almeno una modalità.'; return; }
    try {
      if (game) await api.patch(`${ROOT}/${game.id}`, body, { signal });
      else await api.post(ROOT, body, { signal });
      closeModal({ force: true, context });
      // Gespeichert ist gespeichert: ein gescheitertes Nachladen ist eine
      // Aktualisierungswarnung, kein zweiter Schreibversuch.
      await reloadAfterSave(() => load());
      toast('Salvato.');
    } catch (error) {
      feedback.textContent = errorSentence(error);
    }
  }

  async function openCreateModal() {
    const { openModal, captureOpenContext, isModalContextCurrent } = await import('/components/modal.js');
    // Den Oeffnungswunsch VOR dem Warten festhalten: kam waehrend des Imports ein
    // neuerer, gehoert dieser Dialog nicht mehr dorthin.
    const context = captureOpenContext();
    if (!isModalContextCurrent(context)) return undefined;
    const modal = openModal({
      title: 'Nuovo gioco',
      content: formHtml(),
      onSave: ({ panel }) => submitForm(panel.querySelector('#vg-form'), null, captureModalContext()),
      saveLabel: 'Crea',
    });
    return modal;
  }

  async function openEditModal(game) {
    const { openModal, captureOpenContext, isModalContextCurrent } = await import('/components/modal.js');
    const context = captureOpenContext();
    if (!isModalContextCurrent(context)) return undefined;
    return openModal({
      title: 'Modifica gioco',
      content: formHtml(game),
      onSave: ({ panel }) => submitForm(panel.querySelector('#vg-form'), game, captureModalContext()),
      saveLabel: 'Salva',
      onDelete: async () => {
        await api.delete(`${ROOT}/${game.id}`, { signal });
        await reloadAfterSave(() => load());
      },
    });
  }

  await load();
  return { destroy() { signal?.throwIfAborted?.(); } };
}
