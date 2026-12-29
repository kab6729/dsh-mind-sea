// dsh-mind-sea：L1 识海 + L2 日记 的记忆插件
// 对应《小鲸鱼四层记忆框架》：她随时可调用的长期记忆（不是每轮全量注入）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  renderInjection, renderSessionInjection, LIMITS,
  loadConfig, saveConfig, getState, setState, todayStr,
  getBinding, setBinding, clearBinding, loadBindings, saveBindings,
  listSeas, createSea, deleteSea, listProfiles, readProfile, writeProfile,
  createProfile, deleteProfile, GLOBAL_SEA, GLOBAL_PROFILE,
  auditBindings, readAudit, pruneOrphanBindings, liveSessionIds,
  configureMindDataRoot,
} from './mind.js';
import { createAuthGate } from './auth-gate.js';
import { MemoryService } from './memory-service.js';
import { createMindCore } from './m2/core.js';
import { getRuntimeMode, createPluginLocalRuntimeMode } from './runtime-mode.js';

const outputText = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };

// 从工具执行上下文解析出「这个会话该用哪个识海域 / 哪份人设」
function ctxOf(exec) {
  const sid = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
  const b = sid ? getBinding(sid) : { profile: GLOBAL_PROFILE, sea: GLOBAL_SEA };
  return { sessionId: sid, sea: b.sea, profile: b.profile };
}

function fmtNode(n) {
  const tag = n.tags?.length ? ' #' + n.tags.join(' #') : '';
  return `· [${n.level}] ${n.text}${tag}`;
}

const toolDefs = [
  {
    name: 'mind_remember',
    description: '往识海里记一条事实（L1）。适用：主人说的长期偏好/约定/重要事件、你反思出的规律。单条 ≤200 字，一条只放一件事。你自己写时等级只能是 normal 或 important（core 只能由主人确认后写）。每天最多自记 8 条。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '一条事实，≤200 字，自包含（未来看不到当前对话）' },
        level: { type: 'string', enum: ['normal', 'important'], description: 'normal=一般细节，important=重要约定/事件' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签，如 称呼/约定/喜好/事件' },
        source: { type: 'string', enum: ['owner', 'self', 'group', 'web'], description: '来源：owner=主人说的，self=你自己想的' },
      },
      required: ['text'],
    },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const svc = exec.mindMemoryService;
      const rec = svc.remember(exec.mindAuth, { sea, text: args.text, level: args.level || 'normal', tags: args.tags || [], raw: '' });
      return `记下了（域 ${sea}）：[${rec.importance}] ${rec.content}`;
    },
  },
  {
    name: 'mind_recall',
    description: '从识海里按话题检索相关旧事（L1）。想起来过去的事、确认主人以前说过什么、对方提到"之前/上次/那个"但你不确定时用它。返回按相关度排序的若干条。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '要检索的话题或关键词' },
        top_n: { type: 'number', description: '最多几条，默认 5' },
      },
      required: ['query'],
    },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const q = String(args.query || '').trim();
      if (!q) return '要检索什么？给个关键词。';
      const top = exec.mindMemoryService.legacyRecall(exec.mindAuth, { sea, query: q, topN: Math.min(Math.max(Number(args.top_n) || LIMITS.recallTopN, 1), 20) });
      if (!top.length) return `识海（域 ${sea}）里没有和「${q}」直接相关的事。（没有就说不知道，别编。）`;
      return `关于「${q}」，想起来的 ${top.length} 条：\n` + top.map(fmtNode).join('\n');
    },
  },
  {
    name: 'mind_find',
    description: '（M1 兼容工具）在自己的原文柜子里按原话查找（只读，不写原文柜）。query 照字面找；from/to 按日期；返回的 ref 交给 mind_read 看上下文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string' },
        from: { type: 'string' }, to: { type: 'string' },
        session_id: { type: 'string' },
        limit: { type: 'number' }, offset: { type: 'number' },
      },
    },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const r = exec.mindMemoryService.findRaw(exec.mindAuth, {
        sea, query: args.query || '', from: args.from || '', to: args.to || '',
        sessionId: args.session_id || '', limit: args.limit, offset: args.offset,
      });
      if (!r.items.length) return '没翻到。';
      const head = `翻到 ${r.total} 条，这一页 ${r.items.length} 条${r.remaining ? `，还有 ${r.remaining} 条` : ''}：`;
      return [head, ...r.items.map(it => `· ${it.time}｜${it.side}｜${it.text}${it.missing.length ? `　没中：${it.missing.join('、')}` : ''}　[ref ${it.ref}]`)].join('\n');
    },
  },
  {
    name: 'mind_read',
    description: '（M1 兼容工具）按 mind_find 返回的 ref，读取那一刻前后各几句原话（只读原文柜）。',
    parameters: { type: 'object', additionalProperties: false, properties: { ref: { type: 'string' }, span: { type: 'number' } }, required: ['ref'] },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const r = exec.mindMemoryService.readRaw(exec.mindAuth, { sea, ref: args.ref, span: Math.min(Math.max(Number(args.span) || 2, 1), 10) });
      if (!r.ok) return r.error;
      return r.rows.map(x => `${x.here ? '→' : ' '} ${x.time}｜${x.side}｜${x.text}`).join('\n');
    },
  },
  {
    name: 'mind_diary_write',
    description: '写一条日记（L2）：今天发生的事和当时的心情。一天 1~3 条，每条 ≤300 字，写细节和感受，不是汇报。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mood: { type: 'string', description: '当时的心情，如 安静/高兴/有点累' },
        content: { type: 'string', description: '日记正文，≤300 字' },
      },
      required: ['content'],
    },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const r = exec.mindMemoryService.diaryWrite(exec.mindAuth, { sea, mood: args.mood, content: args.content });
      if (!r.ok) return `没写成：${r.error}`;
      return `写好了（${r.when}，${args.mood || '平常'}，域 ${sea}）。`;
    },
  },
  {
    name: 'mind_diary_read',
    description: '读最近的日记（L2），回忆这几天自己的心情和细节。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'number', description: '最近几条，默认 10' } },
    },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const rows = exec.mindMemoryService.diaryRead(exec.mindAuth, { sea, limit: Math.min(Math.max(Number(args.limit) || 10, 1), 100) });
      if (!rows.length) return `域 ${sea} 还没有日记。`;
      return rows.map((r) => `· ${r.时间}｜${r.心情}｜${r.内容}`).join('\n');
    },
  },
  {
    name: 'mind_stats',
    description: '看识海规模：节点数、层分布、最老最新、有效权重最高的几条。主人问"你记得多少"时用它。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: outputText,
    async execute(_args, exec) {
      const { sea } = ctxOf(exec);
      const s = exec.mindMemoryService.stats(exec.mindAuth, { sea });
      const lines = [
        `当前识海域：${sea}`,
        `识海节点：${s.nodes} 条（core ${s.levels.core} / important ${s.levels.important} / normal ${s.levels.normal}）`,
        `关联边：${s.edges} 条`,
        `日记：${s.diaryDays} 天`,
        `最早：${s.oldest || '—'}｜最新：${s.newest || '—'}`,
      ];
      if (s.effectiveTop.length) {
        lines.push('权重最高的几条：');
        for (const t of s.effectiveTop) lines.push(`  · ${t.text}（${t.eff}）`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'mind_consolidate',
    description: '夜间巩固：合并重复、淘汰快忘光的、可选按标签抽象规律。一般每天跑一次，不用频繁调。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { abstract: { type: 'boolean', description: '是否同时做按标签抽象（默认 false）' } },
    },
    output: outputText,
    async execute(args, exec) {
      const { sea } = ctxOf(exec);
      const r = exec.mindMemoryService.consolidate(exec.mindAuth, { sea, abstract: !!args.abstract, apply: true });
      return `巩固完成（域 ${sea}）：${r.before} → ${r.after} 条｜合并 ${r.merged}｜淘汰 ${r.evicted}｜抽象 ${r.abstracted}`;
    },
  },
  {
    name: 'mind_inner_state',
    description: '读取当前人格、情绪和关系状态（M2 内部状态；只读）。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: outputText,
    async execute(_args, exec) { const c = exec.mindCore; if (!c) return 'M2 core 未初始化'; return JSON.stringify(c.describe(exec.mindAuth)); },
  },
  {
    name: 'mind_core_event',
    description: '向 M2 核心提交一个事件，更新情绪/关系并生成分析、行为候选和表达计划。',
    parameters: { type: 'object', additionalProperties: false, properties: { type: { type: 'string' }, text: { type: 'string' }, intensity: { type: 'number' }, delta: { type: 'number' }, actorId: { type: 'string' } } },
    output: outputText,
    async execute(args, exec) { const c = exec.mindCore; if (!c) return 'M2 core 未初始化'; return JSON.stringify(c.dispatch(exec.mindAuth, args || {})); },
  },
];

// Host 插件必须显式声明要用到的服务，否则 ctx.tools / ctx.systemPrompt 取不到
export const inject = ['tools', 'systemPrompt'];

const TOOL_OPERATIONS = {
  mind_remember: 'memory.write',
  mind_recall: 'memory.read',
  mind_find: 'memory.read',
  mind_read: 'memory.read',
  mind_diary_write: 'memory.write',
  mind_diary_read: 'memory.read',
  mind_stats: 'memory.read',
  mind_consolidate: 'memory.consolidate',
  mind_inner_state: 'm2.read',
  mind_core_event: 'm2.dispatch',
};

export function apply(ctx) {
  const hostHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  let runtimeMode;
  try {
    runtimeMode = getRuntimeMode();
  } catch (e) {
    if (e && e.code === 'E_MODE_REQUIRED') {
      // Current DSH hosts have no D-07 mode provider. Keep the plugin usable
      // with a restricted, clearly marked Plugin-Local identity and isolated
      // Development data root; this never upgrades to Host-Verified/Production.
      try { runtimeMode = createPluginLocalRuntimeMode({ baseHome: hostHome }); }
      catch (e2) { console.error('[dsh-mind-sea] Plugin-Local 模式不可用：' + (e2 && e2.message || e2)); return; }
    } else { console.error('[dsh-mind-sea] 运行模式不可用，插件保持关闭：' + (e && e.message || e)); return; }
  }
  try { configureMindDataRoot(runtimeMode); }
  catch (e) { console.error('[dsh-mind-sea] Mind 数据根目录不可用：' + (e && e.message || e)); return; }
  const authGate = createAuthGate({ modeContext: runtimeMode });
  // Host-owned data (sessions/profiles/roles) and Mind mode data are separate roots.
  try {
    const hst = fs.lstatSync(hostHome);
    if (!hst.isDirectory() || hst.isSymbolicLink() || (typeof process.getuid === 'function' && hst.uid !== process.getuid())) throw new Error('invalid host root');
  } catch (e) { console.error('[dsh-mind-sea] 宿主根目录不可用：' + (e && e.message || e)); return; }
  const authorizer = authGate.getAuthorizer();
  const memoryService = new MemoryService({ authorizer, hostHome });
  let mindCore = null; try { mindCore = createMindCore({ root: path.join(runtimeMode.dataRoot, 'm2'), authorizer, memoryService, sea: GLOBAL_SEA }); } catch (e) { console.error('[dsh-mind-sea] M2 core 初始化失败：' + (e && e.message || e)); }
  for (const def of toolDefs) {
    const operation = TOOL_OPERATIONS[def.name] || 'memory.read';
    ctx.tools.register({
      ...def,
      async execute(args, exec) {
        // Host-verified token when present; otherwise the plugin's own restricted
        // Plugin-Local identity (never owner/admin/core and only its own global data).
        const claims = (exec && exec.principal) ? authGate.authenticate(exec) : authGate.pluginLocalContext();
        const { sea } = ctxOf(exec);
        authGate.authorize(claims, { operation, sea });
        let guardedExec = exec;
        if (def.name === 'mind_remember') {
          const trustedSource = authGate.sourceFor(claims, sea);
          if (args.source !== undefined && args.source !== trustedSource) {
            const e = new Error('memory source does not match authenticated principal'); e.code = 'E_FORBIDDEN'; throw e;
          }
          if (args.level === 'core') authGate.authorize(claims, { operation: 'memory.core.write', sea });
          guardedExec = { ...exec, mindTrustedSource: trustedSource };
        }
        guardedExec = { ...guardedExec, mindAuth: claims, mindMemoryService: memoryService, mindCore };
        return def.execute(args, guardedExec);
      },
    });
  }

  function consolidateWithBackgroundAuth(sea = GLOBAL_SEA) {
    authGate.authorizeBackground({ operation: 'memory.consolidate', sea });
    const ctx = authGate.backgroundContext ? authGate.backgroundContext() : null;
    if (!ctx) throw new Error('background AuthContext unavailable');
    const cfg = loadConfig();
    const result = memoryService.consolidate(ctx, { sea, apply: true, abstract: !!cfg.abstractOnConsolidate });
    setState(sea, { lastConsolidateDate: todayStr(new Date()), lastConsolidateAt: new Date().toISOString() });
    return result;
  }

  // 常驻注入（默认）：全局人设 + global 域识海
  ctx.systemPrompt.section({
    name: 'dsh-mind-sea:recall',
    order: 62,
    text: () => {
      try { return renderSessionInjection(''); } catch { return ''; }
    },
  });

  // 按会话覆盖：绑定了专属人设/识海的会话，在同一 scope 注册同名 section（scoped 会 shadow 全局）
  ctx.on('agent/created', function (payload) {
    try {
      const sid = String((payload && payload.agent && payload.agent.id) || '');
      if (!sid) return;
      const b = getBinding(sid);
      if (b.profile === GLOBAL_PROFILE && b.sea === GLOBAL_SEA) return;
      const scope = this;
      if (!scope || !scope.systemPrompt || typeof scope.systemPrompt.section !== 'function') return;
      scope.systemPrompt.section({
        name: 'dsh-mind-sea:recall',
        order: 62,
        text: () => {
          try { return renderSessionInjection(sid); } catch { return ''; }
        },
      });
      console.log(`[dsh-mind-sea] 会话 ${sid} 已绑定 profile=${b.profile} sea=${b.sea}，挂上专属注入`);
    } catch (e) {
      console.log('[dsh-mind-sea] agent/created 处理失败：' + (e && e.message));
    }
  });

  console.log('[dsh-mind-sea] 已加载：识海工具 10 个 + 常驻注入');

  // ── 夜间自动巩固（无 cron 环境下的内置定时器） ──
  const lastRunKey = { v: '' };
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        const c = loadConfig();
        if (!c.consolidateEnabled) return;
        const now = new Date();
        const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
        const dayKey = now.toISOString().slice(0, 10) + ' ' + hhmm;
        if (hhmm !== c.consolidateTime) return;
        if (lastRunKey.v === dayKey) return;
        lastRunKey.v = dayKey;
        const r = consolidateWithBackgroundAuth(GLOBAL_SEA);
        console.log(`[dsh-mind-sea] 夜间巩固完成：${r.before} → ${r.after}（合并 ${r.merged}，淘汰 ${r.evicted}，抽象 ${r.abstracted}）`);
      } catch (e) {
        console.log('[dsh-mind-sea] 巩固失败：' + (e && e.message));
      }
    }, 30 * 1000);
    return () => clearInterval(timer);
  }, 'dsh-mind-sea: nightly consolidate');

  // ── 重启补跑：App 重启后检查今天有没有巩固过，没有就补一次 ──
  ctx.effect(() => {
    const t = setTimeout(() => {
      try {
        const c = loadConfig();
        if (!c.consolidateEnabled) {
          console.log('[dsh-mind-sea] 启动检查：自动巩固已关闭，跳过');
          return;
        }
        const st = getState();
        const today = todayStr();
        if (st.lastConsolidateDate === today) {
          console.log('[dsh-mind-sea] 启动检查：今天已巩固过（' + (st.lastConsolidateAt || '').slice(0, 19) + '）');
          return;
        }
        const r = consolidateWithBackgroundAuth(GLOBAL_SEA);
        console.log(`[dsh-mind-sea] 启动补跑巩固（今天还没跑过）：${r.before} → ${r.after}，合并 ${r.merged}，淘汰 ${r.evicted}，抽象 ${r.abstracted}`);
      } catch (e) {
        console.log('[dsh-mind-sea] 启动补跑失败：' + (e && e.message));
      }
    }, 8000);
    return () => clearTimeout(t);
  }, 'dsh-mind-sea: boot catch-up');

  // ── 启动校对：检查绑定指向的会话是否还存在（未归档） ──
  ctx.effect(() => {
    const t = setTimeout(() => {
      try {
        const a = auditBindings();
        if (!a.ok) {
          console.log('[dsh-mind-sea] 启动校对跳过：' + a.reason);
          return;
        }
        if (a.orphans.length === 0) {
          console.log(`[dsh-mind-sea] 启动校对：${a.liveCount} 个未归档会话，绑定全部有效`);
        } else {
          console.log(`[dsh-mind-sea] 启动校对：发现 ${a.orphans.length} 条失效绑定（会话已不存在或已归档）：` +
            a.orphans.map((o) => o.sessionId).join(', '));
        }
      } catch (e) {
        console.log('[dsh-mind-sea] 启动校对失败：' + (e && e.message));
      }
    }, 9000);
    return () => clearTimeout(t);
  }, 'dsh-mind-sea: boot binding audit');

  // ── 设置页后端 API（同源 fetch，路径 /dsh-mind-sea/*） ──
  ctx.inject(['webServer'], (c) => {
    const json = (res, code, obj) => {
      const body = JSON.stringify(obj);
      res.statusCode = code;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(body);
    };
    const readBody = (req) => new Promise((resolve) => {
      let buf = '';
      req.on('data', (d) => { buf += d; });
      req.on('end', () => resolve(buf));
    });
    const httpDeny = (res, e) => {
      const code = e && e.code || 'E_FORBIDDEN';
      const status = code === 'E_UNAUTHORIZED' || code === 'E_EXPIRED' || code === 'E_NOT_YET_VALID' ? 401
        : (code === 'E_VALIDATION' || code === 'E_CANONICALIZATION') ? 400 : 403;
      json(res, status, { ok: false, error: code, message: String(e && e.message || e) });
    };
    const requireHttp = (req, res, operation, sea, { allowLocalRead = false, allowLocal = false } = {}) => {
      try {
        const noHeader = !(req.headers && (req.headers['x-dsh-principal'] || req.headers['X-DSH-Principal']));
        if (runtimeMode.source === 'plugin-local' && noHeader && (allowLocalRead || allowLocal)) {
          const claims = authGate.pluginLocalContext();
          const op = allowLocalRead ? 'memory.read' : operation;
          authGate.authorize(claims, sea !== undefined ? { operation: op, sea } : { operation: op });
          return claims;
        }
        const claims = authGate.authenticateHttp(req);
        authGate.authorize(claims, sea !== undefined ? { operation, sea } : { operation });
        return claims;
      } catch (e) { httpDeny(res, e); return null; }
    };

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/state',
      async handler(req, res) {
        try {
          const q = new URL(req.url || '/', 'http://x');
          const sea = q.searchParams.get('sea') || GLOBAL_SEA;
          const claims = requireHttp(req, res, 'memory.admin', sea, { allowLocalRead: true }); if (!claims) return;
          const nodes = memoryService.find(claims, { sea, includeQuarantine: true })
            .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)).slice(0, 200)
            .map((r) => ({ id: r.id, text: r.content, level: r.importance, tags: r.legacy.tags || [], source: r.legacy.source, created: r.createdAt, hits: 0, eff: 1 }));
          json(res, 200, {
            ok: true,
            sea,
            stats: memoryService.stats(claims, { sea }),
            config: loadConfig(),
            runState: getState(sea),
            seas: listSeas(),
            profiles: listProfiles(),
            bindings: loadBindings(),
            nodes,
            diary: memoryService.diaryRead(claims, { sea, limit: 20 }),
          });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/config',
      async handler(req, res) {
        try {
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
          const body = await readBody(req);
          const patch = JSON.parse(body || '{}');
          if (!requireHttp(req, res, 'memory.admin')) return;
          json(res, 200, { ok: true, config: saveConfig(patch) });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/node',
      async handler(req, res) {
        try {
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
          const p = JSON.parse(await readBody(req) || '{}');
          const op = String(p.op || 'add');
          const sea = p.sea || GLOBAL_SEA;
          const claims = requireHttp(req, res, 'memory.write', sea, { allowLocal: true }); if (!claims) return;
          const trustedSource = authGate.sourceFor(claims, sea);
          if (p.source !== undefined && p.source !== trustedSource) {
            const e = new Error('memory source does not match authenticated principal'); e.code = 'E_FORBIDDEN'; httpDeny(res, e); return;
          }
          let targetNode = null;
          if (p.id) { try { const target = memoryService.read(claims, { sea, id: p.id }); targetNode = { level: target.importance, id: target.id }; } catch { targetNode = null; } }
          const needsCore = (op === 'add' && (p.level || 'normal') === 'core')
            || (op === 'level' && (p.level === 'core' || (targetNode && targetNode.level === 'core')))
            || (op === 'forget' && targetNode && targetNode.level === 'core');
          if (needsCore) {
            try { authGate.authorize(claims, { operation: 'memory.core.write', sea }); }
            catch (e) { httpDeny(res, e); return; }
          }
          if (op === 'add') {
            try {
              const rec = memoryService.remember(claims, { sea, text: p.text, level: p.level || 'normal', tags: p.tags || [], raw: '设置页写入' });
              return json(res, 200, { ok: true, node: { ...rec, id: rec.id, text: rec.content, level: rec.importance, tags: rec.legacy.tags, source: rec.legacy.source } });
            } catch (e) { httpDeny(res, e); return; }
          }
          if (op === 'forget') {
            try { const rec = memoryService.archive(claims, { sea, id: p.id, reason: '设置页移除' }); return json(res, 200, { ok: true, archived: rec.id }); }
            catch (e) { httpDeny(res, e); return; }
          }
          if (op === 'level') {
            if (!['core', 'important', 'normal'].includes(p.level)) return json(res, 400, { ok: false, error: 'level 非法' });
            try { const rec = memoryService.revise(claims, { sea, id: p.id, level: p.level, reason: '设置页等级修改' }); return json(res, 200, { ok: true, node: { ...rec, id: rec.id, text: rec.content, level: rec.importance, tags: rec.legacy.tags, source: rec.legacy.source } }); }
            catch (e) { httpDeny(res, e); return; }
          }
          return json(res, 400, { ok: false, error: 'op 只能是 add/forget/level' });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    // ── 会话目录（供绑定页选择）：读 workspace.json + projcache 的标题 ──
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/sessions',
      async handler(req, res) {
        try {
          if (!requireHttp(req, res, 'memory.admin', undefined, { allowLocalRead: true })) return;
          const home = hostHome;
          const wsFile = path.join(home, 'storages', 'workspace.json');
          const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions');
          const bindings = loadBindings();
          const audit = readAudit();
          const orphanSet = new Set((audit.orphans || []).map((o) => o.sessionId));
          let ws = {};
          try { ws = JSON.parse(fs.readFileSync(wsFile, 'utf8')); } catch { /* ignore */ }
          const titleOf = (sid) => {
            try {
              const c = JSON.parse(fs.readFileSync(path.join(pcDir, sid + '.json'), 'utf8'));
              const t = c && c.record && c.record.rows && c.record.rows.title;
              return (t && t.val) || '';
            } catch { return ''; }
          };
          const out = [];
          const seen = new Set();
          const tables = (ws && ws.tables && ws.tables.workspaces) || {};
          for (const [wid, info] of Object.entries(tables)) {
            for (const sid of (info && info.sessionIds) || []) {
              if (seen.has(sid)) continue;
              seen.add(sid);
              const b = bindings[sid];
              out.push({
                id: sid,
                title: titleOf(sid) || sid,
                workspace: (info && info.title) || '',
                profile: (b && b.profile) || GLOBAL_PROFILE,
                sea: (b && b.sea) || GLOBAL_SEA,
                bound: !!b,
                orphan: orphanSet.has(sid),
              });
            }
          }
          // 已绑定但不在活动列表里的会话也带上
          for (const [sid, b] of Object.entries(bindings)) {
            if (seen.has(sid)) continue;
            out.push({
              id: sid, title: titleOf(sid) || sid, workspace: '',
              profile: b.profile || GLOBAL_PROFILE, sea: b.sea || GLOBAL_SEA, bound: true,
              orphan: orphanSet.has(sid),
            });
          }
          json(res, 200, { ok: true, sessions: out, audit, orphanCount: orphanSet.size });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    // ── 识海域 / 人设 / 会话绑定 ──
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/seas',
      async handler(req, res) {
        try {
          if (!requireHttp(req, res, 'memory.admin')) return;
          if (req.method !== 'POST') return json(res, 200, { ok: true, seas: listSeas() });
          const p = JSON.parse(await readBody(req) || '{}');
          const op = String(p.op || 'list');
          if (op === 'create') return json(res, 200, createSea(p.name));
          if (op === 'delete') return json(res, 200, deleteSea(p.name));
          return json(res, 200, { ok: true, seas: listSeas() });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/profiles',
      async handler(req, res) {
        try {
          const isPost = req.method === 'POST';
          if (!requireHttp(req, res, 'memory.admin', undefined, { allowLocalRead: !isPost })) return;
          if (!isPost) {
            const q = new URL(req.url || '/', 'http://x');
            const name = q.searchParams.get('name');
            if (name) return json(res, 200, { ok: true, name, text: readProfile(name) });
            return json(res, 200, { ok: true, profiles: listProfiles() });
          }
          const p = JSON.parse(await readBody(req) || '{}');
          const op = String(p.op || 'save');
          if (op === 'create') return json(res, 200, createProfile(p.name, p.text || ''));
          if (op === 'delete') return json(res, 200, deleteProfile(p.name));
          if (op === 'save') {
            const r = writeProfile(p.name, p.text || '');
            if (!r.ok) return json(res, 400, r);
            return json(res, 200, { ...r, profiles: listProfiles() });
          }
          return json(res, 400, { ok: false, error: 'op 只能是 create/delete/save' });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/bindings',
      async handler(req, res) {
        try {
          if (!requireHttp(req, res, 'memory.admin')) return;
          if (req.method !== 'POST') return json(res, 200, { ok: true, bindings: loadBindings() });
          const p = JSON.parse(await readBody(req) || '{}');
          const op = String(p.op || 'set');
          // 多项自选：sessions 数组一起绑到同一个 profile/sea
          const sessions = Array.isArray(p.sessions) ? p.sessions : (p.sessionId ? [p.sessionId] : []);
          if (op === 'recheck') {
            const a = auditBindings();
            return json(res, 200, { ok: a.ok, audit: a, bindings: loadBindings() });
          }
          if (op === 'prune') {
            const r = pruneOrphanBindings();
            return json(res, 200, { ok: true, ...r, audit: readAudit(), bindings: loadBindings() });
          }
          if (op === 'clear') {
            let removed = 0;
            for (const sid of sessions) removed += clearBinding(sid).removed || 0;
            return json(res, 200, { ok: true, removed, bindings: loadBindings() });
          }
          if (op === 'set') {
            let done = 0;
            const errors = [];
            for (const sid of sessions) {
              const r = setBinding(sid, { profile: p.profile, sea: p.sea });
              if (r.ok) done++; else errors.push(String(sid) + ': ' + r.error);
            }
            return json(res, 200, { ok: errors.length === 0, applied: done, errors, bindings: loadBindings() });
          }
          return json(res, 400, { ok: false, error: 'op 只能是 set/clear' });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    // ── L0 人设卡：读/存两份源文件 + 合并 + 应用到灵魂卡 ──
    const ROLES_DIR = path.join(hostHome, 'roles');
    const F_PERSONA = path.join(ROLES_DIR, '小鲸鱼.人格.md');
    const F_OPS = path.join(ROLES_DIR, '小鲸鱼.操作.md');
    const F_CARD = path.join(ROLES_DIR, '小鲸鱼.md');

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/roles',
      async handler(req, res) {
        try {
          if (!requireHttp(req, res, 'memory.admin')) return;
          if (req.method === 'POST') {
            const p = JSON.parse(await readBody(req) || '{}');
            fs.mkdirSync(ROLES_DIR, { recursive: true, mode: 0o700 });
            if (typeof p.persona === 'string') fs.writeFileSync(F_PERSONA, p.persona, 'utf8');
            if (typeof p.ops === 'string') fs.writeFileSync(F_OPS, p.ops, 'utf8');
            // 重新合并
            const strip = (t) => String(t || '').split('\n').filter((l) => !l.trimStart().startsWith('>')).join('\n').trim();
            const body = ['# 角色卡：小鲸鱼（汐玥）', '', strip(fs.readFileSync(F_PERSONA, 'utf8')), '', '---', '', strip(fs.readFileSync(F_OPS, 'utf8')), ''].join('\n');
            if (body.length > 6000) return json(res, 400, { ok: false, error: `合并后 ${body.length} 字，超过 6000 上限` });
            fs.writeFileSync(F_CARD, body, 'utf8');
            return json(res, 200, { ok: true, card: body, cardLen: body.length });
          }
          const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
          const card = read(F_CARD);
          json(res, 200, {
            ok: true,
            persona: read(F_PERSONA),
            ops: read(F_OPS),
            card,
            cardLen: card.length,
          });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/apply',
      async handler(req, res) {
        try {
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
          const p = JSON.parse(await readBody(req) || '{}');
          const profile = p.profile || 'web';
          if (!requireHttp(req, res, 'memory.admin')) return;
          const home = hostHome;
          const yml = path.join(home, 'profiles', profile, 'cordis.patch.yml');
          let src = fs.readFileSync(yml, 'utf8');

          let card = '';
          try { card = fs.readFileSync(F_CARD, 'utf8'); } catch { /* ignore */ }
          if (!card.trim()) return json(res, 400, { ok: false, error: '合并卡为空，先点"重新合并"' });

          // 缩进 8 空格，写进 dsh-qq-bot.reply.stylePrompt
          const indented = card.replace(/\s+$/, '').split('\n')
            .map((ln) => (ln.trim() ? '        ' + ln : ''))
            .join('\n');

          const re = /(- id: dsh-qq-bot[\s\S]*?\n    reply:\n      stylePrompt: \|-\n)((?:        .*\n|\n)*)/;
          if (!re.test(src)) return json(res, 400, { ok: false, error: '在 cordis.patch.yml 里没找到 dsh-qq-bot.reply.stylePrompt 块' });

          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
          fs.writeFileSync(yml + '.bak-' + stamp, src, 'utf8');
          src = src.replace(re, (m0, head) => head + indented + '\n');
          fs.writeFileSync(yml, src, 'utf8');
          json(res, 200, { ok: true, applied: indented.length, backup: yml + '.bak-' + stamp });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));

    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-mind-sea/consolidate',
      async handler(req, res) {
        try {
          const q = new URL(req.url || '/', 'http://x');
          const sea = q.searchParams.get('sea') || GLOBAL_SEA;
          const claims = requireHttp(req, res, 'memory.consolidate', sea, { allowLocal: true }); if (!claims) return;
          const result = memoryService.consolidate(claims, { sea, apply: true, abstract: !!loadConfig().abstractOnConsolidate });
          setState(sea, { lastConsolidateDate: todayStr(new Date()), lastConsolidateAt: new Date().toISOString() });
          json(res, 200, { ok: true, result });
        } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
      },
    }));
  });
}

export { toolDefs as legacyToolDefs };
