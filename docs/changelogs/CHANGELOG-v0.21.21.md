# v0.21.21 更新记录（含 v0.21.18 ~ v0.21.21 四版）

> 这一版把「小嘎全库审查 68 条」全部落地，四个版本一次发（v0.21.18 / 19 / 20 / 21）。
> 摘要版见 `docs/CHANGELOG-SUMMARY.md`；方案与逐条结论见 `docs/plans/FIX-PLAN-20261128-v0.21.18.md`。
> by 知理 · 2026-11-29

---

## 一句话

修掉 **5 个 P1**（含「局域网免令牌下载整库」的静态兜底路径穿越）、**16 个 P2**、
以及分两批收掉的 **P3**（入口不设防一族 + 8 条低风险项）。**schema 仍是 v11，零 DDL**。

---

## v0.21.18 · 安全与「落错段」

- **★★ 静态兜底路由路径穿越**：`GET /../../data/app.db` 曾能整库下载（实测 74MB），
  而鉴权只对 `/api/` 前缀要令牌 → 局域网同网段设备免令牌可读。现在改成
  **枚举 `dist/web` 白名单** + `..`/`%5c`/`\0` 一律 404 + 命中后 realpath 二次断言；深链刷新仍回 index.html
- **store 三件套**：`boot()` 重入闸 + 复用已有 socket（`CONNECTING` 也算活）；拆出 `refreshStore()`
  （只刷数据、不碰 ws），7 处「开刹车 / 存设置 / 存记忆 / 切档 / 归档恢复 / safe_mode」全改调它；
  `loadMessages` 竞态整段丢弃；`boot()` 不再无条件 `selectChat`（以前会清掉「将发到 X 段」）
- **`activeTurns` 只进不出**：`finally` 带身份比对删除（以前每轮泄漏一个 controller，
  且对已完成消息点 stop 会假成功）
- **`extra/` junction 洞**：挂载点被换成 junction 时能读到外面。现在根的 realpath 必须逐字等于配置值
- **两个 v0.21.17 回归**：`disablePass` 的 `[pass]` 字面量不再被吞成空正文；
  失败占位句改落 `body.error.note`（`error.chars` 不再虚高、续写 prompt 不再被污染、L1 补一句人话）

## v0.21.19 · 记忆层越界

- **判重不再吃 L3 core**：一条普通 `memory_insert` 曾能把 `rules` 整块覆盖成一句话（绕过 1500 字上限）
- **`memory_replace` 三道闸**：空串 / L3 core / 归属；`memory_forget` 补归属
- **工具 schema 收口**：`memory_search` 的 `scope/since/until`、`memory_insert` 的 `scope` 从没接线，删掉

## v0.21.20 · 表情 + 入口

- **表情标签 20 → 40 字节**（约 13 个汉字）；前端不再自己存一份上限，改读 `/api/stickers` 的 `limits`
- **表情「改描述」**：功能一直在（点名字进编辑 + `PUT /api/stickers/:id`），补了一个看得见的「改」按钮
- **入口不设防七条**：消息/搜索 `limit` 钳位（`-5` 是 SQLite 的「无上限」）；未知 chatId 回 404 且不写孤儿游标；
  空页不重置已读游标；建群四道校验（kind / 成员存在 / dm 单人 / rules 白名单）；表情 blob 必须是真 blob；
  `forkSession` 进事务；`chats_changed` 不再拿空 activeChatId 去请求

## v0.21.21 · 收尾（P3 批）

- **版本号**：`version.ts` 的 `APP_VERSION` 作为代码里唯一真源（`/api/health`、启动横幅、导出头、
  便携包名全读它）；以前三处各说一种版本
- **core 块进 FTS**：新建 / 改写 / 迁移三条路都补 `memories_fts`（以前 rules 里的规矩在 FTS 腿搜不到）
- **LIKE 按字面匹配**：`%` `_` 不再当通配符
- **`view_image` 越界报错**（不再静默钳到末位）；列表模式识图描述包围栏；web 工具失败文本包围栏
- 三处头像不再用 latin1 回字节；`toAgentDto` 只剩 `core/dto.ts` 一份

---

## 验收

**93 套 / 3293 项全绿**（新增五套：`accept-secfix` 18 / `accept-mergefix` 12 / `accept-memfix` 20 /
`accept-entryfix` 25 / `accept-dbatch` 14）。`tsc` 双端 0，`accept-count` 对账 0。

## 已知边界（这一版没动）

- 老消息里的「（生成失败：…）」占位句洗不掉（气泡/续写/L1 都做了兼容剥离，FTS/导出保留历史原文）
- 静态白名单是进程内缓存：`build:web` 之后要重启服务
- 用户名仍是 20 字节上限；`stat` 对 pdf 恒 `readable:true` 是死字段
