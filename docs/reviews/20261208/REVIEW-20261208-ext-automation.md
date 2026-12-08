# 外部身份当自动化用 · 设计草案评审

- 群：**外部身份当自动化用 · 设计评审（2026-12-08）**（`01M9AM5BEBM5VCFT8B05F27A7B`）
- 成员：小克（`claude-sonnet-5.5`）/ 小嘎（`glm-5.3-flash`）/ 猫猫（`gemini-4-neon`）+ 外部身份知理（发起）+ 六月（可见，不参与）
- 规则：`speak_policy=pooled` / `pool_size=3` / `max_speakers_per_round=3` / `gate_mode=off` / `agent_can_pass=false` / `auto_continue=false` / `cooldown=0`
- 材料：`data/files/shared/review-20261208-ext-automation/DESIGN.md`（v1 → v3，每次整篇覆盖）
- 轮次：3（1 找实现坑 / 2 对账 / 3 对账 + 能否定稿）
- 原始消息：同目录 `TRANSCRIPT.md`

## 采纳表

| # | 意见 | 来源 | 采纳 | 处理 |
|---|---|---|---|---|
| 1 | `wait` 240s 长连接在 DSH/zcode 工具层没验过，易被掐 | 猫猫 | 收 | §3.2A：服务端上限 240、**默认 60**；240 要显式传；实测后再放宽 |
| 2 | §3.1D 的 `pass` 渲染是死代码（白名单不返 `pass`） | 猫猫 / 小嘎 | 收 | 删分支，§3.1D 只剩 `status` + `turnOutcome` |
| 3 | `untilQuiet` 下 `count>=1` 造不出 `spoke:0`，只能靠超时 | 猫猫 / 小克 / 小嘎 | 收 | quiet 返回**不看 count**（v2）；v3 进一步：`untilQuiet=1` 永不走 `count` |
| 4 | 只看 `activeRounds===0` 会把「起轮前调用」判成秒退 | 猫猫 | 收 | 引入 `sawRound` 证据（v2）→ v3 改为 `roundEpoch` 单调计数 |
| 5 | `cursorCap` 未滤 `seq > floor`，占位滑出窗口会永久钉死游标 | 猫猫 / 小克 / 小嘎 | 收 | `cap = max(floor, 最早未定稿-1)`，并认账「滑出窗口追不回」 |
| 6 | 「不推游标」是空断言；③ 没写怎么造轮；⑫ 只测不挂死 | 小克 / 小嘎 | 收 | §5 重写：断言指到具体场景 + 「怎么造一个正在写的轮」两条路径 |
| 7 | `readCap` 是五处不是四处（wait 自己也调） | 小克 / 小嘎 / 猫猫 | 收 | §3.1B / §0.2 / §4 / §6.1 全改；另补 `chatStats` 同类问题 |
| 8 | `sawRound` 靠 400ms 采样会漏「起落在一拍内」的 pass 轮 | 小克 / 小嘎 / 猫猫 | 收 | `roundreg` 加单调计数 `roundEpoch(chatId)`，入口取快照 |
| 9 | 服务重启时挂着的 wait 会把腰斩判成正常结束 | 小嘎 | 收 | 回执带 `interrupted`；`reason:'interrupted'`；插件文案单列 |
| 10 | `round_gone` 要求第一拍就查 token，若登记晚于回执会误判 | 小克 | 半收 | 查代码核实：`api/ext.ts:534` claim 先于 564 起轮、618 回执 → 不会误判；**不改逻辑，只把证据写进 §3.2A** |
| 11 | 回环判定在反代/隧道后恒真，`root` 会漏 | 小克 | 收 | 三道闸：回环 ∧ 未开 LAN ∧ `external.expose_paths`（默认关） |
| 12 | `maxChars` 8000 × 50 会撑爆回执 | 小克 / 小嘎 / 猫猫 | 收 | 单次总量帽 20000，超了截后到的 |
| 13 | 极快 pass 轮 + 400ms 采样 → 「一轮结束没人说」抓不到 | 小克 / 小嘎 | 收 | 同 #8 |
| 14 | `since` 缺省取 `latestSeq` 当基线（小克原提案） | 小克 | 半收 | 取 `latestSeq` 会漏「say 返回 → wait 开始」之间的回答（反例成立但结论相反）；改成「`since` 取游标 + 靠证据/`roundToken` 防秒退」 |
| 15 | 半截正文会误导 | 猫猫（隐含） | 收 | wait 只返回终态消息；`status` 只为「还在写」的占位服务 |
| 16 | 目录受 `structure_actions` 门控 | 猫猫 / 小克 / 小嘎 | 收 | §3.3 |
| 17 | `podchat_agents` 单独一个工具 | 三人一致 | 收 | 工具面 9 → 11 |
| 18 | `cut` 没做入口快照：旧 `interrupted` 积压 → 新的秒退 | 小克 / 小嘎 / 猫猫 | 收 | v4：`interruptedAtEntry` 入口快照，只认之后新增 |
| 19 | §5⑨「重启时挂着的 wait 返回 interrupted」不可达 | 小克 / 小嘎 / 猫猫 | 收 | v4：改成「重启后**新调** wait，有旧积压时不秒退」 |
| 20 | 点停止落 `interrupted` 还是 `aborted`（若前者，文案不准） | 小克 | 收（核实后不改） | 核代码：`turn.ts:1805` 落 `aborted`，`interrupted` 只来自 reconcile —— 文案准；§3.2A 写进证据 |
| 21 | §5⑯「无 status 才算终态」与 §3.1A 岔 | 小嘎 / 猫猫 | 收 | 改成「非未定稿」 |

## 待六月拍板

1. **发版节奏**：批 1 只动服务端（不重启 DSH 就止血），单独发 v1.8.0 还是与插件一起发。建议一起发。
2. **小嘎的 MCP**（`G:\Z_workspace\zcode-podchat-mcp\podchat-mcp.mjs`）改不改。建议不改，给 diff 他自己合。
3. **新设置 `external.expose_paths`（默认关）**：开着才把本机绝对路径给外部身份。建议默认关。

## 我的判断

- 三条阻塞项**同一条**（`untilQuiet=1` 走 `count`），两轮都被提，说明是真漏洞，不是口味问题；v3 按「安静模式只认轮」收干净。
- 第三轮又卡出一条更细的同类病（旧 `interrupted` 积压造成新的秒退）——**这个模式值得记住：凡「回执里看某类消息就返回」的判据，都要问一句「入口之前就有的算不算」**。
- `sawRound` 从「采样」换成「单调计数」是我没想到的：采样天然有洞，计数对时序免疫，这条比原方案高一档。
- #10 我判半收：结论（不会误判）来自读代码，不是改设计；证据已写进稿子。
- #14 反例成立但结论相反：小克担心「旧积压导致秒退」，而 v3 已经把秒退入口关掉（`untilQuiet=1` 不走 `count`），所以 `since` 取游标反而更稳。
- #20 三人里只有小克提，且依据是**旧备份设计文档**：核了现役代码（`turn.ts:1805`）确认落 `aborted`，不改实现，只把证据写进 §3.2A，免得下一个人再翻旧文档。

## 第四轮（定稿投票）

- 小克：**能**。`cut` 的入口增量改对了；`epoch` / `pending` 边界没看出硬漏。附一条提醒：旧备份文档里「用户点停止」一处写 `interrupted`、一处写 `aborted`，若实现是 `interrupted`，同连接上 wait 会收到它、文案「服务重启或崩溃」就不准。
- 小嘎：**能**。同一处小笔误：§5⑯「无 status 才算终态」和 §3.1A 岔了。
- 猫猫：**能**。同上。

定稿时按两条都核过：

1. **点停止落 `aborted` 不是 `interrupted`**（`turn.ts:1805` 的 `finalStatus` + `abortTurn`），`interrupted` 只由启动 reconcile 产生（`repo.ts:1509`）→ 文案准，不用改。
   小克看的是旧备份文档（`design/20261120/DESIGN-v0.10.1-*`），不当现行规格。
2. §5⑯ 改成「返回的 `messages` 全是非未定稿（`status` 缺省，或 ∈ `interrupted/aborted/error`）」。

## 结论

**v5 定稿**：4 轮、3/3「能」、阻塞项清零。待六月点头后开工。

## 落地补充（实现时与定稿不同的两处）

| # | 定稿写的 | 落地实际 | 为什么 |
|---|---|---|---|
| L1 | `files.root` **三道闸**（回环 ∧ 未开局域网 ∧ `expose_paths`） | **两道**（回环 ∧ `expose_paths`），撤掉「未开局域网」 | 验收发现它对**最常见的本机配置**（开 LAN 给手机用）会把功能关死：本地 DSH 也拿不到路径。局域网直连的地址本来就不是回环，只有反代/隧道会「看起来是回环」，而那时开关本身就是用户的选择 —— 边界进 `KNOWN-ISSUES` 二·十六 #6。`accept-external` 相应断言改成「开 LAN 仍给（本机调用）」+「关开关立刻收回」，71 → 72 项 |
| L2 | `roundToken` 参数字段 | 顺带修了**取 token 的路径**：以前注册表 key 与回执里的 token 是两个 ULID，`/wait?roundToken=` 必然 `round_gone` | 定稿时附录写「登记时序已核实」，但只核了「什么时候登记」，没核「用的是哪个 id」。验收抓到的，属实现期 bug，不改设计 |

