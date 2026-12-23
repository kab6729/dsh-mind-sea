import { NonceStore } from '../lib/principal.js';
const [file, jti, nowStr] = process.argv.slice(2);
const now = Number(nowStr);
const store = new NonceStore(file, { lockTimeoutMs: 5000 });
const claims = { kid: 'host-key-1', iss: 'dsh-host', characterId: 'xiyue', entryId: 'dsh-main', actorId: 'owner', jti, exp: now + 60 };
try { store.consume(claims, now); console.log('ok'); }
catch (e) { console.log('err:' + (e && e.code || 'UNKNOWN')); }
