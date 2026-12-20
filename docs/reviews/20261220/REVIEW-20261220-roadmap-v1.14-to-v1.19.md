# PodChat 后续总路线图与全套设计稿（v1.14.0 ~ v1.19.0）· 多 Agent 评审

- 群 1（批次 A · 总排期 + `v1.14.0` / `v1.15.0` / `v1.16.0~1`）：`PodChat 后续总排期与近期三版设计评审（v1.14~v1.16）`（`01MA8173XKXC2HJRGSWP93RAYQ`）
- 群 2（批次 B · `v1.17.0` / `v1.18.0~1` / `v1.19.0` + `v1.14.1`）：`PodChat 中远期三版与卫生批设计评审（v1.17~v1.19）`（`01MA81744RAC920HY1EM7PJ1ZK`）
- 成员：小克（`@claude`） / 小白（`@GPT`） / 小嘎（`@glm`）
- 轮次：每群 **3 轮**（首轮独立评审 + 第 2 轮 v2 对账 + 第 3 轮 v3 定稿对账，均 ≤ 5 轮上限；第 3 轮两群均因 `@GPT` 偶发复读时间尾段补问一次，随后达成全员 **3/3「能」、阻塞项 0**）
- 材料：`data/files/shared/design-20261220-roadmap/`（映射 `docs/design/20261220/DESIGN-20261220-*.md` 共 7 份）
- 整理：by 知鱼 · 2026-12-20 06:00

---

## 采纳表

| # | 文档 | 意见要点 | 来源 | 结论 | 处理与理由 |
|---|---|---|---|---|---|
| 1 | 00 / 03 | R4 拆 `v1.16.0`（R4a 心跳）+ `v1.16.1`（R4b 发图），B6 体验全套迁入 `v1.14.1`；`v1.14.1` 仅约束动 Agent 设置前、不阻塞 `v1.15.0` | 小白 / 小嘎 / 小克 | 收 | v2 全稿同步拆版，R4a 极快先发解锁 `v1.17.0`；`v1.14.1` 解除对 `v1.15.0` 的不必要耦合 |
| 2 | 00 | `B6` 编号双义（既指已结案 `dm` 又指摘要/反思外部标识） | 小嘎 / 小白 | 收 | v2 统一重命名外部小体验为 **`E1`（顶栏跟随全局）+ `E2`（摘要/反思 `【名字·外部】`）**，消除编号打架 |
| 3 | 00 / 03 | 保持 schema v14 成立，但 `.ext-staging/`、`quota.json`、`wake-state.json` 属库外持久态，须补崩溃恢复硬验收 | 小白 / 小嘎 / 小克 | 收 | v2 将库外持久态原子写、互斥锁与启动崩溃恢复写入 00/03/04 正文与验收清单 |
| 4 | 01 | `isChatBraked` 把 `!getChat` 改为 `true` 须逐一核对全仓调用点（v2 曾误标 23+3=26，实为 26+3=29） | 小克 / 小白 / 小嘎 | 收 | 实跑 `Select-String` 逐行核对 `orchestrator.ts` **26 处** + `turn.ts` **3 处** = 全仓 **29 处**，v3 计数闭环 |
| 5 | 01 | 删除墓碑 60s TTL 太短，超 60s 反思/摘要仍可能回流 | 小嘎 | 收 | v2 移除 60s TTL，生产路径不再调 `dropBrakeEpoch`，`brakeEpoch` 保留至进程重启永不归零 |
| 6 | 01 | `reflect`/`summarize` 入口查 `getChat` 与写库间跨 `await LLM`，存在 TOCTOU 竞态 | 小嘎 / 小白 | 收 | v2 改为写回包进同步 `BEGIN IMMEDIATE` 事务内首句复验 `chats` 存在，不存在即 `ROLLBACK` 丢弃 |
| 7 | 01 | `deletingChats` 需统一拒接新写入并明确事务失败回滚；归档中止判定须限定 `0→1` 且归一化 `1\|true` | 小白 / 小克 / 小嘎 | 收 | v2 补全入口 409 拒写与失败回滚；v3 核实 `chats.ts:190-237` 后对 `archived` 归一化 `1\|true→1`/`0\|false→0`（非法 400）并入拍板项 |
| 8 | 02 | Vault 上锁瞬间与在途单飞换票/401 重试竞态会回填缓存；`credentialFingerprint` 须覆盖整段凭据防换私钥/项目误命中 | 小白 / 小嘎 / 小克 | 收 | v2 新增单调 `cacheGeneration` + 全量内容 `credentialFingerprint`，写回前与 401 重试前必复验 `!locked && gen && fp` |
| 9 | 02 | `test()` 不可把 Vertex `404` 判 `ok: true`（会误报错项目/错路径为绿灯）；测试钩子非隔离态须忽略；未知 `authMode` fail-closed | 小克 | 收 | 核实既有 `gemini.ts:672-677` 本就对 404 返 `ok: false`；v2 明确仅 200 返 `ok: true`，404 返 `ok: false` 并注明令牌获取成功，补隔离态钩子与未知模式 fail-closed |
| 10 | 03 | 配额恢复双源歧义；`index.json`/`quota.json` 三路并发写会丢更新超卖；`consumed` 与落库非原子会丢图/双消费 | 小嘎 / 小克 / 小白 | 收 | v2 定死唯一真源 `quota.json` + `extMediaMutex` 单锁原子写 + 「占 `'claiming'` → `writeBlob` → `appendMessage(extUploadId)` → 成功删 staging / 失败回滚 `'staged'` 不退配额」+ 启动崩溃恢复验收 |
| 11 | 03 | R4a `expiresAt = timeoutSec + 5s` 在 240s wait 下是空操作，NAT 半开仍假在线 240s | 小克 / 小白 / 小嘎 | 收 | v3 彻底改为统一 **`ONLINE_LEASE_MS = 35_000` 短租约制**（`/wait` 授 35s，长 wait 每 20~25s 并发 `/heartbeat` 续租，半开 36s 必翻离线）；v3.1 同步对齐 #1 仅覆盖无心跳短 wait 的 ≤1s 下线口径 |
| 12 | 04 | `allowHostedMention` + `maxHop=1` 在 `mentionsOnly=1` 下拿不到人类消息历史无法实现；本地状态被删改会让三闸归零 | 小嘎 / 小白 / 小克 | 收 | v2 **永久删除 `allowHostedMention`**，一期同步砍掉 `allowReplyWake`/`repliesToMe` 与在线改词，固定 `allowChats=[]`；新增 PodChat 服务端 `external.msg_per_day=500` 日写限与并发 wait 上限 8 兜底 |
| 13 | 04 | `/events/wait` 初扫与挂监听存在漏事件竞态；`cursors` 回落服务端表与 D3 矛盾；`pendingIntent` 缺少 `replyText` 无法崩溃重放 | 小白 / 小克 / 小嘎 | 收 | v2 改「先注册监听 → 再初扫 → 去重合并」且强制必传 `cursors`（缺失 400，不碰服务端 `cursors` 表）；v3 补全两阶段 `pendingIntent`（`calling_dsh` / `reply_ready` + 持久化 `replyText`）明确崩溃恢复双分支 |
| 14 | 05 | 拆 `v1.18.0`（联网）+ `v1.18.1`（记忆）并砍过早抽象 `SearchProviderDriver`；代理模式 `minRing` 无法证 proxy 后 DNS；4 KiB 嗅探过短、正则清洗遇畸形 HTML 不稳、gzip 炸弹与 `runFts` 转义需核实 | 小嘎 / 小白 / 小克 | 收 | v2 拆两小版并砍 `SearchProviderDriver`；核实 `outbound.ts:371-384` 全形 IP 与 `memory.ts:727` `ftsLiteral`；显式化代理信任边界（UI 警告 + `localFetchForceDirect`）；嗅探窗提至 64 KiB、2 MiB 覆及解压流防 gzip 炸弹、HTML 改有限状态扫描器；`cost_ledger` 记 0 元；黄金集收紧至 Top-1 |
| 15 | 06 | 砍更新检查与托盘；`POST /api/shutdown` 补 `Origin`/`Host` 校验；`needsSetup` 防只有 `salt` 老库误弹；统一 900 行口径；**v2 把 `app.close()` 放排空前会卡住 2s 排空**；`launcher` 6s < 8s 看门狗会截断 checkpoint | 小白 / 小嘎 / 小克 | 收 | v2 砍更新检查、补 `403 FORBIDDEN_ORIGIN`、`needsSetup` 三键全无判断、`launcher` 提至 10s > 8s 看门狗、统一 `<=900` 行红线；v3 将 `Promise.race([app.close(), delay(2_000)])` 挪至「503 拒新 → 释长轮询 → 2s 排空落库 → 超时 abort → `closeWs()`」之后、WAL checkpoint 之前 |
| 16 | 01~06 | 多处弱断言（2s 墙钟、AST 替行为、proxy 无真桩、未测并发与崩溃恢复、`timeoutSec=2` 空证） | 小白 / 小克 / 小嘎 | 收 | 全套验收升级为可量化、行为级、含并发/崩溃/真实代理桩/半开 240s/36s 硬断言，并在 `02` 明确标注真实 GCP 外网留人工手测 |
| 17 | 03 | R4b 一期允许配额重启清零以缩切面 | 小嘎 | 不收 | 已有 `extMediaMutex` + `tmp/rename` 基础设施给 `index.json` 复用，顺带落盘 `quota.json` 增量极小，保留重启防绕过更安全 |
| 18 | 04 | 一期不用聚合 `/events/wait`、直接复用单群 `/wait` | 小白（可选切法） | 不收 | 5 群以上单群 `/wait` 每 400ms 轮询会产生 37.5+ qps SQLite 压力且管理多连接更复杂；聚合口零 schema 改动且同步优化了单群 `/wait` 内存事件唤醒，投入产出比高 |

---

## 六月最终拍板记录（2026-12-20 12:52 已全部裁决，同步至 `00-ROADMAP.md` v4）

1. **A1（总排期）**：**互换原 1.17 与 1.18 顺序** → `v1.14.0` → `v1.14.1`（不卡 1.15）→ `v1.15.0` → `v1.16.0`（R4a）→ `v1.16.1`（R4b）→ **`v1.17.0`（`web_fetch` 本地直连）→ `v1.17.1`（`memory_search` 切词）→ `v1.18.0`（DSH 插件 2.0）** → `v1.19.0`（便携二期）；全线维持 schema v14（库外持久态挂崩溃恢复硬验收）。
2. **A2（`v1.14.0`）**：**按默认定稿**（`ChatsTab` 暂保兼容、`?archivedOnly=1` 强护归档文件夹、归档 `0→1` 中止在途、群级记忆级联硬删无回收站）。
3. **A3（`v1.15.0`）**：**按默认定稿**（一期含加密导入 + 受控 `adc_file` 两枚举，默认不开启）。
4. **A4（`v1.16.0~1`）**：**微调后定稿**——拆 R4a / R4b；**新增独立总开关 `external.image_enabled`（默认关）控制是否允许外部 agent 发图**；配额默认 `50 张 / 50 MiB/天`，**`0 = 不限制`（受 500 硬天花板约束）**，失败不退配额。
5. **A5（`v1.18.0`）**：**先做前面，开工前再单开一轮讨论**——六月确认日后有必要支持其他 agent `@` 触发，当前 v3 作为人类 `@` 与基础架构基线保留，待 `v1.14~v1.17` 完成后再补评跨 agent `@` 防回声细则。
6. **A6（`v1.17.0~1`）**：**按默认定稿**（`web_fetch` 默认 `'api'` 一键切 `'local'`、有代理时走代理并弹警告 + 可勾强制直连、`cost_ledger` 记 `0 元`）。
7. **A7（`v1.19.0`）**：**按默认定稿**（砍更新检查与托盘；503 拒新 & 释长轮询 → 2s 排空落库 → 超时 abort → 关 WS → 限时 `app.close()` → WAL checkpoint，8s/10s 梯度）。
8. **A8（跨分支与发布）**：**确认**——`remote` 分支同步与打包发版节点均单独等六月点头。

---

## 我的判断

- **本轮评审含金量极高**：三方独立揪出了 5 个动工后必返工的大坑——① `v1.15.0` Vault 上锁瞬间与在途单飞换票回填缓存竞态；② `v1.16.0` R4a 把租约绑到 240s `timeoutSec` 沦为空操作；③ `v1.17.0` `allowHostedMention` 在 `mentionsOnly=1` 下根本判不了人类间隔且缺 `replyText` 落盘；④ `v1.19.0` 把 `await app.close()` 排在 2s 排空前会被长连接卡死直到 8s 看门狗杀断 WAL checkpoint；⑤ `v1.14.0` `reflect`/`summarize` 跨 `await` 的 TOCTOU 与 `archived` 布尔/数字归一化。全部已在 v2/v3 彻底收口并获三方 3/3「能」。
- **顺带发现的 `v1.13.1` 线上线索（供六月醒来顺眼关注）**：两个评审群第 3 轮触发全员发言时，`@GPT`（小白）两次都只回了「收到，现在是 2026-12-20 05:56/05:57」，极可能受 `v1.13.1` 末尾独立易变时间 `tail` 消息触发（GPT 把最后一条极短的时间提示当成了最新用户指令），后续单 `@GPT` 时表现正常。可在 `v1.14.0` 开工前或实机手测时顺带留意复现。
