/** Propositi: impegni personali su un obiettivo esistente. Nessun nuovo "fatto". */
import express from 'express';
import { randomUUID } from 'node:crypto';
import { isHouseholdMember, householdMemberSql, memberOrderSql } from '../services/household-members.js';
import { personAvatarUrlSql } from '../services/person-avatar.js';
import { civilDay } from '../services/family-streaks.js';
import { intentionLabel, listIntentions } from '../services/intentions.js';
import { seriesRootOf } from '../services/task-completions.js';
import { createMissionsRouter } from './missions.js';

export class IntentionError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new IntentionError(status, code, message); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATES = ['active', 'paused', 'achieved', 'dropped'];

function text(value, { max = 300, field = 'testo' } = {}) {
  if (typeof value !== 'string') fail(400, 'intention_invalid', `${field} non valido.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) fail(400, 'intention_invalid', `${field} non valido.`);
  return trimmed;
}

export function createIntentionsRouter({ database, now = () => new Date() }) {
  const router = express.Router();
  const today = () => civilDay(database, now());
  const person = id => database.prepare(`SELECT u.id, u.display_name AS label, ${personAvatarUrlSql('u')} AS avatar
    FROM users u WHERE u.id = ? AND ${householdMemberSql('u')}`).get(id);

  router.use((req, res, next) => {
    if (!Number.isSafeInteger(req.authUserId) || req.authUserId < 1) return res.status(401).json({ error: 'Accesso non autorizzato.', code: 401 });
    if (req.authMethod === 'api_token' || (req.authMethod !== 'display' && !isHouseholdMember(req.authUserId, { db: database }))) {
      return res.status(403).json({ error: 'Propositi non disponibili per questo accesso.', code: 403 });
    }
    next();
  });
  const handle = action => (req, res) => {
    try { return res.json(action(req)); }
    catch (error) {
      if (error instanceof IntentionError) return res.status(error.status).json({ error: error.message, code: error.status, reason: error.code });
      return res.status(500).json({ error: 'Propositi temporaneamente non disponibili.', code: 500 });
    }
  };
  const row = id => {
    if (!UUID.test(String(id))) fail(400, 'intention_invalid', 'Proposito non valido.');
    const found = database.prepare('SELECT * FROM intentions WHERE id = ?').get(id);
    if (!found) fail(404, 'intention_not_found', 'Proposito non trovato.');
    return found;
  };

  router.get('/', handle(req => {
    const ownerId = Number(req.query.ownerId) || null;
    const people = database.prepare(`SELECT u.id, u.display_name AS label, ${personAvatarUrlSql('u')} AS avatar
      FROM users u WHERE ${householdMemberSql('u')} ORDER BY ${memberOrderSql('u')}`).all();
    const intentions = listIntentions(database, { ownerId, today: today() });
    const missions = database.prepare('SELECT id, title FROM missions WHERE active = 1 ORDER BY title').all();
    const tasks = database.prepare('SELECT id, title FROM tasks WHERE archived_at IS NULL AND status != \'done\' ORDER BY created_at DESC LIMIT 100').all();
    return { people, intentions, missions, tasks };
  }));

  router.post('/', handle(req => {
    const body = req.body ?? {};
    // Chiunque può proporre per chiunque (decisione esplicita di Gabry).
    const owner = person(Number(body.ownerUserId));
    if (!owner) fail(400, 'intention_invalid', 'Scegli una persona del nucleo familiare.');
    const targetType = body.targetType === 'mission' ? 'mission' : body.targetType === 'task' ? 'task' : null;
    if (!targetType) fail(400, 'intention_invalid', 'Scegli un compito o una missione.');
    let targetId = String(body.targetId ?? '');
    if (targetType === 'mission') {
      if (!UUID.test(targetId) || !database.prepare('SELECT 1 FROM missions WHERE id = ?').get(targetId)) fail(404, 'intention_target_missing', 'Missione non trovata.');
    } else {
      if (!/^\d+$/.test(targetId) || !database.prepare('SELECT 1 FROM tasks WHERE id = ?').get(Number(targetId))) fail(404, 'intention_target_missing', 'Compito non trovato.');
      // Si lega la RADICE della serie: le istanze ricorrenti future restano coperte.
      targetId = String(seriesRootOf(database, Number(targetId)));
    }
    const minutes = body.targetMinutes === undefined || body.targetMinutes === null || body.targetMinutes === '' ? null : Number(body.targetMinutes);
    if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 600)) fail(400, 'intention_invalid', 'Minuti non validi.');
    const review = body.reviewAfterDays === undefined || body.reviewAfterDays === null ? null : Number(body.reviewAfterDays);
    if (review !== null && (!Number.isInteger(review) || review < 1 || review > 365)) fail(400, 'intention_invalid', 'Ritmo di revisione non valido.');
    const date = today();
    const id = randomUUID();
    database.prepare(`INSERT INTO intentions(id,owner_user_id,created_by,title,why,target_type,target_id,target_minutes,state,started_on,streak_from,review_after_days)
      VALUES(?,?,?,?,?,?,?,?,'active',?,?,?)`).run(id, owner.id, req.authUserId,
        text(body.title, { max: 200, field: 'Titolo' }),
        body.why ? text(body.why, { max: 2000, field: 'Motivo' }) : null,
        targetType, targetId, minutes, date, date, review);
    return { id };
  }));

  router.patch('/:id', handle(req => {
    const intention = row(req.params.id);
    const body = req.body ?? {};
    const patch = {};
    if (body.title !== undefined) patch.title = text(body.title, { max: 200, field: 'Titolo' });
    if (body.why !== undefined) patch.why = body.why ? text(body.why, { max: 2000, field: 'Motivo' }) : null;
    if (body.reviewAfterDays !== undefined) {
      const review = body.reviewAfterDays === null ? null : Number(body.reviewAfterDays);
      if (review !== null && (!Number.isInteger(review) || review < 1 || review > 365)) fail(400, 'intention_invalid', 'Ritmo non valido.');
      patch.review_after_days = review;
    }
    if (body.state !== undefined) {
      if (!STATES.includes(body.state)) fail(400, 'intention_invalid', 'Stato non valido.');
      patch.state = body.state;
    }
    let restart = false;
    if (body.targetMinutes !== undefined) {
      const minutes = body.targetMinutes === null || body.targetMinutes === '' ? null : Number(body.targetMinutes);
      if (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 600)) fail(400, 'intention_invalid', 'Minuti non validi.');
      if (minutes !== intention.target_minutes) restart = true;
      patch.target_minutes = minutes;
    }
    if (body.targetType !== undefined || body.targetId !== undefined) {
      const targetType = body.targetType ?? intention.target_type;
      if (!['task', 'mission'].includes(targetType)) fail(400, 'intention_invalid', 'Bersaglio non valido.');
      let targetId = String(body.targetId ?? intention.target_id);
      if (targetType === 'mission') {
        if (!UUID.test(targetId) || !database.prepare('SELECT 1 FROM missions WHERE id = ?').get(targetId)) fail(404, 'intention_target_missing', 'Missione non trovata.');
      } else {
        if (!/^\d+$/.test(targetId) || !database.prepare('SELECT 1 FROM tasks WHERE id = ?').get(Number(targetId))) fail(404, 'intention_target_missing', 'Compito non trovato.');
        targetId = String(seriesRootOf(database, Number(targetId)));
      }
      if (targetType !== intention.target_type || targetId !== intention.target_id) restart = true;
      patch.target_type = targetType;
      patch.target_id = targetId;
    }
    // Cambiare bersaglio fa ripartire la serie (decisione esplicita): la storia
    // del completamento resta, ma il proposito nuovo conta da oggi.
    if (restart) patch.streak_from = today();
    const keys = Object.keys(patch);
    if (!keys.length) fail(400, 'intention_invalid', 'Nessuna modifica.');
    patch.updated_at = new Date().toISOString();
    database.prepare(`UPDATE intentions SET ${keys.map(key => `${key} = @${key}`).join(', ')} WHERE id = @id`).run({ ...patch, id: intention.id });
    return { id: intention.id, restarted: restart };
  }));

  router.delete('/:id', handle(req => {
    const intention = row(req.params.id);
    database.prepare("UPDATE intentions SET state = 'dropped', updated_at = ? WHERE id = ?").run(new Date().toISOString(), intention.id);
    return { dropped: true };
  }));

  return router;
}
