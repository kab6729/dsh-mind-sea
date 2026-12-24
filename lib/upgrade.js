// Non-destructive transition backup/upgrade/rollback helpers.
// Source (legacy) data is never modified. Upgrade is explicit only; it never runs at plugin startup.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
function upError(code, message) { const e = new Error(message || code); e.code = code; return e; }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function realDir(dir, label) {
  const abs = path.resolve(dir); let st;
  try { st = fs.lstatSync(abs); } catch { throw upError('E_UPGRADE_SOURCE_MISSING', label + ' missing'); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw upError('E_UPGRADE_UNSAFE', label + ' must be a real directory');
  let real; try { real = fs.realpathSync(abs); } catch { throw upError('E_UPGRADE_UNSAFE', label + ' unreadable'); }
  if (real !== abs) throw upError('E_UPGRADE_UNSAFE', label + ' path mismatch');
  return abs;
}
function scanTree(root, { skip = [] } = {}) {
  const files = [];
  const walk = (dir, rel) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!rel && skip.includes(name)) continue;
      const abs = path.join(dir, name); const r = rel ? rel + '/' + name : name; const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) throw upError('E_UPGRADE_UNSAFE', 'symlink not allowed: ' + r);
      if (st.isDirectory()) walk(abs, r);
      else if (st.isFile()) files.push({ path: r, size: st.size, sha256: sha256(fs.readFileSync(abs)) });
      else throw upError('E_UPGRADE_UNSAFE', 'unsupported file type: ' + r);
    }
  };
  walk(root, '');
  return files;
}
function copyTree(src, dest, { skip = [] } = {}) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const walk = (from, to, rel) => {
    fs.mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(from).sort()) {
      if (!rel && skip.includes(name)) continue;
      const f = path.join(from, name); const t = path.join(to, name); const st = fs.lstatSync(f);
      if (st.isSymbolicLink()) throw upError('E_UPGRADE_UNSAFE', 'symlink not allowed: ' + f);
      if (st.isDirectory()) walk(f, t, rel ? rel + '/' + name : name);
      else if (st.isFile()) { fs.copyFileSync(f, t); fs.chmodSync(t, 0o600); }
      else throw upError('E_UPGRADE_UNSAFE', 'unsupported file type: ' + f);
    }
  };
  walk(src, dest, '');
}
function sourceIdentity(sourceRoot) {
  const files = scanTree(sourceRoot, { skip: ['security', '.transition.json'] });
  return { files, hash: sha256(JSON.stringify(files)) };
}
export function createBackup({ sourceRoot, backupRoot, label = 'backup' }) {
  const src = realDir(sourceRoot, 'sourceRoot');
  const out = path.resolve(backupRoot); fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14) + '-' + crypto.randomUUID().slice(0, 8);
  const dest = path.join(out, label + '-' + stamp); const stage = dest + '.tmp';
  try {
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    copyTree(src, stage);
    const manifest = { version: 1, label, createdAt: new Date().toISOString(), files: scanTree(stage, { skip: ['manifest.json'] }) };
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    fs.renameSync(stage, dest);
    return { backupDir: dest, manifest };
  } catch (e) { try { fs.rmSync(stage, { recursive: true, force: true }); } catch {} throw e; }
}
export function verifyBackup({ backupDir }) {
  const dir = realDir(backupDir, 'backupDir');
  let manifest; try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch { throw upError('E_BACKUP_CORRUPT', 'backup manifest missing/corrupt'); }
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files)) throw upError('E_BACKUP_CORRUPT', 'backup manifest invalid');
  for (const f of manifest.files) {
    const abs = path.join(dir, f.path); let st;
    try { st = fs.lstatSync(abs); } catch { throw upError('E_BACKUP_CORRUPT', 'backup file missing: ' + f.path); }
    if (!st.isFile() || st.isSymbolicLink() || st.size !== f.size || sha256(fs.readFileSync(abs)) !== f.sha256) throw upError('E_BACKUP_CORRUPT', 'backup file changed: ' + f.path);
  }
  return true;
}
function readMarker(target) {
  try { const p = path.join(target, '.transition.json'); const o = JSON.parse(fs.readFileSync(p, 'utf8')); return o && o.version === 1 ? o : null; } catch { return null; }
}
function assertTargetShape(target) {
  if (!fs.existsSync(target)) return {};
  const st = fs.lstatSync(target);
  if (!st.isDirectory() || st.isSymbolicLink()) throw upError('E_UPGRADE_CONFLICT', 'target must be a real directory');
  const entries = fs.readdirSync(target);
  if (entries.every((n) => n === 'security' || n === '.transition.json')) return { entries };
  throw upError('E_UPGRADE_CONFLICT', 'target is not an empty transition target');
}
export function upgrade({ sourceRoot, targetRoot, backupRoot, onBeforePublish } = {}) {
  const src = realDir(sourceRoot, 'sourceRoot'); const target = path.resolve(targetRoot);
  if (src === target) throw upError('E_UPGRADE_CONFLICT', 'source and target must differ');
  const identity = sourceIdentity(src); const marker = readMarker(target);
  if (marker && marker.sourceHash === identity.hash && marker.sourceRoot === src) return { upgraded: false, idempotent: true, marker, backupDir: marker.backupDir };
  assertTargetShape(target);
  const backup = createBackup({ sourceRoot: src, backupRoot, label: 'm1-compat' }); verifyBackup({ backupDir: backup.backupDir });
  const parent = path.dirname(target); fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = target + '.upgrade-' + crypto.randomUUID(); let oldTarget = null;
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    if (fs.existsSync(target)) { // preserve mode security directory only
      const sec = path.join(target, 'security'); if (fs.existsSync(sec)) copyTree(sec, path.join(stage, 'security'));
    }
    copyTree(src, stage, { skip: ['security', '.transition.json'] });
    const copied = scanTree(stage, { skip: ['security', '.transition.json'] });
    if (sha256(JSON.stringify(copied)) !== identity.hash) throw upError('E_UPGRADE_VERIFY', 'staged copy mismatch');
    const newMarker = { version: 1, state: 'm1-compat-preview', sourceRoot: src, sourceHash: identity.hash, backupDir: backup.backupDir, createdAt: new Date().toISOString() };
    fs.writeFileSync(path.join(stage, '.transition.json'), JSON.stringify(newMarker, null, 2), { mode: 0o600 });
    if (typeof onBeforePublish === 'function') onBeforePublish({ stage, target });
    if (fs.existsSync(target)) { oldTarget = target + '.before-upgrade-' + crypto.randomUUID(); fs.renameSync(target, oldTarget); }
    fs.renameSync(stage, target);
    if (oldTarget) fs.rmSync(oldTarget, { recursive: true, force: true });
    return { upgraded: true, idempotent: false, marker: newMarker, backupDir: backup.backupDir };
  } catch (e) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    if (oldTarget && !fs.existsSync(target)) { try { fs.renameSync(oldTarget, target); } catch {} }
    throw e;
  }
}
export function restoreBackup({ backupDir, targetRoot } = {}) {
  verifyBackup({ backupDir });
  const src = realDir(backupDir, 'backupDir'); const target = path.resolve(targetRoot);
  const parent = path.dirname(target); fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = target + '.restore-' + crypto.randomUUID(); let oldTarget = null;
  try {
    fs.mkdirSync(stage, { mode: 0o700 });
    if (fs.existsSync(target)) {
      const sec = path.join(target, 'security'); if (fs.existsSync(sec)) copyTree(sec, path.join(stage, 'security'));
      oldTarget = target + '.rollback-' + crypto.randomUUID(); fs.renameSync(target, oldTarget);
    }
    copyTree(src, stage, { skip: ['manifest.json', 'security'] });
    if (oldTarget) {
      // target was moved before copy; put the new tree in a temporary sibling, then swap atomically
      const restored = target + '.restored-' + crypto.randomUUID(); fs.renameSync(stage, restored);
      fs.renameSync(restored, target);
    } else fs.renameSync(stage, target);
    if (oldTarget) fs.rmSync(oldTarget, { recursive: true, force: true });
    return { restored: true, targetRoot: target, backupDir: src };
  } catch (e) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    if (oldTarget && !fs.existsSync(target)) { try { fs.renameSync(oldTarget, target); } catch {} }
    throw e;
  }
}
export const rollbackUpgrade = restoreBackup;
export function scanLegacyData(sourceRoot) {
  const src = realDir(sourceRoot, 'sourceRoot'); const files = scanTree(src, { skip: ['security', '.transition.json'] });
  return { sourceRoot: src, files, hash: sha256(JSON.stringify(files)) };
}
