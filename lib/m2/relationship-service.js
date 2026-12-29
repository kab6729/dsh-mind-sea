import { JsonStateStore } from './state-store.js';
export class RelationshipService {
  constructor({ root, authorizer }) { this.authorizer = authorizer; this.store = new JsonStateStore({ root, file: 'relationship.json' }); this.defaults = { targets: {} }; }
  _auth(ctx, op) { this.authorizer.authorize(ctx, { operation: op, resource: { kind: 'relationship' } }); }
  get(ctx, { targetId = 'user' } = {}) { this._auth(ctx, 'relationship.read'); const s = this.store.read(this.defaults); return s.targets[targetId] || { targetId, trust: 0, closeness: 0, boundary: 'respect', history: [] }; }
  applyEvent(ctx, { targetId = 'user', type = 'interaction', delta = 0.1, memoryId = null } = {}) { this._auth(ctx, 'relationship.write'); const s = this.store.read(this.defaults); const r = s.targets[targetId] || { targetId, trust: 0, closeness: 0, boundary: 'respect', history: [] }; const d = Math.max(-0.5, Math.min(0.5, Number(delta) || 0)); if (type === 'boundary') r.boundary = 'updated'; else r.trust = +(Math.max(-1, Math.min(1, r.trust + d))).toFixed(4); r.history = [...(r.history || []), { at: new Date().toISOString(), type, delta: d, memoryId }].slice(-100); s.targets[targetId] = r; this.store.write(s); return r; }
}
