# v0.25.0 更新说明：反馈五件 + 群规则/摘要/预设表情

> 六月 2026-12-01：「正在思考要 F5」「不是活跃窗口看不到最近消息」「提示加个 X」
> 「摘要能做个开关吗」「群规则私聊也在候选里」「能不能加全局设置，每群跟随或独立」
> 「把加好的表情都放进预设」。
> 方案与三人评审：`docs/plans/PLAN-20261201-反馈五件.md`、
> `docs/reviews/REVIEW-20261201-反馈五件-三人审议.md`。by 知理 · 2026-12-02

---

## 一句话

这一版把**等待、预览、提示、摘要、群规则、预设表情**六条日常链路的毛边收掉：
不再等 F5、左栏能看到每个会话最后一句、错误提示能收起来、摘要不再按累计值每轮重跑、
群规则有了全局默认、新装就有 87 张预设表情。

**schema 不变（v11），没有迁移；老数据原样能开。**

---

## 1. 「正在思考」不再等 F5（#2）

- 四条建 queued 占位的路径（多人群聊 / 强制开口 / 重试 / 续写）都先推 `message`、再推 `message_status`。
- 前端按 id upsert，刷新前后看到的是同一条「正在思考」气泡；断线重连也不会只剩空位。

## 2. 左栏最近消息预览（#3）

- `Chat` DTO 新增 `last_message`：id / seq / 说话人 / 类型 / 120 字文本 / 时间。
- 服务端批量查询（每个 chat 取前 3 条，JS 跳过 pass/noop/empty），`/api/bootstrap`、`/api/chats` 都带。
- WS `message` 不再对非当前 chat 直接 return：可见消息会更新左栏预览和活跃时间。
- 排序 `sortChats()` 改用 `last_message.at ?? updated_at`，显示和排序同一口径。
- 群聊预览带「说话人：」前缀；空正文按图片/文件兜底。

## 3. 通知 X + 工具卡开关（#1）

- `empty_completion` / `bad_args` / `truncated` 三类提示加 X；按 message id 存 localStorage，本机刷新后仍隐藏。
- 会话「···」菜单新增「恢复本会话已隐藏的提示」；不删库、不改 schema。
- 设置 → 界面新增「工具卡：全部显示 / 仅显示失败」(`ui.prefs.toolCards`)。
  - 按**调用项**过滤，不是整卡一刀切；仅失败模式下全成功的卡不渲染，有失败的卡照常显示。
  - 纯视图开关，不影响导出/统计/落库。

## 4. 摘要：按锚点计数 + 三态开关 + 并发锁（#5）

- **触发改成数锚点之后的积压**：≥20 条或 body 字节 > 90KB（≈3 万 token）；不再看 session 累计 `stats.turns/tokens`。
  - 修的是「过阈值后每一轮都可能重摘」——实测 13 分钟 3 次、一次 thinking 打出 16194 输出。
- 单会话 `summary_mode: inherit | on | off` + 全局 `settings['memory.summary_auto']`；手动「立即摘要」始终可用。
- 进程内并发锁：同一会话同时只允许一次摘要，第二个返回「正在摘要」，不花第二份钱。
- 失败冷却 10 分钟 (`summaryBackoffUntil`)，不再失败后下一轮立刻重试。
- 摘要请求显式 `reasoning:'off'` → `reasoning_effort:'none'`；不支持该值的端点 400 时自动去掉重试。
- HTML 导出补上摘要（以前 MD/JSONL 有、HTML 漏）。
- 设置 → 数据页：自动摘要全局开关、当前会话三态、每段「立即摘要」+ 结果。

## 5. 群规则：全局默认 + 每群跟随/独立（#6）

- 新增 `settings['chat_rules.global']`，只存策略字段；`safe_mode*` / `model_tier` / `summary_mode` 永远单群。
- 每个群 `rules_mode: inherit | custom`：
  - 新群默认 `inherit`（建群时显式带 rules 则 `custom`，不吞调用方的规则）；
  - 存量群没有该字段 → `custom`，行为不变。
- 群规则页顶部可切「这个群 / 全局默认」，同一份表单；`inherit` 时策略只读、刹车仍可编辑；切到 `custom` 会把当前生效值复制过来。
- 顺手：群规则下拉只列群聊，私聊不再出现在候选里。
- `agent_can_pass=false` 修成 prompt 不再提供 `[pass]`；模型硬回仍折叠为 pass，写 `pass_forced` 留痕、不重试。想「抽中必回」用 `min_speakers`。

## 6. 预设表情包（#4）

- 新增 `scripts/export-preset-stickers.mjs`：从现库导出 **87 张 / 9 组 / 25.8MB** 到 `assets/preset-stickers`（Grok 小恶魔 9 张）。
- 首启 `seedIfEmpty()` 调 `importPresetStickers()`：空表情库才导入；已有表情的老库只记旗标，不塞预设。
- 批量直插 + 一次冲突重算 + 一次 layout 写入：首启 3.3 秒（逐张 `createSticker` 要 51 秒）。
- 去重：同 blob 或同 `normalizeKey(label)` 跳过；分组/顺序一并恢复。
- `build-dist` 把预设包拷进 `dist/assets`；便携包自带，新装打开就是 9 组。

## 7. 手机端：同一个聊天里切会话段

- 手机「···」新增「会话段…」；底部抽屉固定 68% 屏高（上限 600px），portal 挂 `body`，不再被输入区裁成一条。
- 复用桌面 `SessionBar` 的同一份列表（全部 / 各段 / 分叉 / 已归档 / 取消归档并继续），不抄第二份。
- 桌面仍是标题栏会话段下拉；手机选完自动收起。

## 8. 顺手

- 设置遮罩点空白不再关闭，只留右上角 ✕。
- 版本号 `0.25.0`；`package.json` 与 `apps/server/src/version.ts` 同步。

## 9. 验收

- 全量 **103 套 / 3598 项全绿**（`accept-all`，2026-12-02 02:04）。
- 新增：`accept-summary-trigger` 10 项、`accept-rules-scope` 13 项、`accept-preset-stickers` 8 项。
- 关键回归：brakes 24、queue 24、interactions 34、chatgroups 27、pin-layout 59、ui-layout 69、ui-tab 22、cost-fx 80、summary 57、memory-rules 40。
- 双端 `tsc --noEmit` 0。

## 10. 升级提示

- **schema 仍是 v11，不需要迁移**；老库直接开。
- 升级后 vault 会锁，需在页面输口令。
- 存量群默认 `custom`，不会突然改行为；新群默认跟随全局，可在群规则页切回独立。
- 已有表情的库不会自动塞预设；想要预设可新建一个空库或手动导出导入。
- 摘要开关默认开；关掉后已有摘要继续注入，手动摘要仍可用。
- 工具卡默认「全部显示」，可在设置 → 界面切「仅显示失败」。
