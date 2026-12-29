import { JsonStateStore } from './state-store.js';
export class EmotionService {
  constructor({ root, authorizer }) { this.authorizer = authorizer; this.store = new JsonStateStore({ root, file: 'emotion.json' }); this.defaults = { dimensions: { joy: 0, trust: 0, calm: 0, sadness: 0, fear: 0, anger: 0, affection: 0 }, updatedAt: null, decayHalfLifeSec: 3600 }; }
  _auth(ctx, op) { this.authorizer.authorize(ctx, { operation: op, resource: { kind: 'emotion' } }); }
  _decay(s, now) { const age = Math.max(0, (now - Date.parse(s.updatedAt || new Date(now).toISOString())) / 1000); const f = Math.pow(0.5, age / (s.decayHalfLifeSec || 3600)); for (const k of Object.keys(s.dimensions)) s.dimensions[k] = +(s.dimensions[k] * f).toFixed(4); s.updatedAt = new Date(now).toISOString(); }
  get(ctx, { now = Date.now() } = {}) { this._auth(ctx, 'emotion.read'); const s = this.store.read(this.defaults); this._decay(s, now); return s; }
  applyEvent(ctx, { type = 'interaction', intensity = 0.2, memoryId = null, now = Date.now() } = {}) { this._auth(ctx, 'emotion.write'); const s = this.store.read(this.defaults); this._decay(s, now); const delta = Math.max(-1, Math.min(1, Number(intensity) || 0)); const map = { interaction: 'trust', affection: 'affection', praise: 'joy', sadness: 'sadness', threat: 'fear' }; const dim = map[type] || 'calm'; s.dimensions[dim] = +(Math.max(-1, Math.min(1, s.dimensions[dim] + delta))).toFixed(4); s.updatedAt = new Date(now).toISOString(); s.lastMemoryId = memoryId || null; this.store.write(s); return s; }
}
