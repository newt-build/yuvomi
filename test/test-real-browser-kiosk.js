/**
 * Test: Der Kiosk im ECHTEN Browser, wegwerfbar (#53)
 *
 * Zweck: Eine wiederholbare Antwort auf „Dobbiamo subito avere una modalita per
 *        testare in browser reale, autenticato come kiosk". Der Test startet
 *        den Kandidaten als eigenen Server auf Loopback mit einer temporaeren
 *        Datenbank und erfundenen Daten, koppelt einen echten Chromium ueber
 *        den normalen Kopplungscode als Display, oeffnet die Wand und die
 *        Aufgabenflaeche und hakt eine Unteraufgabe ueber die Personenwahl ab.
 *
 * WAS ER BEWEIST: die display/kiosk-Shell ist die des angemeldeten Displays
 * (`access_scope=display`, `data-display-shell`), die Wand zeigt die erfundene
 * Aufgabe, der echte Browser oeffnet die Unteraufgabe, waehlt die erfundene
 * Person, schreibt ueber die echte Route, und die Seite liest „erledigt"
 * zurueck (Zeile, Zaehler 1/1, API `done`). Screenshots bei 1280x800 und
 * 390x844 liegen im Temp-Ordner (oder in `YUVOMI_E2E_OUTPUT_DIR`).
 *
 * WAS ER NICHT BEWEIST: nicht das gekoppelte Display der Familie, nicht deren
 * Cookie oder Daten, nicht den M920Q und nicht das Rendering auf seiner
 * Hardware. Er oeffnet keine Produktion, keinen Tunnel und keine Ports.
 *
 * ANNULLIEREN: der Basisstand (main) bietet am Kiosk keinen Rueckweg an; der
 * Harness meldet das als `supported: false` und ueberspringt ihn. Faehrt man
 * denselben Test gegen eine read-only Kopie eines Kandidaten-Branches
 * (`YUVOMI_E2E_REPO=/tmp/kandidat`), wird ein vorhandener Annullier-Waehler
 * benutzt und muss die Zeile wieder oeffnen - ohne dass dieser Branch oder
 * seine PR angefasst wird.
 *
 * ISOLATION (Review Item 83): Server- und Browserkind erben NICHTS; sie laufen
 * aus der Positivliste in test/real-browser-kiosk-sandbox.js, mit Temp-HOME,
 * Temp-XDG, Temp-Profil und einem Loopback-Guard. Der Bericht nennt nur
 * Schluesselnamen und Zaehler. Die Gegenprobe (Canaries, /proc, Start-Takt,
 * Fehlerwege) steht in test/test-real-browser-kiosk-isolation.js und laeuft im
 * selben npm-Script.
 *
 * Ausfuehren: npm run test:real-browser-kiosk (baut vorher `npm run build`).
 *        Screenshots behalten: YUVOMI_E2E_OUTPUT_DIR=./.artifacts/kiosk-e2e npm run ...
 *        Anderer Checkout:    YUVOMI_E2E_REPO=/tmp/kandidat npm run test:real-browser-kiosk
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';
import { KIOSK_ENV_KEYS } from './real-browser-kiosk-sandbox.js';
import { runRealBrowserKioskE2E, FIXTURES } from './real-browser-kiosk-harness.js';

test('das Display koppelt im echten Browser, oeffnet die Wand und hakt eine Unteraufgabe ab', async () => {
  assert.equal(typeof puppeteer.launch, 'function', 'die Suite nutzt Puppeteer/Chromium');
  const result = await runRealBrowserKioskE2E();

  // Der Browser ist ein echter Chromium, nicht die Testanordnung.
  assert.match(result.browserVersion, /Chrome\/\d+/, `Browserfassung: ${result.browserVersion}`);
  assert.deepEqual(result.viewportDesktop, { width: 1280, height: 800 });
  assert.deepEqual(result.viewportMobile, { width: 390, height: 844 });

  // Gekoppelt ueber den normalen Weg; das Geheimnis selbst wird nie genannt.
  assert.equal(result.display.paired, true, 'Display-Cookie nach der Kopplung');
  assert.equal(result.display.accessScope, 'display', 'die Identitaet ist das Display');
  assert.equal(result.display.shell, true, 'die Shell traegt data-display-shell');
  assert.equal(result.display.kioskRefresh, true, 'der Kiosk-Aktualisieren-Knopf ist sichtbar');

  // Die Wand ist die Wand und nennt die erfundene Aufgabe.
  assert.equal(result.wall.active, true, 'die Wandflaeche ist aktiv');
  assert.equal(result.wall.taskVisible, true, 'die erfundene Aufgabe steht auf der Wand');

  // Die Interaktion auf der Aufgabenflaeche.
  assert.equal(result.interaction.subtaskDoneClass, true, 'die Zeile ist als erledigt gezeichnet');
  assert.equal(result.interaction.counter, '1/1', 'der Zaehler der Karte steht auf 1/1');
  assert.equal(result.interaction.apiStatus, 'done', 'die API liest die Unteraufgabe als erledigt');

  // Der Harness hat beide Screenshots VOR dem Aufraeumen auf Groesse geprueft;
  // ohne YUVOMI_E2E_OUTPUT_DIR liegt das Temp-Verzeichnis danach nicht mehr.
  assert.equal(result.screenshots.length, 3);
  assert.ok(result.screenshots.every((path) => path.endsWith('.png')));
  assert.ok(FIXTURES.taskTitle.length > 0);

  // ISOLATION (Review Item 83): das Serverkind laeuft aus der Positivliste,
  // nicht aus `...process.env`; der Guard sieht keinen Ausgang, der Fixture
  // auch nicht. Genannt werden Schluessel und Zaehler, nie Werte.
  const allowed = new Set(KIOSK_ENV_KEYS);
  assert.deepEqual(result.isolation.serverEnvKeys.filter((key) => !allowed.has(key)), [],
    'das Serverkind bekommt nur erlaubte Variablen');
  assert.ok(!result.isolation.serverEnvKeys.some((key) => key.endsWith('_FILE')),
    'kein *_FILE im Serverkind');
  assert.ok(!result.isolation.serverEnvKeys.includes('NODE_OPTIONS'));
  assert.equal(result.isolation.serverEnvKeys.includes('YUVOMI_E2E_EGRESS_GUARD'), true,
    'der Loopback-Guard ist im Kind aktiv');
  assert.deepEqual(
    result.isolation.egressLabels.filter((label) => label.endsWith(':external')),
    [],
    'kein Ausgang ausserhalb von Loopback UND ausserhalb der oeffentlichen Projekt-Hosts',
  );
  // Der Kandidat fragt beim Laden selbst seinen Changelog-/Update-Stand bei
  // api.github.com ab (server/routes/changelog.js). Der Guard blockiert das VOR
  // dem Socket; erlaubt ist nur dieses eine Etikett, und es beweist, dass der
  // Weg wirklich abgefangen wurde. Kein Host, kein Wert im Bericht.
  assert.ok(result.isolation.egressLabels.every((label) => label === 'tls:project'),
    `unerwartetes Egress-Etikett: ${result.isolation.egressLabels.join(', ')}`);
  assert.equal(result.isolation.fixtureEgressAttempts, 0, 'kein Ausgang ausserhalb von Loopback in der Fixture');

  // Aufgeraeumt wird im finally, auch auf Fehlerwegen; der Bericht belegt es.
  assert.deepEqual(result.cleanup, {
    browserClosed: true, serverExited: true, guardRestored: true, tempRemoved: true,
  }, 'Browser, Server, Guard und Temp-Verzeichnis sind abgebaut');

  // Ein kurzer Beleg im TAP-Log: Browser, Viewports, Display-Shell, Ausgang
  // des Annullier-Wegs und wo die Bilder lagen. Keine Cookie- oder Codewerte.
  console.log(`[real-browser-kiosk] ${result.browserVersion}; `
    + `${result.viewportDesktop.width}x${result.viewportDesktop.height} + `
    + `${result.viewportMobile.width}x${result.viewportMobile.height}; `
    + `scope=${result.display.accessScope}; shell=${result.display.shell}; `
    + `wall=${result.wall.active}/${result.wall.taskVisible}; `
    + `done=${result.interaction.subtaskDoneClass}/${result.interaction.counter}/${result.interaction.apiStatus}; `
    + `undo=${result.undo.supported ? result.undo.passed : 'not-offered'}; `
    + `env=${result.isolation.serverEnvKeys.length} keys/${result.isolation.egressAttempts} blocked; `
    + `cleanup=${result.cleanup.tempRemoved ? 'ok' : 'offen'}; `
    + `shots=${result.screenshots.join(', ')}`);

  // Kein Annullier-Weg auf main: uebersprungen, nicht behauptet. Ein
  // Kandidaten-Checkout mit Rueckweg muss ihn bestehen.
  if (process.env.YUVOMI_E2E_REQUIRE_UNDO === '1') {
    assert.equal(result.undo.supported, true, 'der Kandidat muss einen Annullier-Weg anbieten');
    assert.equal(result.undo.exercised, true);
    assert.equal(result.undo.passed, true, result.undo.detail);
  } else if (result.undo.supported) {
    assert.equal(result.undo.exercised, true);
    assert.equal(result.undo.passed, true, result.undo.detail);
  } else {
    assert.equal(result.undo.passed, null);
  }
});
