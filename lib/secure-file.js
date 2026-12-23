// Strict owner-only security file reader: O_NOFOLLOW + fstat + fd realpath + same-fd read.
// Fail closed when the platform or environment cannot verify the path.
import fs from 'node:fs';
import path from 'node:path';
function err(code, message) { const e = new Error(message || code); e.code = code; return e; }
export function readSecureJsonFile(file, { allowMissing = false, allowRenameInDir = false } = {}) {
  if (typeof file !== 'string' || !file) throw err('E_UNAUTHORIZED', 'security file path missing');
  const abs = path.resolve(file); const dir = path.dirname(abs);
  let realDir; try { realDir = fs.realpathSync(dir); } catch { throw err('E_UNAUTHORIZED', 'security directory missing'); }
  if (path.resolve(realDir) !== path.resolve(dir)) throw err('E_FORBIDDEN', 'security directory must not be a symlink');
  const nofollow = fs.constants.O_NOFOLLOW;
  if (typeof nofollow !== 'number' || nofollow <= 0) throw err('E_UNAUTHORIZED', 'O_NOFOLLOW unsupported');
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | nofollow); }
  catch (e) { if (allowMissing && e && e.code === 'ENOENT') return null; throw err(e && e.code === 'ELOOP' ? 'E_FORBIDDEN' : 'E_UNAUTHORIZED', 'security file open failed: ' + (e && e.message || e)); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw err('E_FORBIDDEN', 'security file must be a regular file');
    if ((st.mode & 0o7777) !== 0o600) throw err('E_FORBIDDEN', 'security file must be exactly 0600 (no special mode bits)');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw err('E_FORBIDDEN', 'security file owner mismatch');
    let realPath; try { realPath = path.resolve(fs.readlinkSync(`/proc/self/fd/${fd}`)); }
    catch { throw err('E_UNAUTHORIZED', 'cannot verify opened security file path'); }
    if (allowRenameInDir ? path.dirname(realPath) !== realDir : realPath !== abs) throw err('E_FORBIDDEN', 'security file path mismatch');
    const text = fs.readFileSync(fd, 'utf8');
    try { return JSON.parse(text); } catch { throw err('E_STORAGE', 'security file is not valid JSON'); }
  } finally { try { fs.closeSync(fd); } catch {} }
}
