# hub 发言时机 · 多 agent 评审

- 群：PodChat 方案评审 · hub 发言时机（2026-12-02） chatId=`01M8SFBA7F97QEW6JEVNH4C5Y8`
- 成员：小克（claude-sonnet-5.5）/ 猫猫（gemini-4-neon）/ 小嘎（glm-5.3-flash）
- 轮次：1（三个都回齐，不再开第二轮）
- 材料：`data/files/shared/review-20261202-hub/` 下 `PLAN.md`、`DRAFT.md`、`SOURCE-EXCERPT.md`（1543 行相关源码摘录）、`TRANSCRIPT.md`（原始聊天）
- 我的草案：`F:\Documents\deepseek-harness\default-workspace\docs\hub-三个问题-改动草案.md`

## 采纳表

| # | 意见 | 来源 | 采纳 | 处理 |
|---|---|---|---|---|
| 1 | `callUpstream` 断线直接 throw，`deliver` 没有 try，候选已被 `take()` 走 → 这批凭空消失 | 小克、小嘎 | **是** | `deliver` 里给 `callUpstream` 包 try/catch，合成 `{status:'failed', error}` 照常记时间线、照常进结果 |
| 2 | 回合末 `#flush` 的 `speakAssistantText` 兜底判 `!candidate`，立即发后恒真 → 会把收尾草稿再发一遍 | 猫猫 | **是** | 用"本轮已发过言"的账本把它挡住（配置默认关，但这条是活雷） |
| 3 | `stats.lastTurn` 的 `hadReply/sent/sentCount` 从回合末 `delivered` 取，立即发后恒报"没发" | 猫猫、小克 | **是** | 改从本轮账本取 |
| 4 | `deliver` 返回的 `retcode` 取 `results[0]`，第一条成功、第二条失败时回执会带 0/null | 猫猫 | **是** | 改成取**失败那条**的 retcode（老 bug，顺手修） |
| 5 | "这轮开过口"别用 `noteExternal` 借道：5 分钟过期正好撞长回合、`spokeFrom` 会被记成 `external` | 小克、小嘎 | **是** | 改**每会话一份的本轮账本**（开轮清空，发送尝试就记），一处同时喂沉默判定、`lastTurn` 和 `speakAssistantText` |
| 6 | `#lastSendAt` 扫时间线会把"外部代发"和"额度兜底"也算成我发的话 | 小克、猫猫 | **是** | 过滤条件收紧：`direction==='hub-out' && decision!=='failed' && !refs.external && !refs.system`；额度兜底那条补 `refs.system` |
| 7 | 只留批头"你上次发言"，行尾标注太费 token | 三人一致 | **部分** | 批头锚点照做；行尾标记**只在 `entry.ts < lastSendAt` 那几行**挂（评审以为是每条都挂，实际一批里通常 1~2 行），没倒挂的行一个字不加 |
| 8 | 失败别 nudge、也别留"下一批再念"；工具回执当年给足 | 三人一致 | **是** | 立即发路径不写 `#sendFailures`、不 nudge；回执带第几条/retcode/hint |
| 9 | 外部代发要复用 `deliver`（只读闸 + 统一记账），但 deliver 会 nudge，需要参数区分 | 小嘎 | **是** | `deliver(sessionKey, cand, { immediate:true, external:true })`：跳 nudge、跳 `lastActedAt` |
| 10 | 脚本"hub 不通回落 3003"会双发：hub 收到但响应超时，3003 那条真发出去了 | 小嘎 | **是** | 回落只认"确定没发"的错误（连接被拒 / DNS / 404），5xx 与超时一律报错不回落 |
| 11 | 外部入口要加 token，且 `images` 路径要白名单，否则等于任意本地文件外泄 | 小嘎、猫猫 | **是** | `externalSend.token`（默认空=不校验，仅本机）；`images` 只允许配置的目录（复用 media 白名单思路） |
| 12 | 外部代发要 requestId 去重，防脚本重试重复发 | 小嘎、猫猫 | **是** | 记最近 200 个 `requestId`（内存环，重启即忘，够用） |
| 13 | 工具描述/guidance 还写着"回合末发出"，必须同改 | 小克 | **是** | 描述**按实际模式生成**（`sendNow` 变化时文字也跟着变），不再静态写死 |
| 14 | 立即发 `await` 期间落袋的插话会加剧 C→B 倒挂，A 必须和 B 一起上 | 猫猫 | **是** | 两件一起改，不单独上 A |

## 不采纳（附理由）

| # | 意见 | 来源 | 不采纳理由 |
|---|---|---|---|
| 1 | `deliverNow` 的 `sessionKey` 是 setup 闭包绑死的，缓冲按 agentKey 跨轮复用 → 一个 agent 管群+私聊时会发错会话 | 小克、小嘎 | **事实错误**：`mind.js:421 agentKeyOf(sessionKey) { return sessionKey; }`，agentKey 就是会话键，缓冲与工具都是 1:1，不存在跨会话。防御性地改成 `currentTurnSessionKey() \|\| sessionKey` 可以加（一行，无副作用），但不是修 bug |
| 2 | `#sendFailures` 按 agentKey 存、按会话清，口径不一致会串味 | 小嘎、猫猫 | 同上，agentKey === sessionKey，没有两套口径 |
| 3 | 别留开关：两套语义模型必混 | 小克、小嘎 | 开关**留**，但工具描述按当前模式生成、guidance 同步——语义不会混。留开关的真正价值是"重启要六月手动做"，出问题翻配置比回滚整包便宜 |
| 4 | 缓冲整个删掉、跟直发版合流 | 小嘎、猫猫 | 不删。删了就没有回退路径；而且直发版是全局注册、会话版是 per-session 注册，合流要动工具注册时机，风险大于收益 |
| 5 | 失败且 60 秒内无成功发送，补一次唤醒 | 小嘎 | 不做。失败回执就落在模型这一步的工具结果里，它必看；再加定时器 + 取消逻辑 = 新状态、新 bug。真需要时现有 `replyOnSendFailure` 还能开回 nudge |
| 6 | 每条行尾都挂"早于你"会刷屏 | 三人 | 澄清：只在倒挂的那几行挂，不是每行 |

## 待六月拍板（评审给了倾向，但这条得你定）

1. `agent.replySendNow` 默认开？三人一致建议"直接开、别留半吊子"；我仍建议默认开 + 留开关。
2. 外部入口现在就加 token？三人倾向加；我倾向先加但默认空（本机 127.0.0.1 兜底）。
3. 行内时间戳升不升到秒？三人没反对；我仍建议不升，只给批头/回执用秒。

## 我的判断

- **三个人的方向一致**：立即发可以做，但 `callUpstream` throw、`speakAssistantText`、`lastTurn` 记账、`retcode` 这四处是硬坑，必须先修，否则"改完看起来能用、长跑出鬼"。
- **最有价值的一条是 `callUpstream` throw**：它把"发失败"变成"工具异常 + 候选丢失"，而且只在断线时触发——平时测试根本撞不到。
- **评审们对代码结构的判断有一处系统性偏差**：他们从注释"缓冲跨轮复用"推断出"一个 agent 管多个会话"，实际 `agentKeyOf` 是恒等函数。这条提醒我：摘录只给函数片段、没给 `agentKeyOf`，下次摘录要把关键小函数也带上。
- 三条意见里，`#lastSendAt` 的污染源（外部代发、额度兜底）是我漏得最狠的一处——这两个都是**我们这次新加/既有会写 hub-out 的旁路**，不滤掉的话 B 会把它们当成"我说的话"。

## 原始消息

完整对话：`data/files/shared/review-20261202-hub/TRANSCRIPT.md`（4 条 text + 各 agent 的 tool_result 记录）。

## 落地（2026-12-02 03:30）

按上面的采纳表改完了，补丁集 9 → 11 文件、整包重打 `patched-20261202.tgz`，**待六月重启生效**。

- 采纳的 14 条全进代码：`deliver` 的 try/catch、`retcode` 取失败条、`#turnSent` 本轮账本、`speakAssistantText` 拦截、
  `#lastSendAt` 过滤 external/system/failed、插话头锚点、外部入口复用 deliver + token + 路径白名单 + requestId +
  "只在确定没发时回落"、描述按模式生成。
- 不采纳的 6 条维持原判断：`agentKeyOf` 恒等（评审的依据错在没看到这个小函数）、删开关/删缓冲、60 秒补唤醒、
  每条行尾都挂标注（澄清：只挂倒挂行）。
- 设计文档已更新到 `docs\hub-三个问题-改动草案.md` §9（含"重启后怎么验"五步）。
