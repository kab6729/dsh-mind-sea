import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NonceStore } from '../lib/principal.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mind-nonce-')), 'nonce.json');
const claims = (jti, now) => ({ kid: 'host-key-1', iss: 'dsh-host', characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner', jti, exp: now + 60 });
function runWorker(file, jti, now) {
  const worker = fileURLToPath(new URL('./nonce-worker.mjs', import.meta.url));
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [worker, file, jti, String(now)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', d => out += d); p.on('error', reject);
    p.on('close', c => c === 0 ? resolve(out.trim()) : reject(new Error('worker exit ' + c)));
  });
}

test('NonceStore multi-process: same jti serialized, different jti allowed', async () => {
  const file = tmpFile(); const now = 1766500000;
  const [a, b] = await Promise.all([runWorker(file, 'jti-same', now), runWorker(file, 'jti-same', now)]);
  assert.deepEqual([a, b].sort(), ['err:E_REPLAY', 'ok']);
  const file2 = tmpFile();
  const [c, d] = await Promise.all([runWorker(file2, 'jti-a', now), runWorker(file2, 'jti-b', now)]);
  assert.deepEqual([c, d], ['ok', 'ok']);
});

test('NonceStore ignores a dead-process candidate, never steals a live candidate', () => {
  const file = tmpFile(); const now = 1766500000;
  const dir = file + '.lock.d'; fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'dead.json'), JSON.stringify({ pid: 999999, host: os.hostname(), token: 'dead', procStart: null, createdAt: Date.now(), rank: 1 }), { mode: 0o600 });
  new NonceStore(file).consume(claims('jti-dead', now), now);
  assert.equal(fs.existsSync(path.join(dir, 'dead.json')), false); // dead candidate pruned after lock release

  const file2 = tmpFile(); const dir2 = file2 + '.lock.d'; fs.mkdirSync(dir2, { mode: 0o700 }); fs.chmodSync(dir2, 0o700);
  fs.writeFileSync(path.join(dir2, 'live.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'other-live', procStart: null, createdAt: Date.now(), rank: 1 }), { mode: 0o600 });
  assert.throws(() => new NonceStore(file2, { lockTimeoutMs: 150 }).consume(claims('jti-live', now), now), e => e.code === 'E_LOCK_TIMEOUT');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir2, 'live.json'), 'utf8')).token, 'other-live'); // not stolen
});

test('NonceStore directory fsync failure is fail-closed', () => {
  const file = tmpFile(); const now = 1766500000; const store = new NonceStore(file);
  const orig = fs.fsyncSync;
  fs.fsyncSync = function (fd) { if (fs.fstatSync(fd).isDirectory()) { const e = new Error('EIO dir fsync'); e.code = 'EIO'; throw e; } return orig.call(fs, fd); };
  try { assert.throws(() => store.consume(claims('jti-fsync', now), now), e => e.code === 'E_STORAGE'); }
  finally { fs.fsyncSync = orig; }
});


test('NonceStore stale lock reclaim under concurrent contenders and orphan owner file', async () => {
  const file = tmpFile(); const now = 1766500000;
  const dir = file + '.lock.d'; fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700);
  fs.writeFileSync(path.join(dir, 'dead.json'), JSON.stringify({ pid: 999999, host: os.hostname(), token: 'dead', procStart: null, createdAt: Date.now(), rank: 1 }), { mode: 0o600 });
  // orphan temp file from a crash before rename must not block acquisition
  fs.writeFileSync(path.join(dir, '.tmp-999999-orphan'), '{}', { mode: 0o600 });
  const outs = await Promise.all(['a', 'b', 'c', 'd'].map(id => runWorker(file, 'jti-stale', now)));
  assert.equal(outs.filter(x => x === 'ok').length, 1);
  assert.equal(outs.filter(x => x === 'err:E_REPLAY').length, 3);
});

test('NonceStore rejects symlink lock directory and non-owner-only nonce file', () => {
  const file = tmpFile(); const now = 1766500000;
  const target = tmpFile(); fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, file + '.lock.d');
  assert.throws(() => new NonceStore(file).consume(claims('jti-link', now), now), e => ['E_FORBIDDEN', 'E_UNAUTHORIZED'].includes(e.code));
  fs.unlinkSync(file + '.lock.d');

  const file2 = tmpFile(); fs.writeFileSync(file2, JSON.stringify({ version: 1, entries: {} }));
  fs.chmodSync(file2, 0o644);
  assert.throws(() => new NonceStore(file2).consume(claims('jti-mode', now), now), e => e.code === 'E_FORBIDDEN');
});

test('NonceStore nonce data symlink is rejected fail-closed', () => {
  const file = tmpFile(); const now = 1766500000;
  new NonceStore(file).consume(claims('jti-seed', now), now);
  const target = tmpFile(); fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  assert.throws(() => new NonceStore(file).consume(claims('jti-after-link', now), now), e => ['E_FORBIDDEN', 'E_UNAUTHORIZED'].includes(e.code));
});

test('candidate lock is reusable after owner release and leaves no gate artifacts', async () => {
  const file = tmpFile(); const now = 1766500000;
  assert.equal(await runWorker(file, 'jti-one', now), 'ok');
  assert.equal(await runWorker(file, 'jti-two', now), 'ok');
  const dir = file + '.lock.d';
  const files = fs.readdirSync(dir);
  assert.equal(files.filter(n => n.endsWith('.json')).length, 0);
  assert.equal(files.filter(n => n.includes('reclaim') || n.includes('gate')).length, 0);
});

function waitForReady(dir, prefix, count, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const tick = () => {
      let files = [];
      try { files = fs.readdirSync(dir); } catch {}
      if (files.filter(n => n.startsWith(prefix) && n.endsWith('.ready')).length >= count) return resolve(files);
      if (Date.now() >= deadline) return reject(new Error('barrier ready timeout: ' + prefix));
      setTimeout(tick, 10);
    };
    tick();
  });
}
function runBarrierWorkers(file, jtis, now) {
  const barrier = fs.mkdtempSync(path.join(os.tmpdir(), 'mind-barrier-'));
  const worker = fileURLToPath(new URL('./nonce-barrier-worker.mjs', import.meta.url));
  let fail;
  const failure = new Promise((_, reject) => { fail = reject; });
  failure.catch(() => {});
  const jobs = jtis.map((jti, i) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [worker, file, jti, String(now), barrier, 'w' + i], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('error', (e) => { fail(e); reject(e); });
    p.on('close', (c) => {
      if (c === 0) return resolve(out.trim());
      const e = new Error('barrier worker exit ' + c + ': ' + out);
      fail(e); reject(e);
    });
  }));
  return { barrier, jobs, failure };
}
async function waitReady(barrier, prefix, count, failure) {
  return Promise.race([waitForReady(barrier, prefix, count), failure]);
}
async function driveBarriers(barrier, count, failure) {
  await waitReady(barrier, 'start.', count, failure);
  fs.writeFileSync(path.join(barrier, 'start.go'), '');
  await waitReady(barrier, 'init.', count, failure);
  fs.writeFileSync(path.join(barrier, 'init.go'), '');
  await waitReady(barrier, 'publish.', count, failure);
  fs.writeFileSync(path.join(barrier, 'publish.go'), '');
  await waitReady(barrier, 'rank.', count, failure);
  fs.writeFileSync(path.join(barrier, 'rank.go'), '');
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function assertPublishedLockDir(file) {
  const lockDir = file + '.lock.d';
  const st = fs.lstatSync(lockDir);
  assert.equal(st.isDirectory(), true);
  assert.equal(st.isSymbolicLink(), false);
  if (typeof process.getuid === 'function') assert.equal(st.uid, process.getuid());
  assert.equal(st.mode & 0o7777, 0o700);
  const leftovers = fs.readdirSync(path.dirname(lockDir)).filter(n => n.startsWith(path.basename(lockDir) + '.tmp-'));
  assert.deepEqual(leftovers, []);
  assert.equal(fs.readdirSync(lockDir).filter(n => n.startsWith('test-init-marker-')).length, 1);
}
function assertInitRecords(barrier, count) {
  const tags = Array.from({ length: count }, (_, i) => 'w' + i);
  const renames = tags.map(tag => readJson(path.join(barrier, 'rename.' + tag + '.json')));
  const successes = renames.filter(r => r.success);
  const failures = renames.filter(r => !r.success);
  assert.equal(successes.length, 1, JSON.stringify(renames));
  assert.equal(failures.length, count - 1, JSON.stringify(renames));
  for (const f of failures) {
    assert.ok(['EEXIST', 'ENOTEMPTY'].includes(f.code), JSON.stringify(f));
    const re = readJson(path.join(barrier, 'recheck.' + f.tag + '.json'));
    assert.equal(re.rechecked, true);
    assert.equal(re.isDirectory, true);
    assert.equal(re.isSymbolicLink, false);
    assert.equal(re.mode & 0o7777, 0o700);
    if (typeof process.getuid === 'function') assert.equal(re.uid, process.getuid());
  }
  for (const tag of tags) {
    const fin = readJson(path.join(barrier, 'final.' + tag + '.json'));
    assert.equal(fin.isDirectory, true);
    assert.equal(fin.isSymbolicLink, false);
    assert.equal(fin.mode & 0o7777, 0o700);
    assert.equal(fin.ownerOk, true);
  }
}

test('barrier-controlled same-jti lock: init race, candidate publish and rank release', async (t) => {
  const file = tmpFile(); const now = 1766500000;
  const { barrier, jobs, failure } = runBarrierWorkers(file, ['jti-b1', 'jti-b1', 'jti-b1', 'jti-b1'], now);
  t.after(() => { fs.rmSync(barrier, { recursive: true, force: true }); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  await driveBarriers(barrier, 4, failure);
  const outs = await Promise.all(jobs);
  assert.equal(outs.filter(x => x === 'ok').length, 1, outs.join(','));
  assert.equal(outs.filter(x => x === 'err:E_REPLAY').length, 3, outs.join(','));
  assertPublishedLockDir(file);
  assertInitRecords(barrier, 4);
});

test('barrier-controlled different-jti lock: all consumers pass after release', async (t) => {
  const file = tmpFile(); const now = 1766500000;
  const { barrier, jobs, failure } = runBarrierWorkers(file, ['jti-x', 'jti-y', 'jti-z'], now);
  t.after(() => { fs.rmSync(barrier, { recursive: true, force: true }); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  await driveBarriers(barrier, 3, failure);
  const outs = await Promise.all(jobs);
  assert.deepEqual(outs, ['ok', 'ok', 'ok']);
  assertPublishedLockDir(file);
  assertInitRecords(barrier, 3);
});

test('lock directory rejects special permission bits', () => {
  const file = tmpFile(); const now = 1766500000; const dir = file + '.lock.d';
  fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o4700);
  assert.throws(() => new NonceStore(file).consume(claims('jti-dir-special', now), now), e => e.code === 'E_FORBIDDEN');
});


test('candidate temp file creation is exclusive and does not overwrite existing temp', () => {
  const file = tmpFile(); const now = 1766500000;
  const dir = file + '.lock.d'; fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const victim = path.join(dir, `.tmp-${process.pid}-fixed`);
  fs.writeFileSync(victim, 'marker', { mode: 0o600 });
  const orig = crypto.randomUUID; let n = 0;
  crypto.randomUUID = () => (++n === 2 ? 'fixed' : 'u' + n);
  try { new NonceStore(file).consume(claims('jti-temp-exclusive', now), now); }
  finally { crypto.randomUUID = orig; }
  assert.equal(fs.readFileSync(victim, 'utf8'), 'marker');
});
