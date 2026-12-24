import fs from 'node:fs';
import path from 'node:path';
import { NonceStore } from '../lib/principal.js';

const [file, jti, nowStr, barrierDir, tag] = process.argv.slice(2);
const now = Number(nowStr);
const lockDir = path.resolve(file + '.lock.d');
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function waitFor(f, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!fs.existsSync(f)) {
    if (Date.now() >= deadline) throw new Error('barrier timeout: ' + path.basename(f));
    sleep(5);
  }
}
// Test-only interception: run the production _ensureLockDir() up to its actual
// renameSync(tmp, lockDir), pause every worker there, then release the race.
const realRename = fs.renameSync;
let renameFailed = false;
const realLstat = fs.lstatSync;
fs.lstatSync = function (p, opts) {
  const result = realLstat.call(fs, p, opts);
  if (renameFailed && path.resolve(String(p)) === lockDir) {
    renameFailed = false;
    fs.writeFileSync(path.join(barrierDir, 'recheck.' + tag + '.json'), JSON.stringify({
      tag, rechecked: true, isDirectory: result.isDirectory(), isSymbolicLink: result.isSymbolicLink(),
      uid: result.uid, mode: result.mode & 0o7777,
    }), { flag: 'wx' });
  }
  return result;
};
fs.renameSync = function (src, dest) {
  const srcStr = String(src); const destStr = String(dest);
  if (path.resolve(destStr) === lockDir && srcStr.startsWith(lockDir + '.tmp-')) {
    let exists = true;
    try { fs.lstatSync(lockDir); } catch (e) { if (e && e.code === 'ENOENT') exists = false; else throw e; }
    if (exists) throw new Error('init barrier: target lock directory already exists');
    const st = fs.lstatSync(srcStr);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('init barrier: temp is not a real directory');
    if ((st.mode & 0o7777) !== 0o700) throw new Error('init barrier: temp mode is not 0700: ' + (st.mode & 0o7777).toString(8));
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('init barrier: temp owner mismatch');
    // Test-only marker: make the published directory non-empty so a second
    // rename cannot replace it (rename can replace an empty directory).
    fs.writeFileSync(path.join(srcStr, 'test-init-marker-' + tag), tag, { flag: 'wx', mode: 0o600 });
    const afterMarker = fs.lstatSync(srcStr);
    if ((afterMarker.mode & 0o7777) !== 0o700) throw new Error('init barrier: temp mode changed after marker');
    fs.writeFileSync(path.join(barrierDir, 'init.' + tag + '.ready'), '', { flag: 'wx' });
    waitFor(path.join(barrierDir, 'init.go'));
    try {
      const r = realRename(src, dest);
      fs.writeFileSync(path.join(barrierDir, 'rename.' + tag + '.json'), JSON.stringify({ tag, success: true }), { flag: 'wx' });
      return r;
    } catch (e) {
      renameFailed = true;
      fs.writeFileSync(path.join(barrierDir, 'rename.' + tag + '.json'), JSON.stringify({ tag, success: false, code: e && e.code || 'UNKNOWN' }), { flag: 'wx' });
      throw e;
    }
  }
  return realRename(src, dest);
};
class BarrierStore extends NonceStore {
  _ensureLockDir(dir) {
    const result = super._ensureLockDir(dir);
    const abs = path.resolve(dir); const st = fs.lstatSync(abs);
    fs.writeFileSync(path.join(barrierDir, 'final.' + tag + '.json'), JSON.stringify({
      tag, isDirectory: st.isDirectory(), isSymbolicLink: st.isSymbolicLink(), uid: st.uid, mode: st.mode & 0o7777,
      ownerOk: typeof process.getuid !== 'function' || st.uid === process.getuid(),
    }), { flag: 'wx' });
    return result;
  }
  _writeCandidate(filePath, info) {
    super._writeCandidate(filePath, info);
    const phase = info.rank === null ? 'publish' : 'rank';
    fs.writeFileSync(path.join(barrierDir, phase + '.' + info.token + '.ready'), '', { flag: 'wx' });
    waitFor(path.join(barrierDir, phase + '.go'));
  }
}
try {
  fs.writeFileSync(path.join(barrierDir, 'start.' + tag + '.ready'), '', { flag: 'wx' });
  waitFor(path.join(barrierDir, 'start.go'));
  new BarrierStore(file, { lockTimeoutMs: 20000 }).consume({
    kid: 'host-key-1', iss: 'dsh-host', characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner', jti, exp: now + 60,
  }, now);
  console.log('ok');
} catch (e) {
  const code = e && e.code || 'UNKNOWN';
  console.log('err:' + code + (code === 'E_REPLAY' ? '' : ':' + (e && e.message || e)));
  if (code !== 'E_REPLAY') process.exitCode = 1;
}
