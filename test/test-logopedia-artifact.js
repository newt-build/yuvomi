/**
 * Test: Der ausgelieferte Logopedia-Oggi-Artefakt ist der gebaute, belegte Build
 *       (AG-52, item 42)
 *
 * Zweck: Die Bytes unter `public/apps/logopedia/` sind ein FREMDES Build-Artefakt
 *        und stehen deshalb nicht unter dem Typpruefer oder oxlint. Der Beleg
 *        ist stattdessen diese Suite: sie rechnet die Hashes der ausgelieferten
 *        Dateien gegen das Manifest, das der Build selbst geschrieben hat, und
 *        prueft die Zusagen, auf denen das Serving beruht:
 *
 *          - Quelle, Kommando, Toolchain und Lockfile-Hash stehen im Manifest;
 *          - die drei Outputs stimmen Byte fuer Byte mit dem Manifest ueberein;
 *          - `logopedia.html` ist eine byte-identische Kopie von `index.html`
 *            (der Katalog spricht weiter den alten Pfad an, ohne dass eine
 *            zweite UI entsteht);
 *          - die Entry laedt nur relative Assets, nichts Remote, und der
 *            Client bleibt same-origin (`/api/logopedia`, kein Host);
 *          - der Entry montiert den today-only-Target (`history:!1`).
 *
 *        Was diese Suite NICHT beweist: dass der Browser wirklich ohne
 *        History-Anfrage rendert. Das misst `test:logopedia-bundle-today` in
 *        Chromium; hier geht es um Herkunft und Unveraendertheit der Bytes.
 *
 * Ausfuehren: npm run test:logopedia-artifact
 */
// @ts-nocheck - Fixture-freie Metadaten-Suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'public/apps/logopedia');
const MANIFEST_PATH = path.join(DIR, 'logopedia-today-manifest.json');
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

const manifestOutputs = new Map(manifest.outputs.map((output) => [output.path, output]));

test('Manifest: Quelle, Kommando, Toolchain und Lockfile sind benannt', () => {
  assert.equal(manifest.schemaVersion, 'logopedia.today-artifact.v1');
  assert.equal(manifest.source.repository, 'newt-build/agent-os');
  assert.equal(manifest.source.sha, 'c00de8bdb5d4cecc1904a21c8f2fc50bde3fad44');
  assert.equal(manifest.source.dirtyWorkingTree, false, 'ein schmutziger Baum ist kein Release-Beleg');
  assert.equal(manifest.command, 'pnpm --filter @agent-os/family-kiosk run build:logopedia-today');
  assert.equal(manifest.toolchain.vite, '8.0.14');
  assert.equal(manifest.toolchain.inputs.length, 13, 'die 13 versionierten Eingaben sind gehasht');
  const lockfile = manifest.toolchain.inputs.find((input) => input.path === 'pnpm-lock.yaml');
  assert.ok(lockfile, 'das Lockfile steht unter den Eingaben');
  assert.equal(lockfile.sha256, 'c0dc691c50a153c3d1af77c65114162a7a4507e2a2b59852f3f01cefbdf6d0ea');
});

test('Outputs: die ausgelieferten Bytes sind die gebauten Bytes', () => {
  const files = readdirSync(DIR, { recursive: true })
    .filter((name) => typeof name === 'string')
    .filter((name) => !statSync(path.join(DIR, name)).isDirectory())
    .sort();
  assert.deepEqual(files, [
    'assets/logopedia-today-BkQyG0vZ.js',
    'assets/logopedia-today-edmcSfUn.css',
    'index.html',
    'logopedia-today-manifest.json',
    'logopedia.html',
  ].sort(), 'keine weiteren Dateien im Verzeichnis (kein altes Bundle, kein version.json)');

  for (const [name, output] of manifestOutputs) {
    const bytes = readFileSync(path.join(DIR, name));
    assert.equal(bytes.byteLength, output.bytes, `${name}: Groesse`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), output.sha256, `${name}: sha256`);
  }
  const total = manifest.outputs.reduce((sum, output) => sum + output.bytes, 0);
  assert.equal(total, manifest.totalBytes);
  assert.equal(total, 332644);
});

test('Entry: dieselben Bytes unter index.html und logopedia.html, nur relative Assets', () => {
  const index = readFileSync(path.join(DIR, 'index.html'));
  const alias = readFileSync(path.join(DIR, 'logopedia.html'));
  assert.deepEqual(alias, index, 'der Katalog-Pfad ist eine Kopie, keine zweite UI');

  const html = index.toString('utf8');
  assert.match(html, /src="\.\/assets\/logopedia-today-[A-Za-z0-9_-]+\.js"/);
  assert.match(html, /href="\.\/assets\/logopedia-today-[A-Za-z0-9_-]+\.css"/);
  assert.doesNotMatch(html, /<(script|link)[^>]+(https?:)?\/\//i, 'nichts Remote');
  assert.match(html, /<meta name="robots" content="noindex"/i);
});

test('Client: same-origin, kein Host, today-only Entry', () => {
  const js = readFileSync(path.join(DIR, 'assets/logopedia-today-BkQyG0vZ.js'), 'utf8');
  assert.ok(js.includes('/api/logopedia'), 'der Client fragt den Proxy des eigenen Origins');
  assert.equal(js.includes('api.gabry.online'), false, 'kein fester Host im Bundle');
  assert.equal(/https?:\/\/localhost/.test(js), false);
  assert.ok(js.includes('history:!1'), 'der Entry montiert den today-only-Target');
  assert.ok(js.includes('credentials:`same-origin`'), 'das Cookie geht same-origin mit');
  assert.equal(/Authorization/i.test(js), false, 'der Browser traegt keinen Bearer');
  // Die Historien-API existiert weiter im geteilten Modul (die Family-Route
  // nutzt sie); der today-only-Target ruft sie nicht auf - das beweist der
  // Browser-Test, nicht diese Zeile.
  assert.ok(js.includes('/sessions?from='), 'das geteilte Modul bleibt unveraendert');
});

test('CSS: keine externen Einbettungen', () => {
  const css = readFileSync(path.join(DIR, 'assets/logopedia-today-edmcSfUn.css'), 'utf8');
  assert.equal(/@import\s+url\(/i.test(css), false);
  assert.equal(/url\(\s*['"]?(https?:)?\/\//i.test(css), false);
});
