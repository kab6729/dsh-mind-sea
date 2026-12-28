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
const authority = () => ({ version: 1, permissionsVersion: '1', characters: { xiyue: { entries: { 'dsh-main': { seas: ['global'], actors: { owner: ['memory.read', 'memory.write', 'memory.core.write', 'memory.source.owner', 'memory.consolidate', 'memory.admin'] } } } } } });
let shared = null;
function setup() {
  if (shared) return shared;
  const modeContext = createRuntimeMode({ mode: 'test', baseHome: tmp() });
  configureMindDataRoot(modeContext);
  const authorizer = createAuthorizer({ modeContext, authority: authority() });
  const ctx = createAuthContext({ modeContext, claims: { characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner' }, caller: 'tool', authSource: 'test-signer' });
  shared = { modeContext, authorizer, ctx, svc: new MemoryService({ authorizer }) };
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
  assert.equal(svc.exportData(ctx, { sea }).records.some((r) => r.id === rec.id), true);
});

test('MemoryService consolidate defaults to dry-run and apply archives without deleting originals', () => {
  const { modeContext, ctx, svc } = setup(); const sea = 'global';
  const a = svc.remember(ctx, { sea, text: 'duplicate fact same words', level: 'normal', tags: [] });
  const b = svc.remember(ctx, { sea, text: 'duplicate fact same words', level: 'normal', tags: [] });
  assert.notEqual(a.id, b.id);
  const dry = svc.consolidate(ctx, { sea, apply: false });
  assert.equal(dry.dryRun, true); assert.equal(dry.groups.length, 1);
  const before = JSON.parse(fs.readFileSync(path.join(modeContext.dataRoot, 'seas', sea, 'mind_graph.json'), 'utf8')).nodes.length;
  const applied = svc.consolidate(ctx, { sea, apply: true });
  const graph = JSON.parse(fs.readFileSync(path.join(modeContext.dataRoot, 'seas', sea, 'mind_graph.json'), 'utf8'));
  assert.equal(graph.nodes.length, before);
  assert.equal(applied.dryRun, false); assert.equal(applied.evicted, 0);
  assert.equal(graph.nodes.some((n) => n.id === b.id && n.status === 'archived'), true);
  assert.equal(graph.nodes.some((n) => n.id === a.id && (n.sourceRecordIds || []).includes(b.id)), true);
  assert.equal(svc.history(ctx, { sea, id: b.id }).length, 2);
});
