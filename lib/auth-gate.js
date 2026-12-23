// Production auth gate used by tool dispatch: verifies host-injected exec.principal,
// then checks character/entry/actor operation/sea authorization.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyPrincipalToken, NonceStore } from './principal.js';
import { readSecureJsonFile } from './secure-file.js';
import { loadAuthority, authorize, hasPermission } from './authority.js';
function authError(code, message) { const e = new Error(message || code); e.code = code; return e; }
export function loadPublicKeys(file) {
  const o = readSecureJsonFile(file);
  if (!o || o.version !== 1 || !o.keys || typeof o.keys !== 'object' || Array.isArray(o.keys)) throw authError('E_STORAGE', 'invalid principal public keys shape');
  return o.keys;
}
export function createAuthGate({ dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), now = () => Math.floor(Date.now() / 1000), keysFile, authorityFile, nonceFile, clockSkewSec = 0, maxTtlSec = 300 } = {}) {
  const dir = path.join(dshHome, 'mind', 'security');
  const kf = keysFile || path.join(dir, 'principal-keys.json');
  const af = authorityFile || path.join(dir, 'authority.json');
  const nf = nonceFile || path.join(dir, 'nonce-replay.json');
  const nonceStore = new NonceStore(nf);
  const verify = (token, expectedSessionId) => verifyPrincipalToken(token, {
    publicKeys: loadPublicKeys(kf), now: now(), clockSkewSec, maxTtlSec, nonceStore, expectedSessionId,
  });
  return {
    authenticate(exec) {
      const token = exec && exec.principal;
      if (typeof token !== 'string' || !token) throw authError('E_UNAUTHORIZED', 'host-injected exec.principal required');
      const actualSession = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
      // sessionId present -> must match actual execution session; absent -> entry-level principal.
      return verify(token, actualSession);
    },
    authenticateHttp(req) {
      const raw = req && req.headers ? req.headers['x-dsh-principal'] : undefined;
      const token = Array.isArray(raw) ? raw[0] : raw;
      if (typeof token !== 'string' || !token) throw authError('E_UNAUTHORIZED', 'x-dsh-principal header required');
      // HTTP has no trusted session identity; only entry-level (no sessionId) primaries are accepted.
      return verify(token, '');
    },
    authorize(claims, req) { return authorize(loadAuthority(af), claims, req); },
    sourceFor(claims, sea) {
      const authority = loadAuthority(af);
      return hasPermission(authority, claims, { operation: 'memory.source.owner', ...(sea !== undefined ? { sea } : {}) }) ? 'owner' : 'self';
    },
    authorizeExec(exec, req) { const claims = this.authenticate(exec); this.authorize(claims, req); return claims; },
    authorizeBackground({ operation = 'memory.consolidate', sea } = {}) {
      const authority = loadAuthority(af);
      const bg = authority.background;
      if (!bg || typeof bg !== 'object' || typeof bg.characterId !== 'string' || typeof bg.entryId !== 'string' || typeof bg.actorId !== 'string') throw authError('E_FORBIDDEN', 'background capability not configured');
      return authorize(authority, bg, { operation, sea });
    },
  };
}
