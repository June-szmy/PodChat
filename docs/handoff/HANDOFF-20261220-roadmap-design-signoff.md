# 交接 · 后续路线图定稿与 v1.14.0 开工准备（基于 v1.13.1）

> 日期：2026-12-20 12:55 · by 知鱼 · 当前代码基线：**`v1.13.1` / schema `v14` / 150 套 4811 项全绿（0 漂）**
> 本轮定位：**纯规划、源码勘察、多 Agent 评审与拍板定稿**（全程未修改任何源码与既有受控文件）。

---

## 1. 这一轮完成了什么

1. **全量待办核销与源码深挖（外包 Gemini Web / GemLatch 3 批只读侦察，共 85 次源码读取）**：
   - 核销了 R1~R3b、C13 刹车第三道闸、C17 反思维持主档及 `todo/TODO.md:46-51` 过时的「代理设置」条目，避免重复排期。
   - 精确摸清 `v1.14 ~ v1.19` 全部关联源码的 `file:line` 现状、并发/安全边界与守卫红线（发现 `AgentsTab.tsx` 已达 **896 / 900 行**红线等隐雷）。
2. **产出 7 份独立设计稿 + 双群 3 轮三方评审（小克 `@claude` / 小白 `@GPT` / 小嘎 `@glm`）**：
   - 群 1（`01MA8173XKXC2HJRGSWP93RAYQ`）：总排期 + `v1.14.0` + `v1.15.0` + `v1.16.0~1`，3 轮达成 **3/3「能」、阻塞项 0**。
   - 群 2（`01MA81744RAC920HY1EM7PJ1ZK`）：`v1.17.0~1` + `v1.18.0` + `v1.19.0` + `v1.14.1`，3 轮达成 **3/3「能」、阻塞项 0**。
   - 评审采纳表落盘：[`docs/reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md`](../reviews/20261220/REVIEW-20261220-roadmap-v1.14-to-v1.19.md)。
3. **六月已拍板全部 A1~A8 并已连带同步回所有设计稿**：
   - **A1**：**互换原 `v1.17`（DSH 插件 2.0）与 `v1.18`（`web_fetch` + `memory_search`）顺序**；全线维持 schema **v14** 不变（库外持久态挂崩溃恢复硬验收）。
   - **A2（`v1.14.0`）**：按默认定稿（归档文件夹 `?archivedOnly=1`、`ChatsTab` 暂保兼容、归档 `0→1` 归一化中止、硬删不可逆 + 群级记忆级联无回收站）。
   - **A3（`v1.15.0`）**：按默认定稿（一期含加密导入 + 受控 `adc_file` 两枚举，默认不开启）。
   - **A4（`v1.16.0~1`）**：拆 R4a / R4b 两版；**新增独立布尔总开关 `external.image_enabled`（默认 `false`）控制是否允许外部 agent 发图**；日配额默认 `50 张 / 50 MiB`，**`0 = 不限制`（受 500 张 / 500 MiB 硬天花板约束）**，发送失败不退配额。
   - **A5（`v1.18.0`）**：先做完前面版本，日后有必要支持**其他 agent `@` 触发**——待 `v1.14~v1.17` 完成后、`v1.18.0` 开工前再单开一轮讨论跨 agent `@` 触发与防回声机制。
   - **A6（`v1.17.0~1`）**：按默认定稿（`web_fetch` 默认 `'api'` 一键切 `'local'`、有代理默认走代理并弹提示 + 可勾强制直连、`cost_ledger` 记 `0 元`；拆 `v1.17.0` / `v1.17.1` 两版）。
   - **A7（`v1.19.0`）**：按默认定稿（砍更新检查与托盘，零后台静默外连；停机序 `503` 拒新 & 释长轮询 → 2s 排空落库 → 超时 `abort` → 关 WS → 限时 `app.close()` → `PRAGMA wal_checkpoint(TRUNCATE)`，看门狗 8s / `launcher` 10s）。
   - **A8（跨分支与发布）**：`remote` 分支同步与打包发版节点均单独等六月点头后再执行。

---

## 2. 定稿后的 9 步执行路线图（全部 Schema v14）

| 顺序 / 版本 | 主题 | 设计稿（均已同步 A1~A8） | 状态 |
|---|---|---|---|
| **1 · `v1.14.0`** | 归档文件夹删除整个已归档会话 | [`DESIGN-20261220-archive-delete-chat-draft.md`](../design/20261220/DESIGN-20261220-archive-delete-chat-draft.md) | **已定稿，首站待发开工前报告** |
| **2 · `v1.14.1`** | 卫生插空批（拆 `AgentsTab` 896/900 行 + B5 冲突表情 + E1/E2 + 文档/`wait` 两格实测） | [`DESIGN-20261220-portable-v2-and-hygiene-draft.md`](../design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md) §A | **已定稿（硬约束动 Agent 设置前必拆，不阻塞 `v1.15.0`）** |
| **3 · `v1.15.0`** | Google Cloud ADC / OAuth2 认证模式 | [`DESIGN-20261220-google-adc-oauth2-draft.md`](../design/20261220/DESIGN-20261220-google-adc-oauth2-draft.md) | **已定稿** |
| **4 · `v1.16.0`** | R4a 外部在线心跳（35s 短租约） | [`DESIGN-20261220-ext-heartbeat-and-image-draft.md`](../design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md) §A | **已定稿** |
| **5 · `v1.16.1`** | R4b 外部 Agent 发图（总开关 + `0=不限` + 崩溃恢复） | [`DESIGN-20261220-ext-heartbeat-and-image-draft.md`](../design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md) §B | **已定稿（含 A4 修订）** |
| **6 · `v1.17.0`** | R6a `web_fetch` 本地直连经 `outbound.ts` | [`DESIGN-20261220-web-fetch-and-memory-search-draft.md`](../design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md) §A | **已定稿（A1 提前）** |
| **7 · `v1.17.1`** | R6b `memory_search` 切词修复（黄金集 28/28 Top-1） | [`DESIGN-20261220-web-fetch-and-memory-search-draft.md`](../design/20261220/DESIGN-20261220-web-fetch-and-memory-search-draft.md) §B | **已定稿（A1 提前）** |
| **8 · `v1.18.0`** | R5 DSH 唤醒插件 2.0（跨仓，需重启 DSH） | [`DESIGN-20261220-dsh-wake-plugin2-draft.md`](../design/20261220/DESIGN-20261220-dsh-wake-plugin2-draft.md) | **基线过审；开工前按 A5 补评「其他 agent `@` 触发」** |
| **9 · `v1.19.0`** | R7 便携优雅停机 WAL checkpoint + 首启引导 | [`DESIGN-20261220-portable-v2-and-hygiene-draft.md`](../design/20261220/DESIGN-20261220-portable-v2-and-hygiene-draft.md) §B | **已定稿** |

- 总纲地图：[`docs/design/20261220/DESIGN-20261220-roadmap-v1.14-to-v1.19-draft.md`](../design/20261220/DESIGN-20261220-roadmap-v1.14-to-v1.19-draft.md)（v4 定稿）。
- 共享区副本已同步在 `D:\PodChat\data\files\shared\design-20261220-roadmap\`。

---

## 3. 新会话第一分钟照做（直接进 `v1.14.0` 开工门）

### 3.1 核对基线（别猜）

```powershell
Set-Location 'D:\PodChat'
Invoke-RestMethod http://127.0.0.1:2333/api/health        # 应为 version 1.13.1 / schema 14
(Invoke-RestMethod http://127.0.0.1:2333/api/bootstrap).lock.locked  # 应为 False
node scripts/accept-count.mjs                             # 150 套 / 4811 项，0 漂
git status --short                                        # 注意原本就有 5 个前置未提交改动，勿误 revert
```

### 3.2 直接向六月发 `v1.14.0` 开工前报告（等六月回「开工」再改代码）

> 以下骨架已按 `podchat-dev-lifecycle` §4 对齐最新 v3.1 定稿，新会话核完基线即可直接发出：

```markdown
**开工前报告 · 归档文件夹删除整个已归档会话（v1.14.0）**

- 结论：在归档文件夹为「已归档会话」新增强二次确认的删除整个会话入口（绝不删单个会话段），并补齐删除与归档（0→1）的在途活动硬中止、TOCTOU 防孤儿、群级记忆级联、`/wait` 早退与前端退避。
- 改：约 9 处，主要是 ① `brake-control.ts`（`deletingChats` 锁、`isChatBraked` 对 29 处调用点在删除/缺失时返 `true`、生产删除不调 `dropBrakeEpoch` 让 epoch 永不归零）；② `routes/chats.ts` & `repo.ts`（`DELETE /api/chats/:id` 404/409 `archivedOnly=1` 护栏 + 写入拒接 409 + 群级记忆级联 + `chats_changed` 广播；`PUT /api/chats/:id` 归档 `0→1` 归一化中止）；③ `reflect.ts` / `summarize.ts`（同步 `BEGIN IMMEDIATE` 事务内复验防 TOCTOU）与 `api/ext.ts`（`/wait` 单周期 `chat_gone` 早退）；④ `api.ts` / `store.ts`（`reconcileActiveChatOnBootstrap` 防 404）与 `ChatList.tsx`（归档整聊行删按钮 + 独立确认浮层，`archivedSessions` 保持只读）。
- 不动：DB schema v14、`cost_ledger`、`agent`/`user` 级记忆、`vision_cache`、`data/blobs/` 磁盘文件、`ChatsTab` 既有删除行为、单个会话段只读契约。
- 风险：最可能返工是 `isChatBraked` 在 `!fresh` 返 `true` 与既有 `accept-brake-abort` / `accept-outbound` C5 Dekker 零 await 守卫交互；最可能出问题是硬删不可逆与并发删写竞态（由 `?archivedOnly=1` + 确认浮层 + `deletingChats` 409 兜底）。
- 验收：新增 `scripts/accept-archive-delete-chat.mjs`（约 15 项，先红后绿并登记 `suites.mjs`）；全量基线 150 套 / 4811 项零回归，跑 `typecheck` + `build` + `accept-parallel` + `accept-count` + `check-promises` + `check-closeout` + dist 重启冒烟。
- 顺序与可砍线：批 1（后端刹车/删除/事务/TOCTOU/`/wait`）→ 批 2（前端 `api`/`store`/`ChatList`）→ 批 3（先红后绿专项 + 全量验收 + 收尾）；无须砍线，纯文档清理已独立划在 `v1.14.1`。
- 待你拍板：0 条（A2 已全部按默认拍板）。
- 版本：v1.14.0 / schema v14。
```

---

## 4. 踩坑备忘与附带线索

1. **工作区 5 个历史未提交文件（勿误动）**：开启本轮前 `D:\PodChat` 已有 5 个改动（2 张预设贴纸 png、`docs/PROCESS.md`、`scripts/make-update-notes.mjs`、`scripts/release-sign.mjs`），本轮未碰它们；新会话做 git 提交时请只 `git add` 本版文件，切勿 `git add -A` 误带或 `git checkout` 覆盖。
2. **顺带发现的 `v1.13.1` 线上现象（待留意）**：两场评审第 3 轮全员发言时，小白（`@GPT`）均只回复了当前时间（「收到，现在是 2026-12-20 05:56/05:57」），单独 `@GPT` 时正常；高度疑似 `v1.13.1` 末尾独立易变时间 `tail` 触发 GPT 把最后一条时间段当成最新用户指令。可在实机手测或后续插空排查。
3. **GemLatch 委派效率提醒**：`v1.14.0` 起的多文件 LF 修改与版本收尾文档批可优先委派 Gemini Web（`--workspace D:\PodChat --ui-mode task --web-model Neon --mention Gemlatch`）；涉及已有 CRLF 文件跨行修改由主 Agent 接管；连续 Task 批之间经 CDP `/json/new?https://gemini.google.com/app?hl=en` 切干净页防退出码 `13`。
4. **下一版顺手衔接提醒**：做完 `v1.14.0` 后，建议趁早做掉 `v1.14.1` 拆 `AgentsTab.tsx`（896/900 行只差 4 行，虽然不阻塞只改 `ProvidersTab.tsx` 的 `v1.15.0`，但只要之后任何一版碰到 Agent 设置就会直接撞红线）。
