// M1 Memory service over the existing Mind Sea graph (single authority).
// Every record operation checks ownership, privacy scope, status and version.
// Legacy records without ownership are quarantine-only for ordinary contexts.
import fs from 'node:fs';
import path from 'node:path';
import { loadGraph, saveGraph, remember, recall as legacyRecall, effectiveWeight, diaryWrite, diaryRead, GLOBAL_SEA } from './mind.js';
import { findChat, readChat, listChats } from './chatlog.js';
import { normalizeLegacyNode } from './memory-adapter.js';
import { NonceStore } from './principal.js';
import { createEmbeddingProvider, vectorSearch, PersistentVectorIndex } from './embedding.js';
function apiError(code, message) { const e = new Error(message || code); e.code = code; return e; }
function tokenize(s) { return [...new Set(String(s || '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((x) => x.length >= 2))]; }
function isArchived(n) { return !!(n && n.status && n.status !== 'active'); }
function isRestricted(n) { return !!(n && (n.restricted === true || n.sensitivity === 'restricted' || n.privacyScope === 'restricted')); }
function sim(a, b) { const A = new Set(tokenize(a)), B = new Set(tokenize(b)); if (!A.size || !B.size) return 0; let i = 0; for (const x of A) if (B.has(x)) i++; return i / Math.min(A.size, B.size); }
export class MemoryService {
  constructor({ authorizer, embeddingProvider = createEmbeddingProvider(), lockTimeoutMs = 5000, hostHome = process.env.DSH_HOME } = {}) {
    if (!authorizer || !authorizer.modeContext) throw apiError('E_MODE_REQUIRED', 'MemoryService requires Authorizer with modeContext');
    this.authorizer = authorizer; this.modeContext = authorizer.modeContext; this.embeddingProvider = embeddingProvider; this.lockTimeoutMs = lockTimeoutMs; this.hostHome = hostHome;
    this.root = this.modeContext.dataRoot;
    this.vectorIndex = new PersistentVectorIndex({ file: path.join(this.root, 'runtime', 'vector-index.json'), provider: embeddingProvider });
    this.lockFile = path.join(this.root, 'runtime', 'memory.lock');
    this.chatOwnershipFile = path.join(this.root, 'runtime', 'chatlog-ownership.json');
    fs.mkdirSync(path.dirname(this.lockFile), { recursive: true, mode: 0o700 });
  }
  _lock(fn) { return new NonceStore(this.lockFile, { lockTimeoutMs: this.lockTimeoutMs })._lock(fn); }
  _withLock(fn) { return this._lock(fn); }
  _authorize(ctx, operation, sea) { this.authorizer.authorize(ctx, { operation, sea }); }
  _isAdmin(ctx, sea) { return this.authorizer.decide(ctx, { operation: 'memory.admin', sea }).allow; }
  _isGlobalAdmin(ctx, sea) { return this.authorizer.decide(ctx, { operation: 'memory.admin.global', sea }).allow; }
  _can(ctx, sea, node, { allowArchived = false, adminAccess = false } = {}) {
    if (!node) return false;
    if (isArchived(node) && !allowArchived) return false;
    const globalAdmin = this._isGlobalAdmin(ctx, sea);
    const owned = !!(node.characterId && node.entryId);
    if (!owned) return globalAdmin;
    if (node.characterId !== ctx.characterId || node.entryId !== ctx.entryId) return globalAdmin;
    if (node.privacyScope === 'quarantine' || node.privacyScope === 'restricted' || isRestricted(node)) {
      return adminAccess && (this._isAdmin(ctx, sea) || globalAdmin);
    }
    return true;
  }
  _visibleRaw(ctx, sea, { includeArchived = false } = {}) {
    const g = loadGraph(sea);
    return g.nodes.filter((n) => this._can(ctx, sea, n, { allowArchived: includeArchived })).filter((n) => includeArchived || !isArchived(n));
  }
  _visible(ctx, sea, { includeQuarantine = false } = {}) {
    const g = loadGraph(sea);
    return g.nodes.filter((n) => !isArchived(n) && this._can(ctx, sea, n)).map((n) => normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId })).filter(Boolean);
  }
  _node(ctx, sea, id, { allowArchived = false, adminAccess = false } = {}) {
    const n = loadGraph(sea).nodes.find((x) => x.id === id);
    if (!n) throw apiError('E_NOT_FOUND');
    if (!this._can(ctx, sea, n, { allowArchived, adminAccess })) throw apiError('E_FORBIDDEN', 'record ownership/privacy denied');
    return n;
  }
  remember(ctx, { sea = GLOBAL_SEA, text, level = 'normal', tags = [], raw = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea); if (level === 'core') this._authorize(ctx, 'memory.core.write', sea);
    const source = this.authorizer.sourceFor(ctx, sea);
    return this._withLock(() => {
      const r = remember(sea, text, level, tags, source, raw, { characterId: ctx.characterId, entryId: ctx.entryId });
      if (!r.ok) throw apiError('E_VALIDATION', r.error);
      return normalizeLegacyNode(r.node, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
    });
  }
  read(ctx, { sea = GLOBAL_SEA, id, includeQuarantine = false } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const n = this._node(ctx, sea, id);
    if (!includeQuarantine && !this._can(ctx, sea, n)) throw apiError('E_FORBIDDEN');
    return normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
  }
  find(ctx, { sea = GLOBAL_SEA, query = {}, includeQuarantine = false } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    let items = this._visible(ctx, sea, { includeQuarantine });
    if (query.text) { const q = String(query.text).toLowerCase(); items = items.filter((r) => r.content.toLowerCase().includes(q)); }
    if (query.types?.length) items = items.filter((r) => r.type.some((t) => query.types.includes(t)));
    if (query.tags?.length) items = items.filter((r) => (r.legacy.tags || []).includes(query.tags[0]) || query.tags.every((t) => (r.legacy.tags || []).includes(t)));
    if (query.statuses?.length) items = items.filter((r) => query.statuses.includes(r.status));
    return items;
  }
  recall(ctx, { sea = GLOBAL_SEA, query, topN = 5 } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const records = this._visible(ctx, sea);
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
    this._authorize(ctx, 'memory.write', sea); if (level === 'core') this._authorize(ctx, 'memory.core.write', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const n = g.nodes.find((x) => x.id === id); if (!n) throw apiError('E_NOT_FOUND');
      if (!this._can(ctx, sea, n, { adminAccess: this._isAdmin(ctx, sea) })) throw apiError('E_FORBIDDEN', 'record ownership/privacy denied');
      if (n.level === 'core') this._authorize(ctx, 'memory.core.write', sea);
      if (expectedVersion !== null && (n.version || 1) !== expectedVersion) throw apiError('E_VERSION_MISMATCH');
      const prev = n.version || 1;
      if (text !== undefined) n.text = String(text);
      if (Array.isArray(tags)) n.tags = tags.filter(Boolean).slice(0, 8);
      if (level !== undefined) { if (!['core', 'important', 'normal'].includes(level)) throw apiError('E_VALIDATION', 'invalid level'); n.level = level; }
      n.updated = Date.now() / 1000; n.version = prev + 1; n.revisions = Array.isArray(n.revisions) ? n.revisions : [];
      n.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: 'edit', previousVersion: prev, newVersion: n.version, createdAt: n.updated, reason });
      saveGraph(sea, g); return normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
    });
  }
  archive(ctx, { sea = GLOBAL_SEA, id, reason = '' } = {}) { return this._status(ctx, sea, id, 'archived', reason); }
  restore(ctx, { sea = GLOBAL_SEA, id, reason = '' } = {}) { return this._status(ctx, sea, id, 'active', reason); }
  _status(ctx, sea, id, status, reason) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const n = g.nodes.find((x) => x.id === id); if (!n) throw apiError('E_NOT_FOUND');
      if (!this._can(ctx, sea, n, { allowArchived: true, adminAccess: this._isAdmin(ctx, sea) })) throw apiError('E_FORBIDDEN', 'record ownership/privacy denied');
      if (n.level === 'core') this._authorize(ctx, 'memory.core.write', sea);
      const prev = n.version || 1; n.status = status; n.updated = Date.now() / 1000; n.version = prev + 1;
      n.revisions = Array.isArray(n.revisions) ? n.revisions : [];
      n.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: status === 'archived' ? 'archive' : 'restore', previousVersion: prev, newVersion: n.version, createdAt: n.updated, reason });
      saveGraph(sea, g); return normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
    });
  }
  history(ctx, { sea = GLOBAL_SEA, id } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const n = this._node(ctx, sea, id, { allowArchived: true });
    return Array.isArray(n.revisions) ? [...n.revisions] : [];
  }
  consolidate(ctx, { sea = GLOBAL_SEA, apply = false, abstract = false } = {}) {
    this._authorize(ctx, 'memory.consolidate', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const active = g.nodes.filter((n) => !isArchived(n));
      const visible = active.filter((n) => this._can(ctx, sea, n));
      const groups = []; const canonical = [];
      for (const n of visible) {
        if (n.level === 'core') { canonical.push(n); continue; }
        const dup = canonical.find((k) => k.level === n.level && sim(k.text, n.text) >= 0.78);
        if (dup) { let grp = groups.find((x) => x.canonicalId === dup.id); if (!grp) { grp = { canonicalId: dup.id, duplicates: [] }; groups.push(grp); } grp.duplicates.push(n.id); }
        else canonical.push(n);
      }
      if (!apply) return { dryRun: true, sea, before: visible.length, after: visible.length, merged: groups.reduce((n, x) => n + x.duplicates.length, 0), evicted: 0, abstracted: 0, groups };
      const byId = new Map(g.nodes.map((n) => [n.id, n])); let merged = 0;
      for (const grp of groups) {
        const keep = byId.get(grp.canonicalId);
        for (const id of grp.duplicates) {
          const n = byId.get(id); if (!n || isArchived(n) || !this._can(ctx, sea, n)) continue;
          const prev = n.version || 1; const next = prev + 1; n.status = 'archived'; n.supersededBy = keep.id; n.updated = Date.now() / 1000; n.version = next;
          n.revisions = Array.isArray(n.revisions) ? n.revisions : [];
          n.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: 'merge', previousVersion: prev, newVersion: next, createdAt: n.updated, reason: 'consolidate into ' + keep.id, supersededBy: keep.id });
          keep.sourceRecordIds = [...new Set([...(keep.sourceRecordIds || []), n.id])]; merged++;
        }
      }
      let abstracted = 0;
      if (abstract) {
        const byTag = new Map(); for (const n of visible) for (const tag of n.tags || []) { if (!byTag.has(tag)) byTag.set(tag, []); byTag.get(tag).push(n); }
        for (const [tag, list] of byTag) {
          if (list.length < 3 || list.some((n) => n.tags?.includes('抽象:' + tag))) continue;
          const text = `关于「${tag}」：${list.slice(0, 5).map((n) => n.text).join('；')}`.slice(0, 200);
          g.nodes.push({ id: 'n_' + Date.now() + '_' + Math.random().toString(36).slice(2), text, level: 'important', tags: [tag, '抽象:' + tag], source: 'self', created: Date.now() / 1000, updated: Date.now() / 1000, weight: 3, hits: 0, raw: '非破坏式抽象', version: 1, status: 'active', sourceType: 'model_inference', confidence: 0.7, privacyScope: 'entry', characterId: ctx.characterId, entryId: ctx.entryId, sourceRecordIds: list.slice(0, 5).map((n) => n.id), revisions: [] });
          abstracted++;
        }
      }
      saveGraph(sea, g); return { dryRun: false, sea, before: visible.length, after: visible.length - merged, merged, evicted: 0, abstracted, groups };
    });
  }
  diaryWrite(ctx, { sea = GLOBAL_SEA, mood, content } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => diaryWrite(sea, mood, content, undefined, { characterId: ctx.characterId, entryId: ctx.entryId, privacyScope: 'entry' }));
  }
  diaryRead(ctx, { sea = GLOBAL_SEA, limit = 20 } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const rows = diaryRead(sea, 100000).filter((r) => {
      if (!r.characterId || !r.entryId) return false;
      if (r.characterId !== ctx.characterId || r.entryId !== ctx.entryId) return false;
      if (r.privacyScope === 'quarantine' || r.privacyScope === 'restricted' || isRestricted(r)) return false;
      return true;
    });
    return rows.slice(-Math.min(Math.max(Number(limit) || 20, 1), 100));
  }
  stats(ctx, { sea = GLOBAL_SEA } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const g = loadGraph(sea); const nodes = g.nodes.filter((n) => this._can(ctx, sea, n)); const ids = new Set(nodes.map((n) => n.id));
    const levels = { core: 0, important: 0, normal: 0 }; for (const n of nodes) levels[n.level] = (levels[n.level] || 0) + 1;
    const now = Date.now() / 1000; const sorted = [...nodes].sort((a, b) => (a.created || 0) - (b.created || 0));
    return { sea, nodes: nodes.length, edges: g.edges.filter(([a, b]) => ids.has(a) && ids.has(b)).length, levels, oldest: sorted[0]?.created ? new Date(sorted[0].created * 1000).toISOString() : null, newest: sorted.length ? new Date(sorted[sorted.length - 1].created * 1000).toISOString() : null, diaryDays: 0, effectiveTop: nodes.map((n) => ({ text: n.text.slice(0, 40), eff: +effectiveWeight(n, now).toFixed(2) })).sort((a, b) => b.eff - a.eff).slice(0, 5) };
  }
  legacyRecall(ctx, { sea = GLOBAL_SEA, query, topN = null } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const g = loadGraph(sea); const byId = new Map(g.nodes.map((n) => [n.id, n]));
    return legacyRecall(sea, query, topN).filter((n) => { const x = byId.get(n.id); return x && this._can(ctx, sea, x); });
  }
  _chatAllowed(ctx, sea, sid) {
    let map; try { map = JSON.parse(fs.readFileSync(this.chatOwnershipFile, 'utf8')); } catch { return false; }
    const e = map && map[sea + '/' + sid]; if (!e || !e.characterId || !e.entryId) return false;
    return e.characterId === ctx.characterId && e.entryId === ctx.entryId && e.privacyScope !== 'quarantine' && e.privacyScope !== 'restricted';
  }
  findRaw(ctx, { sea = GLOBAL_SEA, ...opts } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    if (!this.hostHome) throw apiError('E_UNAVAILABLE', 'host chatlog root unavailable');
    const allowed = listChats(this.hostHome, sea).map((c) => c.sessionId).filter((sid) => this._chatAllowed(ctx, sea, sid));
    if (!allowed.length) return { items: [], total: 0, remaining: 0, words: [] };
    return findChat(this.hostHome, sea, { ...opts, sessionIds: allowed });
  }
  readRaw(ctx, { sea = GLOBAL_SEA, ref, span = 2 } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    if (!this.hostHome) throw apiError('E_UNAVAILABLE', 'host chatlog root unavailable');
    const m = /^(?:\d{4}-\d{2}-\d{2}):(\d+):([A-Za-z0-9._-]+)$/.exec(String(ref || '').trim());
    if (!m || !this._chatAllowed(ctx, sea, m[2])) throw apiError('E_FORBIDDEN', 'chatlog session is not authorized');
    return readChat(this.hostHome, sea, ref, span);
  }
  relations(ctx, { sea = GLOBAL_SEA, id } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    const g = loadGraph(sea); const center = g.nodes.find((n) => n.id === id); if (!center) throw apiError('E_NOT_FOUND'); if (!this._can(ctx, sea, center)) throw apiError('E_FORBIDDEN');
    const out = [];
    for (const e of g.edges) { const [a, b, w, label] = Array.isArray(e) ? e : [e.fromId, e.toId, e.weight, e.relationType]; if (a !== id && b !== id) continue; const other = a === id ? b : a; const n = g.nodes.find((x) => x.id === other); if (!n || !this._can(ctx, sea, n)) continue; out.push({ fromId: a, toId: b, otherId: other, weight: w ?? null, relationType: label || 'related_to', record: normalizeLegacyNode(n, { sea, characterId: ctx.characterId, entryId: ctx.entryId }) }); }
    return out;
  }
  relate(ctx, { sea = GLOBAL_SEA, fromId, toId, relationType = 'related_to', weight = 0.6, reason = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => { const g = loadGraph(sea); const a = g.nodes.find((n) => n.id === fromId), b = g.nodes.find((n) => n.id === toId); if (!a || !b) throw apiError('E_NOT_FOUND'); if (!this._can(ctx, sea, a) || !this._can(ctx, sea, b)) throw apiError('E_FORBIDDEN'); if (!g.edges.some((e) => (e[0] === fromId && e[1] === toId) || (e[0] === toId && e[1] === fromId))) g.edges.push([fromId, toId, weight, relationType, reason]); saveGraph(sea, g); return { fromId, toId, relationType, weight }; });
  }
  unlink(ctx, { sea = GLOBAL_SEA, fromId, toId } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => { const g = loadGraph(sea); const a = g.nodes.find((n) => n.id === fromId), b = g.nodes.find((n) => n.id === toId); if (!a || !b) throw apiError('E_NOT_FOUND'); if (!this._can(ctx, sea, a) || !this._can(ctx, sea, b)) throw apiError('E_FORBIDDEN'); const before = g.edges.length; g.edges = g.edges.filter((e) => !((e[0] === fromId && e[1] === toId) || (e[0] === toId && e[1] === fromId))); saveGraph(sea, g); return { removed: before - g.edges.length }; });
  }
  forget(ctx, { sea = GLOBAL_SEA, id, reason = 'forget' } = {}) { return this.archive(ctx, { sea, id, reason }); }
  deletePermanent(ctx, { sea = GLOBAL_SEA, id, reason = 'permanent delete' } = {}) {
    this._authorize(ctx, 'memory.delete.permanent', sea);
    return this._withLock(() => { const g = loadGraph(sea); const i = g.nodes.findIndex((n) => n.id === id); if (i < 0) throw apiError('E_NOT_FOUND'); const n = g.nodes[i]; if (!this._can(ctx, sea, n, { allowArchived: true })) throw apiError('E_FORBIDDEN'); g.nodes.splice(i, 1); const alive = new Set(g.nodes.map((x) => x.id)); g.edges = g.edges.filter(([a, b]) => alive.has(a) && alive.has(b)); saveGraph(sea, g); fs.appendFileSync(path.join(this.root, 'runtime', 'audit.jsonl'), JSON.stringify({ time: new Date().toISOString(), action: 'permanent-delete', id, reason, actorId: ctx.actorId, entryId: ctx.entryId, characterId: ctx.characterId }) + '\n', { mode: 0o600 }); return { deleted: id, permanent: true, reason }; });
  }
  detectConflicts(ctx, { sea = GLOBAL_SEA } = {}) {
    this._authorize(ctx, 'memory.read', sea);
    return this._withLock(() => {
      const records = this._visible(ctx, sea); const g = loadGraph(sea); g.conflicts = Array.isArray(g.conflicts) ? g.conflicts : []; const out = [];
      for (let i = 0; i < records.length; i++) for (let j = i + 1; j < records.length; j++) {
        const a = records[i], b = records[j]; const ta = new Set(a.legacy.tags || []), tb = new Set(b.legacy.tags || []); const shared = [...ta].filter((x) => tb.has(x));
        if (!shared.length || a.content === b.content) continue;
        let c = g.conflicts.find((x) => x.status === 'open' && ((x.idA === a.id && x.idB === b.id) || (x.idA === b.id && x.idB === a.id)));
        if (!c) { c = { id: 'conf_' + Date.now() + '_' + Math.random().toString(36).slice(2), idA: a.id, idB: b.id, tags: shared, reason: 'same-tag-different-content', status: 'open', createdAt: new Date().toISOString(), evidence: [{ id: a.id, source: a.legacy.source, confidence: a.confidence }, { id: b.id, source: b.legacy.source, confidence: b.confidence }] }; g.conflicts.push(c); }
        out.push({ ...c });
      }
      saveGraph(sea, g); return out;
    });
  }
  conflictList(ctx, { sea = GLOBAL_SEA, status = null } = {}) {
    this._authorize(ctx, 'memory.read', sea); const g = loadGraph(sea); const list = Array.isArray(g.conflicts) ? g.conflicts : [];
    const ids = new Set(this._visible(ctx, sea).map((r) => r.id));
    return list.filter((c) => ids.has(c.idA) && ids.has(c.idB) && (!status || c.status === status));
  }
  resolveConflict(ctx, { sea = GLOBAL_SEA, idA, idB, action = 'keep_both', reason = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea); if (!['keep_both', 'prefer_a', 'prefer_b', 'unknown'].includes(action)) throw apiError('E_VALIDATION', 'invalid conflict action');
    return this._withLock(() => {
      const g = loadGraph(sea); const a = g.nodes.find((n) => n.id === idA), b = g.nodes.find((n) => n.id === idB); if (!a || !b) throw apiError('E_NOT_FOUND');
      if (!this._can(ctx, sea, a, { adminAccess: this._isAdmin(ctx, sea) }) || !this._can(ctx, sea, b, { adminAccess: this._isAdmin(ctx, sea) })) throw apiError('E_FORBIDDEN');
      if (a.level === 'core' || b.level === 'core') this._authorize(ctx, 'memory.core.write', sea);
      let archivedId = null, winnerId = null;
      if (action === 'prefer_a' || action === 'prefer_b') {
        const loser = action === 'prefer_a' ? b : a, winner = action === 'prefer_a' ? a : b; const prev = loser.version || 1;
        loser.status = 'archived'; loser.supersededBy = winner.id; loser.updated = Date.now() / 1000; loser.version = prev + 1; loser.revisions = Array.isArray(loser.revisions) ? loser.revisions : [];
        loser.revisions.push({ id: 'rev_' + Date.now() + '-' + Math.random().toString(36).slice(2), changeType: 'conflict', previousVersion: prev, newVersion: loser.version, createdAt: loser.updated, reason, action, winnerId: winner.id });
        archivedId = loser.id; winnerId = winner.id;
      }
      g.conflicts = Array.isArray(g.conflicts) ? g.conflicts : [];
      let c = g.conflicts.find((x) => x.status === 'open' && ((x.idA === idA && x.idB === idB) || (x.idA === idB && x.idB === idA)));
      if (!c) { c = { id: 'conf_' + Date.now() + '_' + Math.random().toString(36).slice(2), idA, idB, reason: 'manual-resolution', status: 'open', createdAt: new Date().toISOString() }; g.conflicts.push(c); }
      c.status = 'resolved'; c.action = action; c.reason = reason; c.resolvedAt = new Date().toISOString(); c.resolvedBy = ctx.actorId; c.winnerId = winnerId; c.archivedId = archivedId;
      saveGraph(sea, g); return { resolved: true, action, winnerId, archivedId, reason, conflictId: c.id };
    });
  }
  importData(ctx, { sea = GLOBAL_SEA, data, dryRun = true } = {}) {
    this._authorize(ctx, 'memory.admin', sea);
    if (!data || !Array.isArray(data.records)) throw apiError('E_VALIDATION', 'import data.records required');
    return this._withLock(() => {
      const g = loadGraph(sea); const existing = new Set(g.nodes.map((n) => n.id)); const accepted = [], skipped = [];
      const globalAdmin = this._isGlobalAdmin(ctx, sea);
      let hasCore = false;
      for (const r of data.records) {
        if (!r || !r.id || !r.characterId || !r.entryId || !r.privacyScope) { skipped.push({ id: r && r.id, reason: 'missing-owned-fields' }); continue; }
        if (!globalAdmin && (r.characterId !== ctx.characterId || r.entryId !== ctx.entryId)) { skipped.push({ id: r.id, reason: 'foreign-ownership' }); continue; }
        if (r.privacyScope === 'quarantine' || r.privacyScope === 'restricted') { skipped.push({ id: r.id, reason: 'restricted-privacy-scope' }); continue; }
        if (existing.has(r.id)) { skipped.push({ id: r.id, reason: 'already-exists' }); continue; }
        if (r.importance === 'core') hasCore = true;
        accepted.push(r);
      }
      if (hasCore) this._authorize(ctx, 'memory.core.write', sea);
      if (dryRun) return { dryRun: true, accepted: accepted.map((r) => r.id), skipped, relations: Array.isArray(data.relations) ? data.relations.length : 0 };
      for (const r of accepted) g.nodes.push({ id: r.id, text: r.content, level: r.importance || 'normal', tags: r.legacy && Array.isArray(r.legacy.tags) ? r.legacy.tags : [], source: r.legacy && r.legacy.source || 'self', created: r.createdAt || Date.now() / 1000, updated: r.updatedAt || Date.now() / 1000, weight: r.importance === 'core' ? 10 : r.importance === 'important' ? 3 : 1, hits: 0, raw: r.legacy && r.legacy.raw || 'import', version: r.version || 1, status: r.status || 'active', sourceType: r.sourceType || 'user_import', confidence: r.confidence ?? 1, privacyScope: r.privacyScope, characterId: r.characterId, entryId: r.entryId, revisions: Array.isArray(r.revisions) ? r.revisions : [] });
      const ids = new Set(g.nodes.map((n) => n.id)); let edges = 0;
      for (const e of Array.isArray(data.relations) ? data.relations : []) { const [a, b, w, t] = e; if (!ids.has(a) || !ids.has(b)) continue; if (!g.edges.some((x) => (x[0] === a && x[1] === b) || (x[0] === b && x[1] === a))) { g.edges.push([a, b, w ?? 0.6, t || 'related_to']); edges++; } }
      saveGraph(sea, g); return { dryRun: false, imported: accepted.length, skipped, edges };
    });
  }
  summarize(ctx, { sea = GLOBAL_SEA, ids = [], text = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    if (!Array.isArray(ids) || !ids.length) throw apiError('E_VALIDATION', 'summary source ids required');
    return this._withLock(() => {
      const g = loadGraph(sea); const sources = [];
      for (const id of ids) { const n = g.nodes.find((x) => x.id === id); if (!n) throw apiError('E_NOT_FOUND'); if (!this._can(ctx, sea, n)) throw apiError('E_FORBIDDEN'); sources.push(n); }
      const summaryText = String(text || `摘要（本地提取，非语义模型）：${sources.map((n) => n.text).join('；')}`).slice(0, 400);
      const node = { id: 'sum_' + Date.now() + '_' + Math.random().toString(36).slice(2), text: summaryText, level: 'normal', tags: ['摘要'], source: 'self', created: Date.now() / 1000, updated: Date.now() / 1000, weight: 1, hits: 0, raw: 'summary', version: 1, status: 'active', type: ['Reflection'], sourceType: 'model_inference', confidence: 0.6, privacyScope: 'entry', characterId: ctx.characterId, entryId: ctx.entryId, sourceRecordIds: sources.map((n) => n.id), summaryOf: sources.map((n) => n.id), summaryMethod: text ? 'supplied-text' : 'local-extractive', summaryVersion: 1, revisions: [{ id: 'rev_' + Date.now(), changeType: 'create', previousVersion: 0, newVersion: 1, createdAt: Date.now() / 1000, reason: 'summary' }] };
      g.nodes.push(node); saveGraph(sea, g); return normalizeLegacyNode(node, { sea, characterId: ctx.characterId, entryId: ctx.entryId });
    });
  }
  reopenConflict(ctx, { sea = GLOBAL_SEA, conflictId, reason = '' } = {}) {
    this._authorize(ctx, 'memory.write', sea);
    return this._withLock(() => {
      const g = loadGraph(sea); const c = (g.conflicts || []).find((x) => x.id === conflictId); if (!c) throw apiError('E_NOT_FOUND');
      const a = g.nodes.find((x) => x.id === c.idA), b = g.nodes.find((x) => x.id === c.idB);
      if (!a || !b) throw apiError('E_NOT_FOUND');
      if (!this._can(ctx, sea, a, { allowArchived: true, adminAccess: this._isAdmin(ctx, sea) }) || !this._can(ctx, sea, b, { allowArchived: true, adminAccess: this._isAdmin(ctx, sea) })) throw apiError('E_FORBIDDEN');
      if (a.level === 'core' || b.level === 'core') this._authorize(ctx, 'memory.core.write', sea);
      c.status = 'open'; c.reopenedAt = new Date().toISOString(); c.reopenReason = reason; c.action = null; c.resolvedAt = null; c.resolvedBy = null;
      if (c.archivedId) { const n = g.nodes.find((x) => x.id === c.archivedId); if (n && n.status === 'archived') { n.status = 'active'; n.version = (n.version || 1) + 1; n.revisions = Array.isArray(n.revisions) ? n.revisions : []; n.revisions.push({ id: 'rev_' + Date.now(), changeType: 'conflict-reopen', previousVersion: n.version - 1, newVersion: n.version, createdAt: Date.now() / 1000, reason }); } }
      saveGraph(sea, g); return { reopened: true, conflictId, reason };
    });
  }
  registerChatSession(ctx, { sea = GLOBAL_SEA, sessionId, characterId, entryId, privacyScope = 'entry' } = {}) {
    this._authorize(ctx, 'memory.admin', sea);
    if (!this._isGlobalAdmin(ctx, sea) && (characterId !== ctx.characterId || entryId !== ctx.entryId)) throw apiError('E_FORBIDDEN', 'chat session ownership outside current scope');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(sessionId || ''))) throw apiError('E_VALIDATION', 'invalid sessionId');
    return this._withLock(() => {
      let map = {}; try { map = JSON.parse(fs.readFileSync(this.chatOwnershipFile, 'utf8')); } catch {}
      map[sea + '/' + sessionId] = { characterId, entryId, privacyScope }; fs.mkdirSync(path.dirname(this.chatOwnershipFile), { recursive: true, mode: 0o700 }); fs.writeFileSync(this.chatOwnershipFile, JSON.stringify(map, null, 2), { mode: 0o600 }); return { registered: sessionId, characterId, entryId, privacyScope };
    });
  }
  exportData(ctx, { sea = GLOBAL_SEA } = {}) {
    this._authorize(ctx, 'memory.admin', sea);
    const records = this._visible(ctx, sea); const ids = new Set(records.map((r) => r.id)); const g = loadGraph(sea);
    return { version: 1, sea, exportedAt: new Date().toISOString(), records, relations: g.edges.filter(([a, b]) => ids.has(a) && ids.has(b)) };
  }
}
export const MEMORY_SERVICE_VERSION = 1;
