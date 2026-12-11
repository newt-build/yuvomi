/**
 * Modul: Die zwei Modus-Schalter im Formular "Mitglied hinzufuegen"
 * Zweck: SSO-only und die ausdrueckliche Vorbereitung einer disabilitierten
 *        Agenten-Identitaet (Family #49) halten Passwort-, Kontakt- und
 *        Rollenfelder im Einklang. Beide Regeln stehen hier, weil sie dieselben
 *        Felder anfassen und sonst als zwei Kopien im Seitenmodul lagen.
 *
 * Kein Zugang, kein Serveraufruf: die Funktionen lesen und schreiben nur das
 * Formular. Was sie ausblenden, lehnt der Server im selben Modus ebenfalls ab.
 */

/** @param {HTMLElement} container */
export function syncSsoOnlyField(container) {
  const q = (/** @type {string} */ selector) => /** @type {any} */ (container.querySelector(selector));
  const on = q('#new-member-sso-only')?.checked === true;
  const group = q('#new-member-password-group');
  const field = q('#new-member-password');
  if (group) group.hidden = on;
  if (field) {
    field.required = !on;
    if (on) field.value = '';
  }
  // Ohne Passwort ist die E-Mail der einzige Weg, auf dem die erste
  // SSO-Anmeldung dieses Konto findet - ein gleicher Benutzername verknuepft
  // bewusst nicht. Der Server weist es sonst ab; das hier sagt es vorher.
  const email = q('#new-member-email');
  if (email) email.required = on;
}

/**
 * Der explizite Vorbereitungsweg einer disabilitierten Agenten-Identitaet
 * (Family #49). Er ist NICHT der normale Agenten-Weg: kein Passwort, kein SSO,
 * keine Kontakt-/Geburtsfelder, kein Administrator. Was das Formular hier
 * ausblendet, lehnt der Server im selben Modus ebenfalls ab.
 * @param {HTMLElement} container
 */
export function syncDisabledAgentField(container) {
  const q = (/** @type {string} */ selector) => /** @type {any} */ (container.querySelector(selector));
  const on = q('#new-member-disabled-agent')?.checked === true;
  const role = q('#new-family-role');
  const sso = q('#new-member-sso-only');
  const admin = q('#new-system-admin');
  const password = q('#new-member-password');
  const email = q('#new-member-email');
  const childHint = q('#new-member-child-hint');
  const setRow = (/** @type {string} */ id, /** @type {boolean} */ hidden) => {
    const row = q(`#${id}`);
    if (row) row.hidden = hidden;
  };
  const setField = (/** @type {any} */ field, /** @type {boolean} */ disabled) => {
    if (!field) return;
    field.disabled = disabled;
    if (disabled) {
      field.value = '';
      field.required = false;
    }
  };
  const switchRow = (/** @type {any} */ element) => (element && typeof element.closest === 'function'
    ? element.closest('.form-switch')
    : null);

  if (on) {
    if (role && !role.dataset.previousRole) role.dataset.previousRole = role.value;
    if (role) { role.value = 'agent'; role.disabled = true; }
    if (sso) {
      sso.checked = false;
      sso.disabled = true;
      const row = switchRow(sso);
      if (row) row.hidden = true;
    }
    if (admin) {
      admin.checked = false;
      admin.disabled = true;
      const row = switchRow(admin);
      if (row) row.hidden = true;
    }
    setField(password, true);
    setField(email, true);
    setField(q('#new-member-phone'), true);
    setField(q('#new-member-birth-date'), true);
    for (const id of ['new-member-password-group', 'new-member-email-group',
      'new-member-phone-group', 'new-member-birth-date-group']) setRow(id, true);
    if (childHint) childHint.hidden = true;
    return;
  }

  if (role) {
    role.disabled = false;
    if (role.dataset.previousRole) {
      role.value = role.dataset.previousRole;
      delete role.dataset.previousRole;
    }
  }
  for (const element of [sso, admin]) {
    if (!element) continue;
    element.disabled = false;
    const row = switchRow(element);
    if (row) row.hidden = false;
  }
  setField(password, false);
  setField(email, false);
  setField(q('#new-member-phone'), false);
  setField(q('#new-member-birth-date'), false);
  for (const id of ['new-member-password-group', 'new-member-email-group',
    'new-member-phone-group', 'new-member-birth-date-group']) setRow(id, false);
  if (childHint) childHint.hidden = false;
  syncSsoOnlyField(container);
}
