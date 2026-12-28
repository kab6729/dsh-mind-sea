// Runtime modes and data-root isolation for Mind Suite.
// Test/Development/Production are launch-time policies. Production additionally
// requires a host-provided trusted mode provider; a plain plugin config never
// upgrades a process into Production.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const MODES = Object.freeze(['test', 'development', 'production']);
export const MODE_POLICIES = Object.freeze({
  test: Object.freeze({ issuers: Object.freeze(['dsh-mind-suite-test-host']), audience: 'dsh-mind-suite-test', authSource: 'test-signer' }),
  development: Object.freeze({ issuers: Object.freeze(['dsh-mind-suite-dev-host']), audience: 'dsh-mind-suite-dev', authSource: 'development-auth' }),
  production: Object.freeze({ issuers: Object.freeze(['dsh-host', 'dsh-android-host']), audience: 'dsh-mind-suite', authSource: 'host-principal' }),
});
let singleton = null;
function modeError(code, message) { const e = new Error(message || code); e.code = code; return e; }
function ownerCheck(st, label) { if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw modeError('E_FORBIDDEN', label + ' owner mismatch'); }
function strictDir(dir, label, { create = false } = {}) {
  const abs = path.resolve(dir); let st; let existed = true;
  try { st = fs.lstatSync(abs); }
  catch (e) {
    if (!e || e.code !== 'ENOENT' || !create) throw modeError(e && e.code === 'ENOENT' ? 'E_MODE_REQUIRED' : 'E_DATA_ISOLATION', label + ' missing');
    existed = false;
    try { fs.mkdirSync(abs, { mode: 0o700 }); }
    catch (me) { if (!me || me.code !== 'EEXIST') throw me; existed = true; }
    st = fs.lstatSync(abs);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) throw modeError('E_FORBIDDEN', label + ' must be a real directory');
  ownerCheck(st, label);
  if ((st.mode & 0o7777) !== 0o700) {
    if (!existed) { fs.chmodSync(abs, 0o700); st = fs.lstatSync(abs); }
    else throw modeError('E_FORBIDDEN', label + ' must be exactly 0700');
  }
  if ((st.mode & 0o7777) !== 0o700) throw modeError('E_FORBIDDEN', label + ' must be exactly 0700');
  let real; try { real = fs.realpathSync(abs); } catch { throw modeError('E_UNAUTHORIZED', 'cannot verify ' + label); }
  if (real !== abs) throw modeError('E_FORBIDDEN', label + ' path mismatch/symlink');
  return abs;
}
function ensureChild(parent, name, label) {
  const abs = path.join(parent, name); return strictDir(abs, label, { create: true });
}
function assertModeRoot(modeContext) {
  const root = path.resolve(modeContext.dataRoot); let st;
  try { st = fs.lstatSync(root); } catch { throw modeError('E_DATA_ISOLATION', 'mode data root missing'); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw modeError('E_DATA_ISOLATION', 'mode data root must be a real directory');
  ownerCheck(st, 'mode data root');
  const rootMode = st.mode & 0o7777;
  if (modeContext.legacyRoot) { if (rootMode & 0o022) throw modeError('E_FORBIDDEN', 'legacy mode root must not be group/world writable'); }
  else if (rootMode !== 0o700) throw modeError('E_FORBIDDEN', 'mode data root must be exactly 0700');
  let real; try { real = fs.realpathSync(root); } catch { throw modeError('E_DATA_ISOLATION', 'cannot verify mode data root'); }
  if (real !== root) throw modeError('E_DATA_ISOLATION', 'mode data root symlink');
  return root;
}
export function resolveDataPath(modeContext, ...parts) {
  if (!modeContext || !modeContext.dataRoot) throw modeError('E_MODE_REQUIRED', 'runtime mode required');
  const root = assertModeRoot(modeContext); const target = path.resolve(root, ...parts);
  const rel = path.relative(root, target);
  if (rel === '') return target;
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw modeError('E_DATA_ISOLATION', 'path escapes mode data root');
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg); let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e && e.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) throw modeError('E_DATA_ISOLATION', 'symlink in data path');
    if (cur !== target && !st.isDirectory()) throw modeError('E_DATA_ISOLATION', 'non-directory in data path');
  }
  return target;
}
export function ensureDataDir(modeContext, ...parts) {
  if (!modeContext || !modeContext.dataRoot) throw modeError('E_MODE_REQUIRED', 'runtime mode required');
  const root = path.resolve(modeContext.dataRoot); const target = resolveDataPath(modeContext, ...parts);
  const rel = path.relative(root, target);
  if (!rel) return root;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg); let st; let existed = true;
    try { st = fs.lstatSync(cur); }
    catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
      existed = false;
      try { fs.mkdirSync(cur, { mode: 0o700 }); }
      catch (me) { if (!me || me.code !== 'EEXIST') throw me; existed = true; }
      st = fs.lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw modeError('E_DATA_ISOLATION', 'data directory path invalid');
    ownerCheck(st, 'data directory');
    if (modeContext.legacyRoot) { if (st.mode & 0o022) throw modeError('E_FORBIDDEN', 'legacy data directory must not be group/world writable'); }
    else if ((st.mode & 0o077) !== 0) throw modeError('E_FORBIDDEN', 'data directory must be owner-only');
    if (!existed && (st.mode & 0o7777) !== 0o700) { fs.chmodSync(cur, 0o700); st = fs.lstatSync(cur); }
    let real; try { real = fs.realpathSync(cur); } catch { throw modeError('E_UNAUTHORIZED', 'cannot verify data directory'); }
    if (real !== cur) throw modeError('E_FORBIDDEN', 'data directory path mismatch');
  }
  return target;
}
export function ensureDataParent(modeContext, file) {
  const root = assertModeRoot(modeContext); const abs = path.resolve(file); const parent = path.dirname(abs);
  const rel = path.relative(root, parent);
  if (rel === '') return root;
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw modeError('E_DATA_ISOLATION', 'file escapes mode data root');
  return ensureDataDir(modeContext, ...rel.split(path.sep));
}
export function createRuntimeMode({ mode, baseHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), trusted = false, source = 'launch' } = {}) {
  if (!MODES.includes(mode)) throw modeError('E_MODE_INVALID', 'unknown runtime mode');
  if (mode === 'production' && trusted !== true) throw modeError('E_MODE_UNTRUSTED', 'production mode requires trusted host launch provider');
  const home = path.resolve(String(baseHome));
  let homeSt; try { homeSt = fs.lstatSync(home); } catch { throw modeError('E_MODE_REQUIRED', 'DSH_HOME missing'); }
  if (!homeSt.isDirectory() || homeSt.isSymbolicLink()) throw modeError('E_DATA_ISOLATION', 'DSH_HOME must be a real directory');
  ownerCheck(homeSt, 'DSH_HOME');
  const realHome = fs.realpathSync(home); if (realHome !== home) throw modeError('E_DATA_ISOLATION', 'DSH_HOME symlink');
  const modesRoot = ensureChild(home, 'mind-modes', 'mind-modes root');
  const dataRoot = ensureChild(modesRoot, mode, 'mode data root');
  const securityRoot = ensureChild(dataRoot, 'security', 'mode security root');
  const policy = MODE_POLICIES[mode];
  return Object.freeze({
    mode, baseHome: home, modesRoot, dataRoot, securityRoot,
    authSource: policy.authSource, allowedIssuers: Object.freeze([...policy.issuers]), audience: policy.audience,
    permissionsVersion: '1', trusted: trusted === true, source,
  });
}
export function createPluginLocalRuntimeMode({ baseHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh') } = {}) {
  const home = path.resolve(String(baseHome)); let hst;
  try { hst = fs.lstatSync(home); } catch { throw modeError('E_MODE_REQUIRED', 'DSH_HOME missing'); }
  if (!hst.isDirectory() || hst.isSymbolicLink()) throw modeError('E_DATA_ISOLATION', 'DSH_HOME must be a real directory');
  ownerCheck(hst, 'DSH_HOME');
  const realHome = fs.realpathSync(home); if (realHome !== home) throw modeError('E_DATA_ISOLATION', 'DSH_HOME symlink');
  const root = path.join(home, 'mind'); let rst;
  try { rst = fs.lstatSync(root); } catch (e) { if (e && e.code === 'ENOENT') { fs.mkdirSync(root, { mode: 0o700 }); rst = fs.lstatSync(root); } else throw e; }
  if (!rst.isDirectory() || rst.isSymbolicLink()) throw modeError('E_DATA_ISOLATION', 'legacy mind root invalid');
  ownerCheck(rst, 'legacy mind root');
  if ((rst.mode & 0o022) !== 0) throw modeError('E_FORBIDDEN', 'legacy mind root must not be group/world writable');
  const realRoot = fs.realpathSync(root); if (realRoot !== root) throw modeError('E_DATA_ISOLATION', 'legacy mind root symlink');
  const securityRoot = ensureChild(root, 'security', 'plugin-local security root');
  const devPolicy = MODE_POLICIES.development;
  return Object.freeze({
    mode: 'development', baseHome: home, modesRoot: path.join(home, 'mind-modes'), dataRoot: root, securityRoot,
    authSource: 'plugin-local', allowedIssuers: Object.freeze([...devPolicy.issuers]), audience: devPolicy.audience,
    permissionsVersion: '1', trusted: false, source: 'plugin-local', legacyRoot: true,
  });
}
export function resolveRuntimeMode({ env = process.env, hostModeProvider } = {}) {
  const requested = env.DSH_MIND_MODE;
  if (!requested) throw modeError('E_MODE_REQUIRED', 'DSH_MIND_MODE must be set by trusted launch config');
  if (!MODES.includes(requested)) throw modeError('E_MODE_INVALID', 'unknown DSH_MIND_MODE');
  const baseHome = env.DSH_HOME || path.join(os.homedir(), '.dsh');
  if (requested === 'production') {
    if (typeof hostModeProvider !== 'function') throw modeError('E_MODE_UNTRUSTED', 'production mode requires a host-provided trusted mode provider');
    const attestation = hostModeProvider({ mode: requested, baseHome });
    if (!attestation || attestation.trusted !== true || attestation.mode !== 'production') throw modeError('E_MODE_UNTRUSTED', 'invalid host mode attestation');
    const attestedHome = attestation.baseHome || baseHome;
    if (path.resolve(attestedHome) !== path.resolve(baseHome)) throw modeError('E_DATA_ISOLATION', 'host mode base mismatch');
    return createRuntimeMode({ mode: requested, baseHome: attestedHome, trusted: true, source: attestation.source || 'host' });
  }
  return createRuntimeMode({ mode: requested, baseHome, trusted: false, source: 'launch-env' });
}
export function getRuntimeMode() {
  if (!singleton) singleton = resolveRuntimeMode();
  return singleton;
}
export { modeError as runtimeModeError };
