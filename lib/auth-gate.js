// Production auth gate used by tool dispatch: verifies host-injected exec.principal,
// then checks character/entry/actor operation/sea authorization.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyPrincipalToken, NonceStore } from './principal.js';
import { loadAuthority, authorize } from './authority.js';
function authError(code, message) { const e = new Error(message || code); e.code = code; return e; }
export function loadPublicKeys(file) {
  let st; try { st = fs.statSync(file); } catch { throw authError('E_UNAUTHORIZED', 'principal public keys file missing'); }
  if ((st.mode & 0o077) !== 0) throw authError('E_FORBIDDEN', 'principal public keys file must be owner-only (0600)');
  let o; try { o = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw authError('E_STORAGE', 'principal public keys corrupt'); }
  if (!o || o.version !== 1 || !o.keys || typeof o.keys !== 'object' || Array.isArray(o.keys)) throw authError('E_STORAGE', 'invalid principal public keys shape');
  return o.keys;
}
export function createAuthGate({ dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), now = () => Math.floor(Date.now() / 1000), keysFile, authorityFile, nonceFile, clockSkewSec = 0 } = {}) {
  const dir = path.join(dshHome, 'mind', 'security');
  const kf = keysFile || path.join(dir, 'principal-keys.json');
  const af = authorityFile || path.join(dir, 'authority.json');
  const nf = nonceFile || path.join(dir, 'nonce-replay.json');
  const nonceStore = new NonceStore(nf);
  return {
    authenticate(exec) {
      const token = exec && exec.principal;
      if (typeof token !== 'string' || !token) throw authError('E_UNAUTHORIZED', 'host-injected exec.principal required');
      const keys = loadPublicKeys(kf);
      const claims = verifyPrincipalToken(token, { publicKeys: keys, now: now(), clockSkewSec, nonceStore });
      return claims;
    },
    authorize(claims, req) { return authorize(loadAuthority(af), claims, req); },
    authorizeExec(exec, req) { const claims = this.authenticate(exec); this.authorize(claims, req); return claims; },
  };
}
