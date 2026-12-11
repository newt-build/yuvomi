/**
 * Modul: `--import`-Einstieg des Loopback-Guards fuer das Kiosk-Serverkind
 *
 * Der Harness startet den Kandidaten mit
 * `node --import test/real-browser-kiosk-egress-preload.js server/index.js`.
 * ES-Module werden vor dem Programm ausgewertet, der Guard steht also, bevor
 * `server/index.js` seinen ersten Socket oeffnet.
 *
 * Installiert wird nur mit `YUVOMI_E2E_EGRESS_GUARD=1` (der Harness setzt das
 * zusammen mit einem Protokollpfad im Temp-Verzeichnis). Ohne das Flag bleibt
 * ein Import dieser Datei wirkungslos - sie ist kein allgemeiner Netzfilter.
 *
 * Abhaengigkeiten: test/real-browser-kiosk-sandbox.js
 */
import { installLoopbackOnlyGuard } from './real-browser-kiosk-sandbox.js';

if (process.env.YUVOMI_E2E_EGRESS_GUARD === '1') {
  installLoopbackOnlyGuard({ logPath: process.env.YUVOMI_E2E_EGRESS_LOG || null });
}
