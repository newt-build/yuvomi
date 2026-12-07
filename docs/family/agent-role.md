# Familienrolle „Agente" (Family #49)

Ein Agent ist ein **nicht-menschliches Mitglied** des Haushalts (Leo, Yoshi) -
kein neues Recht und kein neuer Administrator. Die Rolle `agent` steht im
bestehenden Feld `users.family_role`; die italienische Oberflaeche nennt sie
„Agente", die uebrigen Sprachen folgen `settings.familyRoleAgent`.

## Vertrag

- `agent` ist ein stabiler, additiver Wert. Bestehende Rollen
  (`dad`, `mom`, `parent`, `child`, `grandparent`, `relative`, `other`) und
  unbekannte historische Werte werden **nicht** umgeschrieben.
- Die Rolle vergibt **nichts**: `resolvePermissions()` startet fuer Agenten auf
  `none` in allen Modulen, Widgets **und Capabilities** - auch bei den sieben
  Capabilities, die fuer Menschen einen `allow`-Default tragen. Was ein Agent
  darf, steht als ausdrueckliche Zeile im Rollenprofil (`role: agent`) oder als
  Mitglied-Override; ohne diese Zeile bleibt es bei nichts. Die Rechte-Matrix
  zeigt denselben Agenten-Standard und keine falschen Deviaton-Chips.
- Agenten sind **keine Haushaltsmitglieder** im Sinne von
  `householdMemberSql()`. Damit fallen sie aus jeder Personenliste, jedem
  Picker, jeder Zuweisung/Teilnahme und aus `/displays/people`; `newNonMembers()`
  weist eine direkt uebermittelte Agenten-ID in denselben Schreibrouten ab.
- Ein Agent ist kein Systemadministrator. `POST/PATCH /auth/users` lehnt
  `family_role: agent` zusammen mit `system_admin: true` mit
  `400 agent_not_admin` ab; zusaetzlich verbietet der CHECK der Migration 296
  die Kombination direkt in der Datenbank (INSERT und UPDATE). Der Resolver und
  die Request-Rolle sind fail-closed, falls eine manipulierte Datenbankzeile
  trotzdem beide Merkmale traegt.
- Ein gespeicherter alter Verweis bleibt speicherbar (das `stored`-Verhalten von
  `newNonMembers()`): nichts wird beim Rollenwechsel still entfernt. Es gibt
  keine Datenmigration und keinen Backfill.

## Erlaubter administrativer Weg (Leo und Yoshi)

Nur **ein Administrator** in der Benutzerverwaltung:

1. `POST /api/v1/auth/users` (oder das Formular „Mitglied hinzufuegen") mit
   `family_role: "agent"` und einer eigenen Identitaet anlegen. Zwei getrennte
   Konten, z. B. `leo` und `yoshi`; keine Umbenennung eines Menschen und keine
   erfundene E-Mail.
2. Rolle spaeter mit `PATCH /api/v1/auth/users/:id` aendern; die Verwaltung
   zeigt den Wert als „Agente" und `is_household_member: false`.
3. Fuer den Agenten ausdruecklich ein API-Token ueber den bestehenden
   Admin-Tokenweg ausstellen (oder die noetigen Modulrechte im Rollenprofil
   `agent`/als Mitglied-Override setzen).

### Vorbereitung ohne Zugang (`provision: disabled-agent`)

Fuer zwei getrennte, noch nicht aktive Agenten-Identitaeten gibt es einen
ausdruecklichen Admin-Schritt im bestehenden Mitgliederweg; er ist kein
Aktivierungs- und kein Credential-Weg:

- In der Mitgliederverwaltung `Mitglied hinzufuegen` den Schalter
  „Predisponi agente disabilitato" einschalten. Das Formular setzt die
  Familienrolle auf „Agente", blendet Passwort, SSO, Telefon, E-Mail, Geburtstag
  und Systemadmin aus und schickt `provision: "disabled-agent"`.
- API-Aequivalent (nur mit einer Admin-Sitzung/Admin-Token):

  ```http
  POST /api/v1/auth/users
  Content-Type: application/json

  { "username": "leo", "display_name": "Leo",
    "family_role": "agent", "provision": "disabled-agent" }
  ```

  und dasselbe mit einem zweiten, eindeutigen `username`/`display_name`.
  Kein `password`, kein `sso_only`, keine E-Mail/Telefon/Geburtstag, kein
  `system_admin`/`role`: der Server weist solche Kombinationen mit 400 ab.
  Ein bereits verwendeter Benutzername oder Anzeigename (auch case-insensitiv
  oder gekreuzt) endet mit 409; bestehende Konten werden nie umbenannt,
  umgewidmet oder reaktiviert.

Der Server schreibt `family_role='agent'`, `role='member'`, einen eigenen
unbrauchbaren Platzhalter (`$agent$`, nicht `$oidc$` und nicht `$display$`) und
deaktiviert die Zeile in **derselben Transaktion** ueber
`deactivateAccount()`/`deactivate()` (`services/user-removal.js`). Es entstehen
keine `access_permissions`, Kontakte, Geburtstage, Tokens, Sitzungen,
Benachrichtigungen oder Runtime-Verknuepfungen. Die Zeile ist nur in der
Admin-Benutzerverwaltung sichtbar (mit „Agente disabilitato") und bleibt aus
jedem Haushaltsroster und Picker heraus. Ein Login per Passwort, SSO, Token,
Einladung oder Session ist nicht moeglich; `canSignIn()` und
`isActiveAccount()` blockieren die Zeile.

**Aktivierung ist ausdruecklich nicht Teil dieses Schritts.** Es gibt keinen
Password-Reset, keine Assertion, keine Credential-Verwaltung und keinen
Reaktivierungsschalter. Ein spaeterer AG-52-/Release-Schritt muss eine eigene,
explizit autorisierte Aktion dafuer entwerfen; bis dahin bleibt die Zeile
disabilitiert. **Ruecknahme:** die Zeile einfach disabilitiert lassen (Default).
Wer die Vorbereitung ganz verwerfen will, kann sie ueber den bestehenden
`DELETE /api/v1/auth/users/:id` entfernen, solange noch keine geteilten Spuren
daran haengen; danach deaktiviert DELETE nur noch, es loescht keinen Verlauf.
Es gibt keine Migration, keine Schema-Aenderung und keinen Eingriff in die
Reihenfolge von Logopedia (#2; 297 bleibt dort).

Was **nicht** passiert und nicht als Nebenwirkung passieren darf:

- keine automatische Token-Ausgabe, keine Einladung, kein Hermes-/Logopedia-Link
  durch das Setzen der Rolle;
- kein Agent ueber `POST /auth/invites` (die Einladung akzeptiert nur
  `HUMAN_FAMILY_ROLES`) und kein Agent als geteilter-Ausgaben-Gast;
- keine Selbstzuweisung ueber das eigene Profil (`PATCH /auth/profile` kennt
  `family_role` nicht);
- keine Admin-Rechte aus der Rolle.

**Gate fuer die Release-Kontrollierte Einrichtung:** Der bestehende Benutzerweg
verlangt fuer ein neues Konto ein Passwort oder `sso_only: true` **mit einer
E-Mail-Adresse**; beides ist keine Garantie fuer eine deaktivierte Identitaet.
Ein Konto ohne Login/Token existiert in diesem PR nicht. Es wurde auch kein
bereits unterstuetzter Weg gefunden, der Leo/Yoshi ohne Login, Credential,
Grant oder Einladung anlegt: `POST /auth/users` verlangt Passwort oder
SSO-only+E-Mail, `POST /auth/invites` legt einen Einladungsweg an, und OIDC
provisioniert nur ueber eine echte SSO-Identitaet. Dieses PR fuehrt bewusst
keinen Bootstrap, keinen Auth-Workaround und keine "Agenten ohne Login" ein; die
Release-Lane entscheidet das vor der Aktivierung (SSO-/Passwort-Gate). Es werden
keine Konten, E-Mails oder Tokens vorab angelegt; die live-nominative
Einrichtung bleibt reversibel und ausserhalb dieses Workers.

## Betroffene Konsumenten (Auszug)

Gemeinsames Praedikat (`server/services/household-members.js`):

- `/family/members`, `/family/members/reorder`, Aufgaben-Optionen
  (`/tasks/meta/options`), Dashboard-Nutzer, Dienstplan-Mitglieder, Belohnungen
  (Teilnehmer, Standings), Kalender-/Dokument-/Budget-Personenauswahl,
  Standard-Zustaendige, Erwaehnungen/Mail-Empfaenger.
- `/displays/people` und `displayActingPerson()` (Kiosk/Pairing): Agenten sind
  keine handelbare Person und kein Assignee.
- Videogiochi: Agenten koennen nicht bewerten; eine alte Agenten-Stimme bleibt
  in `videogame_ratings` stehen, erscheint aber nicht in der Anzeige und zaehlt
  nicht in den Durchschnitt.
- Kontakt-/Geburtstags-Artefakte werden fuer neu angelegte Agenten **nicht**
  gespiegelt; ein vorhandener Kontakt/Geburtstag eines zum Agenten gemachten
  Kontos bleibt stehen (keine Loeschung).
- Gesundheits-Betreuung: ein Agent ist weder `subject_id` noch `caregiver_id`;
  die admin-Route weist ihn ab (`agent_not_person`), und alte synthetische
  Agenten-Zeilen werden aus `GET /caregivers`, `GET /caregivers/me`,
  `careAwareClause`/`writableClause`, Fasten-Grants und den Betreuer-Empfaengern
  von Medikamenten/Vorsorge herausgehalten. Der Akteur einer authentifizierten
  Schreibung bleibt die Person selbst und wird nicht durch diesen Filter ersetzt.

## Identitaet in Schreibwegen

`user_id` einer Erledigung ist der **authentifizierte** Akteur. Ein Leo-Token
schreibt als Leo; ein `done_by_user_id` benennt hoechstens eine menschliche
erledigende Person (deren Punkte), nie einen zweiten Agenten. Der Verlauf liefert
genau `person_family_role`/`user_family_role` und die vorhandenen
Erledigungsfelder; die Oberflaeche zeigt „Leo · Agente". #6 fuehrt **kein**
`actor_kind` und **kein** `reference` aus der Logopedia-Serie ein und liest sie
auch nicht. Ein Systemjob ohne Leo/Yoshi-Identitaet bleibt System (Logopedia ist
in diesem PR nicht enthalten). Es wird kein neuer Writer und keine neue
Berechtigung zum Schliessen von Aufgaben oder Anlegen von Terminen eingefuehrt:
es gelten die bestehenden Routen und Rechte.

## Migration, Mirror, Rollback

- Migration **296** (`Family role: non-human agents`) erweitert den CHECK auf
  `users.family_role` **und** verbietet per Tabellen-CHECK die Kombination
  `family_role = 'agent' AND role = 'admin'` (INSERT und UPDATE). SQLite kann
  einen CHECK nicht per `ALTER` aendern; der Lauf ist der uebliche
  CREATE+COPY+DROP+RENAME-Rebuild mit `foreignKeysOff`. Danach stellt die
  Migration alle users-Indizes und -Trigger wieder her und die Engine prueft
  `foreign_key_check`. Keine Zeile wird umgeschrieben.
- `server/db-schema-test.js` laesst den v1-Spiegel unveraendert (v1 kannte den
  Wert nicht) und traegt Migration **296** als eigenen, string-basierten
  Spiegel-Eintrag. Die echte Upgrade-Probe im Test baut zuerst einen **295**-
  Stand (mit Videogames) samt abhaengigen Zeilen und faehrt dann die echte 296;
  sie prueft alte Rollen, FK-Verweise, `foreign_key_check`, Indizes, Trigger,
  AUTOINCREMENT und die neue Admin-Sperre.
- **Rollback Daten:** additiv und ohne Backfill. Vor einem Code-Rollback die
  Agenten im neuen Stand auf eine menschliche Rolle setzen (`PATCH /auth/users`)
  oder das Backup vor dem Update zurueckspielen; Ereignisse/Akteure werden nicht
  geloescht. Ein Code-Rollback auf 295 auf einer 296-Datenbank ist wie jede
  Rueckwaertsbewegung nur ueber das Backup/die dokumentierte Release-Route
  vorgesehen (Migrationen sind einbahnig).

## Nummer und Ueberschneidung mit Logopedia (#2)

- Videogames (#3) belegt auf `main` die **295**; Agente nimmt die naechste freie
  **296**.
- Logopedia (#2) ist offen und enthaelt auf seinem alten Base ebenfalls eine
  **295** (`task_completions.reference`). Nach dem Agente-Land nimmt es die
  naechste freie Nummer (**297**) und rebast sich auf diesen Stand.
- Gemeinsame Dateien mit #2: `server/db.js`, `package.json`,
  `docs/test-suites.md`, `server/services/task-completions.js`,
  `public/components/task-detail.js`, `public/pages/tasks.js` und die
  Locale-Dateien. Keine der beiden Aenderungen wird hier in die andere
  hineingezogen.

## Nicht Teil dieses PR

- Kein Merge, kein Deploy, keine Live-Datenbank, kein Familien-Datensatz.
- Kein Logopedia-Relay und keine Aktivierung der Logopedia-Runtime.
- Keine neuen Rechte zum Schliessen von Aufgaben oder Erstellen von Terminen.
- Keine automatische Agenten-/Token-/Hermes-Einrichtung.
