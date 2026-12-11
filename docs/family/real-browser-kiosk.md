# Wegwerf-E2E fuer das Display im echten Browser

`npm run test:real-browser-kiosk` baut den aktuellen Checkout (`npm run build`) und faehrt ihn als eigene, kurzlebige Instanz:

1. `server/index.js` bindet an einen freien **Loopback-only**-Port. Die SQLite-DB, Session, Fixture-Daten und Browserkontext liegen in einem frischen Temp-Verzeichnis. Das Kind erbt **keine** Umgebungsvariablen: es bekommt ausschliesslich die Positivliste aus `test/real-browser-kiosk-sandbox.js` (siehe [Isolation](#isolation-erlaubte-variablen-und-grenzen)).
2. Der Test legt darin einen Fantasie-Admin, ein Fantasie-Kind, ein Display namens `E2E Kiosk Prova`, eine Aufgabe und eine Unteraufgabe an.
3. Ein Chromium aus Puppeteers vorhandenem Cache/System-Fallback oeffnet `/pair`, tippt den vom Admin ausgestellten **normalen Einmal-Kopplungscode** ins App-Formular und wartet auf die normale Weiterleitung. Der Server stellt `yuvomi.display` als httpOnly-Cookie aus; kein Cookie wird fabriziert und kein Auth-Guard umgangen. Der Code steht nicht in der URL. `access_scope=display` wird anschliessend ueber `/api/v1/auth/me` nachgelesen.
4. Der Browser prueft die Wandflaeche, oeffnet `/tasks`, klappt die Aufgabe auf, waehlt die Fantasie-Person und hakt die Unteraufgabe ab. Read-back prueft die Zeilenklasse, den Zaehler `1/1` und `GET /tasks/:id` mit `status=done`.
5. Desktop wird mit 1280x800 und mobil mit 390x844 gefahren. Ohne weitere Angabe landen drei Screenshots und eine `summary.json` in einem Temp-Verzeichnis, das am Ende geloescht wird. Um die visuellen Belege zu behalten, ein ausdrueckliches Ausgabeverzeichnis angeben:

```sh
npm ci                         # Node >= 24.12, laut package.json
npm run test:real-browser-kiosk # baut den Bundle-Build vor dem Test
YUVOMI_E2E_OUTPUT_DIR="$PWD/.artifacts/kiosk-e2e" npm run test:real-browser-kiosk
```

`.artifacts/` ist gitignored. Der Test loescht **immer** den Server, Chromium-Kontext, die temporaere DB samt WAL und seine internen Temp-Dateien, auch wenn eine Assertion scheitert. Das ausdrueckliche Ausgabeverzeichnis bleibt nur fuer Screenshots und den datenarmen Bericht stehen. Der Bericht enthaelt nur Fantasie-IDs, Browser-/Viewport-Angaben und Ergebnisse; er nennt weder Cookie-Namen noch Cookie-Werte, Kopplungscode oder Serverlogs. Keine echten Familien-Daten oder Bildschirme verwenden.

## Isolation: erlaubte Variablen und Grenzen

Der Lauf ist bewusst **hermetisch gegen die Umgebung des Rechners**, auf dem er startet. Eine leere Umgebung allein war kein Beleg: mit `APPLE_CALDAV_URL`, `APPLE_USERNAME`, `APPLE_APP_SPECIFIC_PASSWORD`, `OPENWEATHER_API_KEY` oder `<SECRET>_FILE` im Elternprozess haetten die Hintergrundjobs (`server/index.js`, erster Sync nach zehn Sekunden) echte Verbindungen gezogen. Deshalb baut der Harness beide Kindumgebungen von Hand.

**Erlaubt und synthetisch gesetzt** (`KIOSK_ENV_KEYS`):

| Schluessel | Wert im Lauf |
| --- | --- |
| `PATH` | fest `/usr/local/bin:/usr/bin:/bin`, nicht geerbt |
| `HOME`, `TMPDIR`, `TMP`, `TEMP`, `XDG_*` | Ordner im Temp-Verzeichnis; der Browser hat ein eigenes Profil-HOME |
| `LANG`, `LC_ALL`, `TZ` | `C.UTF-8`, `UTC` |
| `NODE_ENV` | `development` (derselbe Zweig wie bisher) |
| `DB_PATH`, `PORT`, `BIND_ADDRESS`, `BASE_URL` | frische DB im Temp, `127.0.0.1`, freier Loopback-Port |
| `SESSION_SECRET`, `SESSION_SECURE`, `DB_ENCRYPTION_AUTO_KEY` | Zufalls-Secret des Harness, `false`, `false` |
| `BACKUP_ENABLED` | `false` (Scheduler aus) |
| `RATE_LIMIT_MAX_ATTEMPTS`, `RATE_LIMIT_WINDOW_MS` | Testwerte |
| `LOG_LEVEL`, `YUVOMI_BUILD_LAYOUT` | `error` (bzw. `info` nur fuer den Isolationsbeleg), leer |
| `YUVOMI_E2E_EGRESS_GUARD`, `YUVOMI_E2E_EGRESS_LOG` | `1` und Protokollpfad im Temp (nur Etiketten `tcp`/`tls`/`dns`) |

Nicht erlaubt und damit im Kind nicht vorhanden: jeder echte Integrationsschluessel, jede `*_FILE`-Variable, `DOTENV_CONFIG_PATH`, `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, Proxy-Variablen, `TZ`/`LANG` des Rechners, `PUPPETEER_*` und die Suchknöpfe des Tests selbst (`YUVOMI_E2E_REPO`, `YUVOMI_E2E_OUTPUT_DIR`, `YUVOMI_E2E_REQUIRE_UNDO` lesen **nur** der Testprozess).

**Zwei Grenzen, bewusst gezogen:**

1. **Loopback-Guard, streng geparst.** `test/real-browser-kiosk-egress-preload.js` laeuft als `--import` vor `server/index.js` und im Fixture-Prozess; er blockiert `net.Socket#connect`, `tls.connect` und die `dns`-Familie fuer jedes Ziel ausser Loopback. Erlaubt sind nur Werte, die der **Standard-Parser** als Adresse liest: `127.0.0.0/8`, `::1` und IPv4-gemapptes `::ffff:127.x`; `localhost` (exakt, jede Schreibweise) wird auf die feste Adresse `127.0.0.1` abgebildet, **ohne den Resolver zu fragen**. `127.0.0.999`, `127.1`, `0x7f.0.0.1`, `2130706433`, halbe Klammern, Leerzeichen und `localhost.` sind ungueltig und werden **vor DNS und Socket** abgewiesen - nicht getrimmt, nicht normalisiert. `dns.resolve*`/`reverse` (c-ares, eigene UDP-Sockets) sind ganz geschlossen. Chromium bekommt `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`, `--proxy-server=direct://` und die ueblichen Hintergrund-Netzwerk-Schalter.

   Der Regressionstest belegt den Parser ohne Netz: eine Tabelle gueltiger/ungueltiger Werte plus Spies auf `dns.lookup`, `dns.resolve4` und `net.Socket#connect` - fuer `127.0.0.999` und Verwandte entsteht kein Socket und startet keine Namensaufloesung. Kein Testziel ist ein nicht-Loopback-Adressliteral, auch nicht TEST-NET.
2. **Temp statt Nutzerzustand.** DB, `.secrets` (nur falls erzeugt), HOME, XDG, Chromium-Profil, Cache und Crash-Dumps liegen unter dem Temp-Verzeichnis und werden im `finally` geloescht; der Bericht nennt nur Schluesselnamen und Zaehler, nie Werte.

**Was das nicht ist:** kein Netzwerk-Namensraum und keine Container-Grenze. Der Guard ist eine Zusage gegen **Versehen** (geerbte Konfiguration, ein versehentlicher `fetch` auf einen echten Host), keine Sicherheitsgrenze gegen absichtlich boesartigen Code: ein Prozess, der `curl` startet oder rohe Sockets baut, kaeme daran vorbei. Er aendert **kein Produktionsverhalten** - die App liest weiterhin `process.env`; sie bekommt hier nur nichts Echtes mehr. Und er belegt nichts ueber das echte M920Q-Display oder die Familiendaten (siehe unten).

**Ein erwarteter, blockierter Versuch:** der Kandidat fragt beim Laden selbst seinen Changelog-/Update-Stand bei `api.github.com` ab (`server/routes/changelog.js`, Aufruf aus `public/router.js`). Dieser Weg ist Produktionsverhalten und wird hier NICHT abgeschaltet; der Guard faengt ihn vor dem Socket ab, die Seite faellt auf die mitgelieferte `CHANGELOG.md` zurueck. Der Bericht nennt dafuer nur das Etikett `tls:project` (oeffentliche Projekt-Hosts aus dem Quelltext); jedes andere Ziel erscheint als `tls:external`/`dns:external`/`tcp:external` und macht den Test rot. Der Isolationsbeleg ohne Seitenaufruf erwartet `[]`.

**Regression** (`test/test-real-browser-kiosk-isolation.js`, laeuft im selben `npm run test:real-browser-kiosk`): erfundene Canary-Variablen (u. a. `APPLE_CALDAV_URL`, `APPLE_APP_SPECIFIC_PASSWORD`, `NODE_OPTIONS`, `SESSION_SECRET_FILE`) zeigen auf einen **falschen Dienst nur auf 127.0.0.1**. Geprueft wird (a) die Positivliste und die synthetischen Werte, (b) am laufenden Kind aus `/proc/<pid>/environ`, dass die Canaries nicht ankommen, (c) dass `/calendar/apple/status` `configured: false` meldet und `POST /calendar/apple/sync` mit `apple_not_configured` endet, obwohl die Elternumgebung Zugangsdaten vortaeuscht, (d) dass der Start-Takt wirklich lief (Logmarker nach dem ersten `syncTick`, kein fester Sleep) und der Canary-Dienst null Anfragen und null Verbindungen gesehen hat, (e) dass ein Fehler nach der Temp-Anlage und ein Kandidat, der vor dem ersten Request stirbt, aufgeraeumt und rot werden, und (f) dass der strenge Loopback-Parser ungueltige Werte vor DNS/Socket abweist und `localhost` ohne Resolver auf 127.0.0.1 abbildet (Spies auf `dns.lookup`, `dns.resolve4`, `net.Socket#connect`).

## Kandidaten aus einem anderen Branch

Um zum Beispiel den Separat-Branch der Undo-Kandidaten-PR zu pruefen, ohne ihn zu aendern, einen read-only Dateibaum in `/tmp` entpacken und dessen Build als Kandidaten angeben. Der normale Testbefehl baut weiterhin den eigenen Checkout; `YUVOMI_E2E_REPO` bestimmt den Server, den Browser und die gebaute App, die der Harness tatsaechlich faehrt.

**`YUVOMI_E2E_REPO` ist nur fuer einen VERTRAUTEN, bereits gebauten Checkout mit kompatiblen Abhaengigkeiten.** Der Server des Kandidaten laeuft als Kindprozess des Testprozesses mit dem Preload des Harness; ein fremder oder unbekannter Baum wird damit ausgefuehrt. Das ist **keine** Betriebssystem-Isolation: kein Container, kein Netzwerk-Namensraum, keine Rechte-Trennung. Der Loopback-Guard ist eine Zusage gegen Versehen, kein Sandkasten gegen fremden Code. Wer einen Kandidaten nicht selbst gebaut und geprueft hat, faehrt ihn nicht.

```sh
candidate="$(mktemp -d /tmp/yuvomi-kiosk-candidate.XXXXXX)"
git archive fix/family-kiosk-wall-undo | tar -x -C "$candidate"
ln -s "$PWD/node_modules" "$candidate/node_modules"
(cd "$candidate" && npm run build)
YUVOMI_E2E_REPO="$candidate" \
YUVOMI_E2E_REQUIRE_UNDO=1 \
YUVOMI_E2E_OUTPUT_DIR="$PWD/.artifacts/kiosk-undo-candidate" \
npm run test:real-browser-kiosk
rm -rf "$candidate"
```

`YUVOMI_E2E_REQUIRE_UNDO=1` macht einen fehlenden oder nicht funktionierenden Undo-Weg rot; ohne diese Option meldet der aktuelle Stand `undo=not-offered`, denn das Baseline-Display darf am Kiosk bewusst nichts zuruecknehmen. Fuer den Kandidaten-Branch wird der vorhandene Rueckweg ueber die Personenwahl ausgeloest, und Zeile/Zaehler/API muessen `open` zuruecklesen. Das prueft den Undo-Branch als Temp-Kopie, veraendert weder diesen Branch noch seine PR #14. Der Baseline-Lauf ohne Undo ist die rote Vorher-Probe fuer die erzwungene Undo-Anforderung; der Kandidaten-Lauf ist die Gruen-nachher-Probe, sobald sein Pfad funktioniert.

`npm run test:built-app-browser`, `npm run test:display-actions`, `npm run test:display-task-entry-points` und die bestehende `test:document-guards`-Kette bleiben eigene, gezielte Suiten. Der fokussierte Lauf ersetzt nicht den vollen Browser-Handlauf vor einem Interface-Release.

## Was der isolierte Beleg aussagt - und was nicht

**Belegt:** der ausgelieferte Bundle-Build in diesem Checkout bootet in Chrome; das normale Pairing erstellt im frischen DB-Kontext ein Display-Cookie; `/auth/me` sagt `access_scope=display`, die App markiert `data-display-shell`, die Wand zeigt die Fantasie-Aufgabe und die Display-Aufgabenseite schreibt eine erledigte Unteraufgabe zurueck. Screenshots zeigen ausschliesslich die erfundenen Testnamen.

**Nicht belegt:** keine Sitzung oder Daten der Familie, kein bereits gepairtes Familien-Display, kein Produktions-Cookie und kein physischer M920Q. Es ist **ein kontrollierter, headless Chromium** mit einem neu gepairten, kurzlebigen Test-Display und kein persistenter REA-/Orca-Browserzustand. Ein Screenshot ist daher kein Nachweis fuer Aufloesung, GPU, Touch, Schriften, Startparameter oder das Rendering der echten Brave-Instanz am M920Q.

## Orca/REA oder Camoufox auf srv?

**Entscheidung fuer diesen Harness: vorhandenes Puppeteer/Chromium zuerst; in Orca/REA zum Beobachten der Ergebnisse, Camoufox nicht installieren.** Dieser Repo-eigene Chromium-Lauf ist bereits deterministisch, erzeugt die Display-Identitaet auf dem legitimen Pairing-Weg und isoliert DB, Cookies und Browserkontext. Die Umgebung bietet zusaetzlich REA-Szenarien mit echtem Chromium fuer manuelle Beobachtung. Camoufox auf srv waere ein neuer Browser samt Server-/Profil-/Patch-Pflege, ohne einen Auth-Vorteil: auch dort braucht man die normale Kopplung und kurzlebige Credentials. Nicht noetig.

Ein REA-Szenario allein ist kein Auth-Speicher: seine Standardkontexte sind isoliert, und es gibt hier keinen geprueften persistent-authentifizierten Display-Kontext. Deshalb wird der wiederholbare, ausfuehrbare Beleg hier explizit mit repo-eigenem Puppeteer hergestellt, statt eine REA-Persistenz zu unterstellen. Das Szenario ist danach eine optionale Beobachtungs-/Screenshot-Oberflaeche, nicht die Autoritaet fuer Auth oder DB-Read-back.

## M920Q: Plan zur Beobachtung, nicht Teil dieses Tests

Die auf dem M920Q laufende Brave-Instanz wurde nicht angesprochen. Laut Inventar startet sie mit `--remote-debugging-pipe`; ein TCP-CDP-Listener ist nicht vorhanden. Ein Pipe ist an die beim Start geerbten Dateideskriptoren des Launchers gebunden und kein nachtraeglich ueber SSH tunnelbarer CDP-Port. Es wurden weder Profil noch Cookie geoeffnet, ausgelesen oder kopiert, und es wurde weder Browser noch Launcher noch Tunnel geaendert. Die separate Host-Arbeit ist Item #65; der Eigentuemer hat die zwei Pfade grundsaetzlich autorisiert, aber diese PR aktiviert keinen davon.

Weniger invasive Moeglichkeiten, in dieser Reihenfolge:

1. **Vor Ort hinsehen**: eine Person steht vor dem Geraet und bestaetigt Zustand/Aktion. Keine Verbindung und kein Screenshot-Artefakt.
2. **Ein einzelnes, vom Host gestartetes Bildschirmbild** (kein Browser-Debug-Protokoll): nur wenn der Besitzer vor der Aufnahme bestaetigt, dass der gerade sichtbare Inhalt geteilt werden darf. Das Bild kann Namen, Termine oder Nachrichten enthalten: standardmaessig nicht speichern oder hochladen, nicht in Orca-Logs/Artefakte legen, nur wenn noetig direkt vor Ort betrachten und sofort loeschen. Das ist passiv, zeigt aber nicht DOM/Netzwerkzustand und beruehrt den Browser nicht.
3. **CDP, nur wenn Debug-Inspektion wirklich noetig ist**: der Launcher muesste Brave mit `--remote-debugging-port` auf `127.0.0.1` starten; dann waere ein SSH-Forward lokal-only moeglich. Das ist keine harmlose Beobachtungsfreigabe: CDP kann Seiten navigieren, Eingaben ausloesen und den vollstaendigen Session-/Cookie-Zustand lesen. Erforderlich ist konkrete Besitzerfreigabe fuer diese Eingriffstiefe (die grundsaetzliche Freigabe liegt vor; die Host-Aenderung laeuft separat als Item #65), ein Wartungsfenster, beschraenkter Zugriff, kurzer Tunnel nur auf Loopback, nachweisliches Abschalten/Neustarten danach und ein Plan zum Schliessen des Endpunkts. Cookie/Profil-Daten duerfen dabei weder exportiert noch in Befehle, Logs oder Artefakte gelangen.

Ein VNC/Remote-Desktop waere kein sicherer Kompromiss: es bietet oft ebenfalls Tastatur-/Mauskontrolle und nimmt zudem den gesamten Bildschirm auf. Bis Item #65 hostseitig entschieden und separat ausgefuehrt wurde, bleibt der reale M920Q ausserhalb dieser E2E-Prozedur.
