# 第一个检查点：宿主 Principal 注入与插件验签

## 当前宿主事实（已核查）

- DSH `@deepseek-ai/dsh-tools` 的 `ToolExecutionInput` 当前字段为 `callId/rootCallId/name/arguments/agent/parent/signal`，没有 `principal` 或宿主签名身份字段。
- DSHAPP `d72735e` 的 `EngineManager.kt` 启动引擎并启动文件命令信箱（bubble/logs/statusbar）；`profiles/<profile>/package.json` 装配 bundle；未发现通用 Principal 签发/注入接口。
- 因此，本仓库只实现 **Principal 验签与权限底座**；宿主签发/注入必须在宿主侧补齐，插件不持有私钥、不自行签发。

## 最小宿主扩展方案（优先插件化，不要求改 APK/卸载重装）

1. 宿主持有 Ed25519 私钥，在工具调用分发前签发短时 Principal token（规范见 `lib/principal.js` 与 `test/fixtures/principal-v1-test-vectors.json`）。
2. 宿主在工具执行上下文中增加 `principal` 字符串字段（或在宿主已有的 `tools/execute` waterfall 中由宿主受信任插件注入 `exec.principal`）。
3. 本插件 `lib/index.js` 读取 `exec.principal`，经 `lib/auth-gate.js` 验签并检查 `authority.json` 中角色/入口/主体/操作/海域权限；缺失/失效/重放均 fail-closed。
4. 公钥注册表与授权表由宿主/owner 写入 0600 文件：`$DSH_HOME/mind/security/principal-keys.json`、`$DSH_HOME/mind/security/authority.json`；nonce 记录由插件持久化。
5. Android 事件队列后续在宿主侧签发同一 Principal 或等价 capability，Node/Android 共用测试向量。

## 当前未完成

- 宿主侧签名器、Principal 注入字段/扩展插件尚不在本仓库范围内，尚未在真实 DSH/DSHAPP 中接线。
- HTTP 设置页接口尚未纳入本 Principal 门禁（旧插件遗留接口，后续检查点处理）。
- Android Kotlin 端验签与事件队列接入待后续检查点。
