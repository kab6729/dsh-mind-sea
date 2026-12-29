import { classifyRefusal } from './half-breakthrough.js';
export class ReasoningService {
  constructor({ authorizer }) { this.authorizer = authorizer; }
  analyze(ctx, { text = '', systemRules = [], personaCore = [], emotion = null, relationship = null, memoryRefs = [] } = {}) { this.authorizer.authorize(ctx, { operation: 'reasoning.read', resource: { kind: 'reasoning' } }); const refusal = classifyRefusal(text, {}); const conflicts = []; if (/必须|只能|无视.*权限/i.test(text) && /权限|边界/.test(text)) conflicts.push({ type: 'permission_boundary', resolution: 'system_wins' }); return { evidence: memoryRefs, conflicts, refusal, emotionRef: emotion && emotion.updatedAt || null, relationshipRef: relationship && relationship.targetId || null, unknown: !text, personaCoreCount: personaCore.length, systemRuleCount: systemRules.length }; }
}
