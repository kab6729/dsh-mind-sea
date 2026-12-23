import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyPrincipalToken, canonicalizePrincipal, NonceStore } from '../lib/principal.js';
import { createAuthGate } from '../lib/auth-gate.js';

const vec = JSON.parse(fs.readFileSync(new URL('./fixtures/principal-v1-test-vectors.json', import.meta.url), 'utf8'));
const keys = { 'host-key-1': vec.publicKey.rawHex };
const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), 'mind-principal-' + label + '-'));
const store = () => new NonceStore(path.join(tmp('nonce'), 'nonce.json'));
const code = (c) => (e) => e.code === c;
const tokenFromClaims = (claims, sig) => 'v1.' + Buffer.from(canonicalizePrincipal(claims), 'utf8').toString('base64url') + '.' + sig;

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

function authHome() {
  const home = tmp('home'); const dir = path.join(home, 'mind', 'security'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'principal-keys.json'), JSON.stringify({ version: 1, keys }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'authority.json'), JSON.stringify({
    version: 1,
    characters: { xiyue: { entries: { 'dsh-main': { seas: ['xiyue', 'global'], actors: { owner: ['memory.read', 'memory.write', 'memory.consolidate'] } } } } },
  }), { mode: 0o600 });
  return home;
}

test('production auth gate verifies exec.principal, nonce replay and entry/actor/sea permissions', () => {
  const home = authHome(); const now = 1766500030;
  const create = () => createAuthGate({ dshHome: home, now: () => now });
  const gate = create(); const exec = { principal: vec.vectors[0].token };
  const claims = gate.authorizeExec(exec, { operation: 'memory.read', sea: 'xiyue' });
  assert.equal(claims.entryId, 'dsh-main');
  assert.throws(() => gate.authorize(claims, { operation: 'memory.read', sea: 'other' }), code('E_FORBIDDEN'));
  assert.throws(() => gate.authorize(claims, { operation: 'memory.admin', sea: 'xiyue' }), code('E_FORBIDDEN'));
  assert.throws(() => gate.authenticate(exec), code('E_REPLAY'));
  // fail closed when host did not inject a principal
  const gate2 = createAuthGate({ dshHome: authHome(), now: () => now });
  assert.throws(() => gate2.authenticate({}), code('E_UNAUTHORIZED'));
  assert.throws(() => gate2.authenticate({ principal: 'v1.bad.bad' }), code('E_VALIDATION'));
  // privilege files must be owner-only
  const home3 = authHome(); fs.chmodSync(path.join(home3, 'mind', 'security', 'authority.json'), 0o644);
  assert.throws(() => createAuthGate({ dshHome: home3, now: () => now }).authorizeExec({ principal: vec.vectors[0].token }, { operation: 'memory.read', sea: 'xiyue' }), code('E_FORBIDDEN'));
});
