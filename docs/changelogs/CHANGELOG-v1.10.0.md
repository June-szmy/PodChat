# CHANGELOG v1.10.0（2026-12-13）

> 版本：**v1.10.0** / schema **v14（不变）**
> 设计定稿：[`../design/20261213/DESIGN-20261213-r2b-residue-recover-draft.md`](../design/20261213/DESIGN-20261213-r2b-residue-recover-draft.md)（v5.1 定稿）
> 评审采纳表：[`../reviews/20261213/REVIEW-20261213-r2b-residue-recover.md`](../reviews/20261213/REVIEW-20261213-r2b-residue-recover.md)（小克 / 小白 5 轮评审，2/2 答「能」，阻塞项 0）
> 六月原话：「起下一轮 R2b 吧，到时候你和小克小白讨论就好」/「按1来吧，做完再commit。没别的问题可以开工了」
by 知鱼 · 生成于 2026-12-13 19:28

## 1. 一句话

R2b 工具调用残渣解析恢复执行与通用审计写入器：**逐 provider 显式开启后，用手写 O(N) 线性扫描器把中转网关吐入正文的 GLM 工具模板解析为仅限 L0 零费用只读工具（9 个）调用并执行、强制走非空文本回灌继续当前 turn**；遇非白名单、参数不合规、超恢复上限或回灌后中转 HTTP 400/422 均安全降级切净留痕；同时在 `core/audit.ts` 补通用审计写入器落地 `data/audit/residue.jsonl`，并在「设置 → 供应商」表单补齐开关复选框。

## 2. 逐项（病灶 → 改法 → 边界）

### 2.1 `core/audit.ts` 通用审计写入器与 `residue.jsonl` 通道（批 1，补齐 R1 遗留）

- **病灶**：`core/audit.ts` 此前只有读侧且写死 `data/audit/files.jsonl`，R1 的连续 3 次残渣告警只能打 `console.warn`，无法落盘审计；而 `files.jsonl` 被 `publish.ts` / `shared.ts` 与前端文件审计面板消费，不能混入非文件事件。
- **改法**：
  - `apps/server/src/core/audit.ts` 新增 `createAuditWriter(filename, opts?)` 工厂（动态读 `dataDir()`、内存队列 + 单串行刷盘锁 + 10MB 轮转带递增序号防同毫秒重名覆盖 + 内部 `try/catch` 兜底），导出 `logResidueAudit()` / `flushResidueAudit()` 写入独立文件 `data/audit/residue.jsonl`。
  - `queryAudit` 支持可选 `channel?: 'files' | 'residue'`（默认 `'files'`，严格白名单映射文件名）；`GET /api/audit` 透传 `?channel=`，非法值返回 `400 INVALID_AUDIT_CHANNEL`。
  - `apps/server/src/core/turn.ts` 在连续残渣跨过阈值（`residueStreak === 3`）时写入 `op: 'residue_alert'` 审计行（仅跨 3 那一次写，第 4 次不重复写，正常回复归零后重计）；凡触发恢复尝试的轮次均写入 `op: 'residue_recover'` 审计行。
- **边界**：不改动 `files.ts` / `extaudit.ts` 既有写入器；默认 `GET /api/audit` 行为与现行一致。

### 2.2 线性扫描残渣解析器（`core/residue.ts` + `core/residue-recover.ts`，批 2）

- **病灶**：不规范中转（如 GLM 链路）未将原生函数调用解析成 `tool_calls`，直接把 `<arg_key>/<arg_value>` 模板当正文吐出；此前 `stripToolResidue` 只挡不执行，导致模型无法拿到工具结果完成回答。
- **改法**：
  - `core/residue.ts` 抽出并导出共用纯函数 `buildCodeMask`、`findFirstMarker`、`splitResiduePrefix`，`stripToolResidue` 与解析器共用同一份代码区豁免与安全前缀裁切逻辑。
  - 新建 `apps/server/src/core/residue-recover.ts`，手写 O(N) 游标线性扫描器 `parseToolResidue(input, allowedTools, hopIndex)`：
    - 仅认 GLM `<arg_key>/<arg_value>` 的形态 A（无 `<tool_call>` 开头，至少 1 对参数）与形态 B（带 `<tool_call>` 包装，允许零参）；不解析未实测的 `<tool_call>{json}</tool_call>` 与 `text-protocol` `<tool>` 块；
    - 硬拒重复 `<arg_key>`、参数值内含任意 `RESIDUE_MARKERS`、块后尾随非空白/多余闭合标签、单跳超过 `MAX_RECOVER_CALLS_PER_HOP = 4` 块；
    - **双闸白名单**：工具名须同时在 `RECOVER_READONLY_ZERO_COST`（仅 L0 9 个零费只读：`memory_search` / `memory_grep` / `read_file` / `stat` / `list_dir` / `list_stickers` / `search_files` / `grep_file` / `read_attachment`）且在本轮 `toolsForNative` 中；L1 计费只读（`web_search` / `web_fetch` / `view_image`）与 L2 写删发消息（9 个）全部拒恢复；
    - 严格按目标工具 `parameters` schema 做必填、拒未知键、类型 Coercion（`string` ≤ 4096 + `enum`、`number`/`integer` 仅认非空有限数字串、`boolean` 仅认 `'true'`/`'false'`）。任一条不过则整跳拒绝并退回既有 `stripToolResidue` 切净留痕。

### 2.3 `runToolLoop` 恢复状态机、强制文本回灌与 400/422 降级（`core/turn/{types,tool-loop}.ts` + `core/turn.ts`）

- **四条件触发**：仅当 `providerRow.extra?.residueRecover === true` ∧ `toolMode === 'native'` ∧ 本跳原生 `toolCalls.length === 0` ∧ 命中非代码区残渣时尝试解析恢复。
- **预算与硬上限**：恢复跳计入 `toolRound`（受 `allowRounds()` 约束，终因 `tool_budget`），另设单轮硬上限 `MAX_RECOVER_ROUNDS = 2`（终因 `recover_limit`）。
- **强制非空文本回灌**：恢复跳无视 `useNativeToolRole`，强制经由 `pushTextFeedback()` 走文本回灌且 `assistant.content` 取 `text.trim() || '（我调用了工具，结果见下一条）'`；每跳开头显式复位 `hopWasRecovered = false`，原生跳与恢复跳交替互不干扰；`if (useNativeToolRole)` 与 `if (!useNativeToolRole)` 字面保持原样以保住 `accept-turn-role`。
- **`catch (e)` 顺位与 E1 降级**：`0) AbortError 透传` → `1) 可识别 maxTokensLimit 降档一次（保留 lastHopWasRecovered）` → `2) E1 降级：lastHopWasRecovered && status ∈ {400, 422}`（不设 0 输出门槛，抢在带图 4xx 去图重试与省电 404 之前短路），零重试收束，落 `status: 'done'`，保留安全前缀或已吐部分正文切净结果，并在 `body.trace` 统一写入可见人话「残渣恢复回灌被网关拒绝（HTTP 400/422），已切净留痕，未重试」。
- **落库留痕**：`body.tool_residue.recovered` 记录 `{ attempts, executed, tools, outcome, reason?, httpStatus? }`；恢复成功且末跳正文干净时不禁用 `spoken_breaks`，但仍计入进程内 `residueStreakMap`（网关未解析 `tool_calls` 的系统性故障仍可见）。

### 2.4 设置页供应商开关（`components/settings/{shared.tsx,ProvidersTab.tsx}`）

- 在「设置 → 供应商」编辑表单新增复选框「尝试恢复工具调用残渣（仅只读工具，供不规范中转使用）」（默认关闭），读写 `extra.residueRecover` 时完整保留 `extra_json` 中原有其他键（如 `nativeToolRole` / `headers`）；开启的供应商卡片头显示「残渣恢复」标识。

## 3. 验收数字

- 全量：**142 套 / 4631 项全绿**，对账 0，`check-promises` 0 新增违规，`check-closeout` 14/14 通过。
- 新增：`accept-residue-recover.mjs`（**24/24**）—— A 线性扫描器与对抗样例 9 项（50KB 截断解析实测 1ms）+ B 端到端闭环与哨兵串取证 8 项 + C 400/422 与带图/部分输出/`maxTokensLimit` 顺位 3 项 + D 通用审计写入器并发 20 行/512B 轮转总行数守恒/通道隔离 4 项。
- 关键回归：`accept-tool-residue` 34/34、`accept-turn-role` 13/13、`accept-turn-split` 21/21、`accept-audit` 28/28、`accept-settings-split` 24/24、`accept-config-doc` 10/10、`accept-portable` 33/33。
- 类型、构建与运行态：双端 `npm run typecheck` 0 错；`npm run build` 成功；`2333` 重启 `dist/server.js` 并解锁，`/api/health` 报 `version: 1.10.0 / schema: 14`。

## 4. 升级提示

- **开关默认关闭**：所有既有供应商行为不变；如需为不规范中转开启残渣恢复，请在「设置 → 供应商 → 编辑」中勾选复选框并保存（或 `PUT /api/providers/:id` 传 `extra.residueRecover: true`），下一轮立即生效、无需重启。
- **数据库**：schema 保持 v14，老库直接打开；`data/audit/residue.jsonl` 仅在首次产生残渣告警或恢复事件时惰性创建。
