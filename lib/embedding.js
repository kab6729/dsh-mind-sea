// Pluggable embedding contract. The default provider is deterministic/local and
// never requires a model download; callers can inject another provider.
function fnv1a(text) { let h = 2166136261 >>> 0; for (const ch of String(text)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; }
export class HashingEmbeddingProvider {
  constructor({ dimension = 64 } = {}) { this.dimension = dimension; this.modelId = 'local-hash-v1'; this.version = 1; this.device = 'cpu'; }
  embedText(text) {
    const v = new Float64Array(this.dimension);
    for (const token of String(text || '').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean)) {
      let h = fnv1a(token); const idx = h % this.dimension; const sign = ((h >>> 8) & 1) ? 1 : -1; v[idx] += sign;
      for (let i = 1; i < 3; i++) { h = (Math.imul(h, 16777619) ^ i) >>> 0; v[h % this.dimension] += sign * 0.5; }
    }
    let norm = 0; for (const x of v) norm += x * x; norm = Math.sqrt(norm) || 1; return Array.from(v, (x) => x / norm);
  }
  embed(texts) { return Array.isArray(texts) ? texts.map((t) => this.embedText(t)) : this.embedText(texts); }
  health() { return { ok: true, modelId: this.modelId, version: this.version, dimension: this.dimension }; }
}
export function createEmbeddingProvider(options = {}) { return new HashingEmbeddingProvider(options); }
export function cosine(a, b) { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; }
export function vectorSearch(records, query, provider = createEmbeddingProvider(), topN = 5) {
  let q; try { q = provider.embed(query); } catch { return { items: [], degraded: true, reason: 'embedding-unavailable' }; }
  const items = [];
  for (const r of records) { let v; try { v = provider.embed(r.content || ''); } catch { continue; } const score = cosine(q, v); if (score > 0) items.push({ record: r, score, route: 'vector' }); }
  items.sort((a, b) => b.score - a.score); return { items: items.slice(0, topN), degraded: false, modelId: provider.modelId || 'unknown' };
}

// Persistent index for the active embedding provider. Entries are keyed by
// record id + content digest + model id; changing provider/model invalidates
// only the affected entries. Raw records remain the source of truth.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
function digest(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
export class PersistentVectorIndex {
  constructor({ file, provider = createEmbeddingProvider() } = {}) { this.file = file; this.provider = provider; this.entries = this._read(); }
  _read() { try { const o = JSON.parse(fs.readFileSync(this.file, 'utf8')); return o && o.version === 1 && o.entries && typeof o.entries === 'object' ? o.entries : {}; } catch { return {}; } }
  _write() { fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 }); const tmp = this.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2); fs.writeFileSync(tmp, JSON.stringify({ version: 1, modelId: this.provider.modelId || 'unknown', entries: this.entries }), { mode: 0o600 }); fs.renameSync(tmp, this.file); }
  sync(records) {
    let changed = false; const modelId = this.provider.modelId || 'unknown';
    for (const r of records) {
      const key = r.id; const hash = digest(r.content || ''); const e = this.entries[key];
      if (e && e.hash === hash && e.modelId === modelId && Array.isArray(e.vector)) continue;
      let vector; try { vector = this.provider.embed(r.content || ''); } catch { continue; }
      this.entries[key] = { hash, modelId, vector }; changed = true;
    }
    if (changed) this._write();
    return this.entries;
  }
  search(query, records, topN = 5) {
    this.sync(records);
    const recordById = new Map(records.map((r) => [r.id, r])); let q;
    try { q = this.provider.embed(query); } catch { return { items: [], degraded: true }; }
    const items = [];
    for (const [id, e] of Object.entries(this.entries)) {
      const record = recordById.get(id); if (!record) continue;
      let dot = 0; for (let i = 0; i < Math.min(q.length, e.vector.length); i++) dot += q[i] * e.vector[i];
      if (dot > 0) items.push({ record, score: dot, route: 'vector-index' });
    }
    items.sort((a, b) => b.score - a.score);
    return { items: items.slice(0, topN), degraded: false, modelId: this.provider.modelId };
  }
}
