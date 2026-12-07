import { householdMemberSql, isHouseholdMember, memberOrderSql } from './household-members.js';

/**
 * Modul: Videogiochi della famiglia (Familien-Fork)
 * Zweck: der eine Leser und Schreiber der Tabelle `videogames` (Migration 295).
 *        Kein Ledger, keine Punkte: ein Spiel ist ein Gegenstand, ein
 *        Gradimento ist eine Zeile je Person (`videogame_ratings`).
 *
 * WARUM DIE REGELN HIER STEHEN UND NICHT IN DER ROUTE. Die Route beantwortet
 * "wer darf" und "was kam an"; DIESE Datei beantwortet "was heisst ein gueltiger
 * Zustand". Dieselbe Pruefung gilt damit fuer die App, fuer das gekoppelte
 * Display und fuer den Import - drei Aufrufer, eine Wahrheit.
 *
 * WAS EIN SPIEL NIE IST: eine Wunschliste am Kiosk. `wished` ist ein Zustand wie
 * jeder andere in der Tabelle, aber er verlaesst den Server nur fuer einen
 * Administrator - die Route filtert, nicht die Oberflaeche (spec, Abschnitt 2).
 */

/** Der Fehler der Videospiele-Schicht: Status, maschinenlesbarer Grund, Satz. */
export class VideogameError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const fail = (status, code, message) => { throw new VideogameError(status, code, message); };
// Eigener Grund fuer die Personen-Grenze (Family #49); als Konstante, damit die
// 403-Absage den Grund nicht als Satz in die Zeile schreibt.
const PERSON_ONLY = 'videogame_person_only';

export const GAME_STATUSES = Object.freeze(['active', 'paused', 'abandoned', 'wished']);
export const STORY_STATES = Object.freeze(['not_started', 'playing', 'paused', 'finished', 'abandoned']);
/** Die vier Knoepfe der Kiosk-Spalte "Giocatori" - keine Tastatur, keine Zahl zum Tippen. */
export const PLAYER_PRESETS = Object.freeze([
  Object.freeze({ key: '1', min: 1, max: 1, labelKey: 'videogames.playersOne' }),
  Object.freeze({ key: '2', min: 2, max: 2, labelKey: 'videogames.playersTwo' }),
  Object.freeze({ key: '3-4', min: 3, max: 4, labelKey: 'videogames.playersThreeFour' }),
  Object.freeze({ key: '5+', min: 5, max: 99, labelKey: 'videogames.playersFivePlus' }),
]);

const TITLE_MAX = 200;
const NOTES_MAX = 4000;

const text = (value, { max = TITLE_MAX, field = 'title' } = {}) => {
  if (typeof value !== 'string') fail(400, 'videogame_invalid', `${field} non valido.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) fail(400, 'videogame_invalid', `${field} non valido.`);
  return trimmed;
};

/** Ein optionaler Text: `undefined` heisst "nicht mitgeschickt", `null` "leeren". */
function optionalText(value, { max = NOTES_MAX, field = 'notes' } = {}) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max) fail(400, 'videogame_invalid', `${field} non valido.`);
  return value.trim() || null;
}

const flag = (value, field) => {
  if (value === undefined) return undefined;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  fail(400, 'videogame_invalid', `${field} non valido.`);
};

const presetFor = (key) => PLAYER_PRESETS.find((preset) => preset.key === String(key)) ?? null;

/**
 * Spieler aus einem Preset (Kiosk) oder aus einem Paar Zahlen (App).
 * Beide Wege landen in derselben Pruefung: 1 <= min, max >= min.
 */
export function playersOf(input = {}) {
  if (input.preset !== undefined) {
    const preset = presetFor(input.preset);
    if (!preset) fail(400, 'videogame_invalid', 'Numero di giocatori non valido.');
    return { min: preset.min, max: preset.max };
  }
  const min = input.players_min ?? null;
  const max = input.players_max ?? min;
  if (min === null && max === null) return { min: null, max: null };
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) {
    fail(400, 'videogame_invalid', 'Numero di giocatori non valido.');
  }
  return { min, max };
}

/** Der Zustand, den die App/Kiosk-Karte zeigt: ein Spiel ohne Angaben ist "da finire". */
export function needsDetails(game) {
  return game?.status !== 'wished'
    && (game?.players_min === null || game?.players_max === null || (!game?.casual && !game?.story));
}

/**
 * Eine Zeile plus, was die Oberflaeche braucht: Durchschnitt, Anzahl, jede
 * Stimme mit Namen (der Kiosk zeigt "chi ha gia' votato") und das eigene Votum.
 */
function decorate(database, row, viewerId) {
  // NUR MENSCHEN STIMMEN AB (Family #49). Ein Agent ist keine Person im
  // Haushalt; eine alte Zeile bleibt in der Tabelle stehen (nichts wird
  // geloescht), aber sie erscheint nicht als Stimme und zaehlt nicht in den
  // Durchschnitt. Dieselbe Grenze wie jede Personenliste.
  const ratings = database.prepare(`
    SELECT r.user_id, r.score, u.display_name
    FROM videogame_ratings r JOIN users u ON u.id = r.user_id
    WHERE r.game_id = ? AND ${householdMemberSql('u')}
    ORDER BY ${memberOrderSql('u')}
  `).all(row.id);
  const sum = ratings.reduce((total, entry) => total + entry.score, 0);
  return {
    ...row,
    casual: Boolean(row.casual),
    story: Boolean(row.story),
    needs_details: needsDetails(row),
    rating_average: ratings.length ? Math.round((sum / ratings.length) * 10) / 10 : null,
    rating_count: ratings.length,
    ratings,
    my_rating: viewerId ? (ratings.find((entry) => entry.user_id === viewerId)?.score ?? null) : null,
  };
}

/**
 * @param {object} database
 * @param {{ statuses?: string[], mode?: string, players?: string, q?: string,
 *           viewerId?: number|null, includeWishlist?: boolean }} options
 *        `includeWishlist` kommt vom Aufrufer (Route: nur ein Admin, nie ein
 *        Display). Ohne es faellt `wished` HIER heraus - der eine Ort, an dem
 *        die Zusage "keine Wunschliste am Kiosk" haengt.
 */
export function listGames(database, { statuses = [], mode = null, players = null, q = null, viewerId = null, includeWishlist = false } = {}) {
  const where = [];
  const params = {};
  const wanted = statuses.filter((status) => GAME_STATUSES.includes(status));
  if (wanted.length) {
    where.push(`status IN (${wanted.map((_, index) => `@s${index}`).join(',')})`);
    wanted.forEach((status, index) => { params[`s${index}`] = status; });
  }
  if (!includeWishlist) where.push("status <> 'wished'");
  if (mode === 'casual') where.push('casual = 1');
  if (mode === 'story') where.push('story = 1');
  if (players !== null && players !== undefined && players !== '') {
    const preset = presetFor(players);
    if (!preset) fail(400, 'videogame_invalid', 'Numero di giocatori non valido.');
    where.push('players_min IS NOT NULL AND players_min <= @pmax AND players_max >= @pmin');
    params.pmin = preset.min;
    params.pmax = preset.max;
  }
  if (q) {
    where.push("(title LIKE @q ESCAPE '\\' OR notes LIKE @q ESCAPE '\\')");
    params.q = `%${String(q).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  }
  const rows = database.prepare(`
    SELECT * FROM videogames
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'abandoned' THEN 2 ELSE 3 END,
             sort_index ASC, title COLLATE NOCASE ASC
  `).all(params);
  return rows.map((row) => decorate(database, row, viewerId));
}

export function gameRow(database, id) {
  const numeric = Number(id);
  if (!Number.isSafeInteger(numeric) || numeric < 1) fail(400, 'videogame_invalid', 'Gioco non valido.');
  const row = database.prepare('SELECT * FROM videogames WHERE id = ?').get(numeric);
  if (!row) fail(404, 'videogame_not_found', 'Gioco non trovato.');
  return row;
}

/** Eine Wunschliste ist am Display nicht vorhanden - auch nicht ueber eine geratene id. */
export function assertOwned(game) {
  if (game.status === 'wished') fail(400, 'videogame_wished', 'La wishlist non si gestisce da qui.');
}

/** Mindestens eine Modalitaet, und der Story-Zustand passt zur Modalitaet. */
function normalizeModes({ casual, story, storyState }, current = {}) {
  const nextCasual = casual === undefined ? current.casual : casual;
  const nextStory = story === undefined ? current.story : story;
  // KEINE MODALITAET IST ERLAUBT, SOLANGE DAS SPIEL NICHT LAEUFT: die 73
  // Alt-Games kommen unklassifiziert an (der Import erfindet nichts) und warten
  // als "da completare". Erst `active` verlangt die Entscheidung.
  let nextState = storyState === undefined ? current.story_state : storyState;
  if (!nextStory) nextState = null;
  else if (nextState === null || nextState === undefined) nextState = 'not_started';
  if (nextState !== null && !STORY_STATES.includes(nextState)) {
    fail(400, 'videogame_invalid', 'Stato della storia non valido.');
  }
  return { casual: nextCasual ? 1 : 0, story: nextStory ? 1 : 0, story_state: nextState };
}

const now = () => new Date().toISOString();

export function createGame(database, input = {}) {
  const title = text(input.title);
  const modes = normalizeModes({ casual: flag(input.casual, 'casual'), story: flag(input.story, 'story'), storyState: input.story_state });
  const players = playersOf(input);
  const wished = input.wishlist === true || input.status === 'wished';
  const status = wished ? 'wished' : (input.status ?? 'paused');
  if (!GAME_STATUSES.includes(status) || status === 'wished' && !wished) {
    fail(400, 'videogame_invalid', 'Stato non valido.');
  }
  if (status === 'active' && (players.min === null || players.max === null)) {
    fail(400, 'videogame_players_required', 'Un gioco in corso richiede il numero di giocatori.');
  }
  if (status === 'active' && !modes.casual && !modes.story) {
    fail(400, 'videogame_modes_required', 'Scegli almeno una modalita: prima di metterlo in corso.');
  }
  const notes = optionalText(input.notes) ?? null;
  const result = database.prepare(`
    INSERT INTO videogames(title, status, players_min, players_max, casual, story, story_state, notes, sort_index)
    VALUES (@title, @status, @min, @max, @casual, @story, @storyState, @notes, @sort)
  `).run({
    title, status, min: players.min, max: players.max,
    casual: modes.casual, story: modes.story, storyState: modes.story_state,
    notes, sort: Number.isInteger(input.sort_index) ? input.sort_index : 0,
  });
  return gameRow(database, Number(result.lastInsertRowid));
}

/**
 * Admin-Aenderung eines Spiels. `undefined` heisst "nicht mitgeschickt"; der
 * Zustand bleibt dann, wie er ist. Die Wunschliste ist hier der EINZIGE Weg zu
 * `wished` und zurueck.
 */
export function updateGame(database, id, input = {}) {
  const current = gameRow(database, id);
  const title = input.title === undefined ? current.title : text(input.title);
  const modes = normalizeModes({
    casual: flag(input.casual, 'casual'),
    story: flag(input.story, 'story'),
    storyState: input.story_state === undefined ? undefined : input.story_state,
  }, current);
  const players = input.preset !== undefined || input.players_min !== undefined || input.players_max !== undefined
    ? playersOf(input)
    : { min: current.players_min, max: current.players_max };
  let status = input.status ?? current.status;
  if (input.wishlist === true) status = 'wished';
  else if (input.wishlist === false && status === 'wished') status = 'paused';
  if (!GAME_STATUSES.includes(status)) fail(400, 'videogame_invalid', 'Stato non valido.');
  if (status === 'active' && (players.min === null || players.max === null)) {
    fail(400, 'videogame_players_required', 'Un gioco in corso richiede il numero di giocatori.');
  }
  if (status === 'active' && !modes.casual && !modes.story) {
    fail(400, 'videogame_modes_required', 'Scegli almeno una modalita: prima di metterlo in corso.');
  }
  const notes = optionalText(input.notes);
  database.prepare(`
    UPDATE videogames SET
      title = @title, status = @status, players_min = @min, players_max = @max,
      casual = @casual, story = @story, story_state = @storyState,
      notes = @notes,
      sort_index = @sort,
      updated_at = @updated
    WHERE id = @id
  `).run({
    id: current.id, title, status, min: players.min, max: players.max,
    casual: modes.casual, story: modes.story, storyState: modes.story_state,
    notes: notes === undefined ? current.notes : notes,
    sort: Number.isInteger(input.sort_index) ? input.sort_index : current.sort_index,
    updated: now(),
  });
  return gameRow(database, current.id);
}

export function deleteGame(database, id) {
  const current = gameRow(database, id);
  database.prepare('DELETE FROM videogames WHERE id = ?').run(current.id);
  return { id: current.id, deleted: true };
}

/**
 * In corso / in pausa / abbandonato. `active` braucht Spieler; `wished` nie
 * (die Wunschliste ist Admin-Sache). "Abbandonato" ist umkehrbar: die Route
 * fragt vorher nach, die Datenbank nicht.
 */
export function setStatus(database, id, status) {
  const current = gameRow(database, id);
  assertOwned(current);
  if (!['active', 'paused', 'abandoned'].includes(status)) {
    fail(400, 'videogame_invalid', 'Stato non valido.');
  }
  if (status === 'active' && (current.players_min === null || current.players_max === null)) {
    fail(400, 'videogame_players_required', 'Un gioco in corso richiede il numero di giocatori.');
  }
  if (status === 'active' && !current.casual && !current.story) {
    fail(400, 'videogame_modes_required', 'Scegli almeno una modalita: prima di metterlo in corso.');
  }
  database.prepare('UPDATE videogames SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), current.id);
  return gameRow(database, current.id);
}

export function setStoryState(database, id, state) {
  const current = gameRow(database, id);
  assertOwned(current);
  if (!current.story) fail(400, 'videogame_invalid', 'Questo gioco non ha la storia.');
  if (!STORY_STATES.includes(state)) fail(400, 'videogame_invalid', 'Stato della storia non valido.');
  database.transaction(() => {
    database.prepare('UPDATE videogames SET story_state = ?, updated_at = ? WHERE id = ?').run(state, now(), current.id);
    // Die Ableitung aus der Spec: eine abgebrochene Geschichte beendet ein
    // reines Story-Spiel; ein Spiel mit Casual-Modus laeuft weiter.
    if (state === 'abandoned' && !current.casual && current.status !== 'wished') {
      database.prepare("UPDATE videogames SET status = 'abandoned', updated_at = ? WHERE id = ?").run(now(), current.id);
    }
  })();
  return gameRow(database, current.id);
}

export function setModes(database, id, input = {}) {
  const current = gameRow(database, id);
  assertOwned(current);
  const modes = normalizeModes({ casual: flag(input.casual, 'casual'), story: flag(input.story, 'story') }, current);
  // VON HAND NIE OHNE MODALITAET: die Ausnahme der Tabelle gilt dem Import
  // (unklassifizierte Alt-Games), nicht einem Tipp. Am Kiosk und in der App
  // bleiben die drei Knoepfe Casual / Storia / Entrambe.
  if (!modes.casual && !modes.story) {
    fail(400, 'videogame_modes_required', 'Scegli almeno una modalita:.');
  }
  database.prepare('UPDATE videogames SET casual = ?, story = ?, story_state = ?, updated_at = ? WHERE id = ?')
    .run(modes.casual, modes.story, modes.story_state, now(), current.id);
  return gameRow(database, current.id);
}

export function setPlayers(database, id, input = {}) {
  const current = gameRow(database, id);
  assertOwned(current);
  const players = playersOf(input);
  if (current.status === 'active' && (players.min === null || players.max === null)) {
    fail(400, 'videogame_players_required', 'Un gioco in corso richiede il numero di giocatori.');
  }
  database.prepare('UPDATE videogames SET players_min = ?, players_max = ?, updated_at = ? WHERE id = ?')
    .run(players.min, players.max, now(), current.id);
  return gameRow(database, current.id);
}

/** Ein Votum je Person und Spiel; der letzte gewinnt (UPSERT, keine Revision). */
export function rate(database, id, userId, score) {
  const current = gameRow(database, id);
  assertOwned(current);
  // DAS GRADIMENTO IST PERSOENLICH (Family #49). Auch ein direkter Aufruf mit
  // einer Agenten-ID - nicht nur der Picker - wird abgewiesen; die Route prueft
  // dieselbe Grenze fuer den angemeldeten Token.
  if (!isHouseholdMember(userId, { db: database })) {
    fail(403, PERSON_ONLY, 'Il gradimento spetta alle persone del nucleo familiare.');
  }
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    fail(400, 'videogame_invalid', 'Il voto va da 1 a 5.');
  }
  database.prepare(`
    INSERT INTO videogame_ratings(game_id, user_id, score, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(game_id, user_id) DO UPDATE SET score = excluded.score, updated_at = excluded.updated_at
  `).run(current.id, userId, score, now());
  return decorate(database, gameRow(database, current.id), userId);
}

export function presetKeys() { return PLAYER_PRESETS.map((preset) => preset.key); }

/** Eine Zeile so, wie die Route sie ausliefert (Durchschnitt, Stimmen, eigenes Votum). */
export function present(database, row, viewerId = null) {
  return decorate(database, row, viewerId);
}
