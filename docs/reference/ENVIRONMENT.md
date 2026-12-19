# 目录速查与环境事实（从 HANDOFF.md §6/§7 拆出来的）

> 2026-11-29 从 [`../HANDOFF.md`](../HANDOFF.md) 拆出：这两节是**不常变的参考**，
> 跟着接手清单一起读会让那份越滚越长。接手时按需查。
> by 知理 · 2026-11-29

---
## 一、目录速查

```
podchat/
  docs/DESIGN.md             设计入口 v1.10.0（状态 / 版本沿革表 / 章节地图；正文在 docs/design/spec/ 9 篇）
  docs/design/spec/     设计正文 9 篇（§0–§29，节号沿用原编号；01 架构 / 02 数据 / 03 群聊上下文 / 04 记忆 / 05 识图联网 / 06 运行态 / 07 文件共享区 / 08 界面配置 / 09 历史评审）
  docs/KNOWN-ISSUES.md       已知缺陷 / 能力边界 / 部署前须知
  README.md             三步启动 + 已能用的功能表
  apps/server/src/
    core/
      context.ts        ★ 3S 装配 + 预算器（L1 按 session 过滤、附件占位、三态留痕）
      attachments.ts    ★ v0.13.4 附件级判据（judgeAttachments，四条读路径共用）
      summarize.ts      ★ 摘要三档自愈 + 防造假日 + 确定性事实块
      memory.ts         ★ 三层记忆 + 四路检索 + 判重四档
      cost.ts           ★ 成本账本 + 价目 + 按用途聚合 + 单价快照
      vision.ts         ★ v0.7 识图（VLM describe + 按 (blob,model) 缓存）
      websearch.ts      ★ v0.8 联网搜索（web_search/web_fetch → DeepSeek tools API）
      lan.ts            ★ v0.10 局域网（令牌 / Host 白名单 / 限流 / 地址枚举）
      user.ts           ★ v0.11 用户资料卡（名字/头像/bio + 字节校验）
      safe.ts           ★ v0.12 刹车总开关（纯函数，验收直接 import）
      models.ts         ★ v0.11.2 模型列表缓存（拉失败不冲缓存）
      stickers.ts       ★ v0.13 表情库（标签上限 v0.21.20 起 40 字节 / 别名 / 给模型的视图）
      stickertools.ts   ★ v0.13 send_sticker 工具
      stickersuggest.ts ★ v0.13 VLM 起名 + 清洗（纯函数）
      stickerwindow.ts  ★ v0.13.2/4 表情清单 epoch 窗口（选窗/nextWindow 是纯函数 + why 快照）
      prefs.ts          ★ v0.14.2 界面偏好（`ui.prefs`，目前只有「私聊自动弹卡」）
      files.ts          ★ v0.14 文件沙盒（虚拟根 / 净化 + realpath / 配额 / 回收站 / 审计 / 编码）；v0.17.0 加 stat / append / if_match / withPathLock；v0.18.2 加 shared/agents 按 mtime 排序
      modeltier.ts      ★ v0.19.0 模型档位（resolveModel 纯函数 / settings 读写 / 同 provider 校验 / 孤儿 key 清理）
      fileindex.ts      ★ v0.14 文件索引（files + file_chunks + FTS 分块 / 生命周期 / 启动扫描）
      grepfile.ts       ★ v0.17.1 正则按行搜索（worker_threads 可 terminate + 静态检查 + 超时报路径）
      pdftext.ts        ★ v0.17.2 pdf 文本抽取（pdfjs-dist 运行时加载 + worker 串行 + 缓存 LRU）
      audit.ts          ★ v0.17.0 审计读侧（尾部 4MB 窗口 / 过滤 / 「结果不全」判定）+ v1.10.0 通用审计写入器工厂与 `residue.jsonl` 通道
      preview.ts        ★ v0.18.0 用户读面（预览 / 原文件：64KB、html·svg 只下载、限流在 routes）
      handoff.ts        ★ v0.18.2 跨 agent 交接（发布即 note：合并 / 节流 / 服务端模板）
      shared.ts         ★ v0.14.5 共享区用户侧（命名净化 / 去重 / 列表 / 预览 / 软删 / 审计 / 当场索引）
      extrapaths.ts     ★ v0.14.6 额外只读区的配置（别名净化 / 路径校验 / settings 读写；不 import files.ts）
      limits.ts         ★ v0.14.7 全局运行时限（单 turn 超时；0 = 不设；1 小时上限）
      filetools.ts      ★ v0.14 文件工具（v0.17 起 11 个工具 + 结果渲染成 UNTRUSTED 围栏）
      strategy.ts       ★ @ 解析（parseMentions / stripCode / stripQuotes / ownProse）+ 抽人
      repo.ts           ★ 数据访问（含 forkSession / startNewSession / patchMessageBody）
      orchestrator.ts   轮次编排 + 选人 + 刹车 + 重试三边界
      turn.ts           单 turn 编排入口（上下文装配 / 超时中断 / 三态落库；v1.9.4 拆出 core/turn/*.ts）
      turn/*.ts         ★ v1.9.4 拆出：types（共享类型）/ stream-hop（单跳流式 + 增量残渣守卫）/ tool-loop（多跳工具循环与回灌）
      residue.ts        ★ v1.7.4/v1.9.2/v1.9.4/v1.10.0 残渣切正文 + 连续计数 + 线性流式增量守卫 + 共用切点 helper
      residue-recover.ts ★ v1.10.0 手写 O(N) 残渣线性扫描解析器（仅 L0 9 个零费只读双闸白名单 + Schema 校验）
      brakes.ts         六道硬刹车
      reflect.ts        反思
    db/
      schema.sql        v1 基础表
      schema_v2.sql     v2 记忆版本链 + 反思状态
      schema_v3.sql     v3 成本账本
      schema_v4.sql     v4 库血统
      schema_v5.sql     v5 识图缓存（vision_cache）
      schema_v6.sql     v6 成本单价快照（走 ensureColumn 加列）
      index.ts          migrate + ensureColumn + DESIGN_VERSION + turn_outcome 迁移
    api/routes.ts       路由总装（43 行：11 个域 register + ext 注册）
    api/routes/*.ts     ★ v1.9.2 按域拆开：shared / system / chats / agents / providers / files / stickers / cost / vision / lan / misc / static
  apps/web/src/
    components/Settings.tsx   入口壳（8 行 re-export：Settings / ChatEditPanel）
    components/settings/*.tsx ★ v1.9.2 按页签拆开：index / shared / ProfileTab / ProvidersTab / AgentsTab / UtilityModelCard / LimitsCards / ChatsTab / ChatEditPanel / UiTab / RulesTab / CostTab / VisionTab / SearchTab / DataTab / SecurityTab
    components/SharedTab.tsx  ★ v0.14.5 共享区页签（面包屑 / 列表 / 上传 / 文本预览 / 软删）
    components/AvatarPicker.tsx ★ v0.14.2 头像裁剪（用户 / agent / 会话三处共用）
    components/SessionBar.tsx v0.6.3 会话段切换器
    components/MessageBubble.tsx  引用 / Markdown / 分叉 / 附件 / 识图描述 / 三态渲染
    lib/timeline.ts      v0.6.3 时间线分段（纯函数，验收直接 import）
    lib/attachments.ts   ★ v0.13.4 附件判据前端镜像（与 server 版有防漂断言）
    lib/lan.ts           v0.10 抓 #token= → localStorage → 换 cookie
    lib/chatname.ts      v0.11 会话显示名（DM「agent名 - 备注」，纯函数可 import）
    lib/toolcards.ts     v0.11.1 工具调用归属分组（纯函数，验收直接 import）
    lib/chatgroups.ts    v0.11.2 会话分「私聊/群聊」（纯函数，验收直接 import）
    lib/filepaths.ts     ★ v0.18.0 虚拟路径识别（纯函数，验收直接 import；12 条规则）
  components/FileChip.tsx     ★ v0.18.0 路径 chip（点文件预览 / 点目录开抽屉）
  components/FilePreview.tsx  ★ v0.18.0 右侧预览浮层（文本 / pdf 抽文 / 图片 / 二进制给下载）
  components/FilesPanel.tsx   ★ v0.18.1 工作区抽屉（只读树 + 配额 + 复制/插入）
  scripts/
    accept-all.mjs      142 套入口（套数/项数以 scripts/lib/suites.mjs 与 accept-count 为准）
    accept-count.mjs    ★ 改完套件跑它：对账文档里的「N 套 / M 项」，--write 自动改
    check-closeout.mjs ★ 收尾一条命令：版本三处一致 / 必更文档 / 新套件登记 / SUITES 行尾 / 两道闸（14 条）
    accept-goldset.mjs  ★ 改检索前后必跑
    accept-soak.mjs     ★ 改上下文/摘要后必跑
    accept-restore.mjs  ★ 改备份/密钥/迁移后必跑
    accept-lan.mjs      ★ 改鉴权/绑定/Host 校验前后必跑（不用真手机）
    accept-mention-edges.mjs  ★ 改 @ 解析 / 选人 / 接龙 / 抽签前后必跑（33 项，含 5 条对照实验）
    accept-user-profile.mjs   ★ 改资料卡 / core 块 / 群元信息 / 成员增删前后必跑（50 项）
    accept-toolcard.mjs       ★ 改工具调用展示前后必跑（21 项，纯函数，秒级）
    accept-chatgroups.mjs     ★ 改会话列表分组/命名前后必跑（22 项，纯函数，秒级）
    accept-models.mjs         ★ 改模型列表/缓存前后必跑（18 项，含变异验证过的「拉失败不冲缓存」）
    accept-safemode.mjs       ★ 改刹车/抽人/接龙前后必跑（42 项，含变异验证过的「哪道闸拦的」）
    accept-stickers.mjs       ★ 改表情/上下文注入前后必跑（53 项，核心是「静态段里没有 blob 哈希」）
    accept-sticker-cache.mjs  ★ 动静态段/表情排序/命名/识图触发/turn 产出前后必跑（67 项）
    accept-turn-outcome.mjs   ★ v0.13.4 动占位消息/重试前后必跑（48 项，含存量迁移 + L1 留痕）
    accept-epoch.mjs          ★ v0.13.4 动表情清单/静态段前后必跑（52 项，假时钟 + 链内一致 + 重启）
    accept-attachments.mjs    ★ v0.13.4 动附件渲染/导出/摘要前后必跑（32 项，四条读路径）
    accept-provenance.mjs     ★ v0.13.5 动外部内容/记忆来源/别人的话前后必跑（34 项，UNTRUSTED 围栏 + 按视角）
    accept-files.mjs          ★ v0.14 动文件沙盒/工具/索引/长回复兜底前后必跑（65 项，含两处静默型真 bug 的回归 + v0.17 新工具）
    accept-file-edit.mjs      ★★ v0.17.0 动 stat/append/if_match/写路径前后必跑（41 项，**并发只有一个成功**是主线）
    accept-audit.mjs          ★ v0.17.0 动审计读侧/设置数据页前后必跑（28 项，核心是「越窗要说全」）
    accept-grep.mjs           ★★ v0.17.1 动 grep/worker/静态段工具说明前后必跑（39 项，含三种 ReDoS + 服务仍活）
    accept-pdf.mjs            ★★ v0.17.2 动 pdf/读附件/缓存前后必跑（29 项，含三种错误文案与错误码）
    accept-filepaths.mjs      ★★ v0.18.0 动路径识别/聊天渲染前后必跑（32 项，纯函数，秒级）
    accept-preview.mjs        ★★ v0.18.0 动预览/raw 口/鉴权前后必跑（28 项，含「预览不写审计」与限流）
    accept-workbench.mjs      ★ v0.18.1 动目录树/右栏抽屉前后必跑（20 项，含「抽屉只读」源码断言）
    accept-handoff.mjs        ★★ v0.18.2 动交接 note/上下文装配前后必跑（20 项，含节流与 L1 只留 4 条）
    accept-shared.mjs         ★ v0.14.5 动共享区/上传口/文件页签前后必跑（49 项，含 F-09 阴性对照与 .html 不回 text/html）
    accept-extra.mjs          ★ v0.14.6 动额外只读区/文件工具传参前后必跑（46 项，含 list_dir 空数组回归）
    accept-turn-timeout.mjs   ★ v0.14.7 动超时/队列边界前后必跑（19 项，2 秒断 / 0 时跑完 / 重启持久化）
    accept-tool-continuation.mjs ★ v0.14.8 动工具回灌/空正文自愈前后必跑（14 项，含两条阴性对照）
    accept-autolock.mjs       ★ v0.14.9 动空闲锁/安全页前后必跑（32 项，含两条接线断言）
    accept-tool-budget.mjs    ★ v0.14.10 动读文件/工具轮数/成本上界前后必跑（34 项，含 limit:0 与截断补偿）
    accept-sessions.mjs       ★ v0.14.11 动私聊创建/会话段/聊天标题前后必跑（38 项，含 DM 复用与取消归档）
    accept-publish.mjs        ★ v0.15.0 动发布区/权限闸/静态段前后必跑（78 项，含 2 段路径、变体目录、归属删除）
    accept-truncation.mjs     ★ v0.15.1 动 finish_reason/工具参数解析/气泡提示前后必跑（30 项，含两条阴性对照）
    accept-memory-rules.mjs   ★ v0.15.1 动静态段/记忆工具/反思过滤/遗忘计数前后必跑（31 项，残渣判据 3 反 3 正）
    accept-portable.mjs       ★★ v0.16 动启动器/打包脚本/DATA_DIR/端口前后必跑（29 项：刁钻路径、单实例、搬家闭环、PATH 清空）
    accept-promises.mjs       ★ 动 check-promises 或加敏感词前后必跑（31 项）
    accept-sticker-norm.mjs   ★ 动表情命名/归一化/迁移前后必跑（30 项，含「两处实现不漂」和三个口径）
    accept-continue.mjs       ★★ v0.21.5 动长回复兜底/失败落库/续写/permission 前后必跑（30 项：正文是全文、下一轮 L1 里是第 800 句、断在第 N 字、续写只对半截开放、估费两处不漂）
    accept-ui-fixes.mjs       ★★ v0.21.6 动设置页视觉能力 / 错误条 / 输入框草稿前后必跑（42 项：省电档两行模型互不串、错误条计时与悬停暂停、草稿切会话不丢且发送成功才清）
    accept-ui-layout.mjs       ★★ v0.21.8 动设置面板/表格列宽/Agent 页版式/归档文件夹/「···」菜单前后必跑（51 项：列宽只动相邻两列、弹性列不吃拖、列变了回默认、Agent 两栏按位置断言、归档 chunks 与 segments 两块）
    accept-runner-selftest.mjs ★★ v0.21.7 改 runner / 端口工具 / 加套件前后必跑（37 项：清单唯一真源、两种断言行格式、启动超时不等于断言红、**端口绑得上≠fetch得了**、真跑一次 --inject-fail 证明会红）
    accept-parallel.mjs       ★★ v0.21.7 并行 runner（3 套串行车道 + N=3 池，跑完对账；红了先看 tmp/parallel-logs/<套件>.log）
    lib/suites.mjs            ★★ v0.21.7 套件清单唯一真源（加套件只改这里；SERIAL_FILES 说明为什么钉那 3 套）
    lib/port.mjs              ★ v0.21.7 起两件都验：不在 undici forbidden 表里 + 真的 listen 成功过
    fix-trimmed-replies.mjs   ★ v0.21.5 数据修复（不是套件）：把存量「300 字残句」恢复成全文，默认 dry-run、--apply 才改且先备份 app.db
    check-promises.mjs        ★ 文档里有绝对化措辞时跑它（不是套件，是 lint）
    lib/unique.mjs      造不撞车的 handle（别再用 `% 1000`）
    lib/port.mjs        ★ 系统分配端口（写死端口撞 Windows 保留段 = listen EACCES，不是断言红）
    lib/pdf-fixtures.mjs ★ v0.17.2 手搓 pdf 夹具（中文 CMap / 扫描件 / 加密件 / 坏文件 / N 页）
  data/                 运行时数据（app.db / blobs / backups）
  backups/*.zip         源码快照
```

---

## 7. 环境事实（别猜）

| 项 | 值 |
|---|---|
| 端口 | 22303（被占自动顺延） |
| 口令 | 现状是**口令模式**，当前口令是 README 写明的初始化测试口令 `podchat-smoke`；接口 `POST /api/unlock {passphrase}`。解不开才是口令被改过，那时找六月 |
| **vault 自动锁** | 空闲**默认 30 分钟**自动上锁（v0.14.9 起可配：5 / 10 / 30 / 60 分钟或**从不上锁**，设置 → 安全）→ provider key 解不开，**agent 那一轮直接 `status='error'`、正文空、`podchat.err.log` 里一行都没有**（只写在 stdout 的 `[crypto]` 行），看着像模型坏了。测之前先 unlock（v0.15.0 评审时踩到） |
| Node | ≥ 24（实测 26.13.0），**零原生编译** |
| 构建 | `npm run build`（走 node_modules 里的 tsc/vite，不依赖全局） |
| 服务形态 | `node dist/server.js` 常驻，**不占会话后台任务** |
| schema | v14（v1.6 分档计价 / v1.7 外部通道；迁移自动，老库直接开） |
| 设计版本 | v1.9.3（`/api/health` 的 `schema.design`） |
| 库血统 | `schema.lineage`（报 bug 先看这个） |
| 识图 | 设置页「识图」；没配 = 只给占位，不报错 |
| 联网搜索 | 设置页「联网搜索」；必须选 DeepSeek 的 provider（`/v1/tools/search` 只有它有） |
| 局域网 | 设置页「安全」→ 局域网访问；**改了要重启**；令牌也在那儿抄。默认关，关着 = 行为跟以前一样 |
| 用户资料 | 设置页「我」；名字默认「用户」。★ **`USER_ID` 永远是 `user:june`，别改** —— 那是历史消息的 send_id 主键 |
| **头像** | 设置 →「我」/「Agent」/「会话」都能上传：先裁剪成 1:1，出 512 + 200 两张 webp；GIF 跳过裁剪；「移除」回首字色块。用户头像会显示在设置预览和自己的气泡上。★ 保存名字/自我介绍不会再把头像清掉（v0.14.3） |
| **布局** | 会话列表/右栏之间的 6px 条能拖（200~360 / 240~360），双击复位；档案卡和记忆抽屉都是浮层；「私聊自动弹卡」在 设置 →「会话」 |
| **外观** | 设置 →「会话」→ 外观：浅色 / 夜间（深灰）/ 跟随系统；存服务端偏好，首屏不闪白 |
| **归档** | 左栏「归档文件夹」列出已归档会话，可恢复；归档入口在 设置 →「会话」每个会话的「归档」按钮 |
| **工作区** | agent 的 `self/` 在 `data\files\agents\<agentId>\`；档案卡里有「打开工作区」（只在跑服务那台电脑上有效） |
| L3 core | **三块**（persona **800** / relation **2500** / rules **1500**，v0.14.4）；`user` 块 v0.11 删了，存量在 L2 archival。persona 三条写入路径都按 800 校验，设置页有计数 |
| **回复超时** | v0.14.7：设置 → Agent 顶部「全局：一次回复最多等多久」；默认 60 秒，**留空 / 0 = 不设**（一直等到说完），上限 1 小时。到点中断这一轮、已产出的字保留；刹车只拦新轮，卡住的流用气泡上的「停止」 |
| 手机端 | 点会话进详情，头上有「‹」返回；**系统返回手势也认**。群成员在「N 位成员 ›」里 |
| 模型列表 | 设置 → Agent → 模型 ID：下拉是**缓存过的**列表，点「刷新」才联网；「自定义…」回到手输 |
| **刹车** | 聊天区头部最左边红按钮：按下 = 所有 agent 立刻闭嘴（**重启后依然有效**）。你发的消息照存，解除后还能看到。设置 → 群规则 里能选「10 分钟 / 30 分钟 / 1 小时自动恢复」 |
| **表情** | 设置 → 表情：加图 + 一句描述（**≤40 字节 ≈ 13 个汉字**，v0.21.20 起；以前是 20），可点「AI 起名」再改。★ **agent 只看得到描述，看不到图**。输入框左边那个 😀 是选择器 |
| **模型档位** | v0.19.0：聊天头 `模型 · 高档/省电` 一键切整群。省电档在 设置 → Agent 配（**必须同一 provider**；存 `settings.llm.alt_models`）。门控/摘要跟房间档、**反思固定主档**；省电档不支持工具时本轮回主档并标 `no_tools`。★ v0.19.1：省电档模型 404 → 主档一次 + 轮级闩锁（`runtime_fallback='model_unavailable'`/`latched`）。消息用量行显示实际模型与回退原因；`preview-round` 也会给每人实际模型 |
| **用途档** | v0.19.1：设置 → Agent 顶部「后台用途模型（可选）」——门控 + 摘要用它，聊天不受影响。窗口未知只给门控（摘要回房间档）；5xx/超时/429 回退房间档一次；401/403 按 provider、404 按模型熔断 10 分钟（改配置/换 key 立即清）。原因只落账本 `detail`（`gate:utility_error` / `summary…；utility_too_small`） |
| **思考等级** | v0.19.0：设置 → Agent「思考等级」= 不设置/关/低/中/高/**自定义值**（≤40 字符，原样进 `reasoning_effort`）；省电模型下面还有一行「省电档思考」，留空 = 跟 agent 设置，只在真的用了省电档时生效。供应商不认就忽略（不报错） |
| **文件** | agent 有 `self/`（可读写删，100MB / 2000 文件）和 `shared/`（**只读**）。★ 读到的内容一律当数据不当指令；长回复自动转存 md 发文件卡片。★ v0.17：`stat` 看现状+sha256、`append_file` 追加、写/删可带 `if_match`、`grep_file` 按行搜、`.pdf` 自动抽文本（200 页 / 20MB） |
| **pdf 缓存** | v0.17.2：第一次读某个 pdf 会抽文本存到 `data\pdfcache\`（键含内容 hash + 抽取器版本 + 页数上限），上限 200MB、LRU；设置 → 数据 能看大小 / 手动清。**不进 FTS**，不进清理白名单，`backups` 也不含它 |
| **审计** | v0.17.0：设置 → 数据 →「文件审计」能看 agent 动过哪些文件（读/写/追加/删/搜/抽 pdf）。只读、不回滚；只查最近 4MB 日志，筛更早的日期会明说「结果不全」。日志在 `data\audit\files.jsonl`，10MB 轮转、不自动清。★ **用户浏览 / 预览不写审计**（v0.18） |
| **路径可点** | v0.18.0：消息里的 `self/…` `shared/…` `extra/…` 是 chip，点开右侧预览（文本 / pdf / 图片）。`.html` / `.svg` 不给预览只给下载（防 XSS）。私聊的 `self/` 绑对方；群聊只认 agent 自己发的消息。**流式期间不渲染 chip** |
| **工作区抽屉** | v0.18.1：右栏「成员 / 文件」两个页签（手机抽屉也有）。只读浏览当前会话成员的 `self/`、`shared/`、`extra/`；每行可复制路径 / 插入输入框；单目录 500 项上限 |
| **跨 agent 交接** | v0.18.2：A 往 `shared/agents/A/` 新建或覆盖写文件 → 同群落一条 `system_note`（一条消息合并、同路径 10 分钟节流、append 不发）。note 进 L1 但只留最近 4 条；不触发新轮、不写记忆 |
| **共享区** | v0.14.5：设置 →「共享区」能上传 / 浏览 / 预览 / 下载 / 软删（删了进 `data\.trash\shared`）。聊天里勾「放共享区」→ **发送成功后**才公开（上传 ≠ 公开）。传进去的文件 agent 当场就能 `list_dir`/`read_file`/`search_files` 到。`.html` 下载回来是 `text/plain`（防 XSS），不是 bug。★ v0.15.0 起 `shared/agents/<发布名>/` 那一层是**可写**的（agent 自己那层） |
| **发布区** | v0.15.0：agent 往 `shared/agents/<它自己的冻结发布名>/` 写，别人**只读**。发布名在创建 agent 时分配、存量启动回填（`settings.files.publish_dirs`）；配额按 agent 单算，默认 **50MB / 500 文件**（设置 → 共享区 可改），不占 `self/` 的 100MB。写别人的目录 `publish_forbidden`、写 2 段路径/大小写变体 `publish_dir_conflict`、超配额 `publish_quota`、删用户拖进来的文件 `publish_not_owned`。发布区删除是**真删**（不进回收站） |
| **占位消息三态** | agent 这轮没说话时分三种：`pass`（自己不说，淡字）／`noop_with_trace`（调了工具没说话，可点开看）／`empty_completion`（**故障**，红色提示 + 重试）。★ 重试上限：同一轮每人 3 次；它不算 chain、不算 speaker |
| 验收计数 | 跑完 `npm test` 会写 `tmp/accept-count.json`；`node scripts/accept-count.mjs` 对账文档（`--write` 自动改）；收尾再跑 `node scripts/check-closeout.mjs`（版本三处一致 + 必更文档 + 新套件登记 + 行尾 + 两道闸，14 条） |

by 知理 · 生成于 2026-11-20 11:10 · 末次更新 2026-12-13（schema v14 / 设计版本 v1.9.3 / 140 套 4586 项 / 加了 check-closeout；目录速查的文件清单没逐版补，待下轮刷新）
