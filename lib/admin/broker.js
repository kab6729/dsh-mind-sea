import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
export class AdminBroker {
  constructor({ authorizer, root, auditFile = null } = {}) { this.authorizer = authorizer; this.root = root; this.auditFile = auditFile || path.join(root, 'audit.jsonl'); this.executors = new Map(); this.requests = new Map(); fs.mkdirSync(root, { recursive: true, mode: 0o700 }); }
  register(action, executor) { this.executors.set(action, executor); return this; }
  _audit(rec) { fs.appendFileSync(this.auditFile, JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n', { mode: 0o600 }); }
  request(ctx, { action, resource = {}, args = {}, requestId = null, highRisk = false } = {}) {
    this.authorizer.authorize(ctx, { operation: 'admin.request', resource: { ...resource, kind: resource.kind || 'admin' } });
    if (!action || !this.executors.has(action)) throw Object.assign(new Error('admin action not registered'), { code: 'E_NOT_FOUND' });
    const id = requestId || 'adm_' + crypto.randomUUID();
    const req = { id, action, resource, args, status: highRisk ? 'pending-confirmation' : 'approved', createdAt: new Date().toISOString(), actorId: ctx.actorId, characterId: ctx.characterId, entryId: ctx.entryId };
    if (highRisk) req.confirmationToken = crypto.randomBytes(24).toString('base64url');
    this.requests.set(id, req);
    this._audit({ requestId: id, actorId: ctx.actorId, entryId: ctx.entryId, action, resource, highRisk, decision: 'requested' });
    return { ...req, token: req.confirmationToken };
  }
  confirm(ctx, { requestId, token } = {}) {
    const req = this.requests.get(requestId); if (!req) throw Object.assign(new Error('request not found'), { code: 'E_NOT_FOUND' });
    if (req.status !== 'pending-confirmation' || req.confirmationToken !== token) throw Object.assign(new Error('invalid confirmation'), { code: 'E_FORBIDDEN' });
    if (req.actorId !== ctx.actorId || req.entryId !== ctx.entryId) throw Object.assign(new Error('confirmation identity mismatch'), { code: 'E_FORBIDDEN' });
    req.status = 'approved'; req.confirmedAt = new Date().toISOString(); this._audit({ requestId, actorId: ctx.actorId, entryId: ctx.entryId, action: req.action, decision: 'confirmed' });
    return { id: requestId, status: 'approved' };
  }
  async execute(ctx, { requestId } = {}) {
    const req = this.requests.get(requestId); if (!req) throw Object.assign(new Error('request not found'), { code: 'E_NOT_FOUND' });
    if (req.status !== 'approved') throw Object.assign(new Error('confirmation required'), { code: 'E_FORBIDDEN' });
    if (req.actorId !== ctx.actorId || req.entryId !== ctx.entryId) throw Object.assign(new Error('request identity mismatch'), { code: 'E_FORBIDDEN' });
    this.authorizer.authorize(ctx, { operation: req.action, resource: { ...req.resource, kind: req.resource.kind || 'admin' } });
    try { const result = await this.executors.get(req.action)(ctx, req.args); req.status = 'executed'; req.result = result; this._audit({ requestId, actorId: ctx.actorId, entryId: ctx.entryId, action: req.action, decision: 'executed', result }); return result; }
    catch (e) { req.status = 'failed'; this._audit({ requestId, actorId: ctx.actorId, entryId: ctx.entryId, action: req.action, decision: 'failed', error: e.message }); throw e; }
  }
}
