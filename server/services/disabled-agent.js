/**
 * Modul: Vorbereitete, disabilitierte Agenten-Identitaet (Family #49)
 * Zweck: Der Platzhalter, der ein neu angelegtes Agenten-Konto garantiert
 *        nicht anmeldbar macht, und die eine Frage dazu.
 *
 * WARUM EIN EIGENER PLATZHALTER UND NICHT `$oidc$` ODER `$display$`: jene
 * beiden Werte bedeuten etwas anderes. `$oidc$` heisst "dieses Konto meldet
 * sich ueber SSO an", `$display$` heisst "dieses Konto ist ein Wandtablett".
 * Ein vorbereiteter Agent ist keines von beidem: er ist absichtlich ohne
 * jeden Anmeldeweg. Ein eigener Wert haelt die drei Zustaende auseinander,
 * und `publicUser()` zeigt fuer ihn nicht faelschlich `sso_only: true`.
 *
 * Der Wert ist kein bcrypt-Hash. `verifyPassword()` vergleicht ihn mit
 * bcrypt und liefert false; zusaetzlich blockiert `canSignIn()` das Konto
 * ueber `deactivated_at`. Selbst wenn eine spaetere Aktivierung den Zustand
 * loest, bleibt dieser Platzhalter unbrauchbar, bis jemand ausdruecklich
 * einen echten Zugang setzt.
 */
export const DISABLED_AGENT_PASSWORD_SENTINEL = '$agent$';
