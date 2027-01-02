# 验收套件清单（生成物）

> **这个文件由 `node scripts/accept-count.mjs --write` 生成，别手改。**
> 真源 = `tmp/accept-count.json`（跑 `accept-parallel` / `accept-all` 产生）
>        + `scripts/lib/suites.mjs` 的清单顺序；`accept-count` 会核对两边。
> 历史 changelog 里的数字是**当时**的，不跟着改（那是历史记录）。

| 套 | 项数 | 脚本 |
|---|---|---|
| P0 冒烟（20 轮 mock + 留存 + usage） | 11 | `scripts/smoke-p0.mjs` |
| P0 interrupt（流式中途 kill → reconcile） | 8 | `scripts/accept-reconcile.mjs` |
| P0 real provider（openai-compat 假端点：SSE/usage/tool_calls/错误码） | 25 | `scripts/accept-openai.mjs` |
| P1（pooled / LRU / mention 整词） | 9 | `scripts/accept-p1.mjs` |
| P1（串行队列四边界：超时/追加/停止/崩溃） | 24 | `scripts/accept-queue.mjs`（串行） |
| P1（信封加密 + pass 管线 + 多 agent 各自回复） | 24 | `scripts/accept-p1b.mjs` |
| P1（硬刹车七条 + 自动接力） | 36 | `scripts/accept-brakes.mjs` |
| P1/P2（引用回复 / Markdown / 为什么这么说 / 三层用量 / 未读） | 35 | `scripts/accept-interactions.mjs` |
| P2a（记忆三层 / 检索 / persona 护栏） | 32 | `scripts/accept-p2a.mjs` |
| §8.5 三步验收（整句检索 / 自动注入 / 查重 / tool_result） | 34 | `scripts/accept-recall.mjs` |
| v0.5.3 判重三选一 + 归档反思 + 二字词边界 | 36 | `scripts/accept-dedupe.mjs` |
| P1（改口令 DEK 重包裹） | 12 | `scripts/accept-passphrase.mjs` |
| 摘要质量（prompt 日期渲染 / 过滤 / 增量 / 日期自愈 / 防造假日） | 57 | `scripts/accept-summary.mjs` |
| 摘要触发（锚点积压 / 三态开关 / 冷却） | 10 | `scripts/accept-summary-trigger.mjs` |
| 群规则来源（全局默认 / 每群 inherit·custom / 刹车不跟全局） | 13 | `scripts/accept-rules-scope.mjs` |
| 成本面板（价目 / 计价精度 / 缓存价 / 四维聚合 / 按用途） | 52 | `scripts/accept-cost.mjs` |
| 拖拽发图 / 粘贴 / 自定义头像（上传契约 + blob 读写一致） | 32 | `scripts/accept-attach.mjs` |
| 会话分叉（源不归档 / 不复制消息 / L1 按 session 隔离） | 38 | `scripts/accept-fork.mjs` |
| 会话段时间线（点新会话真的「打开」新会话：分段 / 切换 / 广播） | 53 | `scripts/accept-timeline.mjs` |
| @ 的边界 + 调用数上界 + 抽签可复现（无效@ / 截断 / @all / 代码块 / 引用块） | 33 | `scripts/accept-mention-edges.mjs` |
| 用户资料卡 + 群编辑 + L3 块调整（改名流到各处 / user 块搬迁 / 成员边界） | 56 | `scripts/accept-user-profile.mjs` |
| 工具调用折叠卡片（归属规则 / 游离不丢 / 失败标红 / 并行多工具） | 23 | `scripts/accept-toolcard.mjs` |
| 手机端会话段抽屉（CSS 覆盖生效 / 只滚一处 / 桌面下拉没被误伤 / 死代码已删） | 10 | `scripts/accept-mobile-sheet.mjs` |
| 外部 agent 审计（两条开轮路径都记 / 失败也记 / 不含正文与完整 key / ok 口径一致） | 23 | `scripts/accept-ext-audit.mjs` |
| 外部 agent 自助建群（结构口开关 / 成员与规则校验 / 幂等含重启 / 配额 / 审计指纹 / 读窗口 / 身份 / 并发） | 59 | `scripts/accept-ext-chats.mjs` |
| v1.8 外部读口径：未定稿（status / pending / cursorCap / 夹紧含 floor / 定稿后可读回 / 统计不含占位） | 25 | `scripts/accept-ext-pending.mjs` |
| v1.8 外部等一轮（count / 超时 / untilQuiet 与抢跑 / pass 0 条 / roundEpoch 抓极快轮 / round_gone / interrupted 快照 / 不推游标） | 33 | `scripts/accept-ext-wait.mjs` |
| 外部钥匙三件（409 闸门含并发与重启 / 冲突面板真渲染 / 列表默认隐藏已撤销 / 取钥匙脚本） | 28 | `scripts/accept-ext-keys.mjs` |
| v1.6 分档计价（恰等阈值 / 多档取最大 / 档内 NULL 回落 / 缓存按总输入 / 快照与老账 / tiers 三态 / 值域 / 级联删 / 迁移） | 26 | `scripts/accept-price-tiers.mjs` |
| 外部结构口第二刀（加成员 / 退自己 / 改规则 / created_by；门禁同码、两条并发、带数据迁移） | 36 | `scripts/accept-ext-structure.mjs` |
| 后台调用温度开关（门控 0 / 摘要 0.3 / 反思 0.4 可整体不发；真端点录请求体） | 14 | `scripts/accept-bg-temp.mjs` |
| vault 锁定可见（锁着那轮 status=error + 原因可见；解锁阴性对照） | 7 | `scripts/accept-locked.mjs` |
| 思考保留 + 发言间隔（多跳累计 / 末跳并入 / 截断 / splitByBreaks 边界 / emoji 单位） | 22 | `scripts/accept-reason-seg.mjs` |
| 工具描述缺陷六条（围栏分根 / 删 send_sticker / because 不进正文 / 两个写根 / limit 语义 / 注入块短 id） | 25 | `scripts/accept-toolcopy.mjs` |
| 连聊 N 轮（读回规则 / 写入三项 / 整表保存不偷改 / estimateMaxCalls 具体数值） | 23 | `scripts/accept-discussion.mjs` |
| 外部辅助管理（两级开关矩阵 / stats 只回聚合 / note 不进 L1 / 幂等独立 / 审计） | 27 | `scripts/accept-ext-admin.mjs` |
| 会话分组 + DM 显示名（私聊/群聊分块 / 空组不出 / 「agent名 - 备注」） | 27 | `scripts/accept-chatgroups.mjs` |
| 模型列表缓存（拉失败不冲掉缓存 / 默认走缓存 / 去重 / 脏数据不炸） | 18 | `scripts/accept-models.mjs` |
| 刹车总开关（持久化 / 消息照存不吞 / 不花钱 / 挡接龙 / 预览说真话） | 42 | `scripts/accept-safemode.mjs` |
| 表情库（标签 40 字节 / AI 起名清洗 / 图不进上下文 / agent 发表情 / 不进 FTS） | 55 | `scripts/accept-stickers.mjs` |
| 表情库·静态段稳定（连发 3 张哈希不变 / 轮换不饿死 / VLM 跳过 / 命名唯一 / 结构字符） | 68 | `scripts/accept-sticker-cache.mjs` |
| 承诺检查工具自身（违规检测 / 断言窗口 / 代码块与版本表豁免 / baseline） | 31 | `scripts/accept-promises.mjs` |
| 表情命名空间归一化（NFKC/大小写/全角 / 两处实现不漂 / 迁移不翻车 / 冲突自愈） | 30 | `scripts/accept-sticker-norm.mjs` |
| 内联表情（正文 [标签] 渲染 / 代码块与链接不动 / 两层映射不连坐 / 记账 / WS 广播） | 47 | `scripts/accept-inline-sticker.mjs` |
| 表情排序 + 别名编辑（新加插最前 / 拖动改序 / 顺序进清单 / 别名严格 400） | 36 | `scripts/accept-sticker-order.mjs` |
| 表情分组（layout 零 DDL / rev 乐观并发 409 / 老 order 迁移 / 删组不删图 / 源码断言） | 32 | `scripts/accept-sticker-groups.mjs` |
| 预设表情包（首次导入 9 组 / 分组恢复 / 幂等） | 8 | `scripts/accept-preset-stickers.mjs` |
| 外部通道（认证/撤销/agent_gone / 落段 / 50 条窗口 / DTO 白名单 / 游标 / 每群上限 / trigger·round·busy·冷却·配额） | 72 | `scripts/accept-external.mjs` |
| 活跃轮注册表（不互斥 / 用户轮挡外部 / 心跳续租 / 10 分钟僵尸 / 30 分钟寿命） | 16 | `scripts/accept-roundreg.mjs` |
| 移动端三件（Enter 换行 / 列表铺满 / 头部收拢 / viewport-fit / 文案去版本沿革） | 35 | `scripts/accept-mobile-layout.mjs` |
| 综合页 + 手机下钻（成员/上下文合并 / 可折叠 / 同会话再进 / 档案卡层级） | 34 | `scripts/accept-combo-panel.mjs` |
| 设置界面页 + 会话段倒序限高（搬家 / 两条保存路径 / 8 条口径 / 页签横滑） | 22 | `scripts/accept-ui-tab.mjs` |
| 文件页四件（排序 / 上一级 / md 渲染 / 右键菜单 / 本机限制） | 32 | `scripts/accept-file-manager.mjs` |
| v0.13.4 占位三态（pass / noop_with_trace / empty_completion / L1 留痕 / 重试三边界 / 存量迁移） | 53 | `scripts/accept-turn-outcome.mjs` |
| v0.13.4 epoch（依赖面 / 假时钟 / 链内逐字节一致 / why 快照 / 重启不变） | 52 | `scripts/accept-epoch.mjs` |
| v0.13.4 附件级判据（四条读路径 / 两处实现不漂 / 混合附件） | 33 | `scripts/accept-attachments.mjs` |
| v0.13.5 幻觉传染（UNTRUSTED 围栏 / 来源标记 / 别人的话带说话人 / 视角不同角色不同） | 41 | `scripts/accept-provenance.mjs` |
| v0.14 文件能力（路径沙盒 / 配额回收站 / 编码 / 索引 / 围栏 / 长回复兜底 / 存量回填） | 70 | `scripts/accept-files.mjs` |
| v0.14.5 共享区（用户侧：发布 / 直传 / 浏览 / 软删 / 索引当场生效 / agent 仍只读） | 49 | `scripts/accept-shared.mjs` |
| v0.14.6 额外只读区（挂载校验 / agent 只读 / 符号链接跳出 / 撤掉摘索引 / 重启保留） | 46 | `scripts/accept-extra.mjs` |
| v0.14.7 回复超时（默认 60s / 全局可配 / 0=不设 / 部分文字保留 / 重启持久化） | 19 | `scripts/accept-turn-timeout.mjs`（串行） |
| v0.14.8 工具后续（只给思考时催一次 / 催了还空不假装成功 / 普通空回复不重试） | 18 | `scripts/accept-tool-continuation.mjs` |
| v0.14.9 空闲自动锁（5/10/30/60/从不上锁 / 白名单外 400 / 重启持久化 / 接线） | 32 | `scripts/accept-autolock.mjs` |
| v0.14.10 工具预算（单次读/每轮读/轮数可配 / 截断补偿 / limit:0 / 16MiB / 接线） | 56 | `scripts/accept-tool-budget.mjs` |
| v0.14.11 私聊去重 + 会话归档（复用 DM / 解归档 / 取消归档 / 标题编辑 / 接线） | 41 | `scripts/accept-sessions.mjs` |
| v0.21.16 往指定会话段发消息（落段 / 409-400 / 不许回落建段 / preview 同口径 / after_anchor / 两个发送入口） | 70 | `scripts/accept-send-target.mjs` |
| v0.21.17 中途说的话不被抹掉（累加 / 占位与 pass 不进正文 / pass 判据 / 断流出口 / 三态 / 源码闸） | 22 | `scripts/accept-turn-utterance.mjs` |
| v0.15.0 agent 发布区（发布名分配 / 写权限闸 / 配额 / 真删 / 索引 owner / 提示词原样喂 write_file） | 78 | `scripts/accept-publish.mjs` |
| v0.15.1 截断可见（finish=length 落 body.truncated / 空正文说「截断」不是「模型不说」/ 半截 JSON 参数不执行 / 报错文案） | 30 | `scripts/accept-truncation.mjs` |
| v1.2 间隔线工具名（三分叉 / 按次数计 / 共 N 次算术 / 4+ 种列 3 个） | 17 | `scripts/accept-spoken-tools.mjs` |
| v1.2 rethink 字数上限（描述有 2500/1500 / 超限报错不截断 / 原文不动 / 三段各自生效） | 24 | `scripts/accept-memory-rethink.mjs` |
| v1.2 表情清单可见性（删 LIST_LIMIT 闸 / list_stickers 查全集 / query 过滤 / 提示数字运行时算） | 41 | `scripts/accept-stickers-visible.mjs` |
| v1.2 memory_grep（字面不融合 / 按 owner 隔离双向对照 / % 与 _ 转义 / memory_search 不变） | 34 | `scripts/accept-memory-grep.mjs` |
| v0.15.1 记忆规矩（静态段三条 / L3 空着要写一版 / 反思挡过程残渣 / 好洞察照写） | 62 | `scripts/accept-memory-rules.mjs` |
| v1.7.4 工具调用残渣（纯函数 15 / 前缀与句末标点 / 围栏豁免 / 不重试 / 空正文三态 / 记账照记） | 34 | `scripts/accept-tool-residue.mjs` |
| v1.7.4 门控说话人（用户名字 / 别人的话 / 自己标我 / 外部带·外部 / 无 ULID / local 不调模型） | 13 | `scripts/accept-gate-speaker.mjs` |
| v0.17.0 文件编辑（stat / append_file / if_match / **并发只有一个成功** / 审计留痕） | 41 | `scripts/accept-file-edit.mjs` |
| v0.17.0 文件审计（尾部窗口 / since 越窗必须说不全 / 坏行跳过 / 界面接线） | 28 | `scripts/accept-audit.mjs` |
| v0.17.1 grep_file（行号 / glob 两义 / 500 截断 / 噪声跳过 / ReDoS 三层 / 卡住时服务仍活） | 44 | `scripts/accept-grep.mjs`（串行） |
| v0.17.2 pdf 抽取（中文 CMap / 缓存键 / 200 页 / 扫描件≠加密≠坏文件 / 不进 FTS） | 29 | `scripts/accept-pdf.mjs` |
| v0.18.0 路径识别（三个根 / 中文回退 / 左边界 / 代码块 / 行号 / 20 上限） | 32 | `scripts/accept-filepaths.mjs` |
| v0.18.0 文件预览（64KB / .html·.svg 不给预览 / raw 头 / 成员校验 / 不写审计 / 限流） | 29 | `scripts/accept-preview.mjs` |
| v0.18.1 工作区抽屉（只列一层 / 过滤 .trash / 500 上限 / 三个配额口径 / 接线） | 20 | `scripts/accept-workbench.mjs` |
| v0.18.2 跨 agent 交接（合并成一条 / 节流 / append 不发 / 不触发新轮 / 不写 L2 / 留 4 条） | 20 | `scripts/accept-handoff.mjs` |
| v0.19.0 模型档位（房间切档 / 省电档回退 / 门控摘要跟档 / preview / 账本 / 孤儿清理） | 64 | `scripts/accept-model-tier.mjs` |
| v0.21 识图四档（off/vlm/self/both / 能力回退 / 图多活一轮 / 4MiB·12MiB 限额 / 去图重试 / 懒跑 singleflight） | 62 | `scripts/accept-vision-modes.mjs` |
| v0.21.14/v0.21.15 识图上下文与重看（图滑出 L1 不静默 / 占位带短码 / out_of_context / 新会话不泄漏 / 窗口 0-1-2 / view_image 原图注入与越权 / 字节上限 / 附注触发与去重） | 88 | `scripts/accept-vision-context.mjs` |
| v0.21.2 max_tokens 超限自动降档（供应商 400 带合法区间 → 降到上限重试一次 / 只降一次） | 10 | `scripts/accept-max-tokens.mjs` |
| v0.21.4 撤回 + 钥匙不匹配（占位/正文剥离/2 分钟窗口/prompt 里读不到 / auto 不冒充解锁） | 51 | `scripts/accept-revoke.mjs` |
| v0.21.5 长回复折叠 + 断流可见 + 手册续写（正文是全文 / 断在第 N 字落库 / 续写只对半截开放 / 估费两处不漂） | 30 | `scripts/accept-continue.mjs` |
| v0.21.6 三个「少一根线」（省电档视觉可标 / 错误条会消失可关 / 草稿按会话存） | 44 | `scripts/accept-ui-fixes.mjs` |
| turn 级 usage 累加 + send_file 去重（多轮工具记全账 / 流内重复帧不double / 文件只发一次） | 15 | `scripts/accept-turn-usage.mjs` |
| 点名池边界（plus+@all 不静默 / truncatedMentions 不混装 / 预算按可发言人数 / reason 不误报） | 29 | `scripts/accept-strategy-edges.mjs` |
| 原生 tool role 回灌（role:tool / id 对得上 / 不认的走文本 / extra 能逐家关掉） | 13 | `scripts/accept-native-tool-role.mjs` |
| 每人每轮最多说几句（cap 回归 / 第二条真的落库 / merge 同受约束 / 点名豁免 / pass 不吃配额 / 冷却不自我锁） | 21 | `scripts/accept-max-speaks.mjs` |
| v0.16.0 便携整包（中文空格括号路径 / 包内 node.exe / 数据跟包走 / 单实例 / 搬家闭环 / 包里没库没key） | 33 | `scripts/accept-portable.mjs` |
| 局域网访问模式（令牌 / 限流 / DNS rebinding / mock 口关闭 / WS 握手） | 28 | `scripts/accept-lan.mjs` |
| agent handle 唯一性 + 冲突契约（偶发红的根因） | 24 | `scripts/accept-agents-handle.mjs` |
| 识图（VLM describe：缓存 / 失败不入缓存 / 不进记忆 / 每轮上限） | 41 | `scripts/accept-vision.mjs` |
| 联网搜索（web_search：多调用回灌 / 降级 / 上限 / 不进记忆） | 32 | `scripts/accept-websearch.mjs` |
| 恢复演练（备份 → 换干净目录恢复 → 重填 key → 还能聊） | 22 | `scripts/accept-restore.mjs` |
| 成本单价快照（改价目不改历史 / 老账不回填） | 20 | `scripts/accept-cost-snapshot.mjs` |
| 检索黄金集（28 条 query 的回归基线，含 29% 阴性对照） | 42 | `scripts/accept-goldset.mjs` |
| 库血统（新建库 vs 老库：出生版本不许撒谎） | 19 | `scripts/accept-lineage.mjs` |
| 导出与交付（html 导出 XSS / 三格式字段 / 备份可恢复） | 29 | `scripts/accept-export.mjs` |
| 长跑 soak（上下文不爆 / 摘要链不退化 / DB 线性增长 / 无泄漏） | 11 | `scripts/accept-soak.mjs` |
| v0.21.7 并行 runner 自身（清单唯一真源 / 两种断言行格式 / 注入失败必须红 / 只跑一套不假绿） | 37 | `scripts/accept-runner-selftest.mjs` |
| v0.21.8 界面布局（列宽可拖 / 设置面板可最大化 / Agent 两栏 / 归档两块 / 「···」菜单 / 轮数上限 64） | 69 | `scripts/accept-ui-layout.mjs` |
| v0.21.9 浮层可移动（拖拖动夹边界 / 标题栏不飞出 / 非模态 / 误触吞掉） | 47 | `scripts/accept-floatpos.mjs` |
| v0.21.9 右侧栏（三档宽度 / 收视口 / 级 0 不卸载 / 互斥 / 窄屏 sheet） | 61 | `scripts/accept-rail.mjs` |
| v0.21.12 口令可见切换（真渲染 type/aria/tabIndex / 光标保留 / form / 三格 / 阴性不许 preventDefault） | 29 | `scripts/accept-password-field.mjs` |
| v0.21.9 审计真分页（字节锚点 / 同毫秒不丢不重 / 轮转判得出来） | 53 | `scripts/accept-paging.mjs` |
| v0.21.9 成本币种（汇率 / 美元录入 / 人工补充 / 重置不清人工） | 80 | `scripts/accept-cost-fx.mjs` |
| v0.21.11 左栏拖动排序（纯函数边界 / 整表覆盖 / 宽容合并 / CAS / 坏 JSON / 接线） | 36 | `scripts/accept-chat-order.mjs` |
| v0.21.18 静态兜底穿越 / activeTurns 泄漏 / store 接线 / extra junction 洞 | 18 | `scripts/accept-secfix.mjs` |
| v0.21.18 合并点两回归（disablePass 留字面量 / 失败占位句不进正文 / L1 人话） | 12 | `scripts/accept-mergefix.mjs` |
| v0.21.19 记忆层越界（判重不吃 core / replace 三道闸 / 归属 / schema 收口 / 手动补录同口径） | 20 | `scripts/accept-memfix.mjs` |
| v0.21.20 入口不设防（limit 钳位 / 孤儿游标 / 建群校验 / 表情 blob / 分叉事务） | 28 | `scripts/accept-entryfix.mjs` |
| v0.21.21 评审 D 批（版本号 / core 进 FTS / LIKE 字面 / toAgentDto 单源 / latin1 / 围栏） | 14 | `scripts/accept-dbatch.mjs` |
| v0.21.12 置顶+分类（ULID 进位 / 三 bug / 双模式 round-trip / 静态 fixture / 边界） | 59 | `scripts/accept-pin-layout.mjs` |
| v0.21.12 孤儿数据（deleteChat 七表事务 / appendMessage 双校验 / 标哨兵不硬删 / 编排不炸 / clean-orphans 契约） | 48 | `scripts/accept-orphans.mjs` |
| v0.21.12 反思开关（默认开 / 三道闸各拦各的 / manual 放行 / source 枚举 / 基线锚定 / 四调用点接线） | 44 | `scripts/accept-reflect-toggle.mjs` |
| v0.21.12 消息菜单（动作表 id/顺序/disabled / 选区两项排最前 / prompt 带说话人 / Markdown 格式 / 一份表两处渲染） | 58 | `scripts/accept-menu.mjs` |
| v0.21.13 计数对账（账本自检 / 名字集合 / SUITES.md 漂移 / --write 幂等 / --table 只读） | 17 | `scripts/accept-counts.mjs` |
| v0.21.13 Markdown 第二轮（真渲染 XSS 14 / chip 修好 / GFM 表格 / 链接文字不包 chip / 工具卡 chipsOnly） | 54 | `scripts/accept-markdown.mjs` |
| v1.4.0 agent 默认值（前端 max_tokens 兜底 65536 / 与后端同口径 / 两处变异必红） | 20 | `scripts/accept-agent-defaults.mjs` |
| v1.4.1 额外只读区大小写（旧小写配置能读 / 新挂归一 / 真 junction 仍拒 / 比较方式静态断言） | 12 | `scripts/accept-extra-case.mjs` |
| v1.4.0 温度不发送（纯函数语义 / 源码接线 / 端到端抓请求体无该键 / 温度 0 与 null 取证 / 两处变异必红） | 33 | `scripts/accept-temperature-unset.mjs` |
| v1.4.0 文件索引维护（mtime 口径同源 / 扫完不重索引 / 追加路径 / 两个调用点接线 / 逃生脚本真跑回收） | 38 | `scripts/accept-fts-maintenance.mjs` |
| v1.8.1 审查修复批（before 夹 floor / 占位过滤 / LAN 轮换 / .js 打开闸 / mention+权重 / 改口令事务 / 子轮收尾 / 回收站+发布区） | 43 | `scripts/accept-review-fixes.mjs` |
| v1.9.0 计费口径（门控放行记账 / 账本记实际档 / 多跳逐跳定档求和 / 预算闸与账本同值） | 14 | `scripts/accept-cost-attribution.mjs` |
| v1.9.0 性能守卫（pickLines 一次截断 / glob 线性与分隔符 / sharedUsage 环与深度 / name_filter 上限） | 19 | `scripts/accept-perf-guards.mjs` |
| v1.9.0 前端水合与草稿（chatLayout 三处接线 / 草稿首挂载先读后写 / 草稿 localStorage 行为） | 10 | `scripts/accept-ui-hydrate.mjs` |
| v1.9.1 口令口（失败限流共用计数 / 锁期不续期 / 异步 scrypt 不阻塞 / 改口令整段单飞） | 15 | `scripts/accept-unlock-limit.mjs` |
| v1.9.2 路由拆分（144 条逐条对快照 / 域内顺序 / 编排接线 / 相对路径 / 变异能红） | 44 | `scripts/accept-route-split.mjs` |
| v1.9.2 设置页拆分（47 声明基线 / 11 页签与渲染分支 / 跨文件引用 / 尺寸与变异） | 24 | `scripts/accept-settings-split.mjs` |
| v1.9.3 turn.ts 声明瑕疵（useNativeToolRole 只声明一次且含 toolsForNative / turnStart 按 msgId 记 Map 三件套） | 13 | `scripts/accept-turn-role.mjs` |
| v1.9.3 记忆扩展合并（标签并集去重 / 重要度取 max 不压低 / FTS 跟着重建 / 三个 extension 调用点真传下去） | 20 | `scripts/accept-memory-extend.mjs` |
| v1.9.3 双实例（选端口先连一下·第二个实例顺延 / health 报 pid·port·instanceId / 启动器拒再起与收尸只收自己） | 18 | `scripts/accept-instance-id.mjs` |
| v1.9.3 配置项真源表（重生成逐字节一致 / 28 规则键 / clamp 实测 / 19 环境变量三边相等 / 格式） | 10 | `scripts/accept-config-doc.mjs` |
| v1.9.4 turn.ts 拆分与流式残渣守卫（目录结构 / re-export / 相对路径 / createStreamResidueGuard 边界与 O(N)） | 21 | `scripts/accept-turn-split.mjs` |
| v1.10.0 残渣解析恢复执行（线性扫描器 / 仅 L0 零费只读 / 强制文本回灌 / 400·422 降级 / 通用审计写入器） | 24 | `scripts/accept-residue-recover.mjs` |
| v1.10.0 出站收口（五层代理状态机 / 三环防 SSRF / 脱敏 / 双模代理 / TypeChecker AST 守卫） | 31 | `scripts/accept-outbound.mjs` |
| v1.10.0 刹车断流（BrakeEpoch 六准入点 / 独立取消链 / Gate·工具·Ollama·视觉单飞引用计数） | 21 | `scripts/accept-brake-abort.mjs` |
| v1.12.0 出站代理配置（全局+按 provider / 凭据信封生命周期 / 热生效与 LRU16 / API+UI 守卫） | 30 | `scripts/accept-proxy.mjs` |
| 工具签名透传（extra_content 两跳回灌 / 阴性零副作用 / 并行与缺 index 聚合 / 跨帧合并 / 源码接线） | 16 | `scripts/accept-tool-thought-signature.mjs` |
| v1.13.0 Anthropic 原生 Adapter（请求头与缓存控制 / tool_result 前置 / 思考防 400 / 覆盖式 usage / redacted_thinking 签名两跳与重试保块 / tokens_cache_write 精确记账） | 32 | `scripts/accept-provider-anthropic.mjs` |
| v1.13.0 Gemini 原生 Adapter（URL 规范化与 /openai fail-closed / 思考世代分派与 off 防 400 / 分片合并与 thoughtSignature 两跳全量独占 / listModels 翻页过滤） | 36 | `scripts/accept-provider-gemini.mjs` |
| v1.13.0 UI 与顺路小项（原生预设联动与 /openai 警告 / 搜索 timeoutMs 钳位与 UI / 路径前缀报错回显与提示 / EXTERNAL-API 六处对账） | 18 | `scripts/accept-v113-ui-and-small.mjs` |
| v1.13.1 排障修补与气泡时间（上下文去重与前缀稳定 / 原生合并换行 / 表情头像与 me 同步 / 旧段按需拉取与计数统一 / 气泡时间） | 16 | `scripts/accept-v1131-fixes.mjs` |
| v1.14.0 归档文件夹删整会话（级联与留存 / 409·404 / 慢流中止与 epoch / reflect·summarize TOCTOU / wait 早退 / 并发拒写 / WS 广播 / 前端退避与接线） | 15 | `scripts/accept-archive-delete-chat.mjs` |
| v1.14.1 卫生与结构插空批（AgentsTab 拆解与单测 / 守卫同步 / 冲突表情闭环与 UI / E1 跟随全局 / E2 外部标注 / RISK-ASSERTIONS 与文档核销） | 12 | `scripts/accept-v1141-hygiene.mjs` |
| google-adc-oauth2 | 24 | `scripts/accept-google-adc-oauth2.mjs` |
| v1.16.0 外部在线心跳（35s 短租约 / /heartbeat 与读限流 / 240s 半开 36s 下线 / 主动断连<=1s / 前端接线） | 13 | `scripts/accept-ext-presence.mjs` |
| v1.16.1 外部 Agent 发图（开关与配额 / 5MiB 流式截断 / 防偷图与并发防超卖 / 回滚与崩溃恢复 / 入场视觉 / UI与文档） | 18 | `scripts/accept-ext-image.mjs` |
| v1.17.0 web_fetch 本地直连（全形 IP 护栏 / DNS 重绑定 / 代理与 forceDirect / 2MiB 流式限字节 / GBK 嗅探 / HTML 状态机 / 0 元账本 / 工具就绪 / 设置页） | 26 | `scripts/accept-web-fetch-local.mjs` |
| v1.17.2 消息完成时刻与历史时间戳（v14→v15 迁移 / 终态注入时钟 COALESCE / gate·brake·error / retry·continue / DTO·ext·预览 / formatPromptMessage / 原文窗预算） | 23 | `scripts/accept-message-time.mjs` |
| v1.17.3 批 1 消息 UX（fmtClock/fmtFullTime/displayedAt / 三渲染路径常驻时间与 hover 浮层 / CSS 可见性 / 按天分组回归 / 标题置顶·只一次·图例·hash·tail） | 12 | `scripts/accept-message-ux.mjs` |
| v1.17.3 批 2 抽签首槽避让（lastSpeaker 取最近真正交付的 hosted / 首槽非上一位 / merge·want=1·回退·@优先 / 真实 DB helper / preview→实发窗口 / 自动接力集成） | 14 | `scripts/accept-last-speaker.mjs` |
| v1.17.4 文件卡整套（5a：path 落库 / 附件只读预览与 fail-closed / 右栏四态与点击进右栏 / A7 失效直提示；5b：共用 FileActionMenu / 聊天文件卡右键无删除 / !isLocal 禁用 / blob-only 只有预览+下载 / FilesPanel 删除回归） | 18 | `scripts/accept-file-preview.mjs` |
| v1.17.5/v1.17.6 便利性与提示词优化（#1 柔化去重 / #2 顶栏导出 / #3 触屏选字与选区快照 / #4 工具与表情瘦身 / #5 systemParts 单真源分块与空摘要省略 / #7 sourceLabel / #8 清债） | 36 | `scripts/accept-ux-prompt.mjs` |
| v1.18.0 外部聚合唤醒与防回声（cursors 强校验 / 初扫竞态 / 50群并发 / 8并发上限与零泄漏 / 35s半开 / 独立日写限 / ownProse 剥引用 / 说话人段计数 / 外部互@双闸 / 有锚点跨轮硬闸 / 60s频率闸） | 28 | `scripts/accept-ext-events-wait.mjs` |
| v1.19.0 便携版二期（三重安全门与零泄露 / 并发单飞202 / 503与长轮询早退 / 2s排空落库 / WAL截断归零与busy告警 / launcher 10s梯度 / needsSetup三键与portable.json） | 34 | `scripts/accept-portable-shutdown.mjs` |
| v1.20.0 多模型候选生图与按日预算硬闸（21工具守卫 / 多候选动态白名单与跨provider隔离 / OpenAI与Gemini双协议 / 四路SSRF与魔数验真 / 四阶段事务与stickyDebt落盘 / 跨午夜时钟与多跳重查 / /test限流与零价门禁） | 32 | `scripts/accept-image-gen.mjs` |
| v1.20.1 会话段交互精简与安全删除（三态resolveSendSessionId防串段 / preview与retry归档拦截 / DELETE事务清理与账本记忆留存 / seq_floor防回退与纯净maxSeq / 段级并发零误刹 / 纯函数行为实测与双入口接线） | 18 | `scripts/accept-session-ux-delete.mjs` |
| v1.20.2 L3 记忆分类重组、去重治理与可调字数上限（20 项：persona 剥离收口 / core-limits 8000 硬顶与原子并发 / 0 禁用与降限存量护栏 / 防重组合拳与 trigram 软去重 / 动态 21 工具与回滚 FTS·L3 层级修复 / 前端纯函数与 UI 接线） | 20 | `scripts/accept-l3-memory-reorg.mjs` |
| v1.20.3 多跳工具循环防抽风熔断、收尾禁工具与思考同轮回传（24 项：纯函数与 4 分类器 / 重复正文与同参连调零副作用熔断 / 切段自洽与终态去重 / 四家 toolChoice:none 与瞬态防偷调硬闸 / openai-compat 双上限思考回传与不可变投影 / 分步双拒 400 状态机） | 31 | `scripts/accept-tool-loop-guard.mjs` |
| v1.22.0 视频理解全量（28 项：schema v16 与 supports_video / 4 档真值表与预检 / 36MiB 流式上传与魔数状态机 / Range 206·416 播放 / Gemini 原生直传与 Files API 46h 单飞+prune / 404 自愈 / 12MiB 共享墙与四列缓存·日预算·异步 VLM / view_video 与 21 工具基线 / 164 路由·56 设置声明·AST 守卫） | 34 | `scripts/accept-video.mjs` |
| Windows 桌面壳 | 25 | `scripts/accept-desktop-shell.mjs`（串行） |
| v1.22.5 红点未读全链路（SQL 过滤·video·零 NULL 传播 / 纯只读 GET·readSnapshotSeq / POST /read 夹紧·真实 lastReadSeq / 6 出口 WS 推送 / 前端 unread.ts 状态机 12 场景与接线） | 37 | `scripts/accept-unread.mjs` |
| v1.22.6 UX 修复（#3a GIF/JPEG 缩略图 200 / #1 生图模型 datalist 与刷新竞态护栏 / #4 顶栏 3 图标与 a11y / #9 气泡归位·跨午夜·去重·toolcards·导出·DTO·写点守卫） | 16 | `scripts/accept-v1226-ux-fixes.mjs` |
| v1.22.7 群聊节奏与规则（#5 快捷轮数与并发全序守卫 / #6 讨论进度零破坏缓存与多子轮抓包 / #7 预设与跨目标脏键守卫 / D2·D5 源码接线） | 18 | `scripts/accept-v1227-group-rhythm.mjs` |
| v1.22.8 设置页 9 页重分类与插件主从布局（注册表与分词检索 / 四插件判别联合与 self 绿灯 / reqSeq 防竞态与错误重试 / 9 页与惰性保活 / 66 项声明双向变异） | 50 | `scripts/accept-v1228-settings-reorg.mjs` |
| v1.22.9 动态 GIF 分片雪碧图自适应抽帧（紧凑网格与弧长采样 / 网格感知缓存键 / VLM 零水印拼图提示与 20MiB 护栏 / 自看与重看 32 张联合封口 / 四家 Provider / 禁原生与 Files API / 会话绑定防跨会话重放 / 前端两遍解码与硬截止） | 37 | `scripts/accept-v1229-gif-keyframes.mjs` |

**合计：174 套 / 5475 项**
