import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('NonceStore recovers a dead-process lock, never steals a live lock', () => {
  const file = tmpFile(); const now = 1766500000;
  const lock = file + '.lock';
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, host: os.hostname(), token: 'dead', procStart: null, createdAt: Date.now() }), { mode: 0o600 });
  new NonceStore(file).consume(claims('jti-dead', now), now);
  assert.equal(fs.existsSync(lock), false);

  const file2 = tmpFile(); const lock2 = file2 + '.lock';
  fs.writeFileSync(lock2, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'other-live', procStart: null, createdAt: Date.now() }), { mode: 0o600 });
  assert.throws(() => new NonceStore(file2, { lockTimeoutMs: 150 }).consume(claims('jti-live', now), now), e => e.code === 'E_LOCK_TIMEOUT');
  assert.equal(JSON.parse(fs.readFileSync(lock2, 'utf8')).token, 'other-live'); // not stolen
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
  const lock = file + '.lock';
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, host: os.hostname(), token: 'dead', procStart: null, createdAt: Date.now() }), { mode: 0o600 });
  // orphan owner file from a crash before link must not block acquisition
  fs.writeFileSync(file + '.lock.owner.999999.orphan', '{}', { mode: 0o600 });
  const outs = await Promise.all(['a', 'b', 'c', 'd'].map(id => runWorker(file, 'jti-stale', now)));
  assert.equal(outs.filter(x => x === 'ok').length, 1);
  assert.equal(outs.filter(x => x === 'err:E_REPLAY').length, 3);
});

test('NonceStore rejects symlink lock and non-owner-only nonce file', () => {
  const file = tmpFile(); const now = 1766500000;
  const target = tmpFile(); fs.writeFileSync(target, JSON.stringify({ pid: 999999, host: os.hostname(), token: 'x', procStart: null, createdAt: now }), { mode: 0o600 });
  fs.symlinkSync(target, file + '.lock');
  assert.throws(() => new NonceStore(file).consume(claims('jti-link', now), now), e => ['E_FORBIDDEN', 'E_UNAUTHORIZED'].includes(e.code));
  fs.unlinkSync(file + '.lock');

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
