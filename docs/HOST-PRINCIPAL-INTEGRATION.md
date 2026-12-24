# 第一个检查点：宿主 Principal 注入与插件验签

## 当前宿主事实（已核查）

- DSH `@deepseek-ai/dsh-tools` 的 `ToolExecutionInput` 当前字段为 `callId/rootCallId/name/arguments/agent/parent/signal`，没有 `principal` 或宿主签名身份字段。
- DSHAPP `d72735e` 的 `EngineManager.kt` 启动引擎并启动文件命令信箱（bubble/logs/statusbar）；`profiles/<profile>/package.json` 装配 bundle；未发现通用 Principal 签发/注入接口。
- 因此，本仓库只实现 **Principal 验签与权限底座**；宿主签发/注入必须在宿主侧补齐，插件不持有私钥、不自行签发。

## 最小宿主扩展方案（优先插件化，不要求改 APK/卸载重装）

1. 宿主持有 Ed25519 私钥，在工具调用分发前签发短时 Principal token（规范见 `lib/principal.js` 与 `test/fixtures/principal-v1-test-vectors.json`）。
2. 宿主在工具执行上下文中增加 `principal` 字符串字段（或在宿主已有的 `tools/execute` waterfall 中由宿主受信任插件注入 `exec.principal`）。
3. 本插件 `lib/index.js` 读取 `exec.principal`，经 `lib/auth-gate.js` 验签并检查 `authority.json` 中角色/入口/主体/操作/海域权限；缺失/失效/重放均 fail-closed。
4. 公钥注册表与授权表由宿主/owner 写入 0600 文件：`$DSH_HOME/mind/security/principal-keys.json`、`$DSH_HOME/mind/security/authority.json`；strict reader 使用 O_NOFOLLOW、fstat、fd realpath 校验和同一 fd 读取，完整权限位必须为 0600（含 setuid/setgid/sticky 在内的特殊位必须为 0），owner/权限不符或无法验证即拒绝；nonce 记录由插件持久化（锁目录 fsync 失败 fail-closed）。
5. HTTP `/dsh-mind-sea/*` 接口也纳入 Principal 门禁：宿主必须在请求中注入 `x-dsh-principal` header；HTTP 无可信会话身份，只接受无 `sessionId` 的入口级 Principal；缺失/会话绑定/权限不足返回 401/403。
6. 后台巩固不是绕过权限的写入：`authority.json` 必须显式配置 `background` 内部 capability（`characterId/entryId/actorId`）并授予 `memory.consolidate` 与对应海域；未配置时后台任务拒绝执行。
7. Principal 默认最大 TTL 为 300 秒，宿主可通过 `maxTtlSec` 配置但不能无限期；`sessionId` 存在时必须等于实际 `exec.agent.id`，缺失时为入口级 Principal。
8. 普通 `memory.write` 不自动拥有 core 写入：HTTP `/node` 和 `mind_remember` 的 `level="core"` 需要独立 `memory.core.write`；来源由 Principal 主体推导，调用方伪造 `source` 直接拒绝，`actorId="owner"` 本身不等于授权，写入 owner 来源还必须拥有独立 `memory.source.owner` 权限；`/node` 默认等级改为 normal。
9. Nonce 锁改为无回收 gate 的候选文件协议：锁目录通过预先 chmod 0700 的临时目录原子 rename 首次发布（处理 mkdir/EEXIST 竞争与继承 setgid），后续严格校验完整 `07777` 权限位为 0700；每个进程以排他临时文件发布完整候选文件，分配单调 rank 后按 `(rank, token)` 选唯一持有者；持有者只删除自己的候选文件，死亡候选由 liveness 判定忽略并可清理，不移动或删除其他进程的新锁；锁目录、候选文件与 nonce 数据文件均走严格 0600/O_NOFOLLOW/owner/fstat/fd 路径校验，目录 fsync 失败 fail-closed。
10. Android 事件队列后续在宿主侧签发同一 Principal 或等价 capability，Node/Android 共用测试向量。

## 当前未完成

- 宿主侧签名器、Principal 注入字段/扩展插件尚不在本仓库范围内，尚未在真实 DSH/DSHAPP 中接线。
- 宿主侧 `x-dsh-principal` 注入/HTTP 前端适配尚未完成；当前无 header 时 HTTP 接口安全关闭（401）。
- Android Kotlin 端验签与事件队列接入待后续检查点。
