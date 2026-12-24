import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalizePrincipal } from '../lib/principal.js';
import { createRuntimeMode } from '../lib/runtime-mode.js';

const vec = JSON.parse(fs.readFileSync(new URL('./fixtures/principal-v1-test-vectors.json', import.meta.url), 'utf8'));
const seed = Buffer.from(vec.testKeySeedHex, 'hex');
const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
function signClaims(claims) {
  const c = canonicalizePrincipal(claims);
  const sig = crypto.sign(null, Buffer.concat([Buffer.from('DSH-MIND-SUITE-PRINCIPAL-V1\n'), Buffer.from(c)]), priv);
  return 'v1.' + Buffer.from(c).toString('base64url') + '.' + sig.toString('base64url');
}
function call(route, { method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  return new Promise(async (resolve, reject) => {
    let out = '';
    const req = { method, url, headers, on(ev, cb) { if (ev === 'data') cb(Buffer.from(body)); else if (ev === 'end') cb(); } };
    const res = { statusCode: 0, setHeader() {}, end(s) { out = s; resolve({ status: this.statusCode, body: out ? JSON.parse(out) : null }); } };
    try { await route.handler(req, res); } catch (e) { reject(e); }
  });
}

test('HTTP routes fail closed without Principal; valid entry-level token passes; session-bound token rejected', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mind-http-'));
  const modeContext = createRuntimeMode({ mode: 'test', baseHome: home });
  const dir = modeContext.securityRoot;
  fs.writeFileSync(path.join(dir, 'principal-keys.json'), JSON.stringify({ version: 1, keys: { 'host-key-1': vec.publicKey.rawHex } }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'authority.json'), JSON.stringify({
    version: 1,
    characters: { xiyue: { entries: {
      'android-pet': { seas: ['xiyue', 'global'], actors: {
        '主人': ['memory.admin'],
        'owner': ['memory.admin', 'memory.core.write', 'memory.write', 'memory.consolidate', 'memory.source.owner'],
        'guest': ['memory.write'],
        'reader': ['memory.read'],
      } },
      'android-pet-writer': { seas: ['xiyue', 'global'], actors: { owner: ['memory.write'] } },
    } } },
  }), { mode: 0o600 });
  const old = process.env.DSH_HOME; const oldMode = process.env.DSH_MIND_MODE; process.env.DSH_HOME = home; process.env.DSH_MIND_MODE = 'test';
  fs.mkdirSync(path.join(modeContext.dataRoot, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(modeContext.dataRoot, 'roles', '小鲸鱼.md'), '# 角色卡\n\n测试角色卡\n');
  fs.mkdirSync(path.join(modeContext.dataRoot, 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(modeContext.dataRoot, 'profiles', 'web', 'cordis.patch.yml'), '- id: dsh-qq-bot\n    reply:\n      stylePrompt: |-\n        old\n');
  try {
    const { apply } = await import('../lib/index.js');
    const routes = new Map(); const tools = new Map();
    const ctx = {
      tools: { register(def) { tools.set(def.name, def); } }, systemPrompt: { section() {} }, on() {}, effect() { return () => {}; },
      inject: (_deps, cb) => cb({
        effect: (fn) => { fn(); return () => {}; },
        webServer: { register: (route) => routes.set(route.path, route) },
      }),
    };
    apply(ctx);
    const paths = ['/state', '/config', '/node', '/sessions', '/seas', '/profiles', '/bindings', '/roles', '/apply', '/consolidate'];
    for (const p of paths) {
      const full = '/dsh-mind-sea' + p;
      const route = routes.get(full); assert.ok(route, p);
      const isPost = ['/config', '/node', '/apply', '/roles', '/seas', '/profiles', '/bindings'].includes(p);
      const r = await call(route, { method: isPost ? 'POST' : 'GET', url: full, body: isPost ? '{}' : '' });
      assert.equal(r.status, 401, p + ' missing principal');
      assert.equal(r.body.ok, false, p);
    }
    const now = Math.floor(Date.now() / 1000);
    const base = { v: 1, kid: 'host-key-1', iss: 'dsh-mind-suite-test-host', aud: 'dsh-mind-suite-test', characterId: 'xiyue', entryId: 'android-pet', actorId: '主人', iat: now, exp: now + 60, jti: 'http-valid-' + now };
    const token = signClaims(base);
    const ok = await call(routes.get('/dsh-mind-sea/state'), { url: '/dsh-mind-sea/state?sea=xiyue', headers: { 'x-dsh-principal': token } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    const sessionToken = signClaims({ ...base, sessionId: 'session-1', jti: 'http-session-' + now + '-' + Math.random() });
    const denied = await call(routes.get('/dsh-mind-sea/state'), { url: '/dsh-mind-sea/state?sea=xiyue', headers: { 'x-dsh-principal': sessionToken } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.ok, false);

    const guest = signClaims({ ...base, actorId: 'guest', jti: 'http-guest-' + now + '-' + Math.random() });
    const core = await call(routes.get('/dsh-mind-sea/node'), { method: 'POST', url: '/dsh-mind-sea/node', body: JSON.stringify({ op: 'add', text: 'forged core', level: 'core', sea: 'xiyue' }), headers: { 'x-dsh-principal': guest } });
    assert.equal(core.status, 403);
    const guestOwnerSource = signClaims({ ...base, actorId: 'guest', jti: 'http-guest-src-' + now + '-' + Math.random() });
    const forged = await call(routes.get('/dsh-mind-sea/node'), { method: 'POST', url: '/dsh-mind-sea/node', body: JSON.stringify({ op: 'add', text: 'forged owner', source: 'owner', sea: 'xiyue' }), headers: { 'x-dsh-principal': guestOwnerSource } });
    assert.equal(forged.status, 403);
    const owner = signClaims({ ...base, actorId: 'owner', jti: 'http-owner-' + now + '-' + Math.random() });
    const okCore = await call(routes.get('/dsh-mind-sea/node'), { method: 'POST', url: '/dsh-mind-sea/node', body: JSON.stringify({ op: 'add', text: 'owner core', level: 'core', source: 'owner', sea: 'xiyue' }), headers: { 'x-dsh-principal': owner } });
    assert.equal(okCore.status, 200, JSON.stringify(okCore.body)); assert.equal(okCore.body.node.level, 'core');

    const mem = tools.get('mind_remember'); assert.ok(mem);
    const toolCore = signClaims({ ...base, actorId: 'guest', jti: 'tool-guest-core-' + now + '-' + Math.random() });
    await assert.rejects(() => mem.execute({ text: 'tool core', level: 'core' }, { principal: toolCore, agent: { id: 'sess-tool' } }), e => e.code === 'E_FORBIDDEN');
    const toolSrc = signClaims({ ...base, actorId: 'guest', jti: 'tool-guest-src-' + now + '-' + Math.random() });
    await assert.rejects(() => mem.execute({ text: 'tool owner', source: 'owner' }, { principal: toolSrc, agent: { id: 'sess-tool' } }), e => e.code === 'E_FORBIDDEN');

    // Actor named owner with only memory.write must NOT be able to claim owner source or write core.
    const limitedBase = { ...base, entryId: 'android-pet-writer', actorId: 'owner' };
    const limitedHttp = signClaims({ ...limitedBase, jti: 'limited-http-' + now + '-' + Math.random() });
    const limitedSrc = await call(routes.get('/dsh-mind-sea/node'), { method: 'POST', url: '/dsh-mind-sea/node', body: JSON.stringify({ op: 'add', text: 'limited owner source', source: 'owner', sea: 'xiyue' }), headers: { 'x-dsh-principal': limitedHttp } });
    assert.equal(limitedSrc.status, 403);
    const limitedCore = signClaims({ ...limitedBase, jti: 'limited-core-' + now + '-' + Math.random() });
    const limitedCoreRes = await call(routes.get('/dsh-mind-sea/node'), { method: 'POST', url: '/dsh-mind-sea/node', body: JSON.stringify({ op: 'add', text: 'limited core', level: 'core', sea: 'xiyue' }), headers: { 'x-dsh-principal': limitedCore } });
    assert.equal(limitedCoreRes.status, 403);
    const limitedTool = signClaims({ ...limitedBase, jti: 'limited-tool-' + now + '-' + Math.random() });
    await assert.rejects(() => mem.execute({ text: 'limited tool owner', source: 'owner' }, { principal: limitedTool, agent: { id: 'sess-tool' } }), e => e.code === 'E_FORBIDDEN');
    const limitedNormal = signClaims({ ...limitedBase, jti: 'limited-normal-' + now + '-' + Math.random() });
    const limitedOk = await call(routes.get('/dsh-mind-sea/node'), { method: 'POST', url: '/dsh-mind-sea/node', body: JSON.stringify({ op: 'add', text: 'limited normal', sea: 'xiyue' }), headers: { 'x-dsh-principal': limitedNormal } });
    assert.equal(limitedOk.status, 200);
    assert.equal(limitedOk.body.node.source, 'self');

    // Every HTTP route: legal permission must pass auth (not 401/403); over-privileged request must get 403.
    const routeSpecs = [
      { p: '/state', method: 'GET', allowedActor: 'owner', url: '/dsh-mind-sea/state?sea=xiyue' },
      { p: '/config', method: 'POST', allowedActor: 'owner', body: '{}' },
      { p: '/node', method: 'POST', allowedActor: 'guest', body: JSON.stringify({ op: 'add', text: 'route node', level: 'normal', sea: 'xiyue' }), badActor: 'reader' },
      { p: '/sessions', method: 'GET', allowedActor: 'owner' },
      { p: '/seas', method: 'GET', allowedActor: 'owner' },
      { p: '/profiles', method: 'GET', allowedActor: 'owner' },
      { p: '/bindings', method: 'GET', allowedActor: 'owner' },
      { p: '/roles', method: 'GET', allowedActor: 'owner' },
      { p: '/apply', method: 'POST', allowedActor: 'owner', body: JSON.stringify({ profile: 'web' }) },
      { p: '/consolidate', method: 'GET', allowedActor: 'owner', url: '/dsh-mind-sea/consolidate?sea=xiyue' },
    ];
    for (const spec of routeSpecs) {
      const route = routes.get('/dsh-mind-sea' + spec.p);
      const makeToken = (actor) => signClaims({ ...base, actorId: actor, jti: 'route-' + spec.p + '-' + actor + '-' + Math.random() });
      const legal = await call(route, { method: spec.method, url: spec.url || ('/dsh-mind-sea' + spec.p), body: spec.body || '', headers: { 'x-dsh-principal': makeToken(spec.allowedActor) } });
      assert.equal(legal.status, 200, spec.p + ' legal token should succeed: ' + JSON.stringify(legal.body));
      const badActor = spec.badActor || 'reader';
      const bad = await call(route, { method: spec.method, url: spec.url || ('/dsh-mind-sea' + spec.p), body: spec.body || '', headers: { 'x-dsh-principal': makeToken(badActor) } });
      assert.equal(bad.status, 403, spec.p + ' over-privileged request should be forbidden');
    }
  } finally {
    if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old;
    if (oldMode === undefined) delete process.env.DSH_MIND_MODE; else process.env.DSH_MIND_MODE = oldMode;
  }
});
