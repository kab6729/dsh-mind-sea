// Mode-bound auth gate: Principal verification -> AuthContext -> Authorizer.
import fs from 'node:fs';
import path from 'node:path';
import { verifyPrincipalToken, NonceStore } from './principal.js';
import { readSecureJsonFile } from './secure-file.js';
import { loadAuthority } from './authority.js';
import { createAuthContext, createPluginLocalContext, createAuthContextFromAuthorityBackground, createAuthorizer } from './auth-context.js';
import { getRuntimeMode } from './runtime-mode.js';
function authError(code, message) { const e = new Error(message || code); e.code = code; return e; }
export function loadPublicKeys(file) {
  const o = readSecureJsonFile(file);
  if (!o || o.version !== 1 || !o.keys || typeof o.keys !== 'object' || Array.isArray(o.keys)) throw authError('E_STORAGE', 'invalid principal public keys shape');
  return o.keys;
}
export function createAuthGate({ modeContext, now = () => Math.floor(Date.now() / 1000), keysFile, authorityFile, nonceFile, clockSkewSec = 0, maxTtlSec = 300 } = {}) {
  if (!modeContext) modeContext = getRuntimeMode();
  if (!modeContext || !modeContext.dataRoot || !modeContext.securityRoot) throw authError('E_MODE_REQUIRED', 'modeContext required');
  const dir = modeContext.securityRoot;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const kf = keysFile || path.join(dir, 'principal-keys.json');
  const af = authorityFile || path.join(dir, 'authority.json');
  const nf = nonceFile || path.join(dir, 'nonce-replay.json');
  const nonceStore = new NonceStore(nf);
  const verify = (token, expectedSessionId) => verifyPrincipalToken(token, {
    publicKeys: loadPublicKeys(kf), now: now(), clockSkewSec, maxTtlSec, nonceStore, expectedSessionId,
    audience: modeContext.audience, allowedIssuers: modeContext.allowedIssuers,
  });
  const contextFor = (claims, caller, authSource) => createAuthContext({
    modeContext, claims, caller, authSource: authSource || modeContext.authSource,
    permissionsVersion: String(modeContext.permissionsVersion),
  });
  const authorityFor = () => {
    try { return loadAuthority(af); } catch (e) {
      if (modeContext.source === 'plugin-local') return { version: 1, permissionsVersion: modeContext.permissionsVersion || '1', characters: {} };
      throw e;
    }
  };
  const authorizerFor = () => createAuthorizer({ modeContext, authority: authorityFor() });
  const normalizeContext = (input) => {
    if (input && input.mode && input.characterId && input.entryId && input.actorId) return input;
    if (input && input.characterId && input.entryId && input.actorId) return contextFor(input, 'unknown');
    return input;
  };
  return {
    modeContext,
    getAuthorizer() { return authorizerFor(); },
    pluginLocalContext() { return createPluginLocalContext({ modeContext }); },
    authenticate(exec) {
      const token = exec && exec.principal;
      if (typeof token !== 'string' || !token) throw authError('E_UNAUTHORIZED', 'host-injected exec.principal required');
      const actualSession = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
      const claims = verify(token, actualSession);
      return contextFor(claims, 'tool');
    },
    authenticateHttp(req) {
      const raw = req && req.headers ? req.headers['x-dsh-principal'] : undefined;
      const token = Array.isArray(raw) ? raw[0] : raw;
      if (typeof token !== 'string' || !token) throw authError('E_UNAUTHORIZED', 'x-dsh-principal header required');
      const claims = verify(token, '');
      return contextFor(claims, 'http');
    },
    authorize(input, req) { const context = normalizeContext(input); return authorizerFor().authorize(context, req); },
    sourceFor(input, sea) { const context = normalizeContext(input); return authorizerFor().sourceFor(context, sea); },
    authorizeExec(exec, req) { const context = this.authenticate(exec); this.authorize(context, req); return context; },
    backgroundContext() {
      if (modeContext.source === 'plugin-local') return createPluginLocalContext({ modeContext });
      const authority = authorityFor();
      return createAuthContextFromAuthorityBackground({ modeContext, authority });
    },
    authorizeBackground({ operation = 'memory.consolidate', sea } = {}) {
      const context = this.backgroundContext();
      return authorizerFor().authorize(context, { operation, sea });
    },
  };
}
