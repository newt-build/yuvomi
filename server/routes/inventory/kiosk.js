import express from 'express';
import * as db from '../../db.js';
import * as kiosk from '../../services/inventory-kiosk.js';

const router = express.Router();

const ITEM_FIELDS = 'id, name, kind, location_id, container_id, status, revision';
const LOCATION_FIELDS = 'id, name, parent_id, revision';

function deny(res) {
  return res.status(403).json({ error: 'Inventory kiosk policy denied.', code: 403, reason: 'inventory_kiosk_policy_denied' });
}

function badRequest(res, message) {
  return res.status(400).json({ error: message, code: 400 });
}

function requirePolicy(req, res, action) {
  const policy = kiosk.readPolicy(req);
  if (!policy || !kiosk.hasAction(policy, action)) {
    deny(res);
    return null;
  }
  return policy;
}

function parseStrictId(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

function parseQueryInt(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n)) return null;
  return Math.min(Math.max(n, min), max);
}

function validateMoveBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort();
  const expected = ['destination', 'expectedDestinationVersion', 'expectedVersion', 'itemId', 'operationId'].sort();
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return null;

  if (typeof body.operationId !== 'string' || !kiosk.UUID_RE.test(body.operationId)) return null;
  if (!Number.isInteger(body.itemId) || !Number.isSafeInteger(body.itemId) || body.itemId <= 0) return null;
  if (typeof body.expectedVersion !== 'string' || body.expectedVersion.trim() === '') return null;
  if (typeof body.expectedDestinationVersion !== 'string' || body.expectedDestinationVersion.trim() === '') return null;

  const dest = body.destination;
  if (!dest || typeof dest !== 'object' || Array.isArray(dest)) return null;
  const destKeys = Object.keys(dest).sort();
  if (destKeys.length !== 2 || destKeys[0] !== 'id' || destKeys[1] !== 'kind') return null;
  if (dest.kind !== 'location' && dest.kind !== 'container') return null;
  if (!Number.isInteger(dest.id) || !Number.isSafeInteger(dest.id) || dest.id <= 0) return null;

  return {
    operationId: body.operationId,
    itemId: body.itemId,
    expectedVersion: body.expectedVersion,
    destination: { kind: dest.kind, id: dest.id },
    expectedDestinationVersion: body.expectedDestinationVersion,
  };
}

// GET /items
router.get('/items', (req, res) => {
  const policy = requirePolicy(req, res, 'read');
  if (!policy) return;

  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const limit = parseQueryInt(req.query.limit, 50, 1, 200);
  if (limit === null) return badRequest(res, 'Invalid limit.');
  const offset = parseQueryInt(req.query.offset, 0, 0, 100000);
  if (offset === null) return badRequest(res, 'Invalid offset.');

  const rows = db.get().prepare(`
    SELECT ${ITEM_FIELDS} FROM inventory_items WHERE status = 'active' ORDER BY name COLLATE NOCASE ASC
  `).all();

  const allowed = rows
    .filter((row) => row.kind === 'item')
    .filter((row) => kiosk.itemVisible(policy, row))
    .filter((row) => {
      if (!q) return true;
      return String(row.name || '').toLowerCase().includes(q.toLowerCase());
    });

  const total = allowed.length;
  const page = allowed.slice(offset, offset + limit).map((row) => kiosk.itemDto(row, policy));
  const truncated = offset + page.length < total;

  return res.json({ items: page, total, truncated });
});

// GET /items/:id
router.get('/items/:id', (req, res) => {
  const policy = requirePolicy(req, res, 'read');
  if (!policy) return;

  const id = parseStrictId(req.params.id);
  if (id === null) return res.status(404).json({ error: 'Not found.', code: 404 });

  const row = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(id);
  if (!row || row.kind !== 'item' || row.status !== 'active' || !kiosk.itemVisible(policy, row)) {
    return res.status(404).json({ error: 'Not found.', code: 404 });
  }
  return res.json({ item: kiosk.itemDto(row, policy) });
});

// GET /destinations
router.get('/destinations', (req, res) => {
  const policy = requirePolicy(req, res, 'read');
  if (!policy) return;

  const destinations = [];

  const locations = db.get().prepare(`SELECT ${LOCATION_FIELDS} FROM inventory_locations ORDER BY name COLLATE NOCASE ASC`).all();
  for (const loc of locations) {
    if (!kiosk.destinationAllowed(policy, 'location', loc)) continue;
    destinations.push(kiosk.destinationLocationDto(loc, policy));
  }

  const containers = db.get().prepare(`
    SELECT ${ITEM_FIELDS} FROM inventory_items WHERE kind = 'container' AND status = 'active' ORDER BY name COLLATE NOCASE ASC
  `).all();
  for (const container of containers) {
    if (!kiosk.destinationAllowed(policy, 'container', container)) continue;
    destinations.push(kiosk.destinationContainerDto(container, policy));
  }

  return res.json({ destinations });
});

// POST /moves
router.post('/moves', (req, res) => {
  const policy = requirePolicy(req, res, 'move');
  if (!policy) return;

  const parsed = validateMoveBody(req.body);
  if (!parsed) return badRequest(res, 'Invalid move request.');

  const principalKey = kiosk.policyKey(req);

  const hash = kiosk.canonicalRequestHash(req);

  const existing = db.get().prepare(
    'SELECT * FROM inventory_kiosk_moves WHERE principal_key = ? AND operation_id = ?',
  ).get(principalKey, parsed.operationId);

  if (existing) {
    if (existing.request_hash !== hash) {
      return res.status(409).json({ error: 'Operation id reused with different request.', code: 409, reason: 'operation_id_body_mismatch' });
    }

    // Idempotenz-Replay: Ressourcen neu validieren, keine revokierten Daten.
    const current = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.itemId);
    if (!current || current.kind !== 'item' || current.status !== 'active') {
      return res.status(404).json({ error: 'Item not found.', code: 404 });
    }
    if (!kiosk.itemVisible(policy, current)) return deny(res);

    let destinationRow = null;
    if (parsed.destination.kind === 'location') {
      destinationRow = db.get().prepare(`SELECT ${LOCATION_FIELDS} FROM inventory_locations WHERE id = ?`).get(parsed.destination.id);
    } else {
      destinationRow = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.destination.id);
    }
    if (!destinationRow) return res.status(404).json({ error: 'Destination not found.', code: 404 });
    if (!kiosk.destinationAllowed(policy, parsed.destination.kind, destinationRow)) return deny(res);

    let receipt = null;
    try { receipt = JSON.parse(existing.response_body); } catch { receipt = null; }
    const originalItem = (receipt && typeof receipt === 'object') ? receipt.item : null;
    const currentDto = kiosk.itemDto(current, policy);
    const originalVersion = originalItem ? String(originalItem.version) : null;
    const originalLocationId = originalItem ? originalItem.locationId : null;
    const originalContainerId = originalItem ? originalItem.containerId : null;
    const changed = !originalItem
      || originalVersion !== currentDto.version
      || originalLocationId !== currentDto.locationId
      || originalContainerId !== currentDto.containerId;

    const response = {
      operationId: parsed.operationId,
      // Never replay historical labels/paths after their resources were renamed or moved.
      // The immutable receipt proves execution; the public DTO is always freshly authorized.
      item: currentDto,
      replayed: true,
      changed,
    };
    if (changed) response.currentItem = currentDto;
    return res.json(response);
  }

  const item = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.itemId);
  if (!item || item.kind !== 'item' || item.status !== 'active') {
    return res.status(404).json({ error: 'Item not found.', code: 404 });
  }
  if (!kiosk.itemVisible(policy, item)) return deny(res);

  // Destination laden + Version pruefen.
  let destinationRow = null;
  if (parsed.destination.kind === 'location') {
    destinationRow = db.get().prepare(`SELECT ${LOCATION_FIELDS} FROM inventory_locations WHERE id = ?`).get(parsed.destination.id);
  } else {
    destinationRow = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.destination.id);
  }
  if (!destinationRow) {
    return res.status(404).json({ error: 'Destination not found.', code: 404 });
  }
  if (!kiosk.destinationAllowed(policy, parsed.destination.kind, destinationRow)) return deny(res);

  // Stale checks.
  if (String(item.revision ?? 1) !== parsed.expectedVersion) {
    return res.status(409).json({ error: 'Item version mismatch.', code: 409, reason: 'item_version_conflict' });
  }
  if (String(destinationRow.revision ?? 1) !== parsed.expectedDestinationVersion) {
    return res.status(409).json({ error: 'Destination version mismatch.', code: 409, reason: 'destination_version_conflict' });
  }

  // Selbstverschiebung in sich selbst verhindern.
  if (parsed.destination.kind === 'container' && parsed.destination.id === parsed.itemId) {
    return badRequest(res, 'Cannot move an item into itself.');
  }

  // Transaktion: verify + update nur location_id/container_id + Receipt.
  const tx = db.get().transaction(() => {
    const freshItem = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.itemId);
    if (!freshItem || freshItem.status !== 'active' || freshItem.kind !== 'item') throw new Error('ITEM_GONE');
    if (String(freshItem.revision ?? 1) !== parsed.expectedVersion) throw new Error('ITEM_STALE');

    let freshDest = null;
    if (parsed.destination.kind === 'location') {
      freshDest = db.get().prepare(`SELECT ${LOCATION_FIELDS} FROM inventory_locations WHERE id = ?`).get(parsed.destination.id);
    } else {
      freshDest = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.destination.id);
    }
    if (!freshDest) throw new Error('DEST_GONE');
    if (String(freshDest.revision ?? 1) !== parsed.expectedDestinationVersion) throw new Error('DEST_STALE');

    if (parsed.destination.kind === 'location') {
      db.get().prepare('UPDATE inventory_items SET location_id = ?, container_id = NULL WHERE id = ?')
        .run(parsed.destination.id, parsed.itemId);
    } else {
      db.get().prepare('UPDATE inventory_items SET location_id = NULL, container_id = ? WHERE id = ?')
        .run(parsed.destination.id, parsed.itemId);
    }

    const updated = db.get().prepare(`SELECT ${ITEM_FIELDS} FROM inventory_items WHERE id = ?`).get(parsed.itemId);

    db.get().prepare(`
      INSERT INTO inventory_kiosk_moves (principal_key, operation_id, request_hash, item_id, status, response_body)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(principalKey, parsed.operationId, hash, parsed.itemId, 200, JSON.stringify({ operationId: parsed.operationId, item: kiosk.itemDto(updated, policy), replayed: false }));

    return updated;
  });

  let updated;
  try {
    updated = tx();
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg === 'ITEM_GONE') return res.status(404).json({ error: 'Item not found.', code: 404 });
    if (msg === 'ITEM_STALE') return res.status(409).json({ error: 'Item version mismatch.', code: 409, reason: 'item_version_conflict' });
    if (msg === 'DEST_GONE') return res.status(404).json({ error: 'Destination not found.', code: 404 });
    if (msg === 'DEST_STALE') return res.status(409).json({ error: 'Destination version mismatch.', code: 409, reason: 'destination_version_conflict' });
    throw err;
  }

  return res.json({ operationId: parsed.operationId, item: kiosk.itemDto(updated, policy), replayed: false });
});

export default router;
