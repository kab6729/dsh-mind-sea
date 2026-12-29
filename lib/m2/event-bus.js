import fs from 'node:fs'; import path from 'node:path';
export class EventBus {
  constructor({ root }) { this.dir = path.join(root, 'events'); fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 }); this.file = path.join(this.dir, 'events.jsonl'); this.processedFile = path.join(this.dir, 'processed.json'); this.processed = this._loadProcessed(); }
  _loadProcessed() { try { return JSON.parse(fs.readFileSync(this.processedFile, 'utf8')); } catch { return {}; } }
  _saveProcessed() { const tmp = this.processedFile + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify(this.processed, null, 2), { mode: 0o600 }); fs.renameSync(tmp, this.processedFile); }
  append(event) { const e = { ...event, eventId: event.eventId || 'evt_' + Date.now() + '_' + Math.random().toString(36).slice(2), occurredAt: event.occurredAt || new Date().toISOString() }; fs.appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 }); return e; }
  list({ characterId, entryId, type } = {}) { try { return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => (!characterId || e.characterId === characterId) && (!entryId || e.entryId === entryId) && (!type || e.type === type)); } catch { return []; } }
  hasEvent(eventId) { return this.list().some((e) => e.eventId === eventId); }
  isProcessed(consumerId, eventId) { return !!this.processed[consumerId + ':' + eventId]; }
  markProcessed(consumerId, eventId) { this.processed[consumerId + ':' + eventId] = { at: new Date().toISOString() }; this._saveProcessed(); }
  consume(consumerId, eventId, fn) { if (this.isProcessed(consumerId, eventId)) return { skipped: true }; const result = fn(); this.markProcessed(consumerId, eventId); return result; }
}
