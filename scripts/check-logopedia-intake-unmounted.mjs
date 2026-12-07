/**
 * Modul: Waechter - die Logopedia-Aufnahme ist nirgends montiert
 * Zweck: `server/services/logopedia-completion-intake.js` ist der Empfang des
 *        autoritativen Abschlusses, und er ist ABSICHTLICH kein Endpunkt:
 *        standardmaessig aus, ohne Route, ohne Scheduler, ohne Browser-Trigger.
 *        Dieser Waechter haelt das fest, damit die Aktivierung eine bewusste,
 *        reviewte Aenderung bleibt und nicht ein Import irgendwo nebenbei.
 *
 *        Geprueft wird:
 *          1. keine Datei unter `server/` (ausser der Aufnahme selbst) nennt
 *             ihren Modulpfad;
 *          2. `server/index.js` haengt keinen Router/Handler der Aufnahme ein
 *             (dafuer gibt es keinen Export - der Import allein waere der Fehler);
 *          3. die Aufnahme exportiert keinen HTTP-Handler und keine
 *             `create...Router`-Fabrik.
 *
 *        Der Scanner ist ein Skript und keine Testdatei, weil das Inventar
 *        `test/text-reader-inventory.json` Baum-Scanner als Schreibweise-Block
 *        fuehrt; ein Skript in `scripts/` ist der Ort, den dieses Repo fuer
 *        genau solche Baum-Waechter schon nutzt (`check-lint-baseline.ts`).
 *
 * Ausfuehren: npm run test:logopedia-intake-unmounted
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE = 'server/services/logopedia-completion-intake.js';
const failures = [];

/**
 * @param {string} dir
 * @returns {string[]}
 */
function serverFiles(dir) {
  return /** @type {string[]} */ (readdirSync(dir).flatMap((/** @type {string} */ name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return serverFiles(path);
    return name.endsWith('.js') ? [path] : [];
  }));
}

for (const file of serverFiles(join(ROOT, 'server'))) {
  const rel = relative(ROOT, file).split('\\').join('/');
  if (rel === SERVICE) continue;
  const source = readFileSync(file, 'utf8');
  if (source.includes('logopedia-completion-intake')) failures.push(`${rel}: importiert die Aufnahme`);
}

const moduleSource = readFileSync(join(ROOT, SERVICE), 'utf8');
for (const forbidden of ['createLogopediaCompletionRouter', 'express.Router', 'app.use', '.post(', '.get(']) {
  if (moduleSource.includes(forbidden)) failures.push(`${SERVICE}: enthaelt "${forbidden}" - die Aufnahme darf kein Endpunkt sein`);
}

if (failures.length > 0) {
  console.error('Die Logopedia-Aufnahme ist nicht mehr eindeutig unmontiert:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log(`Logopedia-Aufnahme unmontiert: ${SERVICE} wird von keiner Serverdatei importiert und exportiert keinen Handler.`);
