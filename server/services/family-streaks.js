/**
 * Serie (streak) engine shared by Compiti and Missioni.
 *
 * A streak is DERIVED, never stored as truth: it is the run of consecutive
 * civil days (household timezone) in which the objective was completed by that
 * person. Only the awards are written, keyed by the streak's end date, so a
 * bonus can be paid exactly once per reached block and replayed for every
 * further block while the rule stays active.
 *
 * PUNTI SONO OPZIONALI. A mission with `points IS NULL` only tracks; a rule
 * with `bonus_points = 0` only celebrates. Both are first-class: the household
 * must be able to say "l'ho apparecchiata per 7 giorni" without turning help
 * into a currency.
 */
import { randomUUID } from 'node:crypto';
import { seriesRootOf, completionHistoryCond } from './task-completions.js';
import { postLedger } from './rewards.js';
import { householdTimeZone, utcToWall } from '../utils/timezone.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export class StreakError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function civilDay(database, instant = new Date()) {
  const iso = instant instanceof Date ? instant.toISOString() : new Date(instant).toISOString();
  return utcToWall(iso, householdTimeZone(database))?.date ?? iso.slice(0, 10);
}

export function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** Consecutive runs of calendar days, oldest first. */
export function runsOf(days) {
  const sorted = [...new Set(days)].filter(day => DATE.test(day)).sort();
  const runs = [];
  for (const day of sorted) {
    const last = runs.at(-1);
    if (last && addDays(last.at(-1), 1) === day) last.push(day);
    else runs.push([day]);
  }
  return runs;
}

/** Current streak ends today, or yesterday while today is still open. */
export function currentStreak(days, today) {
  const present = new Set(days);
  let cursor = present.has(today) ? today : present.has(addDays(today, -1)) ? addDays(today, -1) : null;
  if (!cursor) return 0;
  let length = 0;
  while (present.has(cursor)) { length += 1; cursor = addDays(cursor, -1); }
  return length;
}

export function bestStreak(days) {
  return runsOf(days).reduce((max, run) => Math.max(max, run.length), 0);
}

/** End dates of every reached block of `length` days inside a run (repeats). */
export function awardDates(days, length) {
  const out = [];
  for (const run of runsOf(days)) {
    for (let index = length - 1; index < run.length; index += length) out.push(run[index]);
  }
  return out;
}

/** Completion days for a mission or a task series, per person. */
export function completionDays(database, { targetType, targetId, userId }) {
  if (targetType === 'mission') {
    return database.prepare(`SELECT local_date AS day FROM mission_completions
      WHERE mission_id = ? AND user_id = ? AND revoked_at IS NULL`).all(targetId, userId).map(row => row.day);
  }
  const series = /^\d+$/.test(String(targetId)) ? seriesRootOf(database, Number(targetId)) : null;
  if (!series) return [];
  const zone = householdTimeZone(database);
  return database.prepare(`SELECT c.completed_at, c.user_id, c.done_by_user_id
      FROM task_completions c JOIN tasks t ON t.id = c.task_id
      WHERE c.series_id = ? AND c.revoked_at IS NULL AND ${completionHistoryCond('t')}`)
    .all(series)
    .filter(row => row.user_id === userId || row.done_by_user_id === userId)
    .map(row => utcToWall(row.completed_at, zone)?.date)
    .filter(Boolean);
}

export function subjectsOf(database, targetType, targetId) {
  if (targetType === 'mission') {
    return database.prepare('SELECT user_id FROM mission_subjects WHERE mission_id = ?').all(targetId).map(row => row.user_id);
  }
  const series = /^\d+$/.test(String(targetId)) ? seriesRootOf(database, Number(targetId)) : null;
  if (!series) return [];
  return database.prepare(`SELECT DISTINCT COALESCE(c.done_by_user_id, c.user_id) AS user_id
      FROM task_completions c JOIN tasks t ON t.id = c.task_id
      WHERE c.series_id = ? AND c.revoked_at IS NULL AND ${completionHistoryCond('t')}
        AND COALESCE(c.done_by_user_id, c.user_id) IS NOT NULL`).all(series).map(row => row.user_id);
}

function reverseLedger(database, ledgerId, points) {
  if (!ledgerId || points <= 0) return true;
  const row = database.prepare('SELECT user_id, delta FROM reward_ledger WHERE id = ?').get(ledgerId);
  if (!row) return true;
  const balance = database.prepare("SELECT COALESCE(SUM(delta),0) AS b FROM reward_ledger WHERE user_id = ? AND unit = 'points'").get(row.user_id).b;
  // Already spent: keep the award instead of inventing a negative balance.
  if (balance - row.delta < 0) return false;
  database.prepare('DELETE FROM reward_ledger WHERE id = ?').run(ledgerId);
  return true;
}

/**
 * Bring the awards of one rule and one person in line with their completions.
 * Idempotent: missing blocks are inserted, revoked blocks are removed when the
 * points are still available.
 */
export function reconcileRule(database, rule, userId, { today = civilDay(database) } = {}) {
  if (rule.target_type === 'task' && !/^\d+$/.test(rule.target_id)) return { added: 0, removed: 0 };
  const days = completionDays(database, { targetType: rule.target_type, targetId: rule.target_id, userId });
  const expected = new Set(awardDates(days, rule.length_days));
  const existing = database.prepare('SELECT * FROM streak_awards WHERE rule_id = ? AND user_id = ?').all(rule.id, userId);
  let added = 0, removed = 0;
  for (const award of existing) {
    if (expected.has(award.streak_end_date)) continue;
    if (!reverseLedger(database, award.ledger_id, award.points)) continue;
    database.prepare('DELETE FROM streak_awards WHERE id = ?').run(award.id);
    removed += 1;
  }
  const known = new Set(existing.map(award => award.streak_end_date));
  for (const endDate of expected) {
    if (known.has(endDate)) continue;
    let ledgerId = null;
    if (rule.bonus_points > 0) {
      ledgerId = Number(postLedger(database, {
        userId, delta: rule.bonus_points, type: 'earn', reason: `streak:${rule.id}`,
      }).lastInsertRowid);
    }
    database.prepare(`INSERT INTO streak_awards(id,rule_id,user_id,streak_end_date,streak_length,points,ledger_id,awarded_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(randomUUID(), rule.id, userId, endDate, rule.length_days, rule.bonus_points, ledgerId, new Date().toISOString());
    added += 1;
  }
  return { added, removed };
}

/** Reconcile every active rule matching an objective, for the people involved. */
export function reconcileObjective(database, { targetType, targetId, userIds = null }) {
  const rules = database.prepare('SELECT * FROM streak_rules WHERE target_type = ? AND target_id = ? AND active = 1').all(targetType, String(targetId));
  let added = 0, removed = 0;
  for (const rule of rules) {
    const users = userIds ?? subjectsOf(database, targetType, targetId);
    for (const userId of users) {
      if (!Number.isSafeInteger(userId)) continue;
      const result = database.transaction(() => reconcileRule(database, rule, userId))();
      added += result.added; removed += result.removed;
    }
  }
  return { added, removed };
}

/** Streaks for every objective that has a rule, plus the ones asked for. */
export function streakOverview(database, { userIds = [], today = civilDay(database) } = {}) {
  const rules = database.prepare('SELECT * FROM streak_rules ORDER BY created_at').all();
  const out = [];
  for (const rule of rules) {
    const users = userIds.length ? userIds.filter(id => subjectsOf(database, rule.target_type, rule.target_id).includes(id)) : subjectsOf(database, rule.target_type, rule.target_id);
    for (const userId of users) {
      const days = completionDays(database, { targetType: rule.target_type, targetId: rule.target_id, userId });
      out.push({
        targetType: rule.target_type, targetId: rule.target_id, userId,
        current: currentStreak(days, today), best: bestStreak(days),
        lengthDays: rule.length_days, bonusPoints: rule.bonus_points, active: rule.active === 1,
        last: [...new Set(days)].sort().at(-1) ?? null,
      });
    }
  }
  return out;
}
