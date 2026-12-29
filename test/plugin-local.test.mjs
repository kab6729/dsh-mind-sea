import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('current host without D-SH host mode uses restricted Plugin-Local tools and isolated dev root', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mind-local-')); const oldHome = process.env.DSH_HOME; const oldMode = process.env.DSH_MIND_MODE;
  process.env.DSH_HOME = home; delete process.env.DSH_MIND_MODE;
  try {
    const { apply } = await import('../lib/index.js');
    const tools = new Map(); const routes = new Map();
    const ctx = { tools: { register(d) { tools.set(d.name, d); } }, systemPrompt: { section() {} }, on() {}, effect() { return () => {}; }, inject: (_d, cb) => cb({ effect(fn) { fn(); }, webServer: { register(r) { routes.set(r.path, r); } } }) };
    apply(ctx);
    assert.equal(tools.has('mind_remember'), true); assert.equal(tools.has('mind_find'), true);
    const remembered = await tools.get('mind_remember').execute({ text: 'plugin local fact' }, {});
    assert.match(remembered, /记下了/);
    const recalled = await tools.get('mind_recall').execute({ query: 'plugin local' }, {});
    assert.match(recalled, /plugin local fact/);
    await assert.rejects(() => tools.get('mind_remember').execute({ text: 'forbidden core', level: 'core' }, {}), e => e.code === 'E_FORBIDDEN');
    assert.equal(fs.existsSync(path.join(home, 'mind', 'seas', 'global', 'mind_graph.json')), true);
    const stateRoute = routes.get('/dsh-mind-sea/state'); assert.ok(stateRoute);
    let body = ''; const res = { statusCode: 0, setHeader() {}, end(s) { body = s; } };
    await stateRoute.handler({ method: 'GET', url: '/dsh-mind-sea/state?sea=global', headers: {} }, res);
    assert.equal(res.statusCode, 200); assert.equal(JSON.parse(body).ok, true);
    const consolidateRoute = routes.get('/dsh-mind-sea/consolidate'); assert.ok(consolidateRoute);
    let conOut = ''; const conRes = { statusCode: 0, setHeader() {}, end(s) { conOut = s; } };
    const conReq = { method: 'POST', url: '/dsh-mind-sea/consolidate?sea=global', headers: {}, on(ev, cb) { if (ev === 'data') cb(Buffer.from('{}')); else if (ev === 'end') cb(); } };
    await consolidateRoute.handler(conReq, conRes);
    const consolidated = JSON.parse(conOut); assert.equal(conRes.statusCode, 200); assert.equal(consolidated.ok, true);
    const today = new Date(); const date = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    body = ''; const res2 = { statusCode: 0, setHeader() {}, end(s) { body = s; } };
    await stateRoute.handler({ method: 'GET', url: '/dsh-mind-sea/state?sea=global', headers: {} }, res2);
    assert.equal(JSON.parse(body).runState.lastConsolidateDate, date);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldMode === undefined) delete process.env.DSH_MIND_MODE; else process.env.DSH_MIND_MODE = oldMode;
  }
});
