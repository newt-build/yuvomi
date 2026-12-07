/**
 * Modul: Nicht-menschliche Rolle „Agente" (Family #49)
 * Zweck: Die eine Client-Fassung der Grenze zwischen Menschen und Agenten.
 *
 * Der Server entscheidet, wer in einer Personenliste steht (`householdMemberSql`
 * schliesst Agenten aus) und wer schreiben darf. Der Client braucht daneben nur
 * zwei Dinge: die stabile Rolle und die Beschriftung eines Agenten, der in einem
 * bereits sichtbaren Datensatz als AKTOR steht ("Leo · Agente"). Beides steht
 * hier einmal, damit Verwalten, Verlauf und Detailansicht nicht drei Fassungen
 * derselben Regel fuehren.
 *
 * Ein Agent ist KEIN Recht: `settings.familyRoleAgent` ist eine Bezeichnung,
 * keine Freigabe. Was er tun darf, entscheidet die Rechte-Matrix (Standard:
 * nichts, siehe server/permissions.js).
 */

export const AGENT_FAMILY_ROLE = 'agent';

/** Rollen, die ein Mensch tragen kann. Einladungen und Gastprofile nutzen diese. */
export const HUMAN_FAMILY_ROLES = Object.freeze([
  'dad', 'mom', 'parent', 'child', 'grandparent', 'relative', 'other',
]);

/** Rollen, die die administrative Mitgliederverwaltung anbietet (Mensch + Agent). */
export const MEMBER_FAMILY_ROLES = Object.freeze([...HUMAN_FAMILY_ROLES, AGENT_FAMILY_ROLE]);

/**
 * Ist diese Familienrolle die nicht-menschliche?
 * @param {string} role
 */
function isAgentRole(role) {
  return role === AGENT_FAMILY_ROLE;
}

/**
 * Der angezeigte Name eines Aktors. Nur fuer Datensaetze, die der Leser schon
 * sehen darf: die Rolle sagt hier, WIE die handelnde Identitaet heisst, nicht
 * dass ein Agent in irgendeiner Personenliste erscheinen soll.
 *
 * @param {string} name        gespeicherter Anzeigename
 * @param {string} familyRole  family_role der handelnden Zeile
 * @param {(key: string) => string} t  Uebersetzer der Oberflaeche
 * @returns {string}
 */
export function agentActorLabel(name, familyRole, t) {
  const shown = String(name || '');
  if (!shown || !isAgentRole(familyRole)) return shown;
  return `${shown} · ${t('settings.familyRoleAgent')}`;
}
