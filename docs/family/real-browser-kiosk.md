# Wegwerf-E2E fuer das Display im echten Browser

`npm run test:real-browser-kiosk` baut den aktuellen Checkout (`npm run build`) und faehrt ihn als eigene, kurzlebige Instanz:

1. `server/index.js` bindet an einen freien **Loopback-only**-Port. Die SQLite-DB, Session, Fixture-Daten und Browserkontext liegen in einem frischen Temp-Verzeichnis.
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

## Kandidaten aus einem anderen Branch

Um zum Beispiel den Separat-Branch der Undo-Kandidaten-PR zu pruefen, ohne ihn zu aendern, einen read-only Dateibaum in `/tmp` entpacken und dessen Build als Kandidaten angeben. Der normale Testbefehl baut weiterhin den eigenen Checkout; `YUVOMI_E2E_REPO` bestimmt den Server, den Browser und die gebaute App, die der Harness tatsaechlich faehrt.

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
