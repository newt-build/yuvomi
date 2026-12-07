/** Missioni: obiettivi con punti opzionali, e le serie condivise con i Compiti. */
import { api } from '/api.js';
import { errorSentence } from '/utils/friendly-error.js';
import { esc } from '/utils/html.js';
import { t } from '/i18n.js';
import { attachSegmentIndicator } from '/utils/segment-indicator.js';
import { reloadAfterSave } from '/utils/reload-after-save.js';

const ROOT = '/missions';
const INTENTIONS = '/intentions';
const STATE = { active: 'attivo', paused: 'in pausa', achieved: 'raggiunto', dropped: 'lasciato' };
const PERSON_KEY = 'family-missions:person';

const CADENCE = { daily: 'Ogni giorno', weekly: 'Ogni settimana', once: 'Una volta', days: 'Giorni scelti' };
const WEEKDAYS = ['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom'];
const CATEGORY = { behavioral: 'Comportamento', other: 'Altro' };

function pointsLabel(points) {
  return points === null || points === undefined ? 'solo serie' : `+${points} punti`;
}
function streakLabel(entry) {
  if (!entry) return '';
  return `serie ${entry.current} ${entry.current === 1 ? 'giorno' : 'giorni'}`;
}

export async function render(container, context) {
  const { signal } = context;
  let data, intentionsData, tab = 'today', person = Number(localStorage.getItem(PERSON_KEY)) || null;
  let busy = false, message = '', tasks = [];
  let operation = null;
  const alive = () => !signal.aborted && container.isConnected;
  const people = () => data?.people ?? [];
  const current = () => people().find(p => p.id === person) ?? people()[0] ?? null;
  const streakFor = (type, id, userId) => data.streaks.find(s => s.targetType === type && s.targetId === String(id) && s.userId === userId);
  const ruleFor = (type, id) => data.rules.find(r => r.target_type === type && r.target_id === String(id));
  const missionTitle = id => {
    const mission = data.missions.find(m => m.id === id);
    if (mission) return mission.title;
    const task = tasks.find(t => String(t.id) === String(id));
    return task ? task.title : `Compito #${id}`;
  };

  container.replaceChildren();
  container.insertAdjacentHTML('beforeend', `<div class="page-toolbar" data-composition="full"><h1 class="page-toolbar__title">Missioni</h1></div>
    <div class="app-page__body"><section class="ms" aria-live="polite">Carico le missioni…</section></div>`);
  const root = container.querySelector('.ms');

  function shell() {
    const me = current();
    return `<div class="ms__tabs" role="tablist">
        <button type="button" role="tab" data-tab="today" aria-selected="${tab === 'today'}">Oggi</button>
        <button type="button" role="tab" data-tab="series" aria-selected="${tab === 'series'}">Serie</button>
        <button type="button" role="tab" data-tab="propositi" aria-selected="${tab === 'propositi'}">Propositi</button>
      </div>
      <div class="ms__people" role="group" aria-label="Persona">${people().map(p => `<button type="button" class="ms__person" data-person="${p.id}" aria-pressed="${me?.id === p.id}">${p.avatar ? `<img src="${esc(p.avatar)}" alt="">` : '<span aria-hidden="true">●</span>'}<span>${esc(p.label)}</span></button>`).join('')}</div>
      <p class="ms__message" role="status">${esc(message)}</p>`;
  }

  function draw() {
    if (!alive() || !data) return;
    const me = current();
    root.replaceChildren();
    root.insertAdjacentHTML('beforeend', tab === 'today' ? shell() + todayView(me) : tab === 'series' ? shell() + seriesView() : shell() + propositiView(me));
    root.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => {
      tab = button.dataset.tab; message = ''; draw();
    }, { signal }));
    root.querySelectorAll('[data-person]').forEach(button => button.addEventListener('click', () => {
      person = Number(button.dataset.person);
      try { localStorage.setItem(PERSON_KEY, String(person)); } catch { /* private kiosk */ }
      draw();
    }, { signal }));
    // DIE KAPSEL GEHOERT DER GETAILTEN LEISTE (DESIGN.md "Komponenten-Kanon"):
    // `attachSegmentIndicator` zeichnet sie und beobachtet den Wechsel selbst;
    // eine eigene Unterstreichung waere ein zweiter Dialekt fuer dieselbe Sache.
    const tabs = root.querySelector('.ms__tabs');
    if (tabs) attachSegmentIndicator(tabs, { key: 'family-missions' });
    if (tab === 'today') wireToday(); else if (tab === 'series') wireSeries(); else wirePropositi();
  }

  function todayView(me) {
    if (!me) return '<p>Nessuna persona nel nucleo familiare.</p>';
    const mine = data.missions.filter(m => m.subjectIds.includes(me.id));
    const active = mine.filter(m => m.active);
    const paused = mine.filter(m => !m.active);
    return `<section class="ms__list">
      ${active.map(mission => missionCard(mission, me)).join('') || '<p class="ms__empty">Nessuna missione attiva per questa persona.</p>'}
    </section>
    <details class="ms__new"><summary>Nuova missione</summary>${missionForm(me)}</details>
    ${paused.length ? `<details class="ms__new"><summary>Missioni in pausa (${paused.length})</summary>${paused.map(m => `<div class="ms__paused"><span>${esc(m.title)}</span><button type="button" class="btn btn--secondary btn--sm" data-resume="${esc(m.id)}">Riattiva</button></div>`).join('')}</details>` : ''}`;
  }

  function missionCard(mission, me) {
    const entry = streakFor('mission', mission.id, me.id);
    const done = mission.doneToday.find(c => c.userId === me.id);
    const rule = ruleFor('mission', mission.id);
    return `<article class="ms__card ${mission.points === null ? 'ms__card--nopoints' : ''}">
      <header><h2>${esc(mission.title)}</h2><span class="ms__badge">${esc(pointsLabel(mission.points))}</span></header>
      ${mission.description ? `<p>${esc(mission.description)}</p>` : ''}
      <p class="ms__meta">${esc(CATEGORY[mission.category] ?? '')} · ${esc(CADENCE[mission.cadence] ?? '')}${mission.cadence === 'days' && mission.weekdays ? ` · ${mission.weekdays.map(d => WEEKDAYS[d - 1]).join(' ')}` : ''}</p>
      ${entry ? `<p class="ms__streak">${esc(streakLabel(entry))}${rule ? ` · bonus ${rule.bonus_points > 0 ? `${rule.bonus_points} punti` : 'solo festeggiamento'} ogni ${rule.length_days} gg` : ''}</p>` : ''}
      ${done
        ? `<button type="button" class="btn btn--secondary ms__done" data-undo="${esc(done.id)}" data-mission="${esc(mission.id)}" ${busy ? 'disabled' : ''}>Fatto ✓ · annulla</button>`
        : `<button type="button" class="btn btn--primary ms__done" data-do="${esc(mission.id)}" data-user="${me.id}" ${busy ? 'disabled' : ''}>Fatto</button>`}
      <details class="ms__rule"><summary>Serie</summary>
        <form data-rule="${esc(mission.id)}" novalidate>
          <label>Giorni <input type="number" min="2" max="365" value="${rule?.length_days ?? 5}" required></label>
          <label>Bonus punti <input type="number" min="0" max="1000" value="${rule?.bonus_points ?? 0}"></label>
          <p class="ms__hint">0 = si festeggia e basta, senza punti.</p>
          <button type="submit" class="btn btn--secondary btn--sm">${rule ? 'Aggiorna serie' : 'Attiva serie'}</button>
        </form>
        ${rule ? `<button type="button" class="btn btn--danger-outline btn--sm" data-rule-off="${esc(mission.id)}">${rule.active ? 'Metti in pausa' : 'Riattiva'} la serie</button>` : ''}
      </details>
    </article>`;
  }

  function missionForm(me) {
    return `<form class="ms__form" data-create novalidate>
      <label>Titolo <input name="title" required maxlength="200" autocomplete="off"></label>
      <label>Descrizione <textarea name="description" rows="2" maxlength="2000"></textarea></label>
      <div class="ms__row">
        <label>Categoria <select name="category"><option value="behavioral">Comportamento</option><option value="other">Altro</option></select></label>
        <label>Cadenza <select name="cadence"><option value="daily">Ogni giorno</option><option value="weekly">Ogni settimana</option><option value="once">Una volta</option><option value="days">Giorni scelti</option></select></label>
      </div>
      <fieldset class="ms__days" hidden><legend>Giorni</legend>${WEEKDAYS.map((day, index) => `<label class="ms__day"><input type="checkbox" name="weekday" value="${index + 1}">${day}</label>`).join('')}</fieldset>
      <div class="ms__row">
        <label class="ms__check"><input type="checkbox" name="withPoints"> Assegna punti</label>
        <label>Punti <input type="number" name="points" min="0" max="1000" value="5" disabled></label>
      </div>
      <fieldset class="ms__subjects"><legend>Per chi</legend>${people().map(p => `<label class="ms__check"><input type="checkbox" name="subject" value="${p.id}" ${p.id === me?.id ? 'checked' : ''}>${esc(p.label)}</label>`).join('')}</fieldset>
      <button type="submit" class="btn btn--primary">Crea missione</button>
    </form>`;
  }


  function propositiView(me) {
    const mine = (intentionsData?.intentions ?? []).filter(i => i.owner_user_id === me?.id && i.state !== 'dropped');
    const others = (intentionsData?.intentions ?? []).filter(i => i.owner_user_id !== me?.id && i.state === 'active');
    const card = intention => `<article class="ms__card ${intention.state !== 'active' ? 'ms__card--nopoints' : ''}">
      <header><h2>${esc(intention.title)}</h2><span class="ms__badge">${intention.target_type === 'mission' ? 'Missione' : 'Compito'}</span></header>
      ${intention.why ? `<p>${esc(intention.why)}</p>` : ''}
      <p class="ms__meta">${esc(intention.linkedLabel ?? 'obiettivo non più disponibile')}${intention.target_minutes ? ` · ${intention.target_minutes} min` : ''} · ${esc(STATE[ intention.state ] ?? intention.state)}</p>
      <p class="ms__streak">serie ${intention.streak.current} ${intention.streak.current === 1 ? 'giorno' : 'giorni'} · record ${intention.streak.best}</p>
      <div class="ms__row">
        ${intention.state === 'active' ? `<button type="button" class="btn btn--secondary btn--sm" data-istate="${esc(intention.id)}" data-value="paused">Pausa</button>` : ''}
        ${intention.state === 'paused' ? `<button type="button" class="btn btn--secondary btn--sm" data-istate="${esc(intention.id)}" data-value="active">Riprendi</button>` : ''}
        ${intention.state !== 'achieved' ? `<button type="button" class="btn btn--secondary btn--sm" data-istate="${esc(intention.id)}" data-value="achieved">Raggiunto</button>` : ''}
        <button type="button" class="btn btn--danger-outline btn--sm" data-istate="${esc(intention.id)}" data-value="dropped">Lascia</button>
      </div>
      <details class="ms__rule"><summary>Bersaglio</summary>
        <form data-iedit="${esc(intention.id)}" novalidate>
          <label>Minuti <input type="number" name="minutes" min="1" max="600" value="${intention.target_minutes ?? ''}" placeholder="facoltativo"></label>
          <p class="ms__hint">Cambiare il bersaglio fa ripartire la serie da oggi.</p>
          <button type="submit" class="btn btn--secondary btn--sm">Aggiorna</button>
        </form>
      </details>
    </article>`;
    return `<section class="ms__list">
      ${mine.length ? mine.map(card).join('') : '<p class="ms__empty">Nessun proposito per questa persona. Ne scrivi uno qui sotto: è tuo, non un compito assegnato.</p>'}
      ${others.length ? `<h2 class="ms__meta">Propositi degli altri</h2>${others.map(i => `<p class="ms__meta">${esc(i.owner_label)} · ${esc(i.title)} · serie ${i.streak.current}</p>`).join('')}` : ''}
    </section>
    <details class="ms__new"><summary>Nuovo proposito</summary>
      <form class="ms__form" data-icreate novalidate>
        <label>Per <select name="owner">${(intentionsData?.people ?? []).map(person => `<option value="${person.id}" ${person.id === me?.id ? 'selected' : ''}>${esc(person.label)}</option>`).join('')}</select></label>
        <label>Titolo <input name="title" required maxlength="200" placeholder="Dieci minuti di inglese al giorno"></label>
        <label>Perché <textarea name="why" rows="2" maxlength="2000" placeholder="Facoltativo"></textarea></label>
        <label>Collegato a <select name="target">${(intentionsData?.missions ?? []).map(m => `<option value="mission:${esc(m.id)}">Missione · ${esc(m.title)}</option>`).join('')}${(intentionsData?.tasks ?? []).map(t => `<option value="task:${t.id}">Compito · ${esc(t.title)}</option>`).join('')}</select></label>
        <div class="ms__row"><label>Minuti al giorno <input type="number" name="minutes" min="1" max="600" placeholder="facoltativo"></label>
        <label>Rivedere ogni (giorni) <input type="number" name="review" min="1" max="365" placeholder="facoltativo"></label></div>
        <button type="submit" class="btn btn--primary">Crea proposito</button>
      </form>
    </details>`;
  }

  function wirePropositi() {
    root.querySelectorAll('[data-istate]').forEach(button => button.addEventListener('click', async () => {
      try { await api.patch(`${INTENTIONS}/${button.dataset.istate}`, { state: button.dataset.value }, { signal }); await reloadAfterSave(() => reload('Proposito aggiornato.')); }
      catch (error) { message = errorSentence(error); if (alive()) draw(); }
    }, { signal }));
    root.querySelectorAll('[data-iedit]').forEach(form => form.addEventListener('submit', async event => {
      event.preventDefault();
      const minutes = form.querySelector('[name="minutes"]').value;
      try { await api.patch(`${INTENTIONS}/${form.dataset.iedit}`, { targetMinutes: minutes === '' ? null : Number(minutes) }, { signal }); await reloadAfterSave(() => reload('Bersaglio aggiornato: la serie riparte da oggi.')); }
      catch (error) { message = errorSentence(error); if (alive()) draw(); }
    }, { signal }));
    const form = root.querySelector('[data-icreate]');
    form?.addEventListener('submit', async event => {
      event.preventDefault();
      const values = new FormData(form);
      const [targetType, targetId] = String(values.get('target')).split(':');
      try {
        await api.post(INTENTIONS, {
          ownerUserId: Number(values.get('owner')), title: values.get('title'), why: values.get('why') || null,
          targetType, targetId, targetMinutes: values.get('minutes') === '' ? null : Number(values.get('minutes')),
          reviewAfterDays: values.get('review') === '' ? null : Number(values.get('review')),
        }, { signal });
        await reloadAfterSave(() => reload('Proposito creato.'));
      } catch (error) { message = errorSentence(error); if (alive()) draw(); }
    }, { signal });
  }

  function seriesView() {
    const rows = data.rules.map(rule => {
      const entries = data.streaks.filter(s => s.targetType === rule.target_type && s.targetId === rule.target_id);
      const best = entries.reduce((max, entry) => Math.max(max, entry.current), 0);
      return { rule, best, entries };
    });
    return `<section class="ms__list">
      ${rows.length ? rows.map(({ rule, best }) => `<article class="ms__card">
        <header><h2>${esc(missionTitle(rule.target_id))}</h2><span class="ms__badge">${rule.target_type === 'task' ? 'Compito' : 'Missione'}</span></header>
        <p class="ms__meta">Serie di ${rule.length_days} giorni · ${rule.bonus_points > 0 ? `bonus ${rule.bonus_points} punti` : 'solo festeggiamento'} · ${rule.active ? 'attiva' : 'in pausa'}</p>
        <p class="ms__streak">Serie migliore in corso: ${best}</p>
        <button type="button" class="btn btn--secondary btn--sm" data-rule-off="${esc(rule.target_type === 'mission' ? rule.target_id : rule.id)}" data-kind="${rule.target_type}">${rule.active ? 'Metti in pausa' : 'Riattiva'} regola</button>
      </article>`).join('') : '<p class="ms__empty">Nessuna serie configurata. Aggiungine una da una missione, o qui sotto per un compito.</p>'}
    </section>
    <details class="ms__new"><summary>Serie per un compito</summary>
      <form class="ms__form" data-task-rule novalidate>
        <label>Compito <select name="taskId" required>${tasks.map(task => `<option value="${task.id}">${esc(task.title)}</option>`).join('')}</select></label>
        <div class="ms__row"><label>Giorni <input type="number" name="lengthDays" min="2" max="365" value="5" required></label>
        <label>Bonus punti <input type="number" name="bonusPoints" min="0" max="1000" value="0"></label></div>
        <button type="submit" class="btn btn--secondary btn--sm">Attiva serie</button>
      </form>
    </details>`;
  }

  function wireToday() {
    root.querySelectorAll('[data-do]').forEach(button => button.addEventListener('click', () => complete(button.dataset.do, Number(button.dataset.user)), { signal }));
    root.querySelectorAll('[data-undo]').forEach(button => button.addEventListener('click', () => undo(button.dataset.mission, button.dataset.undo), { signal }));
    root.querySelectorAll('[data-resume]').forEach(button => button.addEventListener('click', () => patch(button.dataset.resume, { active: true }), { signal }));
    const form = root.querySelector('[data-create]');
    if (form) {
      const cadence = form.querySelector('[name="cadence"]');
      cadence.addEventListener('change', () => { form.querySelector('.ms__days').hidden = cadence.value !== 'days'; }, { signal });
      const withPoints = form.querySelector('[name="withPoints"]');
      withPoints.addEventListener('change', () => { form.querySelector('[name="points"]').disabled = !withPoints.checked; }, { signal });
      form.addEventListener('submit', event => { event.preventDefault(); void createMission(form); }, { signal });
    }
    root.querySelectorAll('[data-rule]').forEach(form => form.addEventListener('submit', event => {
      event.preventDefault();
      const [days, bonus] = [...form.querySelectorAll('input[type="number"]')].map(input => Number(input.value));
      void saveRule(form.dataset.rule, days, bonus, true);
    }, { signal }));
    root.querySelectorAll('[data-rule-off]').forEach(button => button.addEventListener('click', () => void toggleRule(button.dataset.ruleOff, button.dataset.kind ?? 'mission', button.textContent.includes('Riattiva')), { signal }));
  }

  function wireSeries() {
    root.querySelectorAll('[data-rule-off]').forEach(button => button.addEventListener('click', () => {
      const id = button.dataset.ruleOff;
      if (button.dataset.kind === 'task') void removeRule(id); else void removeMissionRule(id);
    }, { signal }));
    const form = root.querySelector('[data-task-rule]');
    form?.addEventListener('submit', event => {
      event.preventDefault();
      const values = new FormData(form);
      void api.post('/missions/rules', { targetType: 'task', targetId: values.get('taskId'), lengthDays: Number(values.get('lengthDays')), bonusPoints: Number(values.get('bonusPoints')) }, { signal })
        .then(() => reload('Serie del compito attivata.'))
        .catch(error => { message = errorSentence(error); draw(); });
    }, { signal });
  }

  async function reload(text = '') {
    message = text;
    await load();
    if (alive()) draw();
  }
  async function complete(missionId, userId) {
    if (busy) return;
    busy = true; message = ''; operation = null; draw();
    try { await api.post(`${ROOT}/${missionId}/completions`, { userId, operationId: crypto.randomUUID() }, { signal }); await reloadAfterSave(() => reload('Missione registrata.')); }
    catch (error) { message = errorSentence(error) || 'Non registrata.'; }
    finally { busy = false; if (alive()) draw(); }
  }
  async function undo(missionId, completionId) {
    if (busy) return;
    busy = true; draw();
    try { await api.delete(`${ROOT}/${missionId}/completions/${completionId}`, { signal }); await reloadAfterSave(() => reload('Annullata.')); }
    catch (error) { message = errorSentence(error) || 'Non annullata.'; }
    finally { busy = false; if (alive()) draw(); }
  }
  async function patch(missionId, body) {
    try { await api.patch(`${ROOT}/${missionId}`, body, { signal }); await reloadAfterSave(() => reload('Aggiornata.')); }
    catch (error) { message = errorSentence(error); if (alive()) draw(); }
  }
  async function createMission(form) {
    const values = new FormData(form);
    const body = {
      title: values.get('title'), description: values.get('description') || null,
      category: values.get('category'), cadence: values.get('cadence'),
      weekdays: values.getAll('weekday').map(Number),
      points: values.get('withPoints') ? Number(values.get('points')) : null,
      subjectIds: values.getAll('subject').map(Number),
    };
    try { await api.post(ROOT, body, { signal }); await reloadAfterSave(() => reload('Missione creata.')); }
    catch (error) { message = errorSentence(error) || 'Creazione non riuscita.'; if (alive()) draw(); }
  }
  async function saveRule(missionId, days, bonus, active) {
    try { await api.put(`${ROOT}/${missionId}/rule`, { lengthDays: days, bonusPoints: bonus, active }, { signal }); await reloadAfterSave(() => reload('Serie aggiornata.')); }
    catch (error) { message = errorSentence(error); if (alive()) draw(); }
  }
  async function toggleRule(missionId, kind, activate) {
    try {
      if (kind === 'mission') {
        const rule = ruleFor('mission', missionId);
        await api.put(`${ROOT}/${missionId}/rule`, { lengthDays: rule?.length_days ?? 5, bonusPoints: rule?.bonus_points ?? 0, active: activate }, { signal });
      }
      await reloadAfterSave(() => reload(activate ? 'Riattivata.' : 'In pausa.'));
    } catch (error) { message = errorSentence(error); if (alive()) draw(); }
  }
  async function removeMissionRule(missionId) {
    try { await api.delete(`${ROOT}/${missionId}/rule`, { signal }); await reloadAfterSave(() => reload('Regola rimossa.')); }
    catch (error) { message = errorSentence(error); if (alive()) draw(); }
  }
  async function removeRule(ruleId) {
    try { await api.delete(`${ROOT}/rules/${ruleId}`, { signal }); await reloadAfterSave(() => reload('Regola rimossa.')); }
    catch (error) { message = errorSentence(error); if (alive()) draw(); }
  }

  async function load() {
    data = await api.get(ROOT, { signal });
    intentionsData = await api.get(INTENTIONS, { signal });
    if (!person || !data.people.some(p => p.id === person)) person = data.people[0]?.id ?? null;
    try { tasks = (await api.get('/tasks?status=open&limit=100', { signal })).data ?? []; } catch { tasks = []; }
  }

  try { await load(); draw(); }
  catch (error) {
    if (!alive()) return;
    root.replaceChildren();
    const notice = document.createElement('p'); notice.setAttribute('role', 'alert'); notice.textContent = errorSentence(error) || 'Missioni non disponibili.';
    const retry = document.createElement('button'); retry.className = 'btn btn--secondary'; retry.textContent = 'Riprova';
    retry.addEventListener('click', () => void load().then(draw), { signal });
    root.append(notice, retry);
  }
}
