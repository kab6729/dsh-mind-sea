import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRuntimeMode } from '../lib/runtime-mode.js';
import { canonicalizePrincipal } from '../lib/principal.js';
import { legacyToolDefs } from '../lib/index.js';
import { assertLegacyToolDefs, LEGACY_TOOL_NAMES, LEGACY_RESERVED_TOOLS, M1_ADDED_TOOL_NAMES } from '../lib/legacy-compat.js';
import { normalizeLegacyNode, listLegacyRecords, listMappedLegacyRecords, listQuarantinedLegacyRecords } from '../lib/memory-adapter.js';
import { createBackup, verifyBackup, upgrade, restoreBackup, scanLegacyData, migrateLegacyData, verifyMigration } from '../lib/upgrade.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), 'mind-trans-' + p + '-'));
const code = (c) => (e) => e.code === c;
const seed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
const pub = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const sign = (claims) => { const c = canonicalizePrincipal(claims); const s = crypto.sign(null, Buffer.concat([Buffer.from('DSH-MIND-SUITE-PRINCIPAL-V1\n'), Buffer.from(c)]), priv); return 'v1.' + Buffer.from(c).toString('base64url') + '.' + s.toString('base64url'); };
function token(now, actor = 'owner') { return sign({ v: 1, kid: 'host-key-1', iss: 'dsh-mind-suite-test-host', aud: 'dsh-mind-suite-test', characterId: 'xiyue', entryId: 'dsh-main', actorId: actor, iat: now, exp: now + 60, jti: 'trans-' + Math.random() }); }

test('legacy tool manifest matches actual m1 tool definitions and does not invent tools', () => {
  assert.equal(assertLegacyToolDefs(legacyToolDefs), true);
  for (const name of LEGACY_TOOL_NAMES) assert.equal(legacyToolDefs.some(d => d.name === name), true);
  for (const name of M1_ADDED_TOOL_NAMES) assert.equal(legacyToolDefs.some(d => d.name === name), true);
  for (const name of LEGACY_RESERVED_TOOLS) assert.equal(LEGACY_TOOL_NAMES.includes(name), false);
  const remember = legacyToolDefs.find(d => d.name === 'mind_remember');
  assert.equal(remember.parameters.properties.level.enum.join(','), 'normal,important');
  assert.equal(remember.parameters.properties.source.enum.join(','), 'owner,self,group,web');
});

test('legacy records normalize without a second store and unknown ownership is quarantined', () => {
  const node = { id: 'n1', text: 'old fact', level: 'important', source: 'owner', tags: ['old'], created: 1, updated: 2, raw: 'raw' };
  const r = normalizeLegacyNode(node, { sea: 'global' });
  assert.equal(r.content, 'old fact'); assert.equal(r.sourceType, 'user'); assert.equal(r.importance, 'important');
  assert.equal(r.privacyScope, 'quarantine'); assert.equal(r.migration.state, 'quarantine'); assert.equal(r.migration.reason, 'ownership-unknown');
  assert.equal(node.text, 'old fact'); assert.equal(Object.hasOwn(node, 'characterId'), false);
  const mapped = normalizeLegacyNode({ ...node, characterId: 'xiyue', entryId: 'dsh-main' }, { sea: 'global', characterId: 'xiyue', entryId: 'dsh-main' });
  assert.equal(mapped.privacyScope, 'entry'); assert.equal(mapped.migration.state, 'mapped');
  const mismatch = normalizeLegacyNode({ ...node, characterId: 'xiyue', entryId: 'dsh-main' }, { sea: 'global', characterId: 'other', entryId: 'dsh-main' });
  assert.equal(mismatch.migration.state, 'quarantine'); assert.equal(mismatch.migration.reason, 'context-mismatch');
});

test('legacy tools remain callable through AuthGate and write the single legacy graph', async () => {
  const home = tmp('tools'); const oldHome = process.env.DSH_HOME; const oldMode = process.env.DSH_MIND_MODE;
  process.env.DSH_HOME = home; process.env.DSH_MIND_MODE = 'test';
  const modeContext = createRuntimeMode({ mode: 'test', baseHome: home });
  fs.writeFileSync(path.join(modeContext.securityRoot, 'principal-keys.json'), JSON.stringify({ version: 1, keys: { 'host-key-1': pub } }), { mode: 0o600 });
  fs.writeFileSync(path.join(modeContext.securityRoot, 'authority.json'), JSON.stringify({ version: 1, characters: { xiyue: { entries: { 'dsh-main': { seas: ['global'], actors: { owner: ['memory.read', 'memory.write', 'memory.consolidate', 'memory.source.owner'] } } } } } }), { mode: 0o600 });
  fs.mkdirSync(path.join(modeContext.dataRoot, 'seas', 'global', 'diary'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(modeContext.dataRoot, 'seas', 'global', 'mind_graph.json'), JSON.stringify({ version: 1, nodes: [{ id: 'old-node', text: '旧数据事实', level: 'normal', source: 'owner', tags: [], created: 1, updated: 2 }], edges: [] }), { mode: 0o600 });
  fs.writeFileSync(path.join(modeContext.dataRoot, 'seas', 'global', 'diary', 'riji.jsonl'), JSON.stringify({ 时间: '2025-01-01 10:00', 心情: '旧', 内容: '旧日记内容' }) + '\n', { mode: 0o600 });
  try {
    const { apply } = await import('../lib/index.js');
    const tools = new Map(); const routes = new Map();
    const ctx = { tools: { register(d) { tools.set(d.name, d); } }, systemPrompt: { section() {} }, on() {}, effect() { return () => {}; }, inject: (_d, cb) => cb({ effect(fn) { fn(); }, webServer: { register(r) { routes.set(r.path, r); } } }) };
    apply(ctx);
    for (const name of LEGACY_TOOL_NAMES) assert.equal(tools.has(name), true);
    for (const name of M1_ADDED_TOOL_NAMES) assert.equal(tools.has(name), true);
    const now = Math.floor(Date.now() / 1000); const exec = () => ({ principal: token(now), agent: { id: 'legacy-session' } });
    const oldOutRecall = await tools.get('mind_recall').execute({ query: '旧数据' }, exec());
    assert.equal(/旧数据事实/.test(oldOutRecall), false);
    const oldOutDiary = await tools.get('mind_diary_read').execute({}, exec());
    assert.equal(/旧日记内容/.test(oldOutDiary), false);
    const outRemember = await tools.get('mind_remember').execute({ text: '旧接口事实', tags: ['legacy'] }, exec());
    assert.match(outRemember, /记下了/);
    const outRecall = await tools.get('mind_recall').execute({ query: '旧接口' }, exec());
    assert.match(outRecall, /旧接口事实/);
    const outDiary = await tools.get('mind_diary_write').execute({ mood: '平静', content: '旧日记' }, exec());
    assert.match(outDiary, /写好了/);
    const outDiaryRead = await tools.get('mind_diary_read').execute({}, exec());
    assert.match(outDiaryRead, /旧日记/);
    assert.equal(/旧日记内容/.test(outDiaryRead), false);
    const outStats = await tools.get('mind_stats').execute({}, exec());
    assert.match(outStats, /当前识海域/);
    const outConsolidate = await tools.get('mind_consolidate').execute({ abstract: false }, exec());
    assert.match(outConsolidate, /巩固完成/);
    assert.match(await tools.get('mind_remember').execute({ text: 'plugin local fact' }, {}), /记下了/);
    const localRecall = await tools.get('mind_recall').execute({ query: 'plugin local' }, {});
    assert.match(localRecall, /plugin local fact/);
    await assert.rejects(() => tools.get('mind_remember').execute({ text: 'plugin local core', level: 'core' }, {}), e => e.code === 'E_FORBIDDEN');
    const records = listLegacyRecords('global');
    assert.equal(records.length, 3); assert.equal(listMappedLegacyRecords('global').length, 2); assert.equal(listQuarantinedLegacyRecords('global').length, 1);
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldMode === undefined) delete process.env.DSH_MIND_MODE; else process.env.DSH_MIND_MODE = oldMode;
  }
});

function makeLegacy(dir) {
  fs.mkdirSync(path.join(dir, 'seas', 'global', 'diary'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'seas', 'global', 'mind_graph.json'), JSON.stringify({ version: 1, nodes: [{ id: 'old1', text: 'legacy', level: 'normal', source: 'owner', tags: [], created: 1, updated: 2 }], edges: [] }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'seas', 'global', 'diary', 'riji.jsonl'), JSON.stringify({ 时间: '2026-01-01', 心情: '平静', 内容: '旧日记' }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'profiles', 'global.md'), 'old persona\n', { mode: 0o600 });
}

test('backup, explicit upgrade, idempotency, interruption and rollback preserve source', () => {
  const src = tmp('legacy'); makeLegacy(src); const target = path.join(tmp('target'), 'production'); const backups = tmp('backups');
  fs.mkdirSync(target, { recursive: true, mode: 0o700 }); fs.mkdirSync(path.join(target, 'security'), { mode: 0o700 }); fs.writeFileSync(path.join(target, 'security', 'keep.txt'), 'mode-auth', { mode: 0o600 });
  const before = scanLegacyData(src).hash;
  const backup = createBackup({ sourceRoot: src, backupRoot: backups }); assert.equal(verifyBackup(backup), true);
  // interruption before publish leaves target untouched and backup valid
  assert.throws(() => upgrade({ sourceRoot: src, targetRoot: target, backupRoot: backups, onBeforePublish: ({ stage }) => { throw new Error('simulated crash before publish'); } }), /simulated crash/);
  assert.equal(fs.existsSync(path.join(target, '.transition.json')), false);
  assert.equal(fs.readFileSync(path.join(target, 'security', 'keep.txt'), 'utf8'), 'mode-auth');
  // successful explicit upgrade
  const dry = migrateLegacyData({ sourceRoot: src, targetRoot: target, backupRoot: backups, dryRun: true }); assert.equal(dry.dryRun, true);
  const up = upgrade({ sourceRoot: src, targetRoot: target, backupRoot: backups });
  assert.equal(up.upgraded, true); assert.equal(scanLegacyData(src).hash, before);
  assert.equal(verifyMigration({ sourceRoot: src, targetRoot: target }).ok, true);
  assert.equal(fs.readFileSync(path.join(target, 'seas', 'global', 'mind_graph.json'), 'utf8').includes('old1'), true);
  assert.equal(fs.readFileSync(path.join(target, 'security', 'keep.txt'), 'utf8'), 'mode-auth');
  // idempotent repeat
  const again = upgrade({ sourceRoot: src, targetRoot: target, backupRoot: backups });
  assert.equal(again.idempotent, true); assert.equal(again.upgraded, false);
  // rollback restores the backup; source is still unchanged and a fresh backup remains verifiable
  restoreBackup({ backupDir: up.backupDir, targetRoot: target });
  assert.equal(fs.readFileSync(path.join(target, 'seas', 'global', 'mind_graph.json'), 'utf8').includes('old1'), true);
  assert.equal(fs.existsSync(path.join(target, '.transition.json')), false);
  assert.equal(fs.readFileSync(path.join(target, 'security', 'keep.txt'), 'utf8'), 'mode-auth');
  assert.equal(verifyBackup({ backupDir: up.backupDir }), true);
  assert.equal(scanLegacyData(src).hash, before);
});

test('backup corruption and unsafe source are rejected', () => {
  const src = tmp('corrupt'); makeLegacy(src); const backups = tmp('backups2');
  const b = createBackup({ sourceRoot: src, backupRoot: backups }); verifyBackup(b);
  fs.writeFileSync(path.join(b.backupDir, 'seas', 'global', 'mind_graph.json'), 'tampered');
  assert.throws(() => verifyBackup({ backupDir: b.backupDir }), code('E_BACKUP_CORRUPT'));
  const b2 = createBackup({ sourceRoot: src, backupRoot: backups });
  fs.writeFileSync(path.join(b2.backupDir, 'unregistered.txt'), 'extra');
  assert.throws(() => verifyBackup({ backupDir: b2.backupDir }), code('E_BACKUP_CORRUPT'));
  const outside = tmp('outside'); const link = tmp('link'); fs.symlinkSync(outside, path.join(link, 'escape'));
  assert.throws(() => createBackup({ sourceRoot: link, backupRoot: backups }), code('E_UPGRADE_UNSAFE'));
});
