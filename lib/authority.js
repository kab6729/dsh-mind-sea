// Entry/actor/sea authorization backed by an owner-controlled 0600 JSON file.
import fs from 'node:fs';
import { readSecureJsonFile } from './secure-file.js';
function authError(code, message) { const e = new Error(message || code); e.code = code; return e; }
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
export function loadAuthority(file) {
  const a = readSecureJsonFile(file);
  if (!isObj(a) || a.version !== 1 || !isObj(a.characters)) throw authError('E_STORAGE', 'invalid authority shape');
  return a;
}
export function hasPermission(authority, principal, req) { try { return authorize(authority, principal, req) === true; } catch { return false; } }
export function authorize(authority, principal, { operation, sea } = {}) {
  if (!authority || !principal || typeof operation !== 'string' || !operation) throw authError('E_FORBIDDEN', 'authorization arguments missing');
  const ch = authority.characters[principal.characterId]; if (!isObj(ch) || !isObj(ch.entries)) throw authError('E_FORBIDDEN', 'unknown character');
  const en = ch.entries[principal.entryId]; if (!isObj(en)) throw authError('E_FORBIDDEN', 'unknown entry');
  const actors = isObj(en.actors) ? en.actors : {};
  const perms = Array.isArray(actors[principal.actorId]) ? actors[principal.actorId] : (Array.isArray(actors['*']) ? actors['*'] : []);
  const adminCovered = perms.includes('memory.admin') && ['memory.read', 'memory.write', 'memory.consolidate', 'memory.review'].includes(operation);
  if (!perms.includes(operation) && !adminCovered) throw authError('E_FORBIDDEN', 'operation not permitted: ' + operation);
  if (sea !== undefined) {
    const seas = Array.isArray(en.seas) ? en.seas : [];
    if (!seas.includes(sea)) throw authError('E_FORBIDDEN', 'sea not permitted for entry: ' + sea);
  }
  return true;
}
