/**
 * Propositi: impegni personali appoggiati a un obiettivo che esiste già.
 *
 * Non creano un quarto modo di dire "fatto": puntano a un compito o a una
 * missione, e il completamento resta quello. La serie è quindi quella
 * dell'obiettivo, filtrata dal giorno in cui il proposito è stato (ri)definito:
 * cambiare bersaglio fa ripartire il conteggio, senza cancellare la storia.
 */
import { completionDays, currentStreak, bestStreak, civilDay } from './family-streaks.js';

export function intentionLabel(database, targetType, targetId) {
  if (targetType === 'mission') {
    return database.prepare('SELECT title FROM missions WHERE id = ?').get(targetId)?.title ?? null;
  }
  if (!/^\d+$/.test(String(targetId))) return null;
  return database.prepare('SELECT title FROM tasks WHERE id = ?').get(Number(targetId))?.title ?? null;
}

/** Serie del proposito: giorni del bersaglio, dal giorno in cui è stato fissato. */
export function intentionStreak(database, intention, today = civilDay(database)) {
  const days = completionDays(database, {
    targetType: intention.target_type, targetId: intention.target_id, userId: intention.owner_user_id,
  }).filter(day => day >= intention.streak_from);
  return { current: currentStreak(days, today), best: bestStreak(days), last: [...new Set(days)].sort().at(-1) ?? null };
}

export function listIntentions(database, { ownerId = null, state = null, today = civilDay(database) } = {}) {
  const where = [], params = [];
  if (ownerId) { where.push('owner_user_id = ?'); params.push(ownerId); }
  if (state) { where.push('state = ?'); params.push(state); }
  const rows = database.prepare(`SELECT i.*, u.display_name AS owner_label,
      ${'u.avatar_data IS NOT NULL'} AS owner_has_photo
    FROM intentions i JOIN users u ON u.id = i.owner_user_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY i.state = 'active' DESC, i.created_at DESC`).all(...params);
  return rows.map(row => ({
    ...row,
    linkedLabel: intentionLabel(database, row.target_type, row.target_id),
    streak: intentionStreak(database, row, today),
  }));
}

/**
 * Radici di serie per le righe di una lista di compiti: un solo passaggio
 * ricorsivo, così il badge del proposito segue anche le istanze ricorrenti.
 */
export function taskRoots(database, taskIds) {
  const ids = [...new Set(taskIds.map(Number).filter(Number.isInteger))];
  if (!ids.length) return new Map();
  const rows = database.prepare(`WITH RECURSIVE chain(id, origin, depth) AS (
      SELECT id, recurrence_origin_id, 0 FROM tasks WHERE id IN (${ids.map(() => '?').join(',')})
      UNION ALL
      SELECT t.id, t.recurrence_origin_id, c.depth + 1
        FROM tasks t JOIN chain c ON t.id = c.origin WHERE c.depth < 1000
    )
    SELECT id, origin, depth FROM chain ORDER BY depth`).all(...ids);
  const roots = new Map();
  for (const row of rows) roots.set(row.id, row.origin ? (roots.get(row.origin) ?? row.origin) : row.id);
  return new Map(ids.map(id => [id, roots.get(id) ?? id]));
}

/** Propositi attivi per compito (radice di serie), pronti per il badge. */
export function intentionsForTasks(database, taskIds) {
  const roots = taskRoots(database, taskIds);
  if (!roots.size) return new Map();
  const wanted = new Set([...roots.values()].map(String));
  const rows = database.prepare(`SELECT i.id, i.target_id, i.title, i.target_minutes, i.owner_user_id, u.display_name AS owner_label
    FROM intentions i JOIN users u ON u.id = i.owner_user_id
    WHERE i.target_type = 'task' AND i.state = 'active'`).all();
  const out = new Map();
  for (const [taskId, root] of roots) {
    if (!wanted.has(String(root))) continue;
    const matches = rows.filter(row => String(row.target_id) === String(root));
    if (matches.length) out.set(taskId, matches.map(({ owner_label, ...rest }) => ({ ...rest, ownerLabel: owner_label })));
  }
  return out;
}
