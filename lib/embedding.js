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
