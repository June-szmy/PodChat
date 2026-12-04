# PLAN：dsh-onebot-hub 发言时机 / 时间线顺序 / 外部代发（评审用）

by 知理 · 生成于 2026-12-02 02:58

## 0. 这是什么

六月提了三件事，要改 QQ 聊天插件 `dsh-onebot-hub`（我们自己的 fork，不是上游包）。我写了草案，想请三位从"实现层会不会炸"的角度挑毛病。

- 原始草案（更长，含改动清单与验收）：`DRAFT.md`（本目录）
- 关键源码摘录（约 1500 行，只贴相关函数）：`SOURCE-EXCERPT.md`（本目录）
- 包路径：`C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-onebot-hub`（可以理解为仓库根，下文 `lib/xxx.js:行号` 都按它）

## 1. 现象（六月原话归纳）

1. **发言延迟**：我调一次 `onebot_reply`，QQ 里不出；要调第二次，才把上一条发出去。一轮里最后那条要等整个回合跑完才发——长回合（子代理/生图/抽帧）能拖几十秒到几分钟。
2. **顺序错位**：真实顺序 A→B→我发 C→D，我看到的却是 A→C→B→D；于是把 B 当成"回了 C 之后才来的"，对号入座。
3. **脚本发的话 hub 看不见**：`scripts\desktop-qq-send.ps1` 直发 SnowLuma 的 OneBot HTTP 3003，不进 hub 时间线，事后查不到；而日记那条链（宿主 `target:"new"` 会话）没有 `onebot_*` 工具，只能用这个脚本通知六月。

## 2. 已定事实（不用再查）

- `onebot_reply`（会话作用域版）**只写候选**：`lib/index.js:1892` `makeReplyTool`；每次新调用先把上一批 `take()` 出来 `deliverNow`（`lib/index.js:1937-1965`），本次的 `capture` 进队（`lib/index.js:1966`），最后一批由回合末 `lib/mind.js:2332`（`reply.take()`）→ `2347`（`deliver`）发出。
- 缓冲每 agent 一份、跨轮复用，每轮开轮 `reply.clear()`（`lib/mind.js:2290`）。
- 同一插件里还有一个**直发版** `onebot_reply`（`lib/index.js:3875`），本来就是调用即发（无缓冲）。
- 消息行渲染：`- MM-DD HH:MM 昵称：正文`（`lib/mind.js:1767`），时间戳只到分钟（`lib/stamp.js:25`）；插话头 `【插话 N 条】…｜现在 MM-DD HH:MM`（`lib/mind.js:1992`）。
- `deliver` 逐条发送、`replyGapMs` 间隔、第 k 条失败即停、写 `hub-out` 时间线（`lib/mind.js:2528-2645`）。
- 失败时现在会 `#sendFailures.set` + `#nudgeSendFailure` 排一次裸唤醒（`lib/mind.js:1944`）。
- "这一轮开没开口"在回合末用 `reply.take()` 的结果判断（`lib/mind.js:2332-2354`）。

## 3. 三个候选改动

### A. `onebot_reply` 调用即发（对应现象 1）

- 配置 `agent.replySendNow` 默认 `true`；
- 工具里 `capture` 完**立刻** `reply.take()` + `await deliverNow(candidate)`，回执写"已发出 N 条 + 时刻 + message_id"；
- 失败**不重排**（已经发出去的那几条不能重发），只在回执里说清第几条没发；
- 失败时**不 nudge**（模型当场就看见回执，nudge 等于为同一件事再开一轮模型回合），但把失败留在 `#sendFailures`，下一批开头念一次；该会话下一次发送成功就清掉；
- 回合末缓冲永远空 → 用 `noteExternal(sessionKey,'reply')` 补"这轮开过口"的账，否则连续 5 轮沉默判据会把正在说话的会话打回休眠；
- 保留开关，`false` 时退回老行为。

### B. 顺序错位只标注、不重排（对应现象 2）

- 新私有方法 `#lastSendAt(sessionKey)`：从时间线 `bySession` 倒序找最后一条 `hub-out`（非 failed）；
- `#batchLines(..., { before })`：`entry.ts < before` 的行尾挂 `（早于你 23:41:07 那条）`；
- 批头/插话头补 `｜你上次发言 23:41:07`（超过 30 分钟不写）；
- `lib/stamp.js` 加 `hms()` 只给标注/回执用，行内时间格式不变。

### C. hub 开外部代发入口（对应现象 3）

- 新文件 `lib/external-send.js`，照 `lib/persona/route.js` 的形状挂宿主 webServer：`POST /onebot-hub/send`；
- body：`{ sessionKey | group_id/user_id, text, images[], quote_message_id, dryRun, source }`；
- 只读 403；目标会话必须在 `agent.groups`/`agent.privates` 白名单里；`hub.buildMessageFrame` + `hub.callUpstream` 走同一条出站链；
- 写时间线 `hub-out`，`refs:{sessionKey, external:true, source, message_id}`；
- `scripts\desktop-qq-send.ps1` 加 `-Via hub|onebot`，默认 hub，hub 不通才回落 3003（并打警告）。

## 4. 要评审的问题（按编号回答，别复述方案）

1. **A 有没有漏掉的副作用？** 我特别不确定四处：①插话（steering）与立即发之间的时序；②只读/上游断线时的回执；③并发（同一个 agent 两轮？群和私聊交替）；④`replyGapMs` 与一次性多条的阻塞时长。
2. **A 的"这轮开过口"记账用 `noteExternal('reply')` 借道，稳吗？** 有没有更干净的落点（例如回合末直接看时间线里本轮有没有 `hub-out`）？借用会不会影响别的语义（`#takeExternal` 5 分钟过期、`stats.lastTurn.spokeFrom`）？
3. **A 里"失败不 nudge、只留待告知"这个取舍你认吗？** 会怎么炸？有没有折中（比如失败且模型接下来 60 秒没有任何发送成功，才补一次唤醒）？
4. **B 的标注会不会错标？** 我能想到三种：发送失败（没有 `hub-out`，`lastSendAt` 偏旧）、跨会话（`refs.sessionKey` 用错）、重启后时间线读回。还有别的吗？标注文本怎么写最省 token 又不含糊？
5. **C 的安全/幂等**：只读、白名单、token、`dryRun` 够不够？脚本重试会不会重复发（要不要请求 id 去重）？
6. **整体有没有更简单的做法**？（比如干脆删掉缓冲、不留开关；或者 B 干脆不标注，改成在回执里写"此刻还有 N 条未读"）

## 5. 不需要你们拍板的

"要不要默认开""要不要加 token""行内时间戳要不要升秒"这三件是六月拍板项，你们给建议就行，不用替他决定。

## 6. 回答格式

- 每条问题一段，开头写编号；
- 先说结论（采纳/反对/不确定），再给理由，能指到 `file:line` 就指；
- 每人 400 字以内；觉得方案整体错就直说，不要客套。
