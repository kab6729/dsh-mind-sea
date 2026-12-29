// Unified authorization context and Authorizer shared by all Mind Suite modules.
import { authorize } from './authority.js';
function authError(code, message) { const e = new Error(message || code); e.code = code; return e; }
const MODES = new Set(['test', 'development', 'production']);
export const AUTH_LEVELS = Object.freeze(['host-verified', 'external-verified', 'plugin-local']);
export const PLUGIN_LOCAL_IDENTITY = Object.freeze({ characterId: 'plugin-local', entryId: 'plugin-local', actorId: 'plugin-self' });
export const PLUGIN_LOCAL_OPERATIONS = Object.freeze(['memory.read', 'memory.write', 'memory.consolidate', 'm2.read', 'm2.dispatch']);
function deriveAuthLevel(authSource) {
  if (authSource === 'host-principal') return 'host-verified';
  if (authSource === 'background-authority') return 'plugin-local';
  return 'external-verified';
}
function isNonEmpty(v) { return typeof v === 'string' && v.length > 0; }
export function createAuthContext({ modeContext, claims, caller = 'unknown', authSource, permissionsVersion = '1', authLevel } = {}) {
  if (!modeContext || !claims) throw authError('E_UNAUTHORIZED', 'auth context requires modeContext and claims');
  if (!MODES.has(modeContext.mode)) throw authError('E_MODE_INVALID', 'invalid runtime mode');
  for (const k of ['characterId', 'entryId', 'actorId']) if (!isNonEmpty(claims[k])) throw authError('E_UNAUTHORIZED', 'missing trusted ' + k);
  if (claims.sessionId !== undefined && !isNonEmpty(claims.sessionId)) throw authError('E_UNAUTHORIZED', 'invalid sessionId');
  if (!isNonEmpty(caller)) throw authError('E_UNAUTHORIZED', 'missing caller');
  const source = authSource || modeContext.authSource;
  if (!isNonEmpty(source)) throw authError('E_UNAUTHORIZED', 'missing authSource');
  const level = authLevel || deriveAuthLevel(source);
  if (!AUTH_LEVELS.includes(level)) throw authError('E_UNAUTHORIZED', 'invalid authLevel');
  const ctx = Object.freeze({
    mode: modeContext.mode, characterId: claims.characterId, entryId: claims.entryId, actorId: claims.actorId,
    authLevel: level,
    ...(claims.sessionId !== undefined ? { sessionId: claims.sessionId } : {}),
    caller, authSource: source, permissionsVersion: String(permissionsVersion),
    issuer: claims.iss, kid: claims.kid, jti: claims.jti,
  });
  return ctx;
}
export function createPluginLocalContext({ modeContext }) {
  return createAuthContext({
    modeContext, claims: { ...PLUGIN_LOCAL_IDENTITY }, caller: 'plugin-local', authSource: 'plugin-local', authLevel: 'plugin-local',
    permissionsVersion: String(modeContext.permissionsVersion ?? 1),
  });
}
export function createAuthContextFromAuthorityBackground({ modeContext, authority }) {
  if (!authority || !authority.background) throw authError('E_FORBIDDEN', 'background capability not configured');
  const bg = authority.background;
  if (modeContext.mode === 'production') throw authError('E_FORBIDDEN', 'production background Principal requires host-issued capability');
  return createAuthContext({
    modeContext, claims: { characterId: bg.characterId, entryId: bg.entryId, actorId: bg.actorId },
    caller: 'background', authSource: 'background-authority', authLevel: 'plugin-local', permissionsVersion: String(authority.permissionsVersion ?? 1),
  });
}
function deny(code, message) { return { allow: false, code, message: message || code }; }
export class Authorizer {
  constructor({ modeContext, authority } = {}) {
    if (!modeContext) throw authError('E_MODE_REQUIRED', 'Authorizer requires modeContext');
    if (!authority) throw authError('E_STORAGE', 'Authorizer requires authority');
    this.modeContext = modeContext; this.authority = authority;
    this.permissionsVersion = String(authority.permissionsVersion ?? modeContext.permissionsVersion ?? 1);
  }
  decide(context, request = {}) {
    if (!context || typeof context !== 'object') return deny('E_UNAUTHORIZED', 'missing AuthContext');
    if (context.mode !== this.modeContext.mode) return deny('E_MODE_MISMATCH', 'AuthContext mode mismatch');
    const local = context.authLevel === 'plugin-local' && context.authSource === 'plugin-local';
    const sourceOk = context.authSource === this.modeContext.authSource
      || (context.caller === 'background' && this.modeContext.mode !== 'production' && context.authSource === 'background-authority')
      || local;
    if (!sourceOk) return deny('E_UNAUTHORIZED', 'untrusted authSource');
    if (String(context.permissionsVersion) !== this.permissionsVersion) return deny('E_PERMISSIONS_VERSION', 'permissions version mismatch');
    if (typeof request.operation !== 'string' || !request.operation) return deny('E_FORBIDDEN', 'operation missing');
    if (context.authLevel === 'plugin-local' && !PLUGIN_LOCAL_OPERATIONS.includes(request.operation)) return deny('E_FORBIDDEN', 'plugin-local capability cannot perform ' + request.operation);
    if (local) {
      if (context.characterId !== PLUGIN_LOCAL_IDENTITY.characterId || context.entryId !== PLUGIN_LOCAL_IDENTITY.entryId || context.actorId !== PLUGIN_LOCAL_IDENTITY.actorId) return deny('E_FORBIDDEN', 'plugin-local identity mismatch');
      if (request.sea !== undefined && request.sea !== 'global' && this.modeContext.source !== 'plugin-local') return deny('E_FORBIDDEN', 'plugin-local only owns the global sea');
    }
    const resource = request.resource;
    if (resource && typeof resource === 'object') {
      if (resource.characterId !== undefined && resource.characterId !== context.characterId) return deny('E_FORBIDDEN', 'resource character mismatch');
      if (resource.entryId !== undefined && resource.entryId !== context.entryId) return deny('E_FORBIDDEN', 'resource entry mismatch');
      if (resource.sea !== undefined && request.sea !== undefined && resource.sea !== request.sea) return deny('E_FORBIDDEN', 'resource sea mismatch');
      const restricted = resource.restricted === true || resource.sensitivity === 'restricted';
      const modelContext = request.purpose === 'model-context' || request.modelContext === true || context.caller === 'tool' || context.caller === 'model';
      if (restricted && modelContext) return deny('E_RESTRICTED', 'restricted data cannot enter ordinary model context');
      if (resource.ownerUnknown === true && !String(request.operation).startsWith('memory.migration.')) return deny('E_QUARANTINE', 'unknown ownership remains quarantined');
    }
    if (request.requireSession && !context.sessionId) return deny('E_FORBIDDEN', 'session-bound operation requires sessionId');
    if (request.expectedSessionId !== undefined && context.sessionId !== request.expectedSessionId) return deny('E_FORBIDDEN', 'session mismatch');
    if (local) return { allow: true };
    try {
      authorize(this.authority, context, { operation: request.operation, sea: request.sea });
    } catch (e) {
      return deny(e && e.code || 'E_FORBIDDEN', e && e.message || 'authorization denied');
    }
    return { allow: true };
  }
  authorize(context, request) {
    const decision = this.decide(context, request);
    if (!decision.allow) throw authError(decision.code || 'E_FORBIDDEN', decision.message);
    return true;
  }
  sourceFor(context, sea) {
    const d = this.decide(context, { operation: 'memory.source.owner', ...(sea !== undefined ? { sea } : {}) });
    return d.allow ? 'owner' : 'self';
  }
}
export function createAuthorizer(options) { return new Authorizer(options); }
