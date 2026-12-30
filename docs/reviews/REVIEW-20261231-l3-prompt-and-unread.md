# v1.22.5 L3 记忆提示词增强与红点未读全链路修复 · 多 agent 评审

- 群：v1.22.5 排障评审：L3 记忆提示词增强与红点未读全链路修复（`01MB41R362R3JCHZ18NVD7DBS8`）
- 成员：小嘎（`@glm`） / 小白（`@GPT`） / 小咪（`@kimi`）
- 轮次：5 + 1 次单独 `@GPT` 复核（3/3 全员明确答「能」：小咪 R3/R4/R5「能」、小嘎 R5「能」、小白单独复核 v5.1「改对 / 能」；六月 2026-12-31 02:23 按默认 D1=B、D2~D6=A 拍板开工）
- 材料：`data/files/shared/review-20261231-l3-prompt-and-unread/`（`PLAN.md`、`DIFF-v2.md`、`DIFF-v3.md`、`DIFF-v4.md`、`DIFF-v5.md`）
- 对应施工单：[`docs/plans/PLAN-20261231-l3-prompt-and-unread.md`](../plans/PLAN-20261231-l3-prompt-and-unread.md)
- 整理：by 知鱼 · 2026-12-31 02:20

## 采纳表

| # | 轮次 | 意见 | 来源 | 结论 | 处理与理由 |
|---|---|---|---|---|---|
| 1 | R1 | L3 骨架余量 41 字偏薄，建议再压 15~20 字；补「没实质变化/一次性闲聊玩笑别改 L3，改写保留未变条目」护栏 | 小咪 / 小嘎 / 小白 | 收 | v2 压至 440 字（余 70），v3 补齐事实边界后 448 字、极端最坏群聊 **1,218 / 1,280（余 62 字 `>= 60`）**，全量正则与 21 工具 **2,233 < 2,600** 实测通过 |
| 2 | R1 | `D1`（`<memory_blocks>` 加 `updated_at="YYYY-MM-DD"`）日粒度解不了同天冲突，收益配不上复杂度，建议默认 B | 小咪 / 小嘎 | 收 | v2 将 `D1` 推荐默认改为 **B（不加）**，保留 A 为替代口径待六月终裁 |
| 3 | R1 | 彻底取消 `GET /api/chats/:id/messages` 的隐式推游标，读接口纯只读，已读只由显式 `POST /read` 推进 | 小咪 / 小嘎 / 小白 | 收 | 删除 `chats.ts:489` 游标写入，并同步更新 `accept-interactions.mjs:246-256` 改调 `POST /read` |
| 4 | R1 | 防抖/切走发无参 `POST /read` 会把离开后新落库消息永久吞成已读（单调游标不可回退）；自动标已读必传已呈现 `{ seq }`，切走/隐藏 cancel 不补发 | 小白 | 收 | `POST /read` 支持可选 `{ seq?: number }`，前端自动标已读 100% 传精确 `{ seq }`，切走/隐藏/回翻/切段一律 cancel 不补发 |
| 5 | R1 | `isChatActivelyViewed` 漏了归档段（`sessionFilter`）与回翻历史（`isAtBottom`），必须纳入 | 小咪 / 小嘎 / 小白 | 收 | 补齐 5 维 `isChatActivelyViewed`（`activeChatId`、`mobileInChat`、`docVisibility`、`viewingLatestSegment`、`isAtBottom`），接入 `MessageList.tsx` `stickToBottom` |
| 6 | R1 | 未读 SQL 弃用脆弱 `LIKE` 文本匹配，改结构化字段；`case 'unread'` 只更新徽标不反向调 `markRead`；补 `unreadEpoch` 防旧快照覆写与失败恢复；U-05 写死 `1→2`，U-12 改真正可执行行为单测 | 小咪 / 小嘎 / 小白 | 收 | 抽出零 DOM 纯模块 `apps/web/src/lib/unread.ts`，U-11/U-12 改直接 import 跑行为单测；U-05 精确断言 `1 → 2` 与 `{ seq: 5 }` 不吞 `#7` |
| 7 | R2 | L3 提示词须明说「未核实说法不算新事实」 | 小白 | 收 | v3 末行改写为「仅认用户原话与工具实测，未核实/【某人】说法不算」 |
| 8 | R2 | SQLite `json_extract(body_json, '$.placeholder') = 1` 在无 `placeholder` 的正常 `aborted` 半截正文上算出 SQL `NULL`，`NOT (1 AND NULL)` 会误滤正常消息 | 小白 | 收 | v3 改用 `CASE WHEN json_valid(body_json) THEN COALESCE(...) ELSE 0 END`，彻底消灭 `NULL` 传播且畸形 JSON 不抛错，U-02 增补可红断言 |
| 9 | R2 | 空活跃段切入时省略 `seq` 调 `POST /read` 仍可能吞加载期间新落库消息，且异步返回前切走缺实时守卫 | 小嘎 / 小咪 / 小白 | 收 | v3 删除全部自动无参 `POST /read`；`GET /messages` 同同步 tick 返回只读 `readSnapshotSeq`，所有自动读 100% 传 `{ seq }` 且发送前实时校验 `isChatActivelyViewed`；无参 `POST /read` 仅留给手动右键 |
| 10 | R2 | `ackedSeq` 必须记服务端真实 `res.lastReadSeq`，否则流式夹紧（发 7 夹 5）后 `#6` 定稿不会重试 | 小白 | 收 | v3 `POST /read` 返回 `{ ok: true, lastReadSeq: r.cursor, unread }`，前端以 `Math.max(ackedSeq, res.lastReadSeq)` 更新，U-12 增补用例 ⑨ |
| 11 | R3 | 当前可见会话收到 `unread=1` 若丢弃不落 `unread[cid]`，300ms 内切走 cancel 会导致服务端有未读而本地永暗 | 小白 / 小嘎 | 收 | v4 实现数据层与渲染层分离：`unread[cid]` 始终保存服务端权威计数，渲染层 `ChatList.tsx` 经 `visibleUnreadCount` 对当前可见底部态隐藏红点；U-12 增补用例 ⑩ |
| 12 | R4 | `POST /read` HTTP 回包 `res.unread=0` 若晚于新消息 WS `count=1` 到达会抹掉新红点 | 小白 / 小嘎 | 收 | v5 HTTP 回包仅更新 `ackedSeq`、绝不写 `unread[cid]` 或改 `unreadEpoch`；未读计数唯一实时流走单条有序 WS，断线靠 `loadUnread()` 补齐；U-12 增补用例 ⑪ |
| 13 | R5 | 断线前旧 `loadUnread()` 返回 `0` 若晚于重连后新 `loadUnread()` 返回 `1` 且期间无 WS 事件，`unreadEpoch` 不变仍会倒序抹红点 | 小白 | 收 | v5.1 给 `loadUnread()` 增加单调请求代次 `loadUnreadGen`，仅接收最新代次回包、整包丢弃旧快照，U-12 增补用例 ⑫ |

## 待六月拍板

1. **D1**：`<memory_blocks>` 是否追加 `updated_at="YYYY-MM-DD"`（推荐默认：**B 不加**；替代：A 开启）。
2. **D2**：`memory_policy.enabled === false` 时是否跳过 `memoryRules` 骨架段（推荐默认：**A 跳过**；替代：B 保留）。
3. **D3**：防复述系统提示词是否同步扩展 `checkCoreDedupe()` 算法（推荐默认：**A 仅提示词联动**；替代：B 扩展算法）。
4. **D4**：手动右键无参 `POST /api/chats/:id/read` 在流式期间是否夹紧（推荐默认：**A 自动与手动均夹紧**；替代：B 仅自动夹紧、手动可不夹紧）。
5. **D5**：`POST /api/chats/:id/read` 广播收敛策略（推荐默认：**A 仅发 `unread`**，已实测全仓 0 处监听 `POST /read` 的 `chats_changed`；替代：B 双发）。
6. **D6**：浏览器后台标签页收到当前会话新消息是否不自动标已读（推荐默认：**A 后台不自动标已读**，切回前台补刷并按 `renderedSeq` 标读；替代：B 一律自动标已读）。

## 我的判断

这 5 轮评审含金量极高，没有一条凑数意见——每一轮都精准打中了真实的线上/并发缺陷：
- **R2 的 SQL 三值逻辑 `NULL` 陷阱**（无 `placeholder` 的正常 `aborted` 半截正文会被 `NOT (1 AND NULL)` 静默过滤）和 **`ackedSeq` 流式夹紧不重试**，是写代码时很容易滑过去的高隐蔽 bug；
- **R2→R5 连续四步把前端未读状态机打磨到数学级无竞态**：
  1. `GET /messages` 彻底纯只读 + 同 tick 返回只读 `readSnapshotSeq`，消灭一切自动无参 `POST /read`；
  2. 数据层 `unread[cid]` 恒存服务端计数 + 渲染层 `visibleUnreadCount` 隐藏当前可见底部态（防 300ms 内切走吞红点）；
  3. 写游标回包只改 `ackedSeq`，计数唯一实时流走有序 WS（防 HTTP/WS 乱序）；
  4. `loadUnreadGen` 请求代次 + `unreadEpoch`（防双 HTTP 快照倒序与旧快照盖新 WS）。
- 按规范满 5 轮收口，小白 R5 提出的最后 1 条 `loadUnreadGen` 本质上是 3 行防乱序代码、零架构分歧，已直接合入 `PLAN` v5.1 并配齐 U-12 用例 ⑫，无需加开第 6 轮。
