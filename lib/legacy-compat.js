// Compatibility manifest for the original dsh-mind-sea m1 plugin interfaces.
export const LEGACY_TOOL_NAMES = Object.freeze(['mind_remember', 'mind_recall', 'mind_diary_write', 'mind_diary_read', 'mind_stats', 'mind_consolidate']);
export const LEGACY_RESERVED_TOOLS = Object.freeze(['mind_find', 'mind_read']); // listed in operation map but not registered in the m1 baseline
export const LEGACY_TOOL_MANIFEST = Object.freeze({
  mind_remember: Object.freeze({
    params: Object.freeze({ text: { required: true, type: 'string', maxLength: 200 }, level: { type: 'string', enum: ['normal', 'important'], default: 'normal' }, tags: { type: 'array', default: [] }, source: { type: 'string', enum: ['owner', 'self', 'group', 'web'], default: 'self' } }),
    returns: 'string',
    errors: Object.freeze(['text 不能为空', '单条事实 ≤200 字', '她不能自己写 core，core 需要主人确认后由管理侧写入', '每日自记上限']),
  }),
  mind_recall: Object.freeze({ params: Object.freeze({ query: { required: true, type: 'string' }, top_n: { type: 'number', default: 5 } }), returns: 'string', errors: Object.freeze(['query 为空时返回提示文本', '无匹配时返回固定提示文本']) }),
  mind_diary_write: Object.freeze({ params: Object.freeze({ content: { required: true, type: 'string', maxLength: 300 }, mood: { type: 'string', default: '平常' } }), returns: 'string', errors: Object.freeze(['内容不能为空', '单条日记 ≤300 字']) }),
  mind_diary_read: Object.freeze({ params: Object.freeze({ limit: { type: 'number', default: 10 } }), returns: 'string', errors: Object.freeze([]) }),
  mind_stats: Object.freeze({ params: Object.freeze({}), returns: 'string', errors: Object.freeze([]) }),
  mind_consolidate: Object.freeze({ params: Object.freeze({ abstract: { type: 'boolean', default: false } }), returns: 'string', errors: Object.freeze([]) }),
});
export function getLegacyToolManifest() { return LEGACY_TOOL_MANIFEST; }
export function assertLegacyToolDefs(toolDefs) {
  const names = toolDefs.map((d) => d.name);
  if (JSON.stringify([...names].sort()) !== JSON.stringify([...LEGACY_TOOL_NAMES].sort())) throw new Error('legacy tool names changed: ' + names.join(','));
  for (const def of toolDefs) {
    const m = LEGACY_TOOL_MANIFEST[def.name]; if (!m) continue;
    if (!def.parameters || def.parameters.type !== 'object') throw new Error('legacy tool schema missing: ' + def.name);
    if (!def.output || !def.output.schema || def.output.schema.type !== 'string') throw new Error('legacy tool output changed: ' + def.name);
    for (const [k, spec] of Object.entries(m.params)) {
      if (!def.parameters.properties || !def.parameters.properties[k]) throw new Error('legacy parameter missing: ' + def.name + '.' + k);
    }
  }
  return true;
}
