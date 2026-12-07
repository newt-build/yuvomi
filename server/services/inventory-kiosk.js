/**
 * Modul: Inventar-Kiosk — server-owned Policy und sichere DTOs (G-1825)
 *
 * Der Kiosk-Adapter (Mastra) erreicht Inventar ausschliesslich ueber diese
 * Routen. Die Policy liegt im Server (Env JSON), nicht im Client oder Token.
 */

import crypto from 'node:crypto';
import * as db from '../db.js';

const ACTIONS = new Set(['read', 'move']);

function parseRoot() {
  const raw = process.env.YUVOMI_INVENTORY_KIOSK_POLICY;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isPositiveIntArray(value) {
  return Array.isArray(value)
    && value.every((entry) => Number.isSafeInteger(entry) && entry > 0);
}

export function policyKey(req) {
  return req?.authMethod === 'display'
    ? `display:${req.authUserId}`
    : `user:${req.authUserId}`;
}

export function readPolicy(req) {
  const root = parseRoot();
  if (!root) return null;
  const key = policyKey(req);
  if (!Object.prototype.hasOwnProperty.call(root, key)) return null;
  const value = root[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  // STRICT: genau diese vier Schluessel, alle Pflicht.
  const keys = Object.keys(value).sort();
  const expected = ['actions', 'containerIds', 'itemIds', 'locationIds'].sort();
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return null;

  if (!Array.isArray(value.actions) || value.actions.some((a) => typeof a !== 'string' || !ACTIONS.has(a))) return null;
  if (!isPositiveIntArray(value.itemIds)) return null;
  if (!isPositiveIntArray(value.locationIds)) return null;
  if (!isPositiveIntArray(value.containerIds)) return null;

  return {
    actions: [...new Set(value.actions)],
    itemIds: [...value.itemIds],
    locationIds: [...value.locationIds],
    containerIds: [...value.containerIds],
  };
}

export function hasAction(policy, action) {
  return Boolean(policy && Array.isArray(policy.actions) && policy.actions.includes(action));
}

function locationChain(locationId) {
  const chain = [];
  const seen = new Set();
  let currentId = locationId;
  while (currentId != null && !seen.has(currentId)) {
    seen.add(currentId);
    const loc = db.get().prepare('SELECT id, name, parent_id FROM inventory_locations WHERE id = ?').get(currentId);
    if (!loc) return null;
    chain.unshift(loc);
    currentId = loc.parent_id;
  }
  if (currentId != null) return null; // Zyklus
  return chain;
}

export function locationPath(locationId, policy = null) {
  const chain = locationChain(locationId);
  if (!chain || chain.length === 0) return null;
  if (policy) {
    for (const loc of chain) {
      if (!Array.isArray(policy.locationIds) || !policy.locationIds.includes(loc.id)) return null;
    }
  }
  return chain.map((loc) => loc.name).join(' · ');
}

function locationAllowed(policy, locationId) {
  const chain = locationChain(locationId);
  if (!chain || chain.length === 0) return false;
  return chain.every((loc) => Array.isArray(policy.locationIds) && policy.locationIds.includes(loc.id));
}

function effectiveContainer(row) {
  if (row?.location_id != null || row?.container_id == null) return null;
  const seen = new Set();
  let current = row.container_id;
  let immediateName = null;
  let locationId = null;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    const container = db.get().prepare('SELECT id, name, kind, status, location_id, container_id FROM inventory_items WHERE id = ?').get(current);
    if (!container || container.kind !== 'container' || container.status !== 'active') return null;
    if (immediateName === null) immediateName = container.name;
    if (container.location_id != null) {
      locationId = container.location_id;
      break;
    }
    current = container.container_id;
  }
  if (immediateName === null) return null;
  return { name: immediateName, locationId };
}

export function itemDto(row, policy = null) {
  if (!row) return null;
  const container = effectiveContainer(row);
  const effectiveLocationId = row.location_id != null
    ? row.location_id
    : (container ? container.locationId : null);
  const out = {
    id: row.id,
    name: row.name,
    kind: row.kind,
    locationId: row.location_id ?? null,
    containerId: row.container_id ?? null,
    locationPath: locationPath(effectiveLocationId, policy),
    version: String(row.revision ?? 1),
  };
  if (container) out.containerName = container.name;
  return out;
}

export function destinationLocationDto(row, policy = null) {
  return {
    kind: 'location',
    id: row.id,
    name: row.name,
    locationPath: locationPath(row.id, policy),
    version: String(row.revision ?? 1),
  };
}

export function destinationContainerDto(row, policy = null) {
  return {
    kind: 'container',
    id: row.id,
    name: row.name,
    locationPath: locationPath(row.location_id, policy),
    version: String(row.revision ?? 1),
  };
}

function containerChainAllowed(policy, containerId, seen = new Set()) {
  if (containerId == null) return true;
  if (seen.has(containerId)) return false;
  seen.add(containerId);
  const row = db.get().prepare('SELECT id, kind, status, location_id, container_id FROM inventory_items WHERE id = ?').get(containerId);
  if (!row || row.kind !== 'container' || row.status !== 'active') return false;
  if (!policy.containerIds.includes(row.id)) return false;
  if (row.location_id != null && !locationAllowed(policy, row.location_id)) return false;
  if (row.container_id != null) {
    if (!policy.containerIds.includes(row.container_id)) return false;
    return containerChainAllowed(policy, row.container_id, seen);
  }
  return true;
}

export function itemVisible(policy, item) {
  if (!item || item.status !== 'active' || item.kind !== 'item') return false;
  if (!policy.itemIds.includes(item.id)) return false;
  if (item.location_id != null && !locationAllowed(policy, item.location_id)) return false;
  if (item.container_id != null && !containerChainAllowed(policy, item.container_id)) return false;
  return true;
}

export function destinationAllowed(policy, kind, row) {
  if (!row) return false;
  if (kind === 'location') {
    return locationAllowed(policy, row.id);
  }
  if (kind === 'container') {
    if (row.kind !== 'container' || row.status !== 'active') return false;
    if (!policy.containerIds.includes(row.id)) return false;
    if (row.location_id != null && !locationAllowed(policy, row.location_id)) return false;
    if (row.container_id != null && !containerChainAllowed(policy, row.container_id)) return false;
    return true;
  }
  return false;
}

export function canonicalRequestHash(req) {
  // Lokale Kopie, um Abhaengigkeit vom Middleware-Modul zu vermeiden.
  const body = req.body === undefined ? null : req.body;
  const canonicalize = (value) => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
  };
  return crypto.createHash('sha256')
    .update(`${req.method}\n${req.path}\n${canonicalize(body)}`)
    .digest('hex');
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
