# M1 Release

版本身份：`dsh-mind-sea`，M1 `1.2.1`；插件身份和宿主工具名保持不变，不自动安装、不迁移真实数据。

## 旧接口兼容清单（以原始 m1 源码为准）

- 工具：`mind_remember`、`mind_recall`、`mind_diary_write`、`mind_diary_read`、`mind_stats`、`mind_consolidate`。
- `mind_remember`: `text` 必填，`level` 仅 `normal|important`（默认 `normal`），`tags` 默认 `[]`，`source` 默认 `self`。
- `mind_recall`: `query` 必填，`top_n` 默认 5。
- `mind_diary_write`: `content` 必填，`mood` 省略时写 `平常`。
- `mind_diary_read`: `limit` 默认 10，读取 1..100。
- `mind_stats`: 无参数。
- `mind_consolidate`: `abstract` 默认 false。
- `mind_find` / `mind_read` 在原始 m1 的 `TOOL_OPERATIONS` 中预留，但原始 m1 没有实现/注册；本轮 M1 作为新增工具实现只读 chatlog 查询/读取，不把它们伪装成原 m1 已有接口。
- 旧数据模型：`mind/seas/<sea>/mind_graph.json`、`diary/riji.jsonl`、`state.json`、`profiles/*.md`、`config.json`、`bindings.json`。旧节点和日记读取不删除、不改写。

## 适配层与统一运行底座

- `lib/legacy-compat.js`：原始工具名、参数、默认值、返回类型和错误语义清单。
- `lib/memory-adapter.js`：把旧 `mind_graph` 节点只读映射为统一 `MemoryRecord`；无 `characterId/entryId` 或与当前上下文不匹配的记录标记为 `quarantine`，不创建第二套存储。旧工具写操作仍通过单一 `mind.js` 图存储。
- `lib/upgrade.js`：显式备份、校验、升级、回滚；不自动执行全量迁移，不修改源数据目录。升级目标保留密码学/模式 security 目录，写入 `.transition.json` 标记以支持重复升级幂等。
- `bin/mind-transition.mjs`：`scan`、`backup`、`verify`、`upgrade`、`rollback` 操作入口。

## 记录归属、隐私与 quarantine

- 所有 MemoryRecord 操作都会检查目标记录的 `characterId`、`entryId`、`privacyScope`、`status` 和 `version`；无归属旧记录不会被当前入口认领。
- 普通 read/find/recall/history/revise/archive/restore/forget/relations/relate/unlink/consolidate/export 均执行同一归属规则；跨入口、无归属、quarantine 和 restricted 记录默认拒绝。
- `relations` 只返回两端都可访问的边；`relate`/`unlink` 验证两端节点；consolidate 只处理当前身份可见的记录，不跨入口归档。
- 旧日记行没有归属元数据时保持隔离；新日记写入带 `characterId/entryId`。
- 原文柜（`mind_find`/`mind_read`）需要 `runtime/chatlog-ownership.json` 中可验证的会话归属；无归属会话不返回标题、路径、时间或内容，ref 会话也必须通过相同授权。
- 永久删除仅允许显式 `memory.admin`，普通 Plugin-Local 不可执行；HTTP `/node forget` 只归档并保留审计路径。

## 升级/回滚步骤（必须由 owner 显式执行）

1. `node bin/mind-transition.mjs scan --source <旧数据根>` 识别数据格式与计数/哈希。
2. `node bin/mind-transition.mjs backup --source <旧数据根> --backup-root <备份目录>`。
3. `node bin/mind-transition.mjs verify --backup <备份目录>` 校验文件大小和 SHA-256。
4. `node bin/mind-transition.mjs upgrade --source <旧数据根> --target <模式数据根> --backup-root <备份目录>`。
5. 检查 `.transition.json`、旧工具和旧数据读取；失败时执行：
   `node bin/mind-transition.mjs rollback --backup <本次备份目录> --target <模式数据根>`。
6. 回滚恢复旧数据副本；旧插件代码不能被假定为旧数据恢复，数据必须由备份校验后恢复。

## 运行模式和授权

- `lib/runtime-mode.js`：Test / Development / Production 模式；数据根分别为 `<DSH_HOME>/mind-modes/<mode>/`；模式目录要求真实目录、owner、`07777 == 0700`，路径解析拒绝路径穿越和符号链接逃逸。
- Test/Development 通过启动配置 `DSH_MIND_MODE` 选择；Production 需要宿主提供的可信 mode provider，当前插件没有该 provider 时失败关闭，D-07 真实宿主认证仍是外部依赖。
- 当前无宿主 mode provider 时，`apply()` 使用受限 Plugin-Local + legacy `$DSH_HOME/mind` 根目录运行普通读写/检索/日记/巩固；这不是 Host-Verified，也不会获得 owner/admin/core 权限。
- `lib/auth-context.js` 与 `lib/auth-gate.js`：AuthContext / Authorizer；工具、HTTP 和背景入口走同一授权决策；旧工具也经过门禁。
- 运行中修改模式/数据根：`getRuntimeMode()` 进程内固定，`configureMindDataRoot()` 拒绝切换。
- 授权拒绝、模式不匹配、数据隔离、quarantine、restricted、permissions version 等使用统一 `E_*` 错误码。

## 仍未实现/外部依赖

- D-07 Production 宿主 Principal 签发/可信注入：外部依赖，当前不能宣称生产认证可用。
- Android Kotlin 可靠通信队列、真实宿主集成：未实现。
- 原始 m1 没有 `mind_find/mind_read` 实现；本轮作为 M1 新增只读 chatlog 工具接入。
- 新 Memory 的完整共享/向量候选评估/全量增量迁移和 Android 真机验收仍需继续验证；当前已接入单一旧图底座、MemoryService、非破坏巩固、持久化本地向量索引和兼容 layering。
