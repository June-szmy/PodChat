# podchat 交接：现状与剩余工作（v0.10 时代的详版）

> ⚠️ **这份写过之后没跟着版本走，别拿它当现状用。**
> 现行状态看 [`../HANDOFF.md`](../HANDOFF.md)（§0 是现状），逐套断言项数看 [`SUITES.md`](./SUITES.md)，
> 「下一步做什么」看 `todo/TODO.md`。本文现在真正有用的是 **§四「坑」** 和 **§九 表情两件的过程记录**。
> 只把跟版本有关的三处数字更新到 2026-11-29（v0.23.0 / schema v11 / 96 套 3409 项），其余正文保持原样。
>
> 原题注：更新于 2026-11-20 21:30 · by 知理，对照 docs/DESIGN.md **v0.10.1**（端口 **2333**）
> **第一分钟先读 `docs/HANDOFF.md`**（三件事照抄能跑 + 最容易再踩的五个坑），这份是详版。
> 历史细节见 `docs/reference/PROGRESS.md`，差异登记见 `docs/design/DESIGN-落地差异.md`，已知缺陷见 `docs/KNOWN-ISSUES.md`。

---

## 一句话

**能用真 API 聊了，群聊有刹车，记忆能自动注入，钱能算清楚了，图能拖进来了，会话能真分叉了，手机也能连上了。**
P0 / P1 / P2a / P2b + P3 成本面板 + v0.10 局域网 + v0.11 便利性第 1 轮全绿（**160 套脚本 / 4993 项断言**）。
v0.6.2 修掉了 KNOWN-ISSUES 第 5 条那一族「说记账其实没记账」（见 `docs/changelogs/CHANGELOG-v0.6.2.md`）。
v0.10 补上了局域网访问（见 `docs/changelogs/CHANGELOG-v0.10.md`）；v0.10.1 补上了千问第五轮打出来的 8 个窟窿（见 `docs/changelogs/CHANGELOG-v0.10.1.md`）；v0.11 做了便利性第 1 轮（见 `docs/changelogs/CHANGELOG-v0.11.md`）。
剩下的都是「按设计不做」或「触发条件没到」，不是坏的。

---

## 一、十分钟上手

```powershell
cd F:\Documents\deepseek-harness\default-workspace\projects\podchat

# 1) 改完服务端必须重建（前端 + 服务端一起）
$env:TMP="$PWD\tmp\esbuild-tmp"; $env:TEMP=$env:TMP     # ★ 见下面「坑 1」
node node_modules/typescript/bin/tsc -p apps/server/tsconfig.json
node node_modules/vite/bin/vite.js build --config apps/web/vite.config.ts
node scripts/build-dist.mjs

# 2) 重启（先占端口的那个进程杀掉）
Get-NetTCPConnection -State Listen -LocalPort 2333 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
Start-Process node -ArgumentList 'dist/server.js' -WorkingDirectory $PWD -NoNewWindow

# 3) 全套回归（160 套 / 4993 项，约 7 分钟；跑完会自动写 tmp/accept-count.json）
node scripts/accept-all.mjs
```

**服务当前在 `http://127.0.0.1:2333`，跑的是 `dist/server.js`（不是 dev 模式）。**
vault 是口令模式（重启后锁着，要在页面输一次）。数据在 `data/app.db`（schema **v11**，`/api/health` 报 `version 0.23.0 / design v0.23.0` + 库血统）。

---

## 二、这套东西现在长什么样

| 模块 | 状态 | 关键文件 |
|---|---|---|
| schema v7 | ✅ | `schema.sql` + `_v2`（记忆版本链）+ `_v3`（成本账本）+ `_v4`（库血统）+ `_v5`（识图缓存）+ `_v6`（成本单价快照）+ `_v7`（抽签元数据）；v0.11 没升 schema，但做了 L3 `user` 块的数据搬迁 |
| 三种 provider | ✅ mock / ollama / openai-compat | `providers/` |
| 流式 + 串行队列 + 四边界 | ✅ | `core/turn.ts` / `core/writer.ts` |
| 群聊发言策略 | ✅ mention + pooled（LRU 补齐、整词匹配） | `core/strategy.ts` |
| 硬刹车六道 + 自动接力 | ✅ | `core/brakes.ts` + `core/orchestrator.ts` |
| 记忆三层 + 3S 装配 | ✅（**v0.6.1：L1 按 session 隔离**） | `core/memory.ts` / `core/context.ts` |
| 三路检索（关键词/FTS/LIKE/标签） | ✅ + **黄金集回归基线** | `core/memory.ts` 的 `extractKeys` + `retrieve` |
| 判重四档 | ✅（**v0.6.1：短串反义不被长度闸漏掉**） | `core/memory.ts` 的 `dedupe` |
| **摘要 + 日期保真自愈 + 防造假日** | ✅ v0.6 / **v0.6.1 加闸** | `core/summarize.ts`（三档 + 日期集合包含 + 确定性事实块） |
| 反思（四条件 + 防抖） | ✅ | `core/reflect.ts` |
| **成本账本 + 价目 + 面板** | ✅ v0.6 / **v0.6.1 加缓存价 + 按用途** | `core/cost.ts` + `Settings.tsx` 的 `CostTab` |
| 可解释性（why / 三层用量） | ✅ | `core/context.ts` + `web/WhyPanel.tsx` |
| 引用回复 / Markdown / 未读 | ✅ | `web/MessageBubble.tsx` / `Markdown.tsx` |
| **拖拽发图 / 粘贴 / 自定义头像** | ✅ v0.6 | `media/upload.ts` + `Composer.tsx` + `lib/image.ts` |
| **会话分叉** | ✅ v0.6（**v0.6.1 才真正隔离上下文**） | `repo.ts` 的 `forkSession` + 气泡「分叉」按钮 |
| **库血统（报 bug 先看这个）** | ✅ v0.6.1 | `db/index.ts` 的 `DESIGN_VERSION` + `/api/health` |
| **识图（VLM describe）** | ✅ v0.7 | `core/vision.ts` + `Settings.tsx` 的 `VisionTab` |
| **联网搜索** | ✅ v0.8 | `core/websearch.ts` + `Settings.tsx` 的 `SearchTab` |
| **成本单价快照** | ✅ v0.9 | `core/cost.ts` 的 `recordCost` + `schema_v6.sql` |
| 设置页九个页签 | ✅ | `web/Settings.tsx` |

---

## 三、真正缺的

### 3.1 按设计就不做（不是欠账）

见 §五。这一栏现在比上一轮短了，因为四条欠账里三条补上了。

### 3.2 P3 剩的

| 功能 | 状态 | 说明 |
|---|---|---|
| 时间线观察台 | ❌ | §19 列为不做 |
| PWA / manifest | ❌ | 响应式已做，装到桌面没做 |
| 向量检索 | ❌ | §8.4 的四条触发条件没到（现在记忆才十几条） |

### 3.3 会话与数据

| 功能 | 状态 |
|---|---|
| 新建会话、归档（归档触发一次反思） | ✅ |
| 导出 md / jsonl / html | ✅ |
| 一键备份（VACUUM INTO + 剥密钥） | ✅ |
| **会话分叉（从某条消息 fork）** | ✅ v0.6 |
| **成本面板 + 价目表** | ✅ v0.6 |
| 拖拽发图 / 粘贴图片 / 自定义头像 | ✅ v0.6 |
| 局域网访问模式 | ✅ **v0.10**（令牌 + 限流 + DNS rebinding 挡板；`/api/__mock__/*` 在该模式下自动 404） |
| 检索权重反馈（§8.7 第四件） | ❌ L2 列表里「这条有用/没用」的按钮没做 |

---

## 四、坑（踩过的，别再踩）

1. **Vite 构建会因 esbuild 临时目录权限失败** —— 报 `Access is denied` 删临时文件。
   解法：`$env:TMP`/`$env:TEMP` 指到项目内 `tmp/esbuild-tmp`。
2. **验收脚本不许 `import` 服务端模块拿库句柄** —— 会指向 live 的 `data/app.db`。
   `dataDir()` 读的是**进程环境的 `DATA_DIR`**，不是脚本设的那个。一律只走 HTTP API。
3. **mock 的脚本队列是全局的** —— `/api/__mock__/script` 塞的脚本对下一次 mock 调用生效，不区分 agent。
   每个套件进门先 `POST /api/__mock__/clear`。**尤其注意门控（gate）也是一次调用**：
   开了 `gate_mode=llm` 的 chat 会先把脚本吃掉，验收时通常要把 gate 关掉。
4. **`GET /api/chats/:id/messages` 会推进读游标** —— 轮询要加 `&read=0`。
5. **跑全套前一定要重建 dist** —— 2333 上跑的如果还是旧代码，结果是假的。
6. **`dist` 和 `tsx` 是两条数据路径**（v0.6 踩到）—— `build-dist.mjs` 曾经只拷 `schema.sql`，
   于是打包产物里 v2/v3 的表**从来没建过**，而所有验收脚本跑 `tsx` 读 `src/db/`，天然有文件，
   12 套全绿也没发现。**改 schema 之后一定要用 `node dist/server.js` 起一次、看 `/api/health` 的 schema 版本。**
7. **blob 是分片存的**（v0.6 修）—— `blobs/<hash 前 2 位>/<hash><ext>`。写和读必须用同一个路径规则，
   否则「传上去了但 404」。`resolveBlob` 现在分片优先、平铺兜底。
8. **上传的类型判定以文件头为准**（v0.6 修）—— 只信客户端 `Content-Type` 会让一段文本伪装成 `image/png` 存进去。
9. **文档里别用 PowerShell here-string 写中文 markdown** —— 反引号会被当转义符。
   **更隐蔽的是 `Add-Content -Encoding utf8` 写 CSS / markdown**：控制台代码页不是 UTF-8 时中文会变成乱码
   （v0.6 在 `MessageBubble.module.css` / `Settings.module.css` 各中了一次，靠 grep 中文注释发现的）。
   要么用 `write` 工具整文件写，要么写完立刻 `read` 一遍确认中文正常。
10. **（v0.6.1）`migrate()` 会被跑两次** —— `main.ts` 里 `getDb()` 已经迁移过一次，紧接着又显式 `migrate(db)` 一次。
    **任何「只在第一次做」的逻辑都不能用「schema_version 表在不在」当判据**（第二次跑时它当然在），
    要用「这件事做过的标记在不在」。`db_lineage` 那段就被这个坑咬过：新库第二次跑时把「出生版本」覆盖成了 unknown。
11. **（v0.6.1）soak 的 DB 增长要验线性，不要验绝对值** —— 每轮约 8KB（`body_json` + `usage` + `why`）是正常的，
    写死一个「每轮 < 8KB」的阈值会因为 `why` 变大而误报。要抓的是**超线性**（那才说明有东西在无限累积）。
12. **（v0.6.1）造老库 fixture 别手搓最小 schema** —— `schema.sql` 全是 `IF NOT EXISTS`，
    表一旦存在就不会补列，后面的 `CREATE INDEX ON messages(chat_id, seq)` 会直接 `no such column`。
    正确做法：**用完整 schema 建库 → 删掉 `db_lineage` → 版本改回 3**（见 `accept-lineage.mjs`）。
13. **（v0.6.2）「返回了某个 action」不等于「那件事真的做了」** —— `duplicate` 分支返回
    `action:'bumped'` 整整一轮，`bumpMemory()` 一次都没调，而验收只断言了「不新增条目 + 返回 bumped」，
    所以一直是绿的。**要同时断言「库里的值」和「响应里的值」**；改库不改返回值同样是洞
    （`retrieve()` 就栽在这里：`memory_search` 的 `hits` 恒比库里少 1）。
    另外，**封顶这类约束要收进被调函数**，留在调用方那条新路径必然漏。
14. **（v0.6.3）`Content-Type: application/json` 别无条件带** —— DELETE 没有 body，
    带了会被 Fastify 挡成 `400 FST_ERR_CTP_EMPTY_JSON_BODY`，**请求压根到不了路由**。
    这个坑的可怕之处是三重伪装：脚本不检查 DELETE 的返回值、调用处 `.catch(() => undefined)` 吞错、
    数据库不会告警 —— 攒到「跑够多轮后偶发红」才露头。**收尾清理要验「垃圾真的没了」，不能只看有没有报错。**
15. **（v0.6.3）验收别只打 API** —— 「后端支持」和「用户能用」是两件事。
    点新会话没反应那一次，22 套全打 API 的验收**永远是绿的**，因为 API 本来就是对的。
    分段这类界面逻辑要抽成纯函数、让脚本直接 import 前端源码跑断言（见 `accept-timeline`）。
16. **（v0.6.3）偶发红要么是并发，要么是累积状态** —— 先别当抖动。
    这次是后者：测试自己写进生产库、还因为第 14 条清不掉，把 handle 的 UNIQUE 槽位占满。
    修完要补一条「本套造的东西真的没了」的断言。
17. **（v0.17.0）往非 UTF-8 文件 append 是静默损坏** —— 追加写的是 UTF-8 字节，
    原文件是 GBK 的话，追加完就是「前一半 GBK + 后一半 UTF-8」，两边都解不干净。
    **现在 `append_file` 直接拒非 UTF-8**（让模型改用 `write_file` 整篇重写）；
    判定必须在追加前读一遍原文件，不能只看扩展名。
18. **（v0.17.1）terminate 掉的 worker 的 `exit` 事件会晚到** —— 事件处理器如果写的是
    「只要没完成就当失败」，它会把**刚 spawn 的新 worker** 判死：超时后同目录剩下的文件再也搜不到。
    解法：每个 worker 一个 generation，事件带上代号，对不上就忽略。
    ★ 这个 bug 一开始被一条**方向错了的断言**盖住（只断言「超时报了路径」，
    而那个文件后面本来也没有命中）。**阴性用例要能证明「跳过之后还继续了」。**
19. **（v0.17.2）`createRequire` 重复声明只在 dist 里炸** —— `build-dist.mjs` 的 banner 里
    `import { createRequire }`，`pdftext.ts` 也 import 一次，打包后文件头两遍同名声明 →
    `SyntaxError: Identifier 'createRequire' has already been declared`，**服务起不来**。
    所有验收都跑 tsx，一条都不会红。**改完服务端代码要单独起一次 `node dist/server.js`。**

---

## 五、按设计本就不做（不是欠账）

- 消息正文加密（与 FTS/grep/导出互斥，§11.2 已论证）
- docker compose
- 其余四种发言策略（natural / list / round_robin / director）
- embedding 向量检索（§8.4 四条触发条件没到）
- 多用户 / 权限体系
- 语音 / 视频
- `relevance_gate`（v0.5.4 删了）
- 时间线观察台（§19）
- **成本面板的「预算提醒 / 账单导出」**（v0.6 明确不做：那是记账软件的事，我们只回答「花了多少、花在哪」）

---

## 六、建议的下一步顺序

1. **真模型跑一遍全链路**（用真 key 而不是假端点）：假端点验的是协议，真模型验的是「用起来顺不顺」。
   现在多了一个好处——**有黄金集和 soak 了**，真模型上的召回退化能查出来。
2. **检索权重反馈**（§8.7 第四件）—— L2 记忆列表里「这条有用/没用」，把反馈喂回 `importance`。
   配合黄金集一起做，正好能验「反馈有没有真的改善召回」。
3. **PWA / manifest** —— 响应式已经好了，加个 manifest + service worker 就能装到桌面。
   （v0.10 之后这件事才靠谱：手机得先能连上。）
4. 向量检索（等 §8.4 的触发条件：记忆条数上量了再说）—— 接之前先把黄金集跑一遍当基线，
   接完再跑一遍，**首次有能力回答「召回是变好了还是变差了」**。
5. 局域网 HTTPS（自签证书 + 手机信任链，麻烦；不急）

> 原来的第 2 条「局域网访问模式」已在 v0.10 做掉了（`docs/changelogs/CHANGELOG-v0.10.md`），从这张表里撤了。

---

## 六·B、暂缓的活（六月 2026-11-20 说「先记下来，后续再做」）

| 事项 | 为什么值得做 | 卡在哪 |
|---|---|---|
| ~~**刹车总开关**~~ | ✅ **v0.12 已做完**（见 `docs/changelogs/CHANGELOG-v0.12.md`）：聊天区头部红按钮 + `POST /api/chats/:id/safe-mode`，**持久化**（重启后依然有效），消息照存不吞，入口闸 + 接龙闸两道 | — |
| ~~**归一化（3b）**~~ | ✅ **v0.13.3 已做完**（`CHANGELOG-v0.13.3.md`）：`normalizeKey` + `normalized_key` 回填 + partial 唯一索引 + 冲突冻结与自愈 + 唯一命中才算 | — |
| **noop 三态化**（千问第八轮 ①） | ✅ **v0.13.4 已做完**（`CHANGELOG-v0.13.4.md` §1）：`body.turn_outcome` 三态 + 存量迁移 + L1 留痕 + 重试三条边界（不算 chain / 不算 speaker / 每人 3 次） | — |
| **lint 版本表改「历史进 baseline / 新增照扫」**（千问第八轮 ②） | ✅ **v0.13.4 已做完**：版本表照扫、历史进 `versionEntries`、豁免必带理由（≥3 个非空白字符）、`okMarks` 单调不增 | — |
| **`<!-- promises-ok -->` 加两道约束**（同 ②） | ✅ **v0.13.4 已做完**，见上 | — |
| **补行为断言：epoch 判定每 turn 一次**（千问第八轮 ③） | ✅ **v0.13.4 已做完**（`accept-epoch.mjs` 52 项）：依赖面 / 假时钟 / **链内三条逐字节一致** / 跑到一半改库不变 / 重启不变 | — |
| **依赖面断言**（同 ③） | ✅ **v0.13.4 已做完**：`stickerwindow.ts` 的 import 白名单 + 两个纯函数的源码级禁时钟 | — |
| **`body.why` 记 epoch 快照**（千问第八轮 ⑤） | ✅ **v0.13.4 已做完**：`why.epoch` = seq / hash / shown / omitted / pinned / rotated / total / mode | — |
| **附件级占位判据 + 四条读路径断言**（千问第八轮 ④） | ✅ **v0.13.4 已做完**（`accept-attachments.mjs` 32 项）：判据下沉 + server/web 防漂 + 四条路径各一条 | — |
| **归一化的三个口径要写明**（千问第八轮 ⑥） | ✅ **v0.13.4 已做完**：三个「不管」写进 DESIGN §22.10.14.1 + 各一条断言；NFD 折、0/1/10/11/31 边界补齐 | — |
| **§15 的 26 条风险各挂一个验收用例编号** | ✅ **v0.13.4 已做**：`docs/reference/RISK-ASSERTIONS.md`，26 条逐条写「哪条断言会红」，★ **明写 1 条无断言（#4 幻觉传染）** | — |
| **#4 幻觉传染的断言**（RISK-ASSERTIONS 的 P0） | ✅ **v0.13.5 已做完**（`accept-provenance` 34 项）：`wrapUntrusted()` 围栏 + 埋的注入句只在围栏内 + `source_kind` 三层各记对 + 按视角断言。★ 补的时候发现 `UNTRUSTED` **压根没实现**（RISK-ASSERTIONS 里我写成了「都有实现」） | — |
| **#18 persona 只读的断言**（P1） | ✅ **v0.13.5 已做完**（`accept-p2a` 22 → 28 项）：闸在写入函数上 / schema 里没有 persona / 被拒后库里真没变 / 用户改得动的反向断言 | — |
| **v0.15 文件能力二期** | ① `grep_file`（ReDoS 防护）② `append_file` / `stat` / 显式 `if_match` ③ pdf / zip 解析（**范围决定，不是技术不允许**；`pdfjs-dist` 是纯 JS）④ 文件浏览 UI：公开到共享区按钮、审计列表、「这是我写的指令」标记 | 一期（v0.14.0）已经能用：沙盒 / 8 个工具 / 索引 / 围栏 / 长回复兜底。二期是「更顺手」和「更省 token」 |
| **#14 Windows 路径断言**（P2） | 出问题只在别人机器上出，症状是「起不来」 | 数据目录名含中文与空格时仍能建库、能读写 blob |
| **#11 前端 Markdown 的 XSS 断言**（P2） | 现在验的是导出件安全，不是界面安全 | 要 jsdom，成本略高 |
| ~~**设置页列冲突组**~~ | ✅ **v1.14.1 已做完**（`CHANGELOG-v1.14.1.md`）：`StickerTab.tsx` 接入 `conflict` 字段，提供顶部告警条、「仅看冲突 / 查看全部」筛选切换、冲突红徽章与「去改名」一键聚焦 | — |
| ~~**R4b 外部 Agent 发图**~~ | ✅ **v1.16.1 已做完**（`CHANGELOG-v1.16.1.md`）：独立开关 `external.image_enabled`（默认关）+ 单锁原子配额 `quota.json`（`0=不限` 受 500 硬顶约束）+ `POST /api/ext/uploads/image` 与带图发送 + 落库优先防丢图与崩溃恢复 + 共享 `runEntryVision` 入场视觉联动（`accept-ext-image` 18 项，全量 160 套 / 4993 项全绿） | — |
| **刹车第三道闸**（in-flight abort） | 红按钮的语义是「立刻闭嘴」，现在只停在**两个子轮之间**（最多多发一条完整消息）。要真正掐断，得在流式循环里按 chunk 查刹车标志并 abort —— 半截消息落库标 `aborted`，口径与 §7.6 的取消一致 | 要动流式循环 |
| **拆 `label` / `hint`** | 千问第六轮最有价值的一条：`[deepseek肯定]` 只告诉模型「它叫什么」，不告诉它「什么时候该用」。加一个 60~80 字节的 `hint`（只进 prompt 不进 `body.text`），清单里给「label — hint」，选得准得多 | 要改 schema + UI + 起名 prompt |
| ~~**表情功能**~~ | ✅ **v0.13 已做完**（见 `docs/changelogs/CHANGELOG-v0.13.md`）：schema v8 + `stickers` 表，标签上限（v0.13 是 20 字节，**v0.21.20 已提到 40**），AI 起名只回建议不落库，`send_sticker` 工具，图不进上下文 | — |
| **配置项唯一真源表** | 默认值现在散在 §7.3 / §11.1 / `types.ts` 的 `DEFAULT_RULES` / `brakes.ts` 的 clamp **四处**，加一项就要改四处 | 纯文档活，但要先把「作用域 / 生效时机 / 冲突约束」三列填满才算真源 |
| ~~**术语表 + 不变量清单**~~ | ✅ **已做**：`docs/reference/TERMS.md`（「池」五个数字的关系图 / 三层上下文的边界 / 哪些 kind 不进 FTS / 加配置项要同时改三处） | — |
| **§15 的 26 条风险各挂一个验收用例编号** | ✅ **v0.13.4 已做**：`docs/reference/RISK-ASSERTIONS.md`，26 条逐条写「哪条断言会红」，★ **明写 1 条无断言（#4 幻觉传染）** | — |
| **每日 / 每群预算硬闸** | 现在只有 session 级。触顶该停并提示，比事后看账单有用 | 按天/按群要新表，得单独设计 |
| **反代结论改写成「不是禁令是代价」** | 千问说得对：知道 HTTP 有洞，同时禁止唯一的补洞方式（Caddy/Tailscale） | 真要支持就得加 `trusted_origins` 配置项，属功能不是文案 |
| **删掉「定稿」字样**（改 P0 冻结 / P1 待定） | 十版还在加功能叫定稿，实现者不知道以哪版为准 | 牵涉开头那段自我说明，口径要跟六月确认 |

`docs/design/UX-PLAN-v0.11.md` 里的 8 条便利性优化是**下一轮**（已定的方案，还没开工），见那份文档。

---

## 七、文档地图

| 文件 | 里面是什么 |
|---|---|
| **`docs/HANDOFF.md`** | **★ 新会话接手清单（第一分钟读这份）** —— 三件事照抄能跑 + 最该知道的三条 + 五个最容易再踩的坑 + 目录速查 |
| `docs/DESIGN.md` | 设计 **v0.13.4**，改之前先备份 |
| `docs/KNOWN-ISSUES.md` | **已知缺陷 + 能力边界 + 按设计不做 + 部署前须知**（给别人用之前先看这份） |
| `docs/reference/RISK-ASSERTIONS.md` | ★★ **§15 风险 → 断言映射（覆盖度说明书）**：能回答「如果这条风险发生了，哪条断言会红」 |
| `docs/design/DESIGN-落地差异.md` | 实现和定稿不一样的地方（带分类 A/B/C + 回归用例对应表） |
| `docs/reference/PROGRESS.md` | 实现进度 + 真 bug 的来龙去脉 + 千问三轮评审的结论 |
| `docs/reference/REMAINING.md` | 就是本文件（坑清单 + 下一步顺序） |
| `docs/changelogs/CHANGELOG-v0.13.4.md` | 千问第八轮六条待办：三态化 / lint 扩口径 / epoch 三层可验 / why 快照 / 附件级判据 / 归一化口径 |
| `docs/changelogs/CHANGELOG-v0.13.3.md` | 表情命名空间归一化 + 两处假绿 |
| `docs/changelogs/CHANGELOG-v0.13.2.md` | 千问第七轮：epoch 驱动 / turn_meta / 写入侧不变量 / 承诺制度 |
| `docs/changelogs/CHANGELOG-v0.13.1.md` | 千问第六轮三条硬伤：排序稳定 / VLM 跳过 / 命名唯一与结构字符 |
| `docs/changelogs/CHANGELOG-v0.13.md` | **表情库**：标签上限（当时 20 字节，v0.21.20 提到 40）/ 图不进上下文 / AI 起名清洗 / 用户与 agent 同一通道 |
| `docs/changelogs/CHANGELOG-v0.12.md` | **刹车总开关**：持久化 / 消息照存 / 挡接龙 / 「哪道闸拦的」那条断言 |
| `docs/changelogs/CHANGELOG-v0.11.2.md` | 便利性第 2、3 轮：手机下钻 / 会话分组 / 设置竖屏 / 模型缓存 / 参数注释 / 成员档案卡 |
| `docs/changelogs/CHANGELOG-v0.11.1.md` | 工具调用折叠 + PodChat + 测试污染清算（6 个脚本停止打 live 库） |
| `docs/changelogs/CHANGELOG-v0.11.md` | 便利性第 1 轮：资料卡 / 群编辑 / L3 瘦身 + persona 重复注入 |
| `docs/design/UX-PLAN-v0.11.md` | 11 条便利性优化的方案留档（**已全部落地**） |
| `docs/changelogs/CHANGELOG-v0.10.1.md` | 千问第五轮 8 个真窟窿 + 一条断言的五次死亡 |
| `docs/changelogs/CHANGELOG-v0.10.md` | 局域网落地 + 三个「假红/假绿」的坑 + 验收计数改成账本 |
| `docs/design/DESIGN-v0.9-20261120-backup.md` | 老版本留档（v0.5.1/v0.5.3/v0.6.1/v0.7/v0.8 的备份也都在这一栏） |
| `backups/*.zip` | 源码快照，最新一份带日期戳 |

---

## 八、怎么验

```powershell
node scripts/accept-parallel.mjs   # 160 套 / 4993 项，约 7 分钟；跑完写 tmp/accept-count.json
node scripts/accept-count.mjs     # 对账文档里的「N 套 / M 项」，--write 自动改
```

单套见 `docs/reference/PROGRESS.md` 第六节末尾的表（含端口和项数）。

四套**耐久 / 安全验收**值得单独记一笔（千问第三轮评审建议的，也是以后改检索/改记忆/改鉴权时的安全网）：

| 脚本 | 什么时候跑 |
|---|---|
| `accept-goldset.mjs` | **每次动检索逻辑前后各跑一遍**（20 条 query / 30% 阴性对照） |
| `accept-soak.mjs` | 改上下文装配 / 摘要 / 消息落库之后（`--rounds=200` 起步） |
| `accept-lineage.mjs` | 动 schema 或迁移逻辑之后 |
| `accept-lan.mjs` | **动鉴权 / 绑定地址 / Host 校验 / WS 握手之前**（本机就能验，不用真手机） |

---

## 九、表情两件（2026-11-28 六月提 → v0.21.20 已做）

### 9.1 标签上限 20 → 40 字节（已做）

- 改的是 `apps/server/src/core/stickers.ts` 的 `LABEL_MAX_BYTES`（20 → 40，约 13 个汉字），
  连带 `validateLabel()` 的文案、`stickersuggest.ts` 起名 prompt 的「不超过 13 个汉字」、`context.ts` 的预算注释。
- ★ **前端的 20 是硬编码的**（`StickerTab.tsx` 的 `LABEL_MAX`），这版一并改成从 `GET /api/stickers` 的
  `limits.labelBytes` 读 —— 上限现在只有一处真源，以后调只动服务端那个常量。
- 代价（已写进 changelog）：静态段每轮注入「用得最多的前 30 张」，20 → 40 字节等于这一段从约 600B 变 1200B。
- 仍然没动：`user.ts` 的用户名上限还是 20 字节。它的注释原来写「跟表情标签同一个口径」，表情提到 40 之后这句就不成立了 —— 已把注释改成「按 UTF-8 字节判的口径相同，但上限各自定」。**用户名要不要也提到 40，六月还没答**。

### 9.2 「改描述」入口（已做，而且原先的判断是错的）

- ★ **更正**：我之前在 todo 里写「没有对应的 HTTP 路由」——**写错了**。
  `PUT /api/stickers/:id` 一直都在（`routes.ts` 里 POST 的下一段），`updateSticker()` 也是全的
  （label/别名/缩略图/归属/撞名，`stickers.ts`）。前端也有编辑态：**点名字**就变成输入框、回车保存。
- 真正的问题是**入口不可见**：名字渲染成一个普通按钮、只有 hover 才有 `title="点一下改名"`，
  六月就当它不存在。v0.21.20 在卡片上补了一个显式的「改」按钮（点名字那条路保留）。
- 顺带补的：`updateSticker` 的 `thumb` 也要求是真 blob（和 create 同口径）。
