import { EventBus } from './event-bus.js';
import { PersonaService } from './persona-service.js';
import { EmotionService } from './emotion-service.js';
import { RelationshipService } from './relationship-service.js';
import { ReasoningService } from './reasoning-service.js';
import { BehaviorService } from './behavior-service.js';
import { ExpressionService } from './expression-service.js';
export class MindCore {
  constructor({ root, authorizer, memoryService = null, sea = 'global' }) {
    this.root = root; this.authorizer = authorizer; this.memoryService = memoryService; this.sea = sea;
    this.events = new EventBus({ root });
    this.persona = new PersonaService({ root, authorizer });
    this.emotion = new EmotionService({ root, authorizer });
    this.relationship = new RelationshipService({ root, authorizer });
    this.reasoning = new ReasoningService({ authorizer });
    this.behavior = new BehaviorService({ authorizer });
    this.expression = new ExpressionService({ authorizer });
  }
  dispatch(ctx, event = {}) {
    this.authorizer.authorize(ctx, { operation: 'm2.dispatch', resource: { kind: 'core' } });
    const e = this.events.append({ ...event, characterId: ctx.characterId, entryId: ctx.entryId });
    if (this.events.isProcessed('core', e.eventId)) return { eventId: e.eventId, skipped: true };
    const persona = this.persona.get(ctx);
    const emotion = this.emotion.get(ctx);
    const relationship = this.relationship.get(ctx, { targetId: e.actorId || 'user' });
    let memoryRefs = [];
    if (this.memoryService && e.text) { try { const r = this.memoryService.recall(ctx, { sea: this.sea, query: e.text, topN: 5 }); memoryRefs = r.items.map((x) => x.record.id); } catch {} }
    const updatedEmotion = this.emotion.applyEvent(ctx, { type: e.type || 'interaction', intensity: e.intensity ?? 0.2, memoryId: memoryRefs[0] || null });
    const updatedRelationship = this.relationship.applyEvent(ctx, { targetId: e.actorId || 'user', type: e.type || 'interaction', delta: e.delta ?? 0.1, memoryId: memoryRefs[0] || null });
    const analysis = this.reasoning.analyze(ctx, { text: e.text || '', personaCore: persona.core?.rules || [], emotion: updatedEmotion, relationship: updatedRelationship, memoryRefs });
    const candidates = this.behavior.propose(ctx, { reasoning: analysis, emotion: updatedEmotion });
    const expression = this.expression.render(ctx, { persona, emotion: updatedEmotion, relationship: updatedRelationship, reasoning: analysis });
    this.events.markProcessed('core', e.eventId);
    return { eventId: e.eventId, analysis, candidates, expression, memoryRefs };
  }
  describe(ctx) {
    this.authorizer.authorize(ctx, { operation: 'm2.read', resource: { kind: 'core' } });
    return { persona: this.persona.get(ctx), emotion: this.emotion.get(ctx), relationship: this.relationship.get(ctx) };
  }
}
export function createMindCore(options) { return new MindCore(options); }
