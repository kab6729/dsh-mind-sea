import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntimeMode } from '../lib/runtime-mode.js';
import { createAuthContext, createAuthorizer } from '../lib/auth-context.js';
import { configureMindDataRoot } from '../lib/mind.js';
import { MemoryService } from '../lib/memory-service.js';
import { createEmbeddingProvider, vectorSearch } from '../lib/embedding.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mind-service-'));
const perms = ['memory.read', 'memory.write', 'memory.core.write', 'memory.source.owner', 'memory.consolidate'];
const authority = () => ({ version: 1, permissionsVersion: '1', characters: { xiyue: { entries: { 'dsh-main': { seas: ['global'], actors: { owner: perms } }, other: { seas: ['global'], actors: { owner2: perms } }, admin: { seas: ['global'], actors: { admin: [...perms, 'memory.admin'] } } } } } });
let shared = null;
function setup() {
  if (shared) return shared;
  const modeContext = createRuntimeMode({ mode: 'test', baseHome: tmp() });
  configureMindDataRoot(modeContext);
  const authorizer = createAuthorizer({ modeContext, authority: authority() });
  const ctx = createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner' }, caller: 'tool', authSource: 'test-signer' });
  const other = createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'other', actorId: 'owner2' }, caller: 'tool', authSource: 'test-signer' });
  const admin = createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'admin', actorId: 'admin' }, caller: 'tool', authSource: 'test-signer' });
  shared = { modeContext, authorizer, ctx, other, admin, svc: new MemoryService({ authorizer, hostHome: modeContext.baseHome }) };
  return shared;
}
const code = (c) => (e) => e.code === c;

test('MemoryService uses the single legacy graph with ownership, revisions, recall and vector fallback', () => {
  const { modeContext, ctx, svc } = setup(); const sea = 'global';
  const rec = svc.remember(ctx, { sea, text: 'alpha beta memory', tags: ['test'] });
  assert.equal(rec.migration.state, 'mapped');
  assert.equal(rec.characterId, 'xiyue'); assert.equal(rec.entryId, 'dsh-main');
  assert.equal(svc.read(ctx, { sea, id: rec.id }).content, 'alpha beta memory');
  assert.equal(svc.find(ctx, { sea, query: { text: 'beta' } }).length, 1);
  const got = svc.recall(ctx, { sea, query: 'alpha beta', topN: 3 });
  assert.equal(got.items.length, 1); assert.equal(got.items[0].route.includes('keyword'), true);
  const revised = svc.revise(ctx, { sea, id: rec.id, text: 'alpha beta memory revised', reason: 'test edit', expectedVersion: 1 });
  assert.equal(revised.content, 'alpha beta memory revised'); assert.equal(revised.version, 2);
  assert.equal(svc.history(ctx, { sea, id: rec.id }).length, 2);
  const archived = svc.archive(ctx, { sea, id: rec.id, reason: 'test archive' }); assert.equal(archived.status, 'archived');
  assert.equal(svc.find(ctx, { sea, query: { text: 'revised' } }).length, 0);
  const restored = svc.restore(ctx, { sea, id: rec.id, reason: 'test restore' }); assert.equal(restored.status, 'active');
  const graph = JSON.parse(fs.readFileSync(path.join(modeContext.dataRoot, 'seas', sea, 'mind_graph.json'), 'utf8'));
  assert.equal(graph.nodes.some((n) => n.id === rec.id), true);
  const provider = createEmbeddingProvider();
  const vec = vectorSearch([{ id: 'r', content: 'alpha beta memory' }], 'alpha beta', provider, 1);
  assert.equal(vec.items.length, 1); assert.equal(vec.degraded, false);
  const { admin } = setup();
  const summary = svc.summarize(ctx, { sea, ids: [rec.id] });
  assert.deepEqual(summary.sourceRecordIds, [rec.id]); assert.equal(summary.importance, 'normal');
  const adminRec = svc.remember(admin, { sea, text: 'admin export record', tags: [] });
  const exported = svc.exportData(admin, { sea });
  assert.equal(exported.records.some((r) => r.id === adminRec.id), true);
  const dry = svc.importData(admin, { sea, data: exported, dryRun: true });
  assert.equal(dry.accepted.length, 0);
});

test('MemoryService consolidate defaults to dry-run and apply archives without deleting originals', () => {
  const { modeContext, ctx, svc } = setup(); const sea = 'global';
  const a = svc.remember(ctx, { sea, text: 'duplicate fact same words', level: 'normal', tags: [] });
  const b = svc.remember(ctx, { sea, text: 'duplicate fact same words', level: 'normal', tags: [] });
  assert.notEqual(a.id, b.id);
  const dry = svc.consolidate(ctx, { sea, apply: false });
  assert.equal(dry.dryRun, true); assert.equal(dry.groups.some((g) => g.duplicates.includes(b.id)), true);
  const before = JSON.parse(fs.readFileSync(path.join(modeContext.dataRoot, 'seas', sea, 'mind_graph.json'), 'utf8')).nodes.length;
  const applied = svc.consolidate(ctx, { sea, apply: true });
  const graph = JSON.parse(fs.readFileSync(path.join(modeContext.dataRoot, 'seas', sea, 'mind_graph.json'), 'utf8'));
  assert.equal(graph.nodes.length, before);
  assert.equal(applied.dryRun, false); assert.equal(applied.evicted, 0);
  assert.equal(graph.nodes.some((n) => n.id === b.id && n.status === 'archived'), true);
  assert.equal(graph.nodes.some((n) => n.id === a.id && (n.sourceRecordIds || []).includes(b.id)), true);
  assert.equal(svc.history(ctx, { sea, id: b.id }).length, 2);
});

test('MemoryService enforces record ownership, quarantine, relations and consolidation boundaries', async () => {
  const { modeContext, ctx, other, svc } = setup(); const sea = 'global';
  const own = svc.remember(ctx, { sea, text: 'ownership record alpha unique', tags: ['own'] });
  const foreign = svc.remember(other, { sea, text: 'ownership record beta unique', tags: ['foreign'] });
  const visibleBefore = svc.stats(ctx, { sea }).nodes;
  const graphFile = path.join(modeContext.dataRoot, 'seas', sea, 'mind_graph.json');
  const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
  graph.nodes.push({ id: 'legacy-unowned', text: 'legacy quarantine secret', level: 'normal', source: 'owner', tags: [], created: 1, updated: 2 });
  fs.writeFileSync(graphFile, JSON.stringify(graph));
  for (const fn of [
    () => svc.read(other, { sea, id: own.id }),
    () => svc.revise(other, { sea, id: own.id, text: 'hijack' }),
    () => svc.archive(other, { sea, id: own.id }),
    () => svc.history(other, { sea, id: own.id }),
    () => svc.read(ctx, { sea, id: 'legacy-unowned' }),
    () => svc.revise(ctx, { sea, id: 'legacy-unowned', text: 'hijack legacy' }),
    () => svc.archive(ctx, { sea, id: 'legacy-unowned' }),
  ]) assert.throws(fn, (e) => e.code === 'E_FORBIDDEN');
  assert.equal(svc.find(ctx, { sea, query: { text: 'secret' } }).length, 0);
  assert.equal(svc.recall(ctx, { sea, query: 'secret' }).items.length, 0);
  assert.equal(svc.stats(ctx, { sea }).nodes, visibleBefore);
  const key = fs.readFileSync(graphFile, 'utf8'); const after = JSON.parse(key);
  assert.equal(after.nodes.find((n) => n.id === 'legacy-unowned').status, undefined);
  // consolidate must not archive the other entry's record
  const ownDup = svc.remember(ctx, { sea, text: own.content, tags: [] });
  svc.consolidate(ctx, { sea, apply: true });
  const g2 = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
  assert.equal(g2.nodes.find((n) => n.id === foreign.id).status, 'active');
  assert.equal(g2.nodes.find((n) => n.id === ownDup.id).status, 'archived');
});

test('diary, chatlog and import enforce real entry ownership and quarantine', () => {
  const { modeContext, ctx, admin, svc } = setup(); const sea = 'global';
  const wrote = svc.diaryWrite(ctx, { sea, mood: '安静', content: 'owner diary entry' });
  assert.equal(wrote.ok, true);
  const diaryRows = fs.readFileSync(path.join(modeContext.dataRoot, 'seas', 'global', 'diary', 'riji.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const persisted = diaryRows.find((r) => r.内容 === 'owner diary entry');
  assert.equal(persisted.characterId, 'xiyue'); assert.equal(persisted.entryId, 'dsh-main'); assert.equal(persisted.privacyScope, 'entry');
  assert.match(svc.diaryRead(ctx, { sea, limit: 20 }).map((r) => r.内容).join(' '), /owner diary entry/);
  assert.equal(svc.diaryRead(admin, { sea, limit: 20 }).some((r) => r.内容 === 'owner diary entry'), false);
  const chatDir = path.join(modeContext.baseHome, 'mind', 'seas', 'global', 'chat', 's1'); fs.mkdirSync(chatDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(chatDir, '2025-01-01.jsonl'), JSON.stringify({ 时间: '2025-01-01 10:00', 侧: 'u', 序号: 1, 内容: 'authorized chat line' }) + '\n');
  const chatRef = svc.findRaw(admin, { sea, query: '' }); assert.equal(chatRef.items.length, 0);
  svc.registerChatSession(admin, { sea, sessionId: 's1', characterId: 'xiyue', entryId: 'admin' });
  const adminChat = svc.findRaw(admin, { sea, query: 'authorized' }); assert.equal(adminChat.items.length, 1);
  const ownerChat = svc.findRaw(ctx, { sea, query: 'authorized' }); assert.equal(ownerChat.items.length, 0);
  assert.throws(() => svc.readRaw(ctx, { sea, ref: adminChat.items[0].ref }), (e) => e.code === 'E_FORBIDDEN');
  const exported = svc.exportData(admin, { sea });
  const foreign = { id: 'import-foreign', characterId: 'xiyue', entryId: 'dsh-main', privacyScope: 'entry', content: 'foreign import', importance: 'normal' };
  const dry = svc.importData(admin, { sea, data: { records: [...exported.records, foreign], relations: [] }, dryRun: true });
  assert.equal(dry.accepted.includes('import-foreign'), false);
});
