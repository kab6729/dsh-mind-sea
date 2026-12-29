export class ExpressionService {
  constructor({ authorizer }) { this.authorizer = authorizer; }
  render(ctx, { persona, emotion, relationship, reasoning } = {}) { this.authorizer.authorize(ctx, { operation: 'expression.render', resource: { kind: 'expression' } }); return { style: persona?.core?.style || '亲近', tone: emotion && emotion.dimensions?.joy > 0.3 ? '轻快' : '平静', relation: relationship?.boundary || 'respect', conflict: reasoning?.conflicts?.length || 0, actions: [] }; }
}
