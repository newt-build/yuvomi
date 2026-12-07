/**
 * Missioni: obiettivi della famiglia, con punti OPZIONALI.
 *
 * Una missione senza `points` non è una missione "da zero punti": è una cosa
 * che si fa e basta, e la serie serve a vederla crescere, non a monetizzarla.
 * Per questo il campo è nullable e la UI dice "solo serie" invece di "0 punti".
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import { isHouseholdMember, householdMemberSql, memberOrderSql } from '../services/household-members.js';
import { postLedger } from '../services/rewards.js';
import { civilDay, reconcileObjective, streakOverview, subjectsOf } from '../services/family-streaks.js';
import { seriesRootOf } from '../services/task-completions.js';
import { personAvatarUrlSql } from '../services/person-avatar.js';

export class MissionError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new MissionError(status, code, message); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(value, { min = 1, max = 400, field = 'testo' } = {}) {
  if (typeof value !== 'string') fail(400, 'mission_invalid', `${field} non valido.`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) fail(400, 'mission_invalid', `${field} non valido.`);
  return trimmed;
}

/** ISO week key in the household calendar: weekly missions complete once a week. */
export function weekKey(date) {
  const day = new Date(`${date}T00:00:00Z`);
  const weekday = (day.getUTCDay() + 6) % 7;
  const thursday = new Date(day.getTime() + (3 - weekday) * 86400000);
  const first = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round((thursday - first) / 604800000 + ((first.getUTCDay() + 6) % 7) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
function periodKey(mission, date) {
  if (mission.cadence === 'once') return 'once';
  if (mission.cadence === 'weekly') return weekKey(date);
  return date;
}
function weekdayOf(date) {
  return ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
}

export function createMissionsRouter({ database, now = () => new Date() }) {
  const router = express.Router();
  const today = () => civilDay(database, now());
  const members = () => database.prepare(`SELECT u.id, u.display_name AS label, ${personAvatarUrlSql('u')} AS avatar
    FROM users u WHERE ${householdMemberSql('u')} ORDER BY ${memberOrderSql('u')}`).all();

  router.use((req, res, next) => {
    if (!Number.isSafeInteger(req.authUserId) || req.authUserId < 1) return res.status(401).json({ error: 'Accesso non autorizzato.', code: 401 });
    if (req.authMethod === 'api_token' || (req.authMethod !== 'display' && !isHouseholdMember(req.authUserId, { db: database }))) {
      return res.status(403).json({ error: 'Missioni non disponibili per questo accesso.', code: 403 });
    }
    next();
  });
  const handle = action => (req, res) => {
    try { return res.json(action(req)); }
    catch (error) {
      if (error instanceof MissionError) return res.status(error.status).json({ error: error.message, code: error.status, reason: error.code });
      if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Operazione già registrata.', code: 409, reason: 'mission_conflict' });
      return res.status(500).json({ error: 'Missioni temporaneamente non disponibili.', code: 500 });
    }
  };
  const missionRow = id => {
    if (!UUID.test(String(id))) fail(400, 'mission_invalid', 'Missione non valida.');
    const row = database.prepare('SELECT * FROM missions WHERE id = ?').get(id);
    if (!row) fail(404, 'mission_not_found', 'Missione non trovata.');
    return row;
  };
  const subjectsFor = missionId => database.prepare('SELECT user_id FROM mission_subjects WHERE mission_id = ? ORDER BY user_id').all(missionId).map(row => row.user_id);

  router.get('/', handle(req => {
    const date = today();
    const people = members();
    const allowed = new Set(people.map(person => person.id));
    const missions = database.prepare('SELECT * FROM missions ORDER BY active DESC, created_at, id').all().map(row => {
      const subjectIds = subjectsFor(row.id).filter(id => allowed.has(id));
      const completions = database.prepare(`SELECT id,user_id,local_date,period_key,completed_at,points,source FROM mission_completions
        WHERE mission_id = ? AND revoked_at IS NULL ORDER BY completed_at DESC`).all(row.id);
      const period = periodKey(row, date);
      return {
        id: row.id, title: row.title, description: row.description, category: row.category,
        points: row.points, cadence: row.cadence, weekdays: row.weekdays ? JSON.parse(row.weekdays) : null,
        active: row.active === 1, subjectIds,
        doneToday: completions.filter(c => c.period_key === period).map(c => ({ id: c.id, userId: c.user_id, at: c.completed_at, points: c.points, source: c.source })),
        lastByUser: Object.fromEntries(subjectIds.map(id => [id, completions.find(c => c.user_id === id)?.local_date ?? null])),
      };
    });
    const selected = Number(req.query.userId) || null;
    const streaks = streakOverview(database, { today: date, userIds: selected && allowed.has(selected) ? [selected] : people.map(p => p.id) });
    const rules = database.prepare('SELECT * FROM streak_rules ORDER BY created_at').all();
    return { date, people, missions, streaks, rules, balances: balances(database, people.map(p => p.id)) };
  }));

  router.post('/', handle(req => {
    const body = req.body ?? {};
    const id = randomUUID();
    const subjectIds = Array.isArray(body.subjectIds) ? [...new Set(body.subjectIds.map(Number))] : [];
    if (!subjectIds.length || subjectIds.some(value => !isHouseholdMember(value, { db: database }))) {
      fail(400, 'mission_invalid', 'Scegli almeno una persona del nucleo familiare.');
    }
    const cadence = body.cadence ?? 'daily';
    if (!['daily', 'weekly', 'once', 'days'].includes(cadence)) fail(400, 'mission_invalid', 'Cadenza non valida.');
    const weekdays = cadence === 'days' ? [...new Set((body.weekdays ?? []).map(Number))].filter(d => d >= 1 && d <= 7) : null;
    if (cadence === 'days' && !weekdays.length) fail(400, 'mission_invalid', 'Scegli almeno un giorno della settimana.');
    const points = body.points === null || body.points === undefined || body.points === '' ? null : Number(body.points);
    if (points !== null && (!Number.isInteger(points) || points < 0 || points > 1000)) fail(400, 'mission_invalid', 'Punteggio non valido.');
    database.transaction(() => {
      database.prepare(`INSERT INTO missions(id,title,description,category,points,cadence,weekdays,created_by)
        VALUES(?,?,?,?,?,?,?,?)`).run(id, text(body.title, { max: 200, field: 'Titolo' }),
        body.description ? text(body.description, { max: 2000, field: 'Descrizione' }) : null,
        body.category === 'behavioral' ? 'behavioral' : 'other', points, cadence,
        weekdays ? JSON.stringify(weekdays) : null, req.authUserId);
      const insert = database.prepare('INSERT INTO mission_subjects(mission_id,user_id) VALUES(?,?)');
      for (const userId of subjectIds) insert.run(id, userId);
    })();
    return { id, points };
  }));


  // Regole serie anche per i compiti: un solo motore, un solo formato.
  router.post('/rules', handle(req => {
    const targetType = req.body?.targetType === 'task' ? 'task' : req.body?.targetType === 'mission' ? 'mission' : null;
    if (!targetType) fail(400, 'mission_invalid', 'Ambito della serie non valido.');
    const lengthDays = Number(req.body?.lengthDays);
    const bonusPoints = req.body?.bonusPoints === undefined || req.body?.bonusPoints === null ? 0 : Number(req.body.bonusPoints);
    if (!Number.isInteger(lengthDays) || lengthDays < 2 || lengthDays > 365) fail(400, 'mission_invalid', 'La serie deve durare da 2 a 365 giorni.');
    if (!Number.isInteger(bonusPoints) || bonusPoints < 0 || bonusPoints > 1000) fail(400, 'mission_invalid', 'Bonus non valido.');
    let targetId = String(req.body?.targetId ?? '');
    if (targetType === 'task') {
      if (!/^\d+$/.test(targetId) || !database.prepare('SELECT 1 FROM tasks WHERE id = ?').get(Number(targetId))) {
        fail(404, 'mission_not_found', 'Compito non trovato.');
      }
      targetId = String(seriesRootOf(database, Number(targetId)));
    } else {
      missionRow(targetId);
    }
    const existing = database.prepare('SELECT * FROM streak_rules WHERE target_type = ? AND target_id = ?').get(targetType, targetId);
    if (existing) {
      database.prepare('UPDATE streak_rules SET length_days = ?, bonus_points = ?, active = 1 WHERE id = ?').run(lengthDays, bonusPoints, existing.id);
      return { rule: database.prepare('SELECT * FROM streak_rules WHERE id = ?').get(existing.id) };
    }
    const id = randomUUID();
    database.prepare(`INSERT INTO streak_rules(id,target_type,target_id,length_days,bonus_points,active,created_by)
      VALUES(?,?,?,?,?,1,?)`).run(id, targetType, targetId, lengthDays, bonusPoints, req.authUserId);
    for (const userId of subjectsOf(database, targetType, targetId)) {
      reconcileObjective(database, { targetType, targetId, userIds: [userId] });
    }
    return { rule: database.prepare('SELECT * FROM streak_rules WHERE id = ?').get(id) };
  }));

  router.delete('/rules/:id', handle(req => {
    if (!UUID.test(String(req.params.id))) fail(400, 'mission_invalid', 'Regola non valida.');
    const rule = database.prepare('SELECT * FROM streak_rules WHERE id = ?').get(req.params.id);
    if (!rule) fail(404, 'mission_not_found', 'Regola non trovata.');
    const awards = database.prepare('SELECT count(*) AS n FROM streak_awards WHERE rule_id = ?').get(rule.id).n;
    if (awards) {
      database.prepare('UPDATE streak_rules SET active = 0 WHERE id = ?').run(rule.id);
      return { paused: true };
    }
    database.prepare('DELETE FROM streak_rules WHERE id = ?').run(rule.id);
    return { removed: true };
  }));

  router.patch('/:id', handle(req => {
    const mission = missionRow(req.params.id);
    const body = req.body ?? {};
    const patch = {};
    if (body.title !== undefined) patch.title = text(body.title, { max: 200, field: 'Titolo' });
    if (body.description !== undefined) patch.description = body.description ? text(body.description, { max: 2000, field: 'Descrizione' }) : null;
    if (body.category !== undefined) patch.category = body.category === 'behavioral' ? 'behavioral' : 'other';
    if (body.points !== undefined) {
      const points = body.points === null || body.points === '' ? null : Number(body.points);
      if (points !== null && (!Number.isInteger(points) || points < 0 || points > 1000)) fail(400, 'mission_invalid', 'Punteggio non valido.');
      patch.points = points;
    }
    if (body.active !== undefined) patch.active = body.active ? 1 : 0;
    if (body.cadence !== undefined) {
      if (!['daily', 'weekly', 'once', 'days'].includes(body.cadence)) fail(400, 'mission_invalid', 'Cadenza non valida.');
      patch.cadence = body.cadence;
    }
    const keys = Object.keys(patch);
    if (!keys.length) fail(400, 'mission_invalid', 'Nessuna modifica.');
    patch.updated_at = new Date().toISOString();
    database.prepare(`UPDATE missions SET ${keys.map(key => `${key} = @${key}`).join(', ')} WHERE id = @id`).run({ ...patch, id: mission.id });
    return { id: mission.id };
  }));

  router.delete('/:id', handle(req => {
    const mission = missionRow(req.params.id);
    const used = database.prepare('SELECT count(*) AS n FROM mission_completions WHERE mission_id = ?').get(mission.id).n;
    if (used) {
      // History stays: a mission with completions is paused, never erased.
      database.prepare('UPDATE missions SET active = 0, updated_at = ? WHERE id = ?').run(new Date().toISOString(), mission.id);
      return { id: mission.id, paused: true };
    }
    database.prepare('DELETE FROM streak_rules WHERE target_type = ? AND target_id = ?').run('mission', mission.id);
    database.prepare('DELETE FROM missions WHERE id = ?').run(mission.id);
    return { id: mission.id, deleted: true };
  }));

  router.post('/:id/completions', handle(req => {
    const mission = missionRow(req.params.id);
    if (mission.active !== 1) fail(409, 'mission_paused', 'La missione è in pausa.');
    const userId = Number(req.body?.userId);
    if (!Number.isSafeInteger(userId) || !subjectsFor(mission.id).includes(userId) || !isHouseholdMember(userId, { db: database })) {
      fail(403, 'mission_subject_forbidden', 'Questa missione non è assegnata a quella persona.');
    }
    const date = today();
    if (mission.cadence === 'days') {
      const weekdays = mission.weekdays ? JSON.parse(mission.weekdays) : [];
      if (!weekdays.includes(weekdayOf(date))) fail(409, 'mission_not_today', 'Oggi questa missione non è prevista.');
    }
    const period = periodKey(mission, date);
    const existing = database.prepare('SELECT * FROM mission_completions WHERE mission_id = ? AND user_id = ? AND period_key = ?').get(mission.id, userId, period);
    if (existing && existing.revoked_at === null) return { completion: existing, replay: true };
    const id = existing?.id ?? randomUUID();
    const result = database.transaction(() => {
      let ledgerId = null;
      const points = mission.points ?? 0;
      if (points > 0) {
        ledgerId = Number(postLedger(database, { userId, delta: points, type: 'earn',
          reason: `mission:${mission.id}`, taskId: null, createdBy: req.authUserId }).lastInsertRowid);
      }
      if (existing) {
        database.prepare(`UPDATE mission_completions SET revoked_at = NULL, revoked_by = NULL, completed_at = ?, points = ?, ledger_id = ?, source = ?
          WHERE id = ?`).run(new Date().toISOString(), points, ledgerId, req.authMethod === 'display' ? 'kiosk' : 'web', id);
      } else {
        database.prepare(`INSERT INTO mission_completions(id,mission_id,user_id,local_date,period_key,completed_at,source,points,ledger_id)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(id, mission.id, userId, date, period, new Date().toISOString(),
          req.authMethod === 'display' ? 'kiosk' : 'web', points, ledgerId);
      }
      reconcileObjective(database, { targetType: 'mission', targetId: mission.id, userIds: [userId] });
      return { completion: database.prepare('SELECT * FROM mission_completions WHERE id = ?').get(id) };
    })();
    return result;
  }));

  router.delete('/:id/completions/:completionId', handle(req => {
    const mission = missionRow(req.params.id);
    if (!UUID.test(String(req.params.completionId))) fail(400, 'mission_invalid', 'Completamento non valido.');
    const completion = database.prepare('SELECT * FROM mission_completions WHERE id = ? AND mission_id = ?').get(req.params.completionId, mission.id);
    if (!completion) fail(404, 'mission_not_found', 'Completamento non trovato.');
    if (completion.revoked_at) return { revoked: true, replay: true };
    database.transaction(() => {
      if (completion.ledger_id) {
        const row = database.prepare('SELECT user_id, delta FROM reward_ledger WHERE id = ?').get(completion.ledger_id);
        if (row) {
          const balance = database.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM reward_ledger WHERE user_id = ? AND unit = 'points'").get(row.user_id).b;
          if (balance - row.delta < 0) fail(409, 'mission_points_spent', 'I punti sono già stati usati: non posso annullare senza andare in negativo.');
          database.prepare('DELETE FROM reward_ledger WHERE id = ?').run(completion.ledger_id);
        }
      }
      database.prepare('UPDATE mission_completions SET revoked_at = ?, revoked_by = ? WHERE id = ?')
        .run(new Date().toISOString(), req.authUserId, completion.id);
      reconcileObjective(database, { targetType: 'mission', targetId: mission.id, userIds: [completion.user_id] });
    })();
    return { revoked: true };
  }));

  router.put('/:id/rule', handle(req => {
    const mission = missionRow(req.params.id);
    const lengthDays = Number(req.body?.lengthDays);
    const bonusPoints = req.body?.bonusPoints === undefined || req.body?.bonusPoints === null ? 0 : Number(req.body.bonusPoints);
    if (!Number.isInteger(lengthDays) || lengthDays < 2 || lengthDays > 365) fail(400, 'mission_invalid', 'La serie deve durare da 2 a 365 giorni.');
    if (!Number.isInteger(bonusPoints) || bonusPoints < 0 || bonusPoints > 1000) fail(400, 'mission_invalid', 'Bonus non valido.');
    const active = req.body?.active === false ? 0 : 1;
    const existing = database.prepare("SELECT * FROM streak_rules WHERE target_type = 'mission' AND target_id = ?").get(mission.id);
    if (existing) {
      database.prepare('UPDATE streak_rules SET length_days = ?, bonus_points = ?, active = ? WHERE id = ?')
        .run(lengthDays, bonusPoints, active, existing.id);
      if (existing.length_days !== lengthDays) {
        // A changed length is a different award ladder: drop old awards only if
        // their points were not spent, then recompute.
        for (const award of database.prepare('SELECT * FROM streak_awards WHERE rule_id = ?').all(existing.id)) {
          const row = award.ledger_id ? database.prepare('SELECT user_id, delta FROM reward_ledger WHERE id = ?').get(award.ledger_id) : null;
          if (row) {
            const balance = database.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM reward_ledger WHERE user_id = ? AND unit = 'points'").get(row.user_id).b;
            if (balance - row.delta < 0) fail(409, 'mission_points_spent', 'Alcuni bonus sono già stati usati: non posso riscrivere la regola.');
          }
          if (award.ledger_id) database.prepare('DELETE FROM reward_ledger WHERE id = ?').run(award.ledger_id);
          database.prepare('DELETE FROM streak_awards WHERE id = ?').run(award.id);
        }
      }
      const rule = database.prepare('SELECT * FROM streak_rules WHERE id = ?').get(existing.id);
      if (active) for (const userId of subjectsFor(mission.id)) reconcileObjective(database, { targetType: 'mission', targetId: mission.id, userIds: [userId] });
      return { rule };
    }
    const id = randomUUID();
    database.prepare(`INSERT INTO streak_rules(id,target_type,target_id,length_days,bonus_points,active,created_by)
      VALUES(?, 'mission', ?, ?, ?, ?, ?)`).run(id, mission.id, lengthDays, bonusPoints, active, req.authUserId);
    if (active) for (const userId of subjectsFor(mission.id)) reconcileObjective(database, { targetType: 'mission', targetId: mission.id, userIds: [userId] });
    return { rule: database.prepare('SELECT * FROM streak_rules WHERE id = ?').get(id) };
  }));

  router.delete('/:id/rule', handle(req => {
    const mission = missionRow(req.params.id);
    const rule = database.prepare("SELECT * FROM streak_rules WHERE target_type = 'mission' AND target_id = ?").get(mission.id);
    if (!rule) return { removed: false };
    const awards = database.prepare('SELECT count(*) AS n FROM streak_awards WHERE rule_id = ?').get(rule.id).n;
    if (awards) {
      // Awarded bonuses keep their points: deleting the rule would erase history.
      database.prepare('UPDATE streak_rules SET active = 0 WHERE id = ?').run(rule.id);
      return { paused: true };
    }
    database.prepare('DELETE FROM streak_rules WHERE id = ?').run(rule.id);
    return { removed: true };
  }));

  return router;
}

function balances(database, userIds) {
  if (!userIds.length) return {};
  const rows = database.prepare(`SELECT user_id, COALESCE(SUM(delta),0) AS balance FROM reward_ledger
    WHERE unit = 'points' AND user_id IN (${userIds.map(() => '?').join(',')}) GROUP BY user_id`).all(...userIds);
  return Object.fromEntries(rows.map(row => [row.user_id, row.balance]));
}
