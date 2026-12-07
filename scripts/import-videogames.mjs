#!/usr/bin/env node
/**
 * Modul: Import des alten Videospiele-Verzeichnisses (Familien-Fork)
 * Zweck: die CSV aus `svago.videogames` (Stand August 2026) in die Tabelle
 *        `videogames` uebernehmen, OHNE Daten zu erfinden.
 *
 * AUFRUF: `npm run import:videogames -- --file <pfad.csv> [--dry-run]`
 * Die CSV liegt NICHT im Repository (Familiendaten); sie kommt als Argument.
 * Idempotent ueber den Titel: ein vorhandenes Spiel bleibt, wie es ist.
 *
 * WAS DER IMPORT NICHT TUT: Modi raten. `casual`/`story` bleiben 0, das Spiel
 * landet `paused` und traegt im Kiosk "da completare"; erst der Haushalt
 * entscheidet (mit dem Genre-Vorschlag der App). Gradimenti werden nicht
 * importiert - sie beginnen leer.
 */
import { readFileSync } from 'node:fs';
// `server/db.js` OEFFNET beim Import die Datenbank (es ruft `init()` am
// Modulende). Ein Test, der dieses Skript importiert, legte damit eine
// yuvomi.db im Repo an - `test:db-isolation` wuerde das melden. Die beiden
// Module kommen deshalb erst in `main()`, nachdem DB_PATH steht.

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}


/** CSV mit Anfuehrungszeichen, Kommas und doppelten Quotes - klein, aber korrekt. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === ',') { row.push(field); field = ''; continue; }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      continue;
    }
    field += char;
  }
  row.push(field);
  if (row.some((cell) => cell !== '')) rows.push(row);
  return rows;
}

/** `1`, `2`, `4` … aus `local_players_max`; leer heisst "keine Angabe". */
export function playersFromLegacy(value) {
  const parsed = Number(String(value ?? '').trim());
  if (!Number.isInteger(parsed) || parsed < 1) return { min: null, max: null };
  return { min: 1, max: Math.min(parsed, 99) };
}

/**
 * Status aus der alten Bibliothek.
 *
 * DER IMPORT SETZT NIE `active` (Befund 2026-12-07, blockierend): ein Spiel in
 * corso braucht nach Migration 295 Spieler UND eine Modalitaet, und die
 * Modalitaet erfindet der Import nicht - `createGame()` wies die sechs
 * `keep_core`/`installed`-Zeilen mit Spielerzahl mit
 * `videogame_modes_required` ab, und die Transaktion rollte zurueck. "In corso"
 * setzt die Familie, mit ihrer Wahl; der Import sagt nur, was das Spiel WAR
 * (Notiz) und legt es als "da completare" an.
 *
 *   keep_core/installed                -> paused, Notiz "era <status>"
 *   archived/remove/try_before_removing -> paused, Notiz "era <status>"
 *   wishlist (oder owned = false)      -> wished
 */
export function statusFromLegacy(row) {
  const library = String(row.library_status ?? '').trim().toLowerCase();
  const owned = String(row.owned ?? '').trim().toLowerCase();
  if (library === 'wishlist' || owned === 'f') return { status: 'wished', note: null };
  if (['keep_core', 'installed', 'archived', 'remove', 'try_before_removing'].includes(library)) {
    return { status: 'paused', note: `era ${library}` };
  }
  return { status: 'paused', note: library ? `era ${library}` : null };
}

/** Die drei lesbaren Zeilen im Feld `notes` (Spec, Abschnitt 5). */
export function notesFromLegacy(row, statusNote) {
  const lines = [];
  if (row.family_notes?.trim()) lines.push(row.family_notes.trim());
  const metrics = [
    row.current_interest_score ? `interesse ${row.current_interest_score}/5` : null,
    row.current_family_fit_score ? `fit famiglia ${row.current_family_fit_score}/5` : null,
    row.current_priority_score ? `priorità ${row.current_priority_score}/5` : null,
    row.experience_status ? `stato ${row.experience_status}` : null,
  ].filter(Boolean);
  if (metrics.length) lines.push(`Legacy (svago.videogames, ago 2026): ${metrics.join(' · ')}`);
  if (row.advisor_summary?.trim()) lines.push(`Consulente: ${row.advisor_summary.trim()}`);
  if (statusNote) lines.push(statusNote);
  return lines.length ? lines.join('\n') : null;
}

/** Der reine Plan, ohne Datenbank - damit `--dry-run` und die Tests ihn lesen. */
export function planImport(rows) {
  const [header, ...body] = rows;
  const index = new Map(header.map((name, position) => [String(name).trim().toLowerCase(), position]));
  const plan = [];
  for (const cells of body) {
    const row = Object.fromEntries([...index].map(([name, position]) => [name, cells[position] ?? '']));
    const title = String(row.title ?? '').trim();
    if (!title) continue;
    const players = playersFromLegacy(row.local_players_max);
    const derived = statusFromLegacy(row);
    plan.push({
      title,
      status: derived.status,
      players_min: players.min,
      players_max: players.max,
      casual: 0,
      story: 0,
      notes: notesFromLegacy(row, derived.note),
    });
  }
  return plan;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const file = arg('--file');
  if (!file) {
    console.error('Usage: npm run import:videogames -- --file <csv> [--dry-run]');
    process.exitCode = 2;
    return;
  }
  const rows = parseCsv(readFileSync(file, 'utf8'));
  const plan = planImport(rows);
  const summary = { total: plan.length, inserted: 0, existing: 0, active: 0, paused: 0, wished: 0, dryRun };
  if (dryRun) {
    for (const entry of plan) summary[entry.status] = (summary[entry.status] ?? 0) + 1;
    console.log(JSON.stringify(summary, null, 2));
    console.log('--dry-run: nichts geschrieben.');
    return;
  }
  const { init, get } = await import('../server/db.js');
  const { createGame } = await import('../server/services/videogames-store.js');
  await init();
  const database = get();
  const exists = database.prepare('SELECT 1 FROM videogames WHERE title = ?');
  database.transaction(() => {
    for (const entry of plan) {
      if (exists.get(entry.title)) { summary.existing += 1; continue; }
      createGame(database, entry);
      summary.inserted += 1;
      summary[entry.status] = (summary[entry.status] ?? 0) + 1;
    }
  })();
  console.log(JSON.stringify(summary, null, 2));
}

// Nur als Programm: `node --test` setzt argv[1] auf die Testdatei, aber die
// Namenspruefung haelt einen Import in jedem Fall von `main()` fern.
if (process.argv[1]?.endsWith('import-videogames.mjs') && !process.env.NODE_TEST_CONTEXT) {
  // Ein Fehler beim Import ist ein Fehler: Exit 1 mit dem Satz, nicht still.
  await main().catch((error) => { console.error(error?.message ?? error); process.exit(1); });
}
