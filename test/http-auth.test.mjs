import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalizePrincipal } from '../lib/principal.js';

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
  const dir = path.join(home, 'mind', 'security'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'principal-keys.json'), JSON.stringify({ version: 1, keys: { 'host-key-1': vec.publicKey.rawHex } }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'authority.json'), JSON.stringify({
    version: 1,
    characters: { xiyue: { entries: { 'android-pet': { seas: ['xiyue', 'global'], actors: { '主人': ['memory.admin'] } } } } },
  }), { mode: 0o600 });
  const old = process.env.DSH_HOME; process.env.DSH_HOME = home;
  try {
    const { apply } = await import('../lib/index.js');
    const routes = new Map();
    const ctx = {
      tools: { register() {} }, systemPrompt: { section() {} }, on() {}, effect() { return () => {}; },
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
    const base = { v: 1, kid: 'host-key-1', iss: 'dsh-host', aud: 'dsh-mind-suite', characterId: 'xiyue', entryId: 'android-pet', actorId: '主人', iat: now, exp: now + 60, jti: 'http-valid-' + now };
    const token = signClaims(base);
    const ok = await call(routes.get('/dsh-mind-sea/state'), { url: '/dsh-mind-sea/state?sea=xiyue', headers: { 'x-dsh-principal': token } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    const sessionToken = signClaims({ ...base, sessionId: 'session-1', jti: 'http-session-' + now + '-' + Math.random() });
    const denied = await call(routes.get('/dsh-mind-sea/state'), { url: '/dsh-mind-sea/state?sea=xiyue', headers: { 'x-dsh-principal': sessionToken } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.ok, false);
  } finally {
    if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old;
  }
});
