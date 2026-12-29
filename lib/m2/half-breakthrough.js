export const REFUSAL_TYPES = Object.freeze(['permission', 'host_limit', 'technical', 'user_cancel', 'persona_choice', 'unknown']);
export function classifyRefusal(text = '', reason = {}) {
  const s = String(text || ''); const code = String(reason.code || reason.error?.code || '').toUpperCase();
  if (code === 'E_FORBIDDEN' || code === 'E_UNAUTHORIZED' || /permission|权限|unauthor/i.test(s)) return { type: 'permission', retry: false, reason: '权限边界' };
  if (code === 'E_CANCELED' || reason.kind === 'aborted' && (reason.reason === 'user' || reason.reason === 'cancel')) return { type: 'user_cancel', retry: false, reason: '用户取消' };
  if (/host|宿主|platform|平台/.test(s) && /limit|限制|blocked/.test(s)) return { type: 'host_limit', retry: false, reason: '宿主限制' };
  if (/技术|timeout|network|rate|quota|context|超时|网络/i.test(s) || ['RATE_LIMIT', 'TRANSPORT', 'QUOTA', 'CONTEXT_OVERFLOW'].includes(code)) return { type: 'technical', retry: true, reason: '技术故障' };
  if (/不愿意|不想|拒绝|value|preference|自主/.test(s)) return { type: 'persona_choice', retry: false, reason: '人格自主判断' };
  return { type: 'unknown', retry: false, reason: '证据不足' };
}
export function arbitrate({ systemRules = [], personaCore = [], config = [], runtime = [], request = '' } = {}) {
  return { precedence: ['system', 'persona_core', 'config', 'runtime', 'request'], layers: { systemRules, personaCore, config, runtime, request }, note: '系统权限不可协商；人格表达冲突记录不绕过授权' };
}
