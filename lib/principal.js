// DSH Mind Suite — Principal v1 verifier (production library; plugin only verifies).
// Host owns the Ed25519 private key and is responsible for injecting exec.principal.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readSecureJsonFile } from './secure-file.js';

export const PRINCIPAL_DOMAIN = 'DSH-MIND-SUITE-PRINCIPAL-V1\n';
export const PRINCIPAL_VERSION = 1;
export const PRINCIPAL_AUDIENCE = 'dsh-mind-suite';
export const PRINCIPAL_ISSUERS = ['dsh-host', 'dsh-android-host'];
const REQUIRED_FIELDS = ['actorId', 'aud', 'characterId', 'entryId', 'exp', 'iat', 'iss', 'jti', 'kid', 'v'];
const OPTIONAL_FIELDS = ['sessionId'];
const ORDER = ['actorId', 'aud', 'characterId', 'entryId', 'exp', 'iat', 'iss', 'jti', 'kid', 'sessionId', 'v'];

function authError(code, message, details) { const e = new Error(message || code); e.code = code; e.details = details; return e; }
export function hasUnpairedSurrogate(s) {
  for (let i = 0; i < String(s).length; i++) {
    const c = String(s).charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = String(s).charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}
function isSafeNonNegativeInteger(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0; }
function validateClaimsSchema(claims) {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw authError('E_VALIDATION', 'principal claims must be an object');
  const keys = Object.keys(claims);
  for (const k of keys) if (!REQUIRED_FIELDS.includes(k) && !OPTIONAL_FIELDS.includes(k)) throw authError('E_VALIDATION', 'unknown principal field: ' + k);
  for (const k of REQUIRED_FIELDS) if (!(k in claims)) throw authError('E_VALIDATION', 'missing principal field: ' + k);
  for (const k of ['actorId', 'aud', 'characterId', 'entryId', 'iss', 'jti', 'kid']) {
    if (typeof claims[k] !== 'string' || !claims[k] || hasUnpairedSurrogate(claims[k])) throw authError(k === 'actorId' || k === 'characterId' || k === 'entryId' || k === 'jti' || k === 'kid' ? 'E_INVALID_UTF16' : 'E_VALIDATION', 'invalid principal field: ' + k);
  }
  if (claims.sessionId !== undefined && (typeof claims.sessionId !== 'string' || !claims.sessionId || hasUnpairedSurrogate(claims.sessionId))) throw authError('E_INVALID_UTF16', 'invalid sessionId');
  if (claims.v !== 1) throw authError('E_VALIDATION', 'principal v must be 1');
  for (const k of ['iat', 'exp']) if (!isSafeNonNegativeInteger(claims[k])) throw authError('E_INTEGER_RANGE', 'invalid integer principal field: ' + k);
  if (!(claims.exp > claims.iat)) throw authError('E_VALIDATION', 'exp must be greater than iat');
  return claims;
}
export function canonicalizePrincipal(claims) {
  validateClaimsSchema(claims);
  const obj = {};
  for (const k of ORDER) if (claims[k] !== undefined) obj[k] = claims[k];
  // No Unicode normalization; UTF-8 of JSON.stringify output (valid scalar strings only).
  return JSON.stringify(obj);
}
export function canonicalPrincipalBytes(claims) {
  return Buffer.concat([Buffer.from(PRINCIPAL_DOMAIN, 'utf8'), Buffer.from(canonicalizePrincipal(claims), 'utf8')]);
}
function keyObject(v) {
  if (Buffer.isBuffer(v)) return crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), v]), format: 'der', type: 'spki' });
  if (typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v)) return crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(v, 'hex')]), format: 'der', type: 'spki' });
  if (typeof v === 'string' && v.includes('BEGIN PUBLIC KEY')) return crypto.createPublicKey(v);
  throw authError('E_INVALID_KEY', 'unsupported public key encoding');
}
function b64uDecode(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) throw authError('E_VALIDATION', 'invalid base64url');
  const buf = Buffer.from(s, 'base64url');
  if (buf.toString('base64url') !== s) throw authError('E_VALIDATION', 'non-canonical base64url');
  return buf;
}
function procStart(pid) { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); const i = s.lastIndexOf(')'); if (i < 0) return null; return s.slice(i + 2).trim().split(/\s+/)[19] || null; } catch { return null; } }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } }
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
export class NonceStore {
  constructor(file, { lockTimeoutMs = 5000 } = {}) { if (!file) throw authError('E_VALIDATION', 'nonce store file required'); this.file = file; this.lockTimeoutMs = lockTimeoutMs; }
  _lockDir() { return this.file + '.lock.d'; }
  _ensureLockDir(dir) {
    const abs = path.resolve(dir);
    let st; try { st = fs.lstatSync(abs); }
    catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
      // Build an already-chmodded 0700 directory under a temp name, then atomically
      // publish it. This avoids both inherited setgid on mkdir() and the mkdir/EEXIST race.
      const tmp = abs + '.tmp-' + process.pid + '-' + crypto.randomUUID();
      fs.mkdirSync(tmp, { mode: 0o700 });
      try { fs.chmodSync(tmp, 0o700); } catch (ce) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} throw ce; }
      try { fs.renameSync(tmp, abs); }
      catch (re) {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        if (!re || !['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(re.code)) throw re;
      }
      st = fs.lstatSync(abs);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw authError('E_FORBIDDEN', 'lock directory must be a real directory');
    if ((st.mode & 0o7777) !== 0o700) throw authError('E_FORBIDDEN', 'lock directory must be exactly 0700 with no special bits');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw authError('E_FORBIDDEN', 'lock directory owner mismatch');
    let real; try { real = fs.realpathSync(abs); } catch { throw authError('E_UNAUTHORIZED', 'cannot verify lock directory'); }
    if (real !== abs) throw authError('E_FORBIDDEN', 'lock directory path mismatch');
    return abs;
  }
  _readInfo(file) {
    const o = readSecureJsonFile(file, { allowMissing: true, allowRenameInDir: true });
    if (o === null) return null;
    if (!o || typeof o !== 'object' || !Number.isInteger(o.pid) || typeof o.host !== 'string' || typeof o.token !== 'string' || !Number.isFinite(o.createdAt)) throw authError('E_STORAGE', 'lock metadata invalid: ' + file);
    if (o.rank !== null && !Number.isSafeInteger(o.rank)) throw authError('E_STORAGE', 'lock rank invalid: ' + file);
    return o;
  }
  _stale(info) {
    if (!info || info.host !== os.hostname() || !Number.isInteger(info.pid)) return false;
    if (info.pid === process.pid) return !!(info.procStart && procStart(process.pid) && info.procStart !== procStart(process.pid));
    if (!pidAlive(info.pid)) return true;
    if (info.procStart) { const ps = procStart(info.pid); if (ps && ps !== info.procStart) return true; }
    return false;
  }
  _writeCandidate(file, info) {
    const dir = path.dirname(file); let tmp; let fd;
    for (let attempt = 0; attempt < 8; attempt++) {
      tmp = path.join(dir, '.tmp-' + process.pid + '-' + crypto.randomUUID());
      try { fd = fs.openSync(tmp, 'wx', 0o600); break; }
      catch (e) { if (!e || e.code !== 'EEXIST' || attempt === 7) throw e; }
    }
    try { fs.writeSync(fd, JSON.stringify(info)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { const dfd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } }
    catch (e) { throw authError('E_STORAGE', 'lock directory fsync failed: ' + (e && e.message || e)); }
  }
  _listCandidates(dir, ownToken) {
    const out = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
      const file = path.join(dir, name); let info;
      try { info = this._readInfo(file); } catch (e) { throw authError('E_STORAGE', 'candidate lock unreadable: ' + (e && e.message || e)); }
      if (!info) continue;
      info.live = !this._stale(info);
      info.file = file; out.push(info);
    }
    return out;
  }
  _pruneDead(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
      const file = path.join(dir, name); let info; try { info = this._readInfo(file); } catch { continue; }
      if (info && this._stale(info)) { try { fs.unlinkSync(file); } catch {} }
    }
  }
  _lock(fn) {
    const dir = this._ensureLockDir(this._lockDir());
    const me = { pid: process.pid, host: os.hostname(), token: crypto.randomUUID(), procStart: procStart(process.pid), createdAt: Date.now(), rank: null };
    const mine = path.join(dir, me.token + '.json');
    try { this._writeCandidate(mine, me); }
    catch (e) { try { fs.unlinkSync(mine); } catch {} throw e; }
    const deadline = Date.now() + this.lockTimeoutMs;
    try {
      while (true) {
        let candidates = this._listCandidates(dir, me.token).filter(c => c.token !== me.token);
        if (me.rank === null) {
          const maxRank = candidates.reduce((m, c) => (c.rank !== null && c.live && c.rank > m ? c.rank : m), 0);
          me.rank = maxRank + 1;
          this._writeCandidate(mine, me);
          continue; // rescan after publishing rank
        }
        const pending = candidates.some(c => c.live && c.rank === null);
        const better = candidates.some(c => c.live && c.rank !== null && (c.rank < me.rank || (c.rank === me.rank && c.token < me.token)));
        if (!pending && !better) return fn();
        if (Date.now() >= deadline) throw authError('E_LOCK_TIMEOUT', 'nonce store lock timeout');
        sleepSync(10);
      }
    } finally {
      try { fs.unlinkSync(mine); } catch {}
      try { this._pruneDead(dir); } catch {}
    }
  }
  _read() {
    const o = readSecureJsonFile(this.file, { allowMissing: true });
    if (o === null) return { version: 1, entries: {} };
    if (!o || o.version !== 1 || !o.entries || typeof o.entries !== 'object' || Array.isArray(o.entries)) throw authError('E_STORAGE', 'nonce store invalid shape');
    return o;
  }
  _write(obj) {
    const dir = path.dirname(this.file); fs.mkdirSync(dir, { recursive: true });
    const tmp = this.file + '.tmp-' + process.pid + '-' + crypto.randomUUID();
    const buf = Buffer.from(JSON.stringify(obj)); const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.file);
    try { const dfd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } }
    catch (e) { throw authError('E_STORAGE', 'nonce directory fsync failed: ' + (e && e.message || e)); }
  }
  consume(claims, now) {
    const key = JSON.stringify([claims.kid, claims.iss, claims.characterId, claims.entryId, claims.actorId, claims.jti]);
    return this._lock(() => { const o = this._read(); for (const [k, v] of Object.entries(o.entries)) if (!v || !Number.isFinite(v.exp) || v.exp <= now) delete o.entries[k]; if (o.entries[key] && o.entries[key].exp > now) throw authError('E_REPLAY', 'principal nonce already used'); o.entries[key] = { exp: claims.exp, seenAt: now }; this._write(o); return true; });
  }
}
export function verifyPrincipalToken(token, { publicKeys, now = Math.floor(Date.now() / 1000), clockSkewSec = 0, nonceStore, audience = PRINCIPAL_AUDIENCE, allowedIssuers = PRINCIPAL_ISSUERS, maxTtlSec = 300, expectedSessionId } = {}) {
  if (typeof token !== 'string') throw authError('E_UNAUTHORIZED', 'principal token required');
  const parts = token.split('.'); if (parts.length !== 3 || parts[0] !== 'v1') throw authError('E_VALIDATION', 'bad principal token format');
  const payloadBytes = b64uDecode(parts[1]); const sig = b64uDecode(parts[2]);
  const payloadText = payloadBytes.toString('utf8');
  let claims; try { claims = JSON.parse(payloadText); } catch { throw authError('E_VALIDATION', 'bad principal payload JSON'); }
  const canonical = canonicalizePrincipal(claims);
  if (canonical !== payloadText) throw authError('E_CANONICALIZATION', 'principal payload is not canonical');
  if (!claims || typeof claims.kid !== 'string' || !publicKeys || !(claims.kid in publicKeys)) throw authError('E_UNKNOWN_KEY', 'unknown principal kid');
  const signed = Buffer.concat([Buffer.from(PRINCIPAL_DOMAIN, 'utf8'), Buffer.from(canonical, 'utf8')]);
  let ok = false; try { ok = crypto.verify(null, signed, keyObject(publicKeys[claims.kid]), sig); } catch { ok = false; }
  if (!ok) throw authError('E_SIGNATURE', 'principal signature invalid');
  if (!allowedIssuers.includes(claims.iss)) throw authError('E_FORBIDDEN', 'principal issuer not allowed');
  if (claims.aud !== audience) throw authError('E_FORBIDDEN', 'principal audience mismatch');
  if (!Number.isFinite(now)) throw authError('E_VALIDATION', 'now must be finite');
  const skew = Number(clockSkewSec) || 0;
  if (now + skew < claims.iat) throw authError('E_NOT_YET_VALID', 'principal not yet valid');
  if (now - skew >= claims.exp) throw authError('E_EXPIRED', 'principal expired');
  if (typeof maxTtlSec !== 'number' || !Number.isFinite(maxTtlSec) || maxTtlSec <= 0) throw authError('E_VALIDATION', 'maxTtlSec must be a positive finite number');
  if (claims.exp - claims.iat > maxTtlSec) throw authError('E_VALIDATION', 'principal ttl too long');
  if (claims.sessionId !== undefined && expectedSessionId !== undefined && claims.sessionId !== expectedSessionId) throw authError('E_FORBIDDEN', 'principal sessionId mismatch');
  if (!nonceStore || typeof nonceStore.consume !== 'function') throw authError('E_UNAUTHORIZED', 'nonce store required');
  nonceStore.consume(claims, now);
  return claims;
}
