import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRuntimeMode, resolveRuntimeMode, resolveDataPath, getRuntimeMode, MODES } from '../lib/runtime-mode.js';
import { AUTH_LEVELS, createPluginLocalContext } from '../lib/auth-context.js';
import { createAuthContext, createAuthorizer } from '../lib/auth-context.js';
import { createAuthGate } from '../lib/auth-gate.js';
import { configureMindDataRoot, saveConfig, loadGraph, saveGraph, recall, renderInjection, stats } from '../lib/mind.js';

const baseTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mind-modes-'));
const code = (c) => (e) => e.code === c;
const testPriv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex')]), format: 'der', type: 'pkcs8' });
const prodPair = crypto.generateKeyPairSync('ed25519');
const pubRaw = (pub) => pub.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
const testPub = pubRaw(crypto.createPublicKey(testPriv));
const prodPub = pubRaw(prodPair.publicKey);
function policy(mode) {
  if (mode === 'test') return { iss: 'dsh-mind-suite-test-host', aud: 'dsh-mind-suite-test' };
  if (mode === 'development') return { iss: 'dsh-mind-suite-dev-host', aud: 'dsh-mind-suite-dev' };
  return { iss: 'dsh-host', aud: 'dsh-mind-suite' };
}
function sign(claims, priv) {
  const c = canonicalize(claims);
  const sig = crypto.sign(null, Buffer.concat([Buffer.from('DSH-MIND-SUITE-PRINCIPAL-V1\n'), Buffer.from(c)]), priv);
  return 'v1.' + Buffer.from(c).toString('base64url') + '.' + sig.toString('base64url');
}
function canonicalize(claims) {
  const order = ['actorId', 'aud', 'characterId', 'entryId', 'exp', 'iat', 'iss', 'jti', 'kid', 'sessionId', 'v'];
  const o = {}; for (const k of order) if (claims[k] !== undefined) o[k] = claims[k]; return JSON.stringify(o);
}
function token(mode, extra = {}, priv = testPriv) {
  const p = policy(mode); const iat = 1766500000;
  return sign({ v: 1, kid: 'host-key-1', iss: p.iss, aud: p.aud, characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner', iat, exp: iat + 60, jti: 'jti-' + mode + '-' + Math.random(), ...extra }, priv);
}
const authority = (overrides = {}) => ({
  version: 1, permissionsVersion: '1',
  characters: { xiyue: { entries: {
    'dsh-main': { seas: ['xiyue', 'global'], actors: {
      owner: ['memory.read', 'memory.write', 'memory.source.owner', 'memory.admin', 'memory.consolidate'],
      writer: ['memory.write'], reader: ['memory.read'],
    } },
    'other-entry': { seas: ['xiyue'], actors: { owner: ['memory.read'] } },
  } } },
  ...overrides,
});
function writeSecurity(modeContext, auth, keys) {
  fs.writeFileSync(path.join(modeContext.securityRoot, 'principal-keys.json'), JSON.stringify({ version: 1, keys }), { mode: 0o600 });
  fs.writeFileSync(path.join(modeContext.securityRoot, 'authority.json'), JSON.stringify(auth), { mode: 0o600 });
}

test('runtime mode data roots are distinct, strict and bound to mode', () => {
  const base = baseTmp();
  const contexts = ['test', 'development', 'production'].map(mode => createRuntimeMode({ mode, baseHome: base, trusted: mode === 'production' }));
  assert.deepEqual(contexts.map(c => c.mode), MODES);
  assert.equal(new Set(contexts.map(c => c.dataRoot)).size, 3);
  for (const c of contexts) {
    const st = fs.lstatSync(c.dataRoot);
    assert.equal(st.isDirectory(), true); assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.mode & 0o7777, 0o700);
    assert.equal(c.dataRoot, path.join(base, 'mind-modes', c.mode));
  }
  assert.throws(() => createRuntimeMode({ mode: 'production', baseHome: base }), code('E_MODE_UNTRUSTED'));
});

test('mode selection fails closed on missing/bad config and production needs host provider', () => {
  const base = baseTmp();
  assert.throws(() => resolveRuntimeMode({ env: { DSH_HOME: base } }), code('E_MODE_REQUIRED'));
  assert.throws(() => resolveRuntimeMode({ env: { DSH_HOME: base, DSH_MIND_MODE: 'nope' } }), code('E_MODE_INVALID'));
  assert.throws(() => resolveRuntimeMode({ env: { DSH_HOME: base, DSH_MIND_MODE: 'production' } }), code('E_MODE_UNTRUSTED'));
  const p = resolveRuntimeMode({ env: { DSH_HOME: base, DSH_MIND_MODE: 'production' }, hostModeProvider: ({ baseHome }) => ({ trusted: true, mode: 'production', baseHome }) });
  assert.equal(p.mode, 'production'); assert.equal(p.trusted, true);
});

test('runtime mode is frozen for the process and symlinked mode roots are rejected', () => {
  const base = baseTmp(); const oldHome = process.env.DSH_HOME; const oldMode = process.env.DSH_MIND_MODE;
  try {
    process.env.DSH_HOME = base; process.env.DSH_MIND_MODE = 'test';
    const first = getRuntimeMode();
    process.env.DSH_MIND_MODE = 'development';
    assert.equal(getRuntimeMode().mode, 'test');
    assert.equal(getRuntimeMode().dataRoot, first.dataRoot);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldMode === undefined) delete process.env.DSH_MIND_MODE; else process.env.DSH_MIND_MODE = oldMode;
  }
  const base2 = baseTmp(); const outside = baseTmp();
  fs.symlinkSync(outside, path.join(base2, 'mind-modes'));
  assert.throws(() => createRuntimeMode({ mode: 'test', baseHome: base2 }), code('E_FORBIDDEN'));
});

test('mode data path rejects traversal and symlink escape', () => {
  const base = baseTmp(); const mode = createRuntimeMode({ mode: 'test', baseHome: base });
  fs.mkdirSync(path.join(mode.dataRoot, 'seas'), { mode: 0o700 });
  const outside = baseTmp(); fs.symlinkSync(outside, path.join(mode.dataRoot, 'seas', 'escape'));
  assert.throws(() => resolveDataPath(mode, 'seas', 'escape', 'x', 'y'), code('E_DATA_ISOLATION'));
  assert.throws(() => resolveDataPath(mode, '..', 'development', 'x'), code('E_DATA_ISOLATION'));
  assert.throws(() => resolveDataPath(mode, '/etc/passwd'), code('E_DATA_ISOLATION'));
  // Replacing the mode root itself with a symlink is also rejected on subsequent access.
  fs.rmSync(mode.dataRoot, { recursive: true, force: true });
  fs.symlinkSync(baseTmp(), mode.dataRoot);
  assert.throws(() => resolveDataPath(mode, 'seas'), code('E_DATA_ISOLATION'));
});

test('mode data roots cannot be changed after mind storage binds', () => {
  const base = baseTmp(); const testMode = createRuntimeMode({ mode: 'test', baseHome: base }); const devMode = createRuntimeMode({ mode: 'development', baseHome: base });
  configureMindDataRoot(testMode);
  saveConfig({ injectionLimit: 7 });
  assert.equal(fs.existsSync(path.join(testMode.dataRoot, 'config.json')), true);
  assert.equal(fs.existsSync(path.join(devMode.dataRoot, 'config.json')), false);
  const g = loadGraph('global'); const now = Date.now() / 1000;
  g.nodes.push({ id: 'restricted-1', text: 'restricted secret', level: 'core', source: 'owner', created: now, updated: now, weight: 10, hits: 0, sensitivity: 'restricted' });
  saveGraph('global', g);
  assert.deepEqual(recall('global', 'restricted'), []);
  assert.equal(renderInjection('global').includes('restricted secret'), false);
  assert.equal(JSON.stringify(stats('global')).includes('restricted secret'), false);
  assert.throws(() => configureMindDataRoot(devMode), code('E_MODE_MISMATCH'));
});

test('Authorizer enforces identity, operation, resource, restricted and replay rules', () => {
  const modeContext = createRuntimeMode({ mode: 'test', baseHome: baseTmp() });
  const auth = authority();
  const authorizer = createAuthorizer({ modeContext, authority: auth });
  const ctx = (claims = {}, extra = {}) => createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner', ...claims }, caller: 'tool', authSource: 'test-signer', permissionsVersion: '1', ...extra });
  const owner = ctx();
  assert.equal(authorizer.decide(null, { operation: 'memory.read' }).code, 'E_UNAUTHORIZED');
  assert.equal(authorizer.decide(owner, { operation: 'memory.read', sea: 'xiyue' }).allow, true);
  assert.equal(authorizer.decide(owner, { operation: 'memory.read', sea: 'xiyue', resource: { characterId: 'other' } }).code, 'E_FORBIDDEN');
  assert.equal(authorizer.decide(owner, { operation: 'memory.read', sea: 'xiyue', resource: { entryId: 'other-entry' } }).code, 'E_FORBIDDEN');
  assert.equal(authorizer.decide(owner, { operation: 'memory.admin', sea: 'xiyue' }).allow, true);
  assert.throws(() => authorizer.authorize(ctx({ actorId: 'writer' }), { operation: 'memory.admin', sea: 'xiyue' }), code('E_FORBIDDEN'));
  assert.throws(() => authorizer.authorize(ctx({ actorId: 'writer' }), { operation: 'memory.core.write', sea: 'xiyue' }), code('E_FORBIDDEN'));
  assert.throws(() => authorizer.authorize(ctx({ actorId: 'writer' }), { operation: 'memory.source.owner', sea: 'xiyue' }), code('E_FORBIDDEN'));
  assert.equal(authorizer.decide(owner, { operation: 'memory.read', sea: 'xiyue', purpose: 'model-context', resource: { restricted: true } }).code, 'E_RESTRICTED');
  assert.equal(authorizer.decide(owner, { operation: 'memory.read', sea: 'xiyue', resource: { ownerUnknown: true } }).code, 'E_QUARANTINE');
  assert.equal(authorizer.decide(ctx({ actorId: 'owner', sessionId: undefined }), { operation: 'memory.read', sea: 'xiyue', requireSession: true }).code, 'E_FORBIDDEN');
  assert.equal(authorizer.decide(ctx({ sessionId: 's1' }), { operation: 'memory.read', sea: 'xiyue', expectedSessionId: 's2' }).code, 'E_FORBIDDEN');
  assert.equal(authorizer.decide(ctx(), { operation: 'memory.read', sea: 'xiyue' }, {}).allow, true);
  // No cached idempotent allow: revoke and decide again.
  auth.characters.xiyue.entries['dsh-main'].actors.owner = ['memory.read'];
  assert.equal(authorizer.decide(owner, { operation: 'memory.read', sea: 'xiyue' }).allow, true);
  assert.equal(authorizer.decide(owner, { operation: 'memory.write', sea: 'xiyue' }).code, 'E_FORBIDDEN');
  const otherMode = createRuntimeMode({ mode: 'development', baseHome: baseTmp() });
  assert.equal(createAuthorizer({ modeContext: otherMode, authority: auth }).decide(owner, { operation: 'memory.read', sea: 'xiyue' }).code, 'E_MODE_MISMATCH');
  const badVersion = createAuthorizer({ modeContext, authority: { ...authority(), permissionsVersion: '2' } });
  assert.equal(badVersion.decide(owner, { operation: 'memory.read', sea: 'xiyue' }).code, 'E_PERMISSIONS_VERSION');
  const badSource = createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner' }, caller: 'tool', authSource: 'production-host', permissionsVersion: '1' });
  assert.equal(authorizer.decide(badSource, { operation: 'memory.read', sea: 'xiyue' }).code, 'E_UNAUTHORIZED');
  auth.characters.xiyue.entries['dsh-main'].actors.owner.push('memory.consolidate');
  const local = createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner' }, caller: 'background', authSource: 'background-authority' });
  assert.equal(local.authLevel, 'plugin-local'); assert.equal(AUTH_LEVELS.includes(local.authLevel), true);
  assert.equal(authorizer.decide(local, { operation: 'memory.consolidate', sea: 'xiyue' }).allow, true);
  assert.equal(authorizer.decide(local, { operation: 'memory.write', sea: 'xiyue' }).code, 'E_FORBIDDEN');
  assert.equal(authorizer.decide(local, { operation: 'memory.admin', sea: 'xiyue' }).code, 'E_FORBIDDEN');
  const pluginLocal = createPluginLocalContext({ modeContext });
  assert.equal(pluginLocal.authLevel, 'plugin-local'); assert.equal(pluginLocal.characterId, 'plugin-local');
  assert.equal(authorizer.decide(pluginLocal, { operation: 'memory.read', sea: 'global' }).allow, true);
  assert.equal(authorizer.decide(pluginLocal, { operation: 'memory.write', sea: 'global' }).allow, true);
  assert.equal(authorizer.decide(pluginLocal, { operation: 'memory.consolidate', sea: 'global' }).allow, true);
  assert.equal(authorizer.decide(pluginLocal, { operation: 'memory.core.write', sea: 'global' }).code, 'E_FORBIDDEN');
  assert.equal(authorizer.decide(pluginLocal, { operation: 'memory.read', sea: 'xiyue' }).code, 'E_FORBIDDEN');
});

test('mode-specific auth gates reject other modes, keys and issuers', () => {
  const base = baseTmp();
  const modes = { test: createRuntimeMode({ mode: 'test', baseHome: base }), development: createRuntimeMode({ mode: 'development', baseHome: base }), production: createRuntimeMode({ mode: 'production', baseHome: base, trusted: true }) };
  for (const [m, mc] of Object.entries(modes)) writeSecurity(mc, authority(), { 'host-key-1': m === 'production' ? prodPub : testPub });
  const gates = Object.fromEntries(Object.entries(modes).map(([m, mc]) => [m, createAuthGate({ modeContext: mc, now: () => 1766500030 })]));
  const exec = (t) => ({ principal: t, agent: { id: 's1' } });
  assert.equal(gates.test.authenticate(exec(token('test'))).mode, 'test');
  assert.throws(() => gates.test.authenticate(exec(token('development'))), code('E_FORBIDDEN'));
  assert.equal(gates.development.authenticate(exec(token('development'))).mode, 'development');
  assert.throws(() => gates.development.authenticate(exec(token('test'))), code('E_FORBIDDEN'));
  assert.equal(gates.production.authenticate(exec(token('production', {}, prodPair.privateKey))).mode, 'production');
  assert.throws(() => gates.production.authenticate(exec(token('test'))), e => ['E_FORBIDDEN', 'E_UNKNOWN_KEY', 'E_SIGNATURE'].includes(e.code));
  // production key is not accepted by test/development gates
  assert.throws(() => gates.test.authenticate(exec(token('production', {}, prodPair.privateKey))), e => ['E_FORBIDDEN', 'E_UNKNOWN_KEY', 'E_SIGNATURE'].includes(e.code));
});
