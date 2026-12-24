import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyPrincipalToken, canonicalizePrincipal, NonceStore } from '../lib/principal.js';
import crypto from 'node:crypto';
import { createAuthGate } from '../lib/auth-gate.js';
import { createRuntimeMode } from '../lib/runtime-mode.js';

const vec = JSON.parse(fs.readFileSync(new URL('./fixtures/principal-v1-test-vectors.json', import.meta.url), 'utf8'));
const keys = { 'host-key-1': vec.publicKey.rawHex };
const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), 'mind-principal-' + label + '-'));
const store = () => new NonceStore(path.join(tmp('nonce'), 'nonce.json'));
const code = (c) => (e) => e.code === c;
const tokenFromClaims = (claims, sig) => 'v1.' + Buffer.from(canonicalizePrincipal(claims), 'utf8').toString('base64url') + '.' + sig;
const testSeed = Buffer.from(vec.testKeySeedHex, 'hex');
const testPriv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), testSeed]), format: 'der', type: 'pkcs8' });
function testToken(claims) {
  const c = { ...claims, iss: 'dsh-mind-suite-test-host', aud: 'dsh-mind-suite-test' };
  const canon = canonicalizePrincipal(c);
  const sig = crypto.sign(null, Buffer.concat([Buffer.from('DSH-MIND-SUITE-PRINCIPAL-V1\n'), Buffer.from(canon)]), testPriv);
  return 'v1.' + Buffer.from(canon).toString('base64url') + '.' + sig.toString('base64url');
}
const tokenA = testToken(vec.vectors[0].claims);
const tokenB = testToken(vec.vectors[1].claims);

test('production verifier accepts all signed test vectors and rejects replay', () => {
  for (const v of vec.vectors) {
    const s = store(); const now = v.claims.iat + 1;
    const claims = verifyPrincipalToken(v.token, { publicKeys: keys, now, nonceStore: s });
    assert.equal(claims.entryId, v.claims.entryId);
    assert.throws(() => verifyPrincipalToken(v.token, { publicKeys: keys, now, nonceStore: s }), code('E_REPLAY'));
  }
});

test('test vectors separate signature validity from current validity', () => {
  const byId = Object.fromEntries(vec.vectors.map(v => [v.id, v]));
  for (const vv of vec.validityVectors) {
    const v = byId[vv.vectorId]; const s = store();
    if (vv.expected === 'valid') {
      assert.equal(verifyPrincipalToken(v.token, { publicKeys: keys, now: vv.evaluationNow, nonceStore: s }).jti, v.claims.jti);
    } else {
      assert.throws(() => verifyPrincipalToken(v.token, { publicKeys: keys, now: vv.evaluationNow, nonceStore: s }), code(vv.expected));
    }
  }
});

test('invalid test vectors fail at the specified boundary', () => {
  for (const inv of vec.invalidVectors) {
    if (inv.expected === 'E_SIGNATURE') {
      const token = tokenFromClaims(inv.claims, inv.signatureBase64Url);
      assert.throws(() => verifyPrincipalToken(token, { publicKeys: keys, now: 1766500030, nonceStore: store() }), code('E_SIGNATURE'));
    } else {
      assert.throws(() => canonicalizePrincipal(inv.claims), code(inv.expected));
    }
  }
});

function gateFor(home, now) {
  const modeContext = createRuntimeMode({ mode: 'test', baseHome: home });
  return createAuthGate({ modeContext, now: typeof now === 'function' ? now : () => now });
}
function authHome() {
  const home = tmp('home'); const mode = createRuntimeMode({ mode: 'test', baseHome: home });
  const dir = path.join(mode.dataRoot, 'security');
  fs.writeFileSync(path.join(dir, 'principal-keys.json'), JSON.stringify({ version: 1, keys }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'authority.json'), JSON.stringify({
    version: 1,
    background: { characterId: 'xiyue', entryId: 'internal-background', actorId: 'scheduler' },
    characters: { xiyue: { entries: {
      'dsh-main': { seas: ['xiyue', 'global'], actors: { owner: ['memory.read', 'memory.write', 'memory.consolidate'] } },
      'android-pet': { seas: ['xiyue', 'global'], actors: { '主人': ['memory.admin'] } },
      'internal-background': { seas: ['global'], actors: { scheduler: ['memory.consolidate'] } },
    } } },
  }), { mode: 0o600 });
  return home;
}

test('test-mode auth gate verifies exec.principal, nonce replay and entry/actor/sea permissions', () => {
  const home = authHome(); const now = 1766500030;
  const create = () => gateFor(home, now);
  const gate = create(); const exec = { principal: tokenA, agent: { id: 'session-1' } };
  const claims = gate.authorizeExec(exec, { operation: 'memory.read', sea: 'xiyue' });
  assert.equal(claims.entryId, 'dsh-main');
  assert.equal(gate.authorizeBackground({ operation: 'memory.consolidate', sea: 'global' }), true);
  assert.throws(() => gate.authorizeBackground({ operation: 'memory.write', sea: 'global' }), code('E_FORBIDDEN'));
  assert.throws(() => gate.authorize(claims, { operation: 'memory.read', sea: 'other' }), code('E_FORBIDDEN'));
  assert.throws(() => gate.authorize(claims, { operation: 'memory.admin', sea: 'xiyue' }), code('E_FORBIDDEN'));
  assert.throws(() => gate.authenticate(exec), code('E_REPLAY'));
  // fail closed when host did not inject a principal
  const gate2 = gateFor(authHome(), now);
  assert.throws(() => gate2.authenticate({}), code('E_UNAUTHORIZED'));
  assert.throws(() => gate2.authenticate({ principal: 'v1.bad.bad' }), code('E_VALIDATION'));
  // privilege files must be owner-only
  const home3 = authHome(); fs.chmodSync(path.join(home3, 'mind-modes', 'test', 'security', 'authority.json'), 0o644);
  assert.throws(() => gateFor(home3, now).authorizeExec({ principal: tokenA }, { operation: 'memory.read', sea: 'xiyue' }), code('E_FORBIDDEN'));
});


test('session binding: sessionId must match exec.agent.id; absent sessionId is entry-level', () => {
  const home = authHome(); const now = 1766500030;
  const gate = gateFor(home, now);
  assert.throws(() => gate.authenticate({ principal: tokenA, agent: { id: 'other-session' } }), code('E_FORBIDDEN'));
  // failed session check must not consume the nonce for a correct retry
  assert.equal(gate.authenticate({ principal: tokenA, agent: { id: 'session-1' } }).entryId, 'dsh-main');
  assert.throws(() => gate.authenticate({ principal: tokenA, agent: { id: 'session-1' } }), code('E_REPLAY'));
  // vector2 has no sessionId => entry-level principal, no session match required
  const home2 = authHome(); const now2 = 1766500130;
  const gate2 = gateFor(home2, now2);
  assert.equal(gate2.authenticate({ principal: tokenB }).entryId, 'android-pet');
});

test('HTTP authenticateHttp rejects session-bound tokens and accepts entry-level tokens', () => {
  const home = authHome(); const gate = gateFor(home, 1766500030);
  assert.throws(() => gate.authenticateHttp({ headers: { 'x-dsh-principal': tokenA } }), code('E_FORBIDDEN'));
  const home2 = authHome(); const gate2 = gateFor(home2, 1766500130);
  assert.equal(gate2.authenticateHttp({ headers: { 'x-dsh-principal': tokenB } }).entryId, 'android-pet');
  assert.throws(() => gate2.authenticateHttp({ headers: {} }), code('E_UNAUTHORIZED'));
});

test('TTL default limit rejects overly long-lived principals and accepts boundary', () => {
  const seed = Buffer.from(vec.testKeySeedHex, 'hex');
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const iat = 1766500000;
  const sign = (ttl) => {
    const claims = { ...vec.vectors[0].claims, iat, exp: iat + ttl, jti: 'ttl-' + ttl + '-' + Math.random() };
    const c = canonicalizePrincipal(claims);
    const sig = crypto.sign(null, Buffer.concat([Buffer.from('DSH-MIND-SUITE-PRINCIPAL-V1\n'), Buffer.from(c)]), priv);
    return { claims, token: 'v1.' + Buffer.from(c).toString('base64url') + '.' + sig.toString('base64url') };
  };
  const ok = sign(300);
  assert.equal(verifyPrincipalToken(ok.token, { publicKeys: keys, now: iat + 1, nonceStore: store() }).jti, ok.claims.jti);
  const over = sign(301);
  assert.throws(() => verifyPrincipalToken(over.token, { publicKeys: keys, now: iat + 1, nonceStore: store() }), code('E_VALIDATION'));
});

test('security files reject symlinks (O_NOFOLLOW)', () => {
  const home = authHome(); const dir = path.join(home, 'mind-modes', 'test', 'security');
  fs.renameSync(path.join(dir, 'authority.json'), path.join(dir, 'authority-real.json'));
  fs.symlinkSync(path.join(dir, 'authority-real.json'), path.join(dir, 'authority.json'));
  const gate = gateFor(home, 1766500030);
  const claims = gate.authenticate({ principal: tokenA, agent: { id: 'session-1' } });
  assert.throws(() => gate.authorize(claims, { operation: 'memory.read', sea: 'xiyue' }), code('E_FORBIDDEN'));
});

test('background capability must be explicitly configured; public key symlink rejected', () => {
  const home = authHome(); const af = path.join(home, 'mind-modes', 'test', 'security', 'authority.json');
  const a = JSON.parse(fs.readFileSync(af, 'utf8')); delete a.background; fs.writeFileSync(af, JSON.stringify(a), { mode: 0o600 });
  const gate = gateFor(home, 1766500030);
  assert.throws(() => gate.authorizeBackground({ operation: 'memory.consolidate', sea: 'global' }), code('E_FORBIDDEN'));

  const home2 = authHome(); const dir2 = path.join(home2, 'mind-modes', 'test', 'security');
  fs.renameSync(path.join(dir2, 'principal-keys.json'), path.join(dir2, 'principal-keys-real.json'));
  fs.symlinkSync(path.join(dir2, 'principal-keys-real.json'), path.join(dir2, 'principal-keys.json'));
  const gate2 = gateFor(home2, 1766500030);
  assert.throws(() => gate2.authenticate({ principal: tokenA, agent: { id: 'session-1' } }), code('E_FORBIDDEN'));
});

test('security files require exact 0600: 0400, 0700, 0644 are rejected', () => {
  for (const mode of [0o400, 0o700, 0o644]) {
    const home = authHome(); const af = path.join(home, 'mind-modes', 'test', 'security', 'authority.json');
    fs.chmodSync(af, mode);
    const gate = gateFor(home, 1766500030);
    const claims = gate.authenticate({ principal: tokenA, agent: { id: 'session-1' } });
    assert.throws(() => gate.authorize(claims, { operation: 'memory.read', sea: 'xiyue' }), code('E_FORBIDDEN'), 'mode ' + mode.toString(8));
  }
});

test('owner source requires explicit memory.source.owner permission, not actorId string', () => {
  const home = authHome(); const now = 1766500030;
  const gate = gateFor(home, now);
  const claims = { characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner' };
  // authHome owner has memory.write but not memory.source.owner
  assert.equal(gate.sourceFor(claims, 'xiyue'), 'self');
  const af = path.join(home, 'mind-modes', 'test', 'security', 'authority.json');
  const a = JSON.parse(fs.readFileSync(af, 'utf8'));
  a.characters.xiyue.entries['dsh-main'].actors.owner.push('memory.source.owner');
  fs.writeFileSync(af, JSON.stringify(a), { mode: 0o600 });
  // fresh gate loads authority per call
  assert.equal(gateFor(home, now).sourceFor(claims, 'xiyue'), 'owner');
});

test('security files reject setuid, setgid and sticky mode bits', () => {
  for (const mode of [0o4600, 0o2600, 0o1600]) {
    const home = authHome(); const af = path.join(home, 'mind-modes', 'test', 'security', 'authority.json');
    fs.chmodSync(af, mode);
    const gate = gateFor(home, 1766500030);
    const claims = gate.authenticate({ principal: tokenA, agent: { id: 'session-1' } });
    assert.throws(() => gate.authorize(claims, { operation: 'memory.read', sea: 'xiyue' }), code('E_FORBIDDEN'), 'mode ' + mode.toString(8));
  }
});
