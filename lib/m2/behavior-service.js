export class BehaviorService {
  constructor({ authorizer }) { this.authorizer = authorizer; this.rules = []; }
  propose(ctx, { reasoning, emotion } = {}) { this.authorizer.authorize(ctx, { operation: 'behavior.propose', resource: { kind: 'behavior' } }); const out = []; if (emotion && emotion.dimensions && emotion.dimensions.affection > 0.5) out.push({ type: 'reactive', priority: 0.2, reason: 'affection', requiresPermission: 'expression.write' }); if (reasoning && reasoning.conflicts?.length) out.push({ type: 'reflect', priority: 0.5, reason: 'conflict', requiresPermission: 'expression.write' }); return out.slice(0, 3); }
}
