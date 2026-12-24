import fs from 'node:fs';
import path from 'node:path';
import { NonceStore } from '../lib/principal.js';

const [file, jti, nowStr, barrierDir, tag] = process.argv.slice(2);
const now = Number(nowStr);
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function waitFor(f, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!fs.existsSync(f)) {
    if (Date.now() >= deadline) throw new Error('barrier timeout: ' + path.basename(f));
    sleep(5);
  }
}
class BarrierStore extends NonceStore {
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
  console.log('err:' + (e && e.code || 'UNKNOWN'));
}
