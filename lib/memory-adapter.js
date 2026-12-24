// Read-only adapter from the original Mind Sea graph to the normalized MemoryRecord shape.
// It does not create a second store and never mutates legacy nodes.
import { loadGraph, recall as legacyRecall, remember as legacyRemember, GLOBAL_SEA } from './mind.js';
function sourceType(source) { if (source === 'owner') return 'user'; if (source === 'self') return 'self'; if (source === 'group') return 'group'; if (source === 'web') return 'web'; return 'unknown'; }
export function normalizeLegacyNode(node, { sea = GLOBAL_SEA, characterId, entryId } = {}) {
  if (!node || typeof node !== 'object') return null;
  const hasOwnership = typeof node.characterId === 'string' && typeof node.entryId === 'string';
  const mapped = hasOwnership && (!characterId || node.characterId === characterId) && (!entryId || node.entryId === entryId);
  const privacyScope = node.privacyScope || (mapped ? 'entry' : 'quarantine');
  return Object.freeze({
    id: node.id, characterId: node.characterId ?? null, entryId: node.entryId ?? null,
    type: Array.isArray(node.type) ? [...node.type] : (node.type ? [node.type] : ['Semantic']),
    content: String(node.text || ''), summary: node.summary || undefined,
    sourceType: node.sourceType || sourceType(node.source), confidence: typeof node.confidence === 'number' ? node.confidence : 1,
    importance: node.level || 'normal', sensitivity: node.sensitivity || 'normal', privacyScope,
    status: node.status || 'active', createdAt: node.created || null, updatedAt: node.updated || null, version: node.version || 1,
    sourceRecordIds: Array.isArray(node.sourceRecordIds) ? [...node.sourceRecordIds] : undefined,
    rawArchiveRefs: Array.isArray(node.rawArchiveRefs) ? [...node.rawArchiveRefs] : undefined,
    legacy: Object.freeze({ sea, level: node.level, source: node.source, tags: Array.isArray(node.tags) ? [...node.tags] : [], raw: node.raw || '' }),
    migration: Object.freeze({ state: mapped ? 'mapped' : 'quarantine', reason: mapped ? 'explicit-ownership' : (hasOwnership ? 'context-mismatch' : 'ownership-unknown') }),
  });
}
export function listLegacyRecords(sea = GLOBAL_SEA, ctx = {}) {
  const g = loadGraph(sea);
  return g.nodes.map((n) => normalizeLegacyNode(n, { sea, ...ctx })).filter(Boolean);
}
export function listMappedLegacyRecords(sea = GLOBAL_SEA, ctx = {}) {
  return listLegacyRecords(sea, ctx).filter((r) => r.migration.state === 'mapped');
}
export function listQuarantinedLegacyRecords(sea = GLOBAL_SEA, ctx = {}) {
  return listLegacyRecords(sea, ctx).filter((r) => r.migration.state === 'quarantine');
}
export function legacySearch(sea, query, topN = null) { return legacyRecall(sea, query, topN); }
// Compatibility write path: still writes the single legacy graph; new fields are not invented here.
export function appendLegacyRecord(sea, text, level = 'normal', tags = [], source = 'self', raw = '') {
  return legacyRemember(sea, text, level, tags, source, raw);
}
export const MEMORY_ADAPTER_INFO = Object.freeze({ source: 'legacy Mind Sea graph', writes: 'single legacy graph via mind.remember', secondStore: false });
