// M1 Memory service over the existing Mind Sea graph (single authority).
// The legacy graph is retained and extended in place; no second database is
// created. New records written with an AuthContext carry character/entry
// ownership. Legacy nodes without ownership remain quarantine-only for the
// normalized service view.
import fs from 'node:fs';
import path from 'node:path';
import { loadGraph, saveGraph, remember, recall as legacyRecall, stats as legacyStats, consolidate, diaryWrite, diaryRead, GLOBAL_SEA } from './mind.js';
import { findChat, readChat } from './chatlog.js';
import { listLegacyRecords, normalizeLegacyNode } from './memory-adapter.js';
import { NonceStore } from './principal.js';
import { createEmbeddingProvider, vectorSearch, PersistentVectorIndex } from './embedding.js';
function apiError(code, message) { const e = new Error(message || code); e.code = code; return e; }
function tokenize(s) { return [...new Set(String(s || '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((x) => x.length >= 2))]; }
export class MemoryService {
  constructor({ authorizer, embeddingProvider = createEmbeddingProvider(), lockTimeoutMs = 5000, hostHome = process.env.DSH_HOME } = {}) {
    if (!authorizer || !authorizer.modeContext) throw apiError('E_MODE_REQUIRED', 'MemoryService requires Authorizer with modeContext');
    this.authorizer = authorizer; this.modeContext = authorizer.modeContext; this.embeddingProvider = embeddingProvider; this.lockTimeoutMs = lockTimeoutMs; this.hostHome = hostHome;
    this.root = this.modeContext.dataRoot;
    this.vectorIndex = new PersistentVectorIndex({ file: path.join(this.root, 'runtime', 'vector-index.json'), provider: embeddingProvider });
    this.lockFile = path.join(this.root, 'runtime', 'memory.lock');
    fs.mkdirSync(path.dirname(this.lockFile), { recursive: true, mode: 0o700 });
  }
  _lock(fn) { return new NonceStore(this.lockFile, { lockTimeoutMs: this.lockTimeoutMs })._lock(fn); }
  _withLock(fn) { return this._lock(fn); }
  _authorize(ctx, operation, sea) { this.authorizer.authorize(ctx, { operation, sea }); }
  _visible(ctx, sea, { includeQuarantine = false } = {}) {
    const list = listLegacyRecords(sea, { characterId: ctx.characterId, entryId: ctx.entryId });
    const admin = includeQuarantine && this.authorizer.decide(ctx, { operation: 'memory.admin', sea }).allow;
    return list.filter((r) => r.status !== 'archived' && (r.migration.state === 'mapped' || admin));
  }
  remember(ctx, { sea = GLOBAL_SEA, text, level = 'normal', tags = [], raw = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    if (level === 'core') this._authorize(ctx, 'memory.core.write', sea);
    const source = this.authorizer.sourceFor(ctx, sea);
    const r = remember(sea, text, level, tags, source, raw, { characterId: ctx.characterId, entryId: ctx.entryId });
    if (!r.ok) throw apiError('E_VALIDATION', r.error);
    return normalizeLegacyNode(r.node, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
  }
  read(ctx, { sea = GLOBAL_SEA, id, includeQuarantine = false } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const r = listLegacyRecords(sea, { characterId: ctx.characterId, entryId: ctx.entryId }).find((x) => x.id === id);
    if (!r) throw apiError('E_NOT_FOUND');
    if (r.migration.state !== 'mapped' && !(includeQuarantine && this.authorizer.decide(ctx, { operation: 'memory.admin', sea }).allow)) throw apiError('E_NOT_FOUND');
    if (r.status === 'archived') throw apiError('E_NOT_FOUND');
    return r;
  }
  find(ctx, { sea = GLOBAL_SEA, query = {}, includeQuarantine = false } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    let items = this._visible(ctx, sea, { includeQuarantine });
    if (query.text) { const q = String(query.text).toLowerCase(); items = items.filter((r) => r.content.toLowerCase().includes(q)); }
    if (query.types?.length) items = items.filter((r) => r.type.some((t) => query.types.includes(t)));
    if (query.tags?.length) items = items.filter((r) => query.tags.every((t) => (r.legacy.tags || []).includes(t)));
    if (query.statuses?.length) items = items.filter((r) => query.statuses.includes(r.status));
    return items;
  }
  recall(ctx, { sea = GLOBAL_SEA, query, topN = 5, includeQuarantine = false } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const records = this._visible(ctx, sea, { includeQuarantine });
    const q = String(query || '').toLowerCase(); if (!q) return { items: [], degraded: false };
    const tokens = tokenize(q); let vec = { items: [], degraded: true };
    try { vec = this.vectorIndex.search(q, records, topN * 2); } catch { try { vec = vectorSearch(records, q, this.embeddingProvider, topN * 2); } catch { vec = { items: [], degraded: true }; } }
    const vectorById = new Map((vec.items || []).map((x) => [x.record.id, x.score]));
    const items = records.map((r) => {
      const hay = r.content.toLowerCase(); const hits = tokens.filter((t) => hay.includes(t)).length;
      const kw = tokens.length ? hits / tokens.length : 0; const vs = vectorById.get(r.id) || 0;
      return { record: r, score: kw * 0.75 + vs * 0.25, route: kw ? (vs ? 'keyword+vector' : 'keyword') : 'vector' };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, topN);
    return { items, degraded: !!vec.degraded };
  }
  revise(ctx, { sea = GLOBAL_SEA, id, text, tags, level, reason = '', expectedVersion = null } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    if (level === 'core') this._authorize(ctx, 'memory.core.write', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const n = g.nodes.find((x) => x.id === id);
      if (!n) throw apiError('E_NOT_FOUND');
      if (n.characterId && (n.characterId !== ctx.characterId || n.entryId !== ctx.entryId)) throw apiError('E_FORBIDDEN');
      if (expectedVersion !== null && (n.version || 1) !== expectedVersion) throw apiError('E_VERSION_MISMATCH');
      const prev = n.version || 1;
      if (text !== undefined) n.text = String(text);
      if (Array.isArray(tags)) n.tags = tags.filter(Boolean).slice(0, 8);
      if (level !== undefined) { if (!['core', 'important', 'normal'].includes(level)) throw apiError('E_VALIDATION', 'invalid level'); n.level = level; }
      n.updated = Date.now() / 1000; n.version = prev + 1; n.revisions = Array.isArray(n.revisions) ? n.revisions : [];
      n.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: 'edit', previousVersion: prev, newVersion: n.version, createdAt: n.updated, reason });
      saveGraph(sea, g);
      return normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
    });
  }
  archive(ctx, { sea = GLOBAL_SEA, id, reason = '' } = {}) { return this._status(ctx, sea, id, 'archived', reason); }
  restore(ctx, { sea = GLOBAL_SEA, id, reason = '' } = {}) { return this._status(ctx, sea, id, 'active', reason); }
  _status(ctx, sea, id, status, reason) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const n = g.nodes.find((x) => x.id === id); if (!n) throw apiError('E_NOT_FOUND');
      if (n.characterId && (n.characterId !== ctx.characterId || n.entryId !== ctx.entryId)) throw apiError('E_FORBIDDEN');
      const prev = n.version || 1; n.status = status; n.updated = Date.now() / 1000; n.version = prev + 1;
      n.revisions = Array.isArray(n.revisions) ? n.revisions : [];
      n.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: status === 'archived' ? 'archive' : 'restore', previousVersion: prev, newVersion: n.version, createdAt: n.updated, reason });
      saveGraph(sea, g); return normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
    });
  }
  history(ctx, { sea = GLOBAL_SEA, id } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const g = loadGraph(sea); const n = g.nodes.find((x) => x.id === id); if (!n) throw apiError('E_NOT_FOUND');
    return Array.isArray(n.revisions) ? [...n.revisions] : [];
  }
  consolidate(ctx, { sea = GLOBAL_SEA, apply = false, abstract = false } = {}) {
    this._authorize(ctx, 'memory.consolidate', sea);
    return consolidate(sea, { apply: apply === true, abstract: abstract === true });
  }
  diaryWrite(ctx, { sea = GLOBAL_SEA, mood, content } = {}) {
    this._authorize(ctx, 'memory.write', sea); return diaryWrite(sea, mood, content);
  }
  diaryRead(ctx, { sea = GLOBAL_SEA, limit = 20 } = {}) {
    this._authorize(ctx, 'memory.read', sea); return diaryRead(sea, limit);
  }
  stats(ctx, { sea = GLOBAL_SEA } = {}) { this._authorize(ctx, 'memory.read', sea); return legacyStats(sea); }
  legacyRecall(ctx, { sea = GLOBAL_SEA, query, topN = null } = {}) { this._authorize(ctx, 'memory.read', sea); return legacyRecall(sea, query, topN); }
  findRaw(ctx, { sea = GLOBAL_SEA, ...opts } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    if (!this.hostHome) throw apiError('E_UNAVAILABLE', 'host chatlog root unavailable');
    return findChat(this.hostHome, sea, opts);
  }
  readRaw(ctx, { sea = GLOBAL_SEA, ref, span = 2 } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    if (!this.hostHome) throw apiError('E_UNAVAILABLE', 'host chatlog root unavailable');
    return readChat(this.hostHome, sea, ref, span);
  }
  relations(ctx, { sea = GLOBAL_SEA, id } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const g = loadGraph(sea); const out = [];
    for (const e of g.edges) {
      const [a, b, w, label] = Array.isArray(e) ? e : [e.fromId, e.toId, e.weight, e.relationType];
      if (a !== id && b !== id) continue;
      const other = a === id ? b : a; const rec = listLegacyRecords(sea, { characterId: ctx.characterId, entryId: ctx.entryId }).find((r) => r.id === other);
      if (!rec || rec.migration.state !== 'mapped') continue;
      out.push({ fromId: a, toId: b, otherId: other, weight: w ?? null, relationType: label || 'related_to', record: rec });
    }
    return out;
  }
  relate(ctx, { sea = GLOBAL_SEA, fromId, toId, relationType = 'related_to', weight = 0.6, reason = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const a = g.nodes.find((n) => n.id === fromId); const b = g.nodes.find((n) => n.id === toId);
      if (!a || !b) throw apiError('E_NOT_FOUND');
      for (const n of [a, b]) if (n.characterId && (n.characterId !== ctx.characterId || n.entryId !== ctx.entryId)) throw apiError('E_FORBIDDEN');
      if (!g.edges.some((e) => (e[0] === fromId && e[1] === toId) || (e[0] === toId && e[1] === fromId))) g.edges.push([fromId, toId, weight, relationType, reason]);
      saveGraph(sea, g); return { fromId, toId, relationType, weight };
    });
  }
  unlink(ctx, { sea = GLOBAL_SEA, fromId, toId } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => { const g = loadGraph(sea); const before = g.edges.length; g.edges = g.edges.filter((e) => !((e[0] === fromId && e[1] === toId) || (e[0] === toId && e[1] === fromId))); saveGraph(sea, g); return { removed: before - g.edges.length }; });
  }
  forget(ctx, { sea = GLOBAL_SEA, id, reason = 'forget' } = {}) { return this.archive(ctx, { sea, id, reason }); }
  deletePermanent(ctx, { sea = GLOBAL_SEA, id, reason = 'permanent delete' } = {}) {
    this._authorize(ctx, 'memory.admin', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const i = g.nodes.findIndex((n) => n.id === id); if (i < 0) throw apiError('E_NOT_FOUND');
      const n = g.nodes[i]; if (n.characterId && (n.characterId !== ctx.characterId || n.entryId !== ctx.entryId)) throw apiError('E_FORBIDDEN');
      g.nodes.splice(i, 1); const alive = new Set(g.nodes.map((x) => x.id)); g.edges = g.edges.filter(([a, b]) => alive.has(a) && alive.has(b));
      saveGraph(sea, g); return { deleted: id, permanent: true, reason };
    });
  }
  detectConflicts(ctx, { sea = GLOBAL_SEA } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const records = this._visible(ctx, sea); const out = [];
    for (let i = 0; i < records.length; i++) for (let j = i + 1; j < records.length; j++) {
      const a = records[i], b = records[j]; const ta = new Set(a.legacy.tags || []), tb = new Set(b.legacy.tags || []);
      const shared = [...ta].filter((x) => tb.has(x)); if (!shared.length || a.content === b.content) continue;
      if ((a.content || '').length < 2 || (b.content || '').length < 2) continue;
      out.push({ idA: a.id, idB: b.id, tags: shared, reason: 'same-tag-different-content', status: 'candidate' });
    }
    return out;
  }
  resolveConflict(ctx, { sea = GLOBAL_SEA, idA, idB, action = 'keep_both', reason = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    if (!['keep_both', 'prefer_a', 'prefer_b', 'unknown'].includes(action)) throw apiError('E_VALIDATION', 'invalid conflict action');
    if (action === 'keep_both' || action === 'unknown') return { resolved: true, action, reason };
    return this._withLock(() => {
      const g = loadGraph(sea); const a = g.nodes.find((n) => n.id === idA); const b = g.nodes.find((n) => n.id === idB);
      if (!a || !b) throw apiError('E_NOT_FOUND');
      for (const n of [a, b]) if (n.characterId && (n.characterId !== ctx.characterId || n.entryId !== ctx.entryId)) throw apiError('E_FORBIDDEN');
      const loser = action === 'prefer_a' ? b : a; const winner = action === 'prefer_a' ? a : b; const prev = loser.version || 1;
      loser.status = 'archived'; loser.supersededBy = winner.id; loser.updated = Date.now() / 1000; loser.version = prev + 1;
      loser.revisions = Array.isArray(loser.revisions) ? loser.revisions : [];
      loser.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: 'conflict', previousVersion: prev, newVersion: loser.version, createdAt: loser.updated, reason, action, winnerId: winner.id });
      saveGraph(sea, g); return { resolved: true, action, winnerId: winner.id, archivedId: loser.id, reason };
    });
  }
  exportData(ctx, { sea = GLOBAL_SEA } = {}) {
    this._authorize(ctx, 'memory.admin', sea);
    return { version: 1, sea, exportedAt: new Date().toISOString(), records: listLegacyRecords(sea), graph: loadGraph(sea) };
  }
}
export const MEMORY_SERVICE_VERSION = 1;
