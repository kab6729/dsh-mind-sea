import fs from 'node:fs'; import path from 'node:path';
export class JsonStateStore {
  constructor({ root, file }) { this.root = root; this.file = path.join(root, file); fs.mkdirSync(root, { recursive: true, mode: 0o700 }); }
  read(def = {}) { try { const v = JSON.parse(fs.readFileSync(this.file, 'utf8')); return v && typeof v === 'object' ? v : structuredClone(def); } catch { return structuredClone(def); } }
  write(value) { fs.mkdirSync(this.root, { recursive: true, mode: 0o700 }); const tmp = this.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2); fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(tmp, this.file); }
}
