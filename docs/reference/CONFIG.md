# 配置项唯一真源表

> 生成物：改代码后跑 `node node_modules/tsx/dist/cli.mjs scripts/gen-config-doc.mjs --write`，别手改。
> 生成器 = `scripts/gen-config-doc.mjs`；断言 = `scripts/accept-config-doc.mjs`。

## 说明

- 三节分工：
  - **① 会话规则**：`DEFAULT_RULES` 的键，按声明顺序；落在 `chat.rules_json`，读取时经 `normalizeRules()` 归一化。
  - **② 全局设置**：`settings` 表的设置项。`ui.prefs` / `search.config` / `vision.config` / `video.config` / `imagegen.config` / `budget.daily` 是 JSON，子键逐行展开。
  - **③ 环境变量**：`process.env.<名字>` 的具名读取点（`process.env[...]` 动态下标不计），按名字字母序；默认值列写未设置时的口径。
- 四个列：
  - `键`：会话规则名 / 设置键 / 环境变量名。
  - `默认值`：没写进库、没设置时生效的值；`''` = 空字符串，`null` = 空。
  - `夹取范围`：`lo..hi` = 归一化后的闭区间；`无` = 没有数值夹取；`不小于 N` = 只有下限；`A / B / ...` = 白名单。
  - `真源位置`：`文件:行`，行号在生成时按源码算；会话规则另注夹取所在的 `brakes.ts` 行。

## ① 会话规则（DEFAULT_RULES，28 键）

| 键 | 默认值 | 夹取范围 | 真源位置 |
| --- | --- | --- | --- |
| speak_policy | mention | 无 | apps/server/src/core/types.ts:611 |
| mention_mode | exclusive | 无 | apps/server/src/core/types.ts:612 |
| pool_window | 10 | 1..200 | apps/server/src/core/types.ts:613；夹取 apps/server/src/core/brakes.ts:16 |
| pool_size | 2 | 1..8 | apps/server/src/core/types.ts:614；夹取 apps/server/src/core/brakes.ts:15 |
| pool_mode | once | 无 | apps/server/src/core/types.ts:615 |
| agent_can_pass | true | 无 | apps/server/src/core/types.ts:616 |
| gate_mode | llm | 无 | apps/server/src/core/types.ts:617 |
| summary_mode | inherit | 无 | apps/server/src/core/types.ts:618 |
| rules_mode | custom | 无 | apps/server/src/core/types.ts:619 |
| min_speakers | 0 | 0..5 | apps/server/src/core/types.ts:620；夹取 apps/server/src/core/brakes.ts:32 |
| max_speakers_per_round | 5 | 1..10 | apps/server/src/core/types.ts:621；夹取 apps/server/src/core/brakes.ts:17 |
| max_speaks_per_agent | 1 | 1..5 | apps/server/src/core/types.ts:623；夹取 apps/server/src/core/brakes.ts:28 |
| max_agent_chain | 2 | 0..10 | apps/server/src/core/types.ts:624；夹取 apps/server/src/core/brakes.ts:29 |
| maxAutoTurns | 6 | 1..50 | apps/server/src/core/types.ts:625；夹取 apps/server/src/core/brakes.ts:30 |
| poolBudget | 3 | 1..10 | apps/server/src/core/types.ts:626；夹取 apps/server/src/core/brakes.ts:31 |
| round_seed | 0 | 无 | apps/server/src/core/types.ts:627 |
| auto_continue | true | 无 | apps/server/src/core/types.ts:628 |
| cooldown_seconds | 30 | 0..3600 | apps/server/src/core/types.ts:629；夹取 apps/server/src/core/brakes.ts:33 |
| cooldown_max | 2 | 0..50 | apps/server/src/core/types.ts:630；夹取 apps/server/src/core/brakes.ts:34 |
| cooldown_scope | continue | 无 | apps/server/src/core/types.ts:631 |
| budget_max_tokens | 0 | 无 | apps/server/src/core/types.ts:632 |
| budget_max_cost | 0 | 无 | apps/server/src/core/types.ts:633 |
| safe_mode | false | 无 | apps/server/src/core/types.ts:635 |
| safe_mode_until | null | 无 | apps/server/src/core/types.ts:636 |
| safe_mode_reason | '' | 无 | apps/server/src/core/types.ts:637 |
| safe_mode_at | null | 无 | apps/server/src/core/types.ts:638 |
| model_tier | primary | 无 | apps/server/src/core/types.ts:640 |
| external_admin | false | 无 | apps/server/src/core/types.ts:652 |

## ② 全局设置（settings 表，54 键）

| 键 | 默认值 | 夹取范围 | 真源位置 |
| --- | --- | --- | --- |
| llm.turn_timeout_ms | 60000 | 0..3600000 | apps/server/src/core/limits.ts:13；夹取 apps/server/src/core/limits.ts:27 |
| llm.background_temperature | true | 无 | apps/server/src/core/limits.ts:66 |
| crypto.autolock_minutes | 30 | 5 / 10 / 30 / 60 / 0 | apps/server/src/core/autolock.ts:18 |
| ui.prefs.dmAutoCard | false | 无 | apps/server/src/core/prefs.ts:46 |
| ui.prefs.theme | light | 无 | apps/server/src/core/prefs.ts:47 |
| ui.prefs.costUnit | cny | 无 | apps/server/src/core/prefs.ts:48 |
| ui.prefs.toolCards | all | 无 | apps/server/src/core/prefs.ts:49 |
| search.config.enabled | false | 无 | apps/server/src/core/websearch.ts:45 |
| search.config.provider_id | null | 无 | apps/server/src/core/websearch.ts:46 |
| search.config.maxResults | 5 | 1..50 | apps/server/src/core/websearch.ts:47 |
| search.config.needContent | false | 无 | apps/server/src/core/websearch.ts:48 |
| search.config.maxCallsPerTurn | 3 | 不小于 1 | apps/server/src/core/websearch.ts:49 |
| search.config.timeoutMs | 20000 | 3000..120000 | apps/server/src/core/websearch.ts:50 |
| search.config.fetchMode | api | 无 | apps/server/src/core/websearch.ts:51 |
| search.config.localFetchForceDirect | false | 无 | apps/server/src/core/websearch.ts:52 |
| vision.config.mode | off | 无 | apps/server/src/core/vision.ts:64 |
| vision.config.inlinePerTurn | 4 | 1..50 | apps/server/src/core/vision.ts:65 |
| vision.config.windowTurns | 1 | 0 / 1 / 2 / 3 / 4 / 5 | apps/server/src/core/vision.ts:66 |
| vision.config.enabled | false | 无 | apps/server/src/core/vision.ts:67 |
| vision.config.provider_id | null | 无 | apps/server/src/core/vision.ts:68 |
| vision.config.model_id | null | 无 | apps/server/src/core/vision.ts:69 |
| vision.config.maxPerTurn | 3 | 1..50 | apps/server/src/core/vision.ts:70 |
| vision.config.prompt | '' | 无 | apps/server/src/core/vision.ts:71 |
| vision.config.maxTokens | 400 | 64..8192 | apps/server/src/core/vision.ts:72 |
| vision.config.timeoutMs | 30000 | 3000..300000 | apps/server/src/core/vision.ts:73 |
| vision.config.cacheLimit | 500 | 不小于 1 | apps/server/src/core/vision.ts:74 |
| vision.config.gifMaxFrames | 36 | 12 / 24 / 36 / 48 / 60（动态 GIF 分片雪碧图自适应抽帧最大帧数上限，硬顶 60） | apps/server/src/core/vision.ts:75 |
| video.config.mode | off | off / vlm / self / both | apps/server/src/core/video.ts:74 |
| video.config.provider_id | null | 无 | apps/server/src/core/video.ts:75 |
| video.config.model_id | null | 无 | apps/server/src/core/video.ts:76 |
| video.config.vlmStrategy | auto | auto / native / frames | apps/server/src/core/video.ts:77 |
| video.config.maxUploadBytes | 52428800 | 10485760..524288000 | apps/server/src/core/video.ts:78 |
| video.config.inlineMaxBytes | 15728640 | 2097152..104857600 | apps/server/src/core/video.ts:79 |
| video.config.inlineVideosPerTurn | 1 | 1..20 | apps/server/src/core/video.ts:80 |
| video.config.windowTurns | 1 | 0 / 1 / 2 / 3 / 4 / 5 | apps/server/src/core/video.ts:81 |
| video.config.keyframeCount | 6 | 2..32 | apps/server/src/core/video.ts:82 |
| video.config.keyframeMaxBytes | 262144 | 65536..2097152 | apps/server/src/core/video.ts:83 |
| video.config.maxPerTurn | 2 | 1..30 | apps/server/src/core/video.ts:84 |
| video.config.timeoutMs | 120000 | 15000..600000 | apps/server/src/core/video.ts:85 |
| video.config.maxTokens | 800 | 128..8192 | apps/server/src/core/video.ts:86 |
| video.config.prompt | '' | 0..4000 字符 | apps/server/src/core/video.ts:87 |
| video.config.cacheLimit | 300 | 10..2000 | apps/server/src/core/video.ts:88 |
| imagegen.config.enabled | false | 无 | apps/server/src/core/imagegen.ts:79 |
| imagegen.config.defaultModelKey | null | 无 | apps/server/src/core/imagegen.ts:80 |
| imagegen.config.timeoutMs | 90000 | 10000..300000 | apps/server/src/core/imagegen.ts:81 |
| imagegen.config.maxPerTurn | 2 | 1..4 | apps/server/src/core/imagegen.ts:82 |
| imagegen.config.maxPerDay | 20 | 0..500（任意已启用候选单价为 0 时不小于 1） | apps/server/src/core/imagegen.ts:83 |
| imagegen.config.candidates | [] | 0..16 条 | apps/server/src/core/imagegen.ts:84 |
| budget.daily.enabled | false | 无 | apps/server/src/core/daily-budget.ts:32 |
| budget.daily.globalDailyCostCny | 0 | 0..100000 | apps/server/src/core/daily-budget.ts:33 |
| budget.daily.byProviderCny | {} | 0..64 项，每项 0..100000 | apps/server/src/core/daily-budget.ts:34 |
| budget.daily.includeBackground | false | 无 | apps/server/src/core/daily-budget.ts:35 |
| budget.daily.unit | CNY | CNY / USD | apps/server/src/core/daily-budget.ts:36 |
| memory.core_limits | {"persona":800,"relation":2500,"rules":1500} | persona 1..4000，relation/rules 0..4000，总和 <= 8000 | apps/server/src/core/core-limits.ts:26；校验 apps/server/src/core/core-limits.ts:42 |

## ③ 环境变量（process.env，25 个）

| 键 | 默认值 | 夹取范围 | 真源位置 |
| --- | --- | --- | --- |
| APPDATA | 未设置时 configHome 回落 os.homedir()/AppData/Roaming（只对 Windows 生效） | 无 | apps/server/src/config.ts:39 |
| DATA_DIR | 未设置时 = appRoot()/data；相对路径按 appRoot() 解析 | 无 | apps/server/src/config.ts:54 |
| GOOGLE_APPLICATION_CREDENTIALS | 空（仅 Gemini adc_file 的 env 模式按此路径读取本机 ADC JSON） | 无 | apps/server/src/providers/google-auth.ts:475 |
| HOST | 127.0.0.1（局域网模式的绑定地址由 main.ts 现算） | 无 | apps/server/src/config.ts:124 |
| NODE_ENV | 未设置 = 非生产；只认 production 为生产 | 无 | apps/server/src/config.ts:125 |
| PODCHAT_DEBUG_TIMING | 关；非空即开 | 无 | apps/server/src/core/turn.ts:60 |
| PODCHAT_EXT_CREATE_DELAY_MS | 0（毫秒） | 无 | apps/server/src/api/ext.ts:1532 |
| PODCHAT_EXT_CREATE_HARD_CAP | 200（次/天） | 大于 0 且取整；否则回落 200 | apps/server/src/api/ext.ts:374 |
| PODCHAT_GREP_TIMEOUT_MS | 800（毫秒） | 大于 0；否则回落 800 | apps/server/src/core/grepfile.ts:33 |
| PODCHAT_GREP_TOTAL_MS | 20000（毫秒） | 大于 0；否则回落 20000 | apps/server/src/core/grepfile.ts:35 |
| PODCHAT_ISOLATED_TEST | 关；只认 1（测试隔离门禁，非 1 时忽略测试换票 URL 覆盖） | 无 | apps/server/src/providers/google-auth.ts:466 |
| PODCHAT_KEY_IN_DATA | 关；只认 1 | 无 | apps/server/src/config.ts:38 |
| PODCHAT_LAN_STRICT_LOOPBACK | 关；只认 1 | 无 | apps/server/src/api/routes/lan.ts:14 |
| PODCHAT_MOCK_CHUNK_MS | 0（毫秒） | 无 | apps/server/src/providers/mock.ts:238 |
| PODCHAT_MOCK_DELAY_MS | 0（毫秒） | 无 | apps/server/src/providers/mock.ts:190 |
| PODCHAT_NO_BROWSER | 开浏览器；只认 1 才不打开 | 无 | scripts/portable/launcher.mjs:268 |
| PODCHAT_NO_PROXY | 空（逗号分隔主机/后缀/IPv4 CIDR 豁免列表；默认不继承系统 NO_PROXY） | 无（仅支持 IPv4 CIDR，其余 / 项保守忽略并打一次性 WARN） | apps/server/src/core/outbound.ts:803 |
| PODCHAT_PDF_TIMEOUT_MS | 30000（毫秒） | 大于 0；否则回落 30000 | apps/server/src/core/pdftext.ts:32 |
| PODCHAT_PROXY | 空（直连；默认不继承系统 HTTP(S)_PROXY/ALL_PROXY，启动检测到系统变量会打迁移 WARN） | 仅认 http:// 或 https://，非法或 socks*:// 显式报错且不静默直连 | apps/server/src/core/outbound.ts:802 |
| PODCHAT_PROXY_DISABLE | 关；认 1 / true / yes / on（紧急全线直连闸，在代理校验前短路） | 无 | apps/server/src/core/outbound.ts:804 |
| PODCHAT_TEST | 关；只认 1 | 无 | apps/server/src/api/ext.ts:2678 |
| PODCHAT_TEST_OAUTH_TOKEN_URL | 空（仅 PODCHAT_ISOLATED_TEST=1 时生效，覆写 Google OAuth2 换票地址） | 无 | apps/server/src/providers/google-auth.ts:467 |
| PODCHAT_UTILITY_CIRCUIT_MS | 600000（毫秒） | 不小于 1000 | apps/server/src/core/utility.ts:32 |
| PORT | 2333 | 无 | apps/server/src/config.ts:117 |
| XDG_CONFIG_HOME | 未设置时 configHome 回落 os.homedir()/.config（非 Windows/macOS） | 无 | apps/server/src/config.ts:41 |
