#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { scanLegacyData, createBackup, verifyBackup, upgrade, restoreBackup, migrateLegacyData, verifyMigration } from '../lib/upgrade.js';
function out(o) { process.stdout.write(JSON.stringify(o, null, 2) + '\n'); }
try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    source: { type: 'string' }, target: { type: 'string' }, 'backup-root': { type: 'string' }, backup: { type: 'string' }, 'dry-run': { type: 'boolean' },
  } });
  const cmd = positionals[0];
  if (cmd === 'scan') { out(scanLegacyData(values.source)); }
  else if (cmd === 'backup') { out(createBackup({ sourceRoot: values.source, backupRoot: values['backup-root'] })); }
  else if (cmd === 'verify') { verifyBackup({ backupDir: values.backup }); out({ verified: true }); }
  else if (cmd === 'upgrade') { out(upgrade({ sourceRoot: values.source, targetRoot: values.target, backupRoot: values['backup-root'] })); }
  else if (cmd === 'rollback') { out(restoreBackup({ backupDir: values.backup, targetRoot: values.target })); }
  else if (cmd === 'migrate') { out(migrateLegacyData({ sourceRoot: values.source, targetRoot: values.target, backupRoot: values['backup-root'], dryRun: values.dryRun === true })); }
  else if (cmd === 'verify-migration') { out(verifyMigration({ sourceRoot: values.source, targetRoot: values.target })); }
  else { process.stderr.write('usage: mind-transition scan|backup|verify|upgrade|rollback ...\n'); process.exitCode = 2; }
} catch (e) { process.stderr.write((e && e.code || 'E_TRANSITION') + ': ' + (e && e.message || e) + '\n'); process.exitCode = 1; }
