#!/usr/bin/env node
// Explicit, operator-run legacy ownership claim. Dry-run by default.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
function arg(name, def) { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : def; }
const flag = (name) => process.argv.includes('--' + name);
const root = fs.realpathSync(arg('root', path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'mind')));
const characterId = arg('character', 'plugin-local'); const entryId = arg('entry', 'plugin-local'); const privacyScope = arg('privacy', 'entry');
const apply = flag('apply'); const backupRoot = arg('backup-root', path.join(path.dirname(root), 'backup-sync', 'mindsea-legacy-claim-' + new Date().toISOString().replace(/[:.]/g, '-')));
const changed = { graphs: [], diary: [] };
function claimRows(rows, label) { let n = 0; for (const r of rows) { if (!r || typeof r !== 'object') continue; if (!r.characterId || !r.entryId) { r.characterId ||= characterId; r.entryId ||= entryId; r.privacyScope ||= privacyScope; n++; } } return n; }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function walk(dir, name) { let out = []; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory() && !e.isSymbolicLink()) out = out.concat(walk(p, name)); else if (e.isFile() && e.name === name && !e.isSymbolicLink()) out.push(p); } return out; }
if (apply) { fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 }); fs.cpSync(root, backupRoot, { recursive: true, force: false, errorOnExist: false }); }
const graphFiles = walk(root, 'mind_graph.json'); const diaryFiles = walk(root, 'riji.jsonl');
for (const f of graphFiles) { const g = readJson(f); const n = claimRows(g.nodes || [], path.relative(root, f)); if (n) changed.graphs.push({ file: path.relative(root, f), nodes: n }); if (apply && n) { const tmp = f + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify(g, null, 2), { mode: 0o600 }); fs.renameSync(tmp, f); } }
for (const f of diaryFiles) { const rows = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); let n = 0; for (const r of rows) if (!r.characterId || !r.entryId) { r.characterId ||= characterId; r.entryId ||= entryId; r.privacyScope ||= privacyScope; n++; } if (n) changed.diary.push({ file: path.relative(root, f), rows: n }); if (apply && n) { const tmp = f + '.tmp-' + process.pid; fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 }); fs.renameSync(tmp, f); } }
const result = { root, characterId, entryId, privacyScope, apply, backupRoot, changed };
if (apply) { fs.writeFileSync(path.join(root, 'legacy-claim-report.json'), JSON.stringify({ ...result, claimedAt: new Date().toISOString() }, null, 2), { mode: 0o600 }); }
console.log(JSON.stringify(result, null, 2));
