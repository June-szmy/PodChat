# PodChat R3b 设计评审 · 代理配置 UI、凭据信封加密与按 provider 覆盖

- 群：PodChat R3b 设计评审 · 代理配置与凭据（2026-12-18）（`01MA3M0MFGDAGRCDBKZ1035D0B`）
- 成员：小克（Claude）、小嘎（GLM）、小白（GPT）；知理（外部）发起，六月在群
- 轮次：**2 轮已收**（首轮 + 对账轮；第 2 轮 3/3「能」，阻塞项 0）；**六月 2026-12-18 12:37 点头 → v2.1 定稿**
- 设计稿：`docs/design/20261218/DESIGN-20261218-r3b-proxy-config-draft.md`（v2.1）
- 原始消息：PodChat 群 `01MA3M0MFGDAGRCDBKZ1035D0B` #1（首轮题）/#2–#4（首轮答）/#13（对账题）/#14–#16（对账答）

## 首轮采纳表

| # | 意见（来源） | 采纳 | 处理 |
|---|---|---|---|
| 1 | 「旧在途按旧策略走完」与「凭据按当前 KEK 现取」自相矛盾：旧请求改口令后会用新钥匙解旧策略的代理；要么缓存 DEK，要么明确 retire（小克 1① / 小嘎 1 / 小白 1） | **收** | 取消「请求级策略冻结」：只装一个稳定的 resolver，每次调用读当前 snapshot；保存成功 → 原子换 snapshot → `resetOutboundProxyAgents()` 把所有缓存 ProxyAgent `retireDispatcher`（graceful close，当前这一跳收完，下一跳/新请求用新配置）。删掉「旧在途按旧策略走完」的承诺；`outbound.ts` 新增只清代理的 reset 口 |
| 2 | `outbound.proxy` 整条 JSON 的读-改-写不在事务里，两个 scope 并发保存会互相覆盖；与改口令交错也要验（小克 1②/2 / 小嘎 1 非阻塞 / 小白 2） | **收** | `BEGIN IMMEDIATE` 包住整个「读 JSON → 改一个 scope → 写回 → 写/删凭据 → 提交」；两个 scope 的保存与 `changePassphraseLocked` 都拿同一写锁，串行化。#22 补交错断言 |
| 3 | `backupDb` 把 `value_enc` 置 NULL 会留下半行；改口令遍历 `.auth` 行会对 NULL 调 `unwrapDek` 让整个事务回滚；恢复后 `hasAuth` 也歧义（小克 1③ / 小嘎 2 / 小白 2） | **收** | `backupDb()` 副本改为 **DELETE** `outbound.proxy.auth.%` 的整行（`.auth` 与 `.dek` 都删），不是置 NULL；`hasAuth` 只认两行都非空的完整 scope，`changePassphraseLocked` 跳过缺半行并 warn（不抛错）。#23 改为断言「0 行残留」 |
| 4 | 带认证信息的 `proxyUrl` 进了 `ProxyAgent` 缓存（Map 的 key 也带凭据），换密码/清凭据后旧 agent 滞留，等于绕过「不缓存明文」（小克 1④ / 小白 1 / 小嘎 2） | **收** | 任何一次代理配置保存成功（含 `clearAuth`、改 URL）后清空代理 agent 缓存并 retire 旧实例；`vault.lock()` / 自动锁也调用同一个 `resetOutboundProxyAgents()`（只清代理缓存，不动 direct agent）。凭据仍不跨请求缓存，每次 `keyring.peek()` 现解 |
| 5 | 删 provider 时清代理配置要与删 provider 同事务（小克 1 非阻塞） | **收** | `DELETE /api/providers/:id` 的 provider 行删除 + `outbound.proxy.providers[id]` + `.auth/.dek` 三处在同一个 `BEGIN IMMEDIATE` 事务；任一步失败全回滚。#24 补「注入失败时 provider 也还在」 |
| 6 | 弱断言：#19 缺负控；#20 用 `password` 常见词扫字节；#26 要记 host；#27 只验计数测不出 LRU 顺序（小克 3 / 小嘎 3 / 小白 3） | **收** | #19 补「无凭据同场景成功」+「错误码不是别的、直连/Env 代理 0 命中」；#20 改唯一 canary 串；#26 mock 记录 host+path 并覆盖慢流在途；#27 用测试钩子把上限设小，断言最久未用先被淘汰、再次访问会新建 |
| 7 | 更小切法：先上「全局 direct/proxy、无凭据、SecurityTab」，单槽 `activeProxy` 不动；凭据/按 provider/Map/LRU 后置（三人一致） | **收** | §3.8 加「可砍线 A」：第一刀 = 全局 direct/proxy + SecurityTab（无凭据、单槽够用）；第二刀 = 凭据信封 + per-provider + Map/LRU。整份 DESIGN 仍按全量 R3b 评审 |
| 8 | 6.6 的 `retryable:false` 与「去解锁」文案自相矛盾；应写「解锁后重试」（小克 5 / 小白 5 / 小嘎 5） | **半收** | 文案改为「代理凭据已加密：请到『设置 → 安全』解锁后重试」；`retryable:false` 保留——`orchestrator.ts:1554` 用它决定 utility 失败后是否自动换房档，锁着时自动重试没意义，解锁后用户手动重试即可。不改成 true |
| 9 | 6.3 Ollama 不劫持 / 6.7 settings 零 DDL / 6.10 新错误码：三人认可默认（小克 5 / 小嘎 5） | **无异议** | 保留原稿默认，不改 |

## 第二轮（对账轮）

- #13（11:51）发出：只读 `DIFF-v2.md` + `REVIEW-ROUND1.md`，逐条「改对 / 没改对 / 改过头」，只列阻塞项，最后答「能 / 不能」。
- #14 小嘎：A 全部改对（旧在途/凭据、事务、backup 半行、agent 缓存/Map、删 provider 同事务、弱断言、可砍线 A）；B 无阻塞；C **能**。尾巴：§7 行 325 还写「value_enc 置空」。
- #15 小克：A 全部改对；B 无阻塞；C **能**。尾巴：行 325 与 §6.8 行 388 两处旧文案。
- #16 小白：A 全部改对；B 无阻塞；C **能**。同样指 §7/§6.8 旧文案。
- 处理：v2.1 修 §0 一句话的 resolver 旧表述、§4「备份文件」与 §6.8 的「value_enc 置空」为 DELETE 口径；无方向改动。
- **结果：2 轮 3/3「能」，阻塞项 0。** 六月 2026-12-18 12:37 点头 → **v2.1 定稿**。

## 待六月拍板

- 原稿 §6 的 10 条都保留；首轮没有新增的拍板项。6.6 的文案按上表改（不是改 `retryable` 的语义）。
- 6.6 的 `retryable` 是否要改成 `true`，留六月裁；建议保持 `false`（理由见上表 #8）。

## 我的判断

- 首轮 3 人独立作答，4 个阻塞项高度重合（旧在途/凭据、事务、backup 半行、agent 缓存），v1 的「旧在途快照 + 凭据现取」是实打实没想圆，收。
- 小嘎指出 backup 的 `.auth` 空行会让 `unwrapDek` 炸（不是 `.dek` 行）——结论与「置 NULL 会造半行」一致，`DELETE` + 完整对判定一起收。
- 小克/小白/小嘎都提出「先上无凭据全局代理半版」——收作施工可砍线，不改变本轮全量 R3b 设计范围。
- 3 人对 6.3/6.7/6.10 认可默认；6.6 只改文案，`retryable` 语义不改，记录留给六月。
- 第二轮已收：3/3「能」、阻塞项 0；六月 2026-12-18 12:37 点头，v2.1 定稿。下一步是开工前报告 → 等「开工」。
