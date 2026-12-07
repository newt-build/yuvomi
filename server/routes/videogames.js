/**
 * Modul: Videogiochi - Routen (/api/v1/videogames)
 * Zweck: lesen fuer die Familie, pflegen fuer die Eltern, bedienen am Kiosk.
 *
 * DREI ARTEN VON SCHREIBERN, DREI PRUEFUNGEN, EINE WAHRHEIT:
 *   - ein Mensch schreibt fuer SICH (Votum) oder als Elternteil (Admin-Routen);
 *   - ein gekoppeltes Display schreibt fuer die am Geraet gewaehlte Person -
 *     dieselbe `displayActingPerson()` wie beim Abhaken (server/services/
 *     display-acting.js), kein zweiter Weg;
 *   - niemand schreibt auf eine Wunschliste ausser einem Administrator, und ein
 *     Display sieht sie gar nicht (`wished` faellt in der Abfrage heraus).
 *
 * DIE FOLGENDE LISTE IST KEINE ZWEITE RECHTEMATRIX. Sie beantwortet nur "darf
 * dieses Geraet diesen Pfad ueberhaupt erreichen" (display-scopes.js); wer
 * handeln darf, entscheidet `displayActingPerson()` je Person.
 */
import express from 'express';
import { displayActingPerson, isDisplayRequest } from '../services/display-acting.js';
import { isAdminRequest } from '../middleware/require-admin.js';
import { requestHasCapability } from '../permissions.js';
import {
  VideogameError, createGame, deleteGame, gameRow, listGames, present, rate,
  setModes, setPlayers, setStatus, setStoryState, updateGame,
} from '../services/videogames-store.js';

/**
 * Katalogpflege und Wunschliste: ein Administrator, oder wer das Recht
 * `videogames-admin` bekommen hat. Ein zweites Navigationsmodul gibt es dafuer
 * NICHT - die Seite ist eine, die Handlungen sind zwei.
 */
function mayManageCatalog(database, req) {
  return isAdminRequest(req) || requestHasCapability(database, req, 'videogames-admin');
}
function requireVideogamesAdmin(database, req) {
  if (!mayManageCatalog(database, req)) {
    throw new VideogameError(403, 'VIDEOGAMES_ADMIN_ONLY', 'Solo un adulto puo modificare il catalogo.');
  }
}

/**
 * Fuer wen schreibt dieser Aufruf? Ein Display MUSS eine Person nennen
 * (`displayActingPerson`, 400/403); ein Mensch handelt fuer sich selbst, auch
 * wenn ein `user_id` im Rumpf steht - das Feld ist dann keine Wahl, sondern
 * Rauschen, und eine stille Fremdstimme waere genau der Fehler, den die
 * Kiosk-Regel verhindert.
 */
function actingUserId(req, database) {
  if (!isDisplayRequest(req)) return Number(req.authUserId);
  const actor = displayActingPerson(req, req.body?.user_id, 'videogames', { db: database });
  if (!actor.ok) throw new VideogameError(actor.status, actor.reason || 'videogames_acting_person', actor.error);
  return actor.userId;
}

export function createVideogamesRouter({ database }) {
  const router = express.Router();

  const handle = (action) => (req, res, next) => {
    try {
      const result = action(req);
      return res.json({ data: result });
    } catch (error) {
      if (error instanceof VideogameError) {
        return res.status(error.status).json({ error: error.message, code: error.status, reason: error.code });
      }
      // Alles andere geht an den zentralen Fehlerbehandler: er protokolliert
      // und antwortet mit dem festen 500-Satz (LOG-PLUS-500-Regel).
      return next(error);
    }
  };

  // --------------------------------------------------------
  // Lesen
  // --------------------------------------------------------
  router.get('/', handle((req) => {
    // `?status=active,paused` und `?status=active&status=paused` sind dieselbe
    // Anfrage: der einfache Query-Parser von Express zerlegt Kommas nicht.
    const asList = (value) => (value === undefined ? []
      : [value].flat().flatMap((entry) => String(entry).split(',')).filter((entry) => entry !== ''));
    // Ein Display bekommt NIE eine Wunschliste - auch nicht ueber den Filter.
    const includeWishlist = !isDisplayRequest(req) && mayManageCatalog(database, req);
    return listGames(database, {
      statuses: asList(req.query.status),
      mode: typeof req.query.mode === 'string' ? req.query.mode : null,
      players: typeof req.query.players === 'string' ? req.query.players : null,
      q: typeof req.query.q === 'string' ? req.query.q : null,
      viewerId: isDisplayRequest(req) ? null : Number(req.authUserId),
      includeWishlist,
    });
  }));

  router.get('/:id', handle((req) => {
    const game = gameRow(database, req.params.id);
    if (game.status === 'wished' && (isDisplayRequest(req) || !mayManageCatalog(database, req))) {
      throw new VideogameError(404, 'videogame_not_found', 'Gioco non trovato.');
    }
    return present(database, game, isDisplayRequest(req) ? null : Number(req.authUserId));
  }));

  // --------------------------------------------------------
  // Verwaltung (nur Administrator)
  // --------------------------------------------------------
  router.post('/', handle((req) => {
    requireVideogamesAdmin(database, req);
    return present(database, createGame(database, req.body ?? {}), Number(req.authUserId));
  }));

  router.patch('/:id', handle((req) => {
    requireVideogamesAdmin(database, req);
    return present(database, updateGame(database, req.params.id, req.body ?? {}), Number(req.authUserId));
  }));

  router.delete('/:id', handle((req) => {
    requireVideogamesAdmin(database, req);
    return deleteGame(database, req.params.id);
  }));

  // --------------------------------------------------------
  // Die fuenf Kiosk-Handlungen
  // --------------------------------------------------------
  router.put('/:id/rating', handle((req) => {
    const userId = actingUserId(req, database);
    return rate(database, req.params.id, userId, req.body?.score);
  }));

  router.post('/:id/status', handle((req) => {
    actingUserId(req, database);
    return present(database, setStatus(database, req.params.id, req.body?.status), null);
  }));

  router.patch('/:id/story-state', handle((req) => {
    actingUserId(req, database);
    return present(database, setStoryState(database, req.params.id, req.body?.state), null);
  }));

  router.patch('/:id/modes', handle((req) => {
    actingUserId(req, database);
    return present(database, setModes(database, req.params.id, req.body ?? {}), null);
  }));

  router.patch('/:id/players', handle((req) => {
    actingUserId(req, database);
    return present(database, setPlayers(database, req.params.id, req.body ?? {}), null);
  }));

  return router;
}
