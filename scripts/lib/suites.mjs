// 验收套件清单：**唯一真源**（串行 runner 和并行 runner 都读这一份）
//
// 为什么必须抽出来（2026-11-24）：
//   并行 runner 是照着 accept-all.mjs 的清单抄一份？那就等着漂 ——
//   加一套忘了改另一处，表现是「并行跑了 66 套、串行跑了 67 套」，
//   而**两个 runner 都绿**。这正是「两份实现迟早漂」的老毛病，
//   所以清单只留一份，两边 import。
//
// 字段：
//   name   汇总里显示的名字（含套件覆盖什么）
//   file   相对仓库根的脚本路径
//   tsx    true = 用 tsx 跑（脚本里有 `import ... from '.ts'` 的直接源码引用）
//   serial ★ 必须独占跑：靠**绝对毫秒**做断言的那几套（详见 docs/reviews/REVIEW-v0.20-验收并行-三人意见.md）
//
// Created by Zhili
// Executive Produced by June

/**
 * 必须串行（独占）的套件，按「为什么钉死」分四类：
 *
 * ① `accept-queue` —— 真在等 60 秒硬超时 ×2（154 秒）。整机变慢时它的
 *    「60s 后超时收束」和「超时后队列仍可用」两条会互相干扰；
 *    ★ 更阴险的是**假绿**：机器慢到「谁都超时」时，该红的反而全绿。
 * ② `accept-turn-timeout` —— 2 秒断的窗口 `elapsed1 < 3500 && > 1200`；
 *    并行时 CPU 争抢会把 2 秒拖到 4 秒，直接假红。
 * ③ `accept-grep` —— 「卡住期间 /api/health 仍 200（最长 < 400ms）」，
 *    这条验的是「主线程没被占住」，旁边有别的进程抢 CPU 就验不出东西了。
 * ④ `accept-desktop-shell`（v1.22.2 未发版壳 PoC）—— D20/21 会跑 `pack-portable --desktop`
 *    重写共享 `tmp/portable/podchat-便携-v<ver>-win-x64` 与桌面 zip；`accept-portable` 也读这个
 *    stage，不能并发抢。串行车道独占跑完才开池，所以它在前、`accept-portable` 在后不会撞。
 */
export const SERIAL_FILES = new Set(['scripts/accept-queue.mjs', 'scripts/accept-turn-timeout.mjs', 'scripts/accept-grep.mjs', 'scripts/accept-desktop-shell.mjs']);

export const SUITES = [
  { name: 'P0 冒烟（20 轮 mock + 留存 + usage）', file: 'scripts/smoke-p0.mjs', tsx: false },
  { name: 'P0 interrupt（流式中途 kill → reconcile）', file: 'scripts/accept-reconcile.mjs', tsx: false },
  { name: 'P0 real provider（openai-compat 假端点：SSE/usage/tool_calls/错误码）', file: 'scripts/accept-openai.mjs', tsx: true },
  { name: 'P1（pooled / LRU / mention 整词）', file: 'scripts/accept-p1.mjs', tsx: false },
  { name: 'P1（串行队列四边界：超时/追加/停止/崩溃）', file: 'scripts/accept-queue.mjs', tsx: false },
  { name: 'P1（信封加密 + pass 管线 + 多 agent 各自回复）', file: 'scripts/accept-p1b.mjs', tsx: true },
  { name: 'P1（硬刹车七条 + 自动接力）', file: 'scripts/accept-brakes.mjs', tsx: false },
  { name: 'P1/P2（引用回复 / Markdown / 为什么这么说 / 三层用量 / 未读）', file: 'scripts/accept-interactions.mjs', tsx: false },
  { name: 'P2a（记忆三层 / 检索 / persona 护栏）', file: 'scripts/accept-p2a.mjs', tsx: true },
  { name: '§8.5 三步验收（整句检索 / 自动注入 / 查重 / tool_result）', file: 'scripts/accept-recall.mjs', tsx: false },
  { name: 'v0.5.3 判重三选一 + 归档反思 + 二字词边界', file: 'scripts/accept-dedupe.mjs', tsx: false },
  { name: 'P1（改口令 DEK 重包裹）', file: 'scripts/accept-passphrase.mjs', tsx: true },
  { name: '摘要质量（prompt 日期渲染 / 过滤 / 增量 / 日期自愈 / 防造假日）', file: 'scripts/accept-summary.mjs', tsx: false },
  { name: '摘要触发（锚点积压 / 三态开关 / 冷却）', file: 'scripts/accept-summary-trigger.mjs', tsx: true },
  { name: '群规则来源（全局默认 / 每群 inherit·custom / 刹车不跟全局）', file: 'scripts/accept-rules-scope.mjs', tsx: true },
  { name: '成本面板（价目 / 计价精度 / 缓存价 / 四维聚合 / 按用途）', file: 'scripts/accept-cost.mjs', tsx: false },
  { name: '拖拽发图 / 粘贴 / 自定义头像（上传契约 + blob 读写一致）', file: 'scripts/accept-attach.mjs', tsx: false },
  { name: '会话分叉（源不归档 / 不复制消息 / L1 按 session 隔离）', file: 'scripts/accept-fork.mjs', tsx: false },
  { name: '会话段时间线（点新会话真的「打开」新会话：分段 / 切换 / 广播）', file: 'scripts/accept-timeline.mjs', tsx: true },
  { name: '@ 的边界 + 调用数上界 + 抽签可复现（无效@ / 截断 / @all / 代码块 / 引用块）', file: 'scripts/accept-mention-edges.mjs', tsx: false },
  { name: '用户资料卡 + 群编辑 + L3 块调整（改名流到各处 / user 块搬迁 / 成员边界）', file: 'scripts/accept-user-profile.mjs', tsx: false },
  { name: '工具调用折叠卡片（归属规则 / 游离不丢 / 失败标红 / 并行多工具）', file: 'scripts/accept-toolcard.mjs', tsx: true },
  /**
   * ★ v1.1：手机端会话段抽屉的双滚动条。
   *
   *   这一套**不连服务、不开浏览器**，只读 `dist/web/assets/*.css`（构建产物）跑断言 ——
   *   因为要验的是「两条同权重规则谁赢」，那是 CSS 层叠问题，jsdom 不算真实层叠。
   *   ★ 所以它有个硬前提：**必须 build 过**。没 build 会让它读到旧产物而**假绿**，
   *     所以脚本里第一件事就是核对产物里有没有「复合选择器」那条规则。
   */
  { name: '手机端会话段抽屉（CSS 覆盖生效 / 只滚一处 / 桌面下拉没被误伤 / 死代码已删）', file: 'scripts/accept-mobile-sheet.mjs', tsx: false },
  /**
   * ★ v1.1 批 1：外部 agent 管理动作的审计接线。
   *   核心是补 v1.0.1 的旁路 —— `POST /messages {trigger:'round'}` 也是开轮路径，
   *   但当时只记了 `POST /round`。
   *   ★ 用「只有外部成员的群」跑：必然 `no_speakers`，**不调模型、不烧钱**。
   */
  { name: '外部 agent 审计（两条开轮路径都记 / 失败也记 / 不含正文与完整 key / ok 口径一致）', file: 'scripts/accept-ext-audit.mjs', tsx: false },
  { name: '外部 agent 自助建群（结构口开关 / 成员与规则校验 / 幂等含重启 / 配额 / 审计指纹 / 读窗口 / 身份 / 并发）', file: 'scripts/accept-ext-chats.mjs', tsx: false },
  { name: 'v1.8 外部读口径：未定稿（status / pending / cursorCap / 夹紧含 floor / 定稿后可读回 / 统计不含占位）', file: 'scripts/accept-ext-pending.mjs', tsx: false },
  { name: 'v1.8 外部等一轮（count / 超时 / untilQuiet 与抢跑 / pass 0 条 / roundEpoch 抓极快轮 / round_gone / interrupted 快照 / 不推游标）', file: 'scripts/accept-ext-wait.mjs', tsx: false },
  { name: '外部钥匙三件（409 闸门含并发与重启 / 冲突面板真渲染 / 列表默认隐藏已撤销 / 取钥匙脚本）', file: 'scripts/accept-ext-keys.mjs', tsx: false },
  { name: 'v1.6 分档计价（恰等阈值 / 多档取最大 / 档内 NULL 回落 / 缓存按总输入 / 快照与老账 / tiers 三态 / 值域 / 级联删 / 迁移）', file: 'scripts/accept-price-tiers.mjs', tsx: false },
  { name: '外部结构口第二刀（加成员 / 退自己 / 改规则 / created_by；门禁同码、两条并发、带数据迁移）', file: 'scripts/accept-ext-structure.mjs', tsx: false },
  { name: '后台调用温度开关（门控 0 / 摘要 0.3 / 反思 0.4 可整体不发；真端点录请求体）', file: 'scripts/accept-bg-temp.mjs', tsx: false },
  { name: 'vault 锁定可见（锁着那轮 status=error + 原因可见；解锁阴性对照）', file: 'scripts/accept-locked.mjs', tsx: false },
  /**
   * ★ v1.1 批 2：思考保留 + 发言间隔。
   *   `splitByBreaks` 是纯函数（含 **emoji UTF-16 单位**夹具 —— 用字节偏移会切错且不报错）；
   *   思考那半用「读源码断规则」（真跑模型验不到「思考有没有被丢掉」）。
   */
  { name: '思考保留 + 发言间隔（多跳累计 / 末跳并入 / 截断 / splitByBreaks 边界 / emoji 单位）', file: 'scripts/accept-reason-seg.mjs', tsx: true },
  /**
   * ★ v1.1 批 2：6 条工具描述/返回缺陷（A~F）。
   *   ★ 全静态断言，且**只匹配代码行、不匹配注释** —— 第一版有三条假红，
   *     命中的是「解释历史 bug 的注释」，那是变更记录不是缺陷残留。
   */
  { name: '工具描述缺陷六条（围栏分根 / 删 send_sticker / because 不进正文 / 两个写根 / limit 语义 / 注入块短 id）', file: 'scripts/accept-toolcopy.mjs', tsx: false },
  /**
   * ★ v1.1 批 3：「一条消息连聊 N 轮」。
   *   ★ 重点不是「能不能连聊」，而是**默认 1 轮与今天一致** + **整表保存不许偷改 poolBudget**
   *     （后者是第 3 轮评审小克抓的，在这版实现上必红）。
   */
  { name: '连聊 N 轮（读回规则 / 写入三项 / 整表保存不偷改 / estimateMaxCalls 具体数值）', file: 'scripts/accept-discussion.mjs', tsx: true },
  /**
   * ★ v1.1 批 3：外部 agent 的 L3 辅助管理（stats / note）。
   *   重点是**两级开关矩阵**、笔记**不进 L1**、幂等窗口独立、失败也写审计。
   */
  { name: '外部辅助管理（两级开关矩阵 / stats 只回聚合 / note 不进 L1 / 幂等独立 / 审计）', file: 'scripts/accept-ext-admin.mjs', tsx: true },
  { name: '会话分组 + DM 显示名（私聊/群聊分块 / 空组不出 / 「agent名 - 备注」）', file: 'scripts/accept-chatgroups.mjs', tsx: true },
  { name: '模型列表缓存（拉失败不冲掉缓存 / 默认走缓存 / 去重 / 脏数据不炸）', file: 'scripts/accept-models.mjs', tsx: true },
  { name: '刹车总开关（持久化 / 消息照存不吞 / 不花钱 / 挡接龙 / 预览说真话）', file: 'scripts/accept-safemode.mjs', tsx: true },
  { name: '表情库（标签 40 字节 / AI 起名清洗 / 图不进上下文 / agent 发表情 / 不进 FTS）', file: 'scripts/accept-stickers.mjs', tsx: true },
  { name: '表情库·静态段稳定（连发 3 张哈希不变 / 轮换不饿死 / VLM 跳过 / 命名唯一 / 结构字符）', file: 'scripts/accept-sticker-cache.mjs', tsx: true },
  { name: '承诺检查工具自身（违规检测 / 断言窗口 / 代码块与版本表豁免 / baseline）', file: 'scripts/accept-promises.mjs', tsx: true },
  { name: '表情命名空间归一化（NFKC/大小写/全角 / 两处实现不漂 / 迁移不翻车 / 冲突自愈）', file: 'scripts/accept-sticker-norm.mjs', tsx: true },
  { name: '内联表情（正文 [标签] 渲染 / 代码块与链接不动 / 两层映射不连坐 / 记账 / WS 广播）', file: 'scripts/accept-inline-sticker.mjs', tsx: true },
  { name: '表情排序 + 别名编辑（新加插最前 / 拖动改序 / 顺序进清单 / 别名严格 400）', file: 'scripts/accept-sticker-order.mjs', tsx: true },
  { name: '表情分组（layout 零 DDL / rev 乐观并发 409 / 老 order 迁移 / 删组不删图 / 源码断言）', file: 'scripts/accept-sticker-groups.mjs', tsx: true },
  { name: '预设表情包（首次导入 9 组 / 分组恢复 / 幂等）', file: 'scripts/accept-preset-stickers.mjs', tsx: true },
  { name: '外部通道（认证/撤销/agent_gone / 落段 / 50 条窗口 / DTO 白名单 / 游标 / 每群上限 / trigger·round·busy·冷却·配额）', file: 'scripts/accept-external.mjs', tsx: false },
  { name: '活跃轮注册表（不互斥 / 用户轮挡外部 / 心跳续租 / 10 分钟僵尸 / 30 分钟寿命）', file: 'scripts/accept-roundreg.mjs', tsx: true },
  { name: '移动端三件（Enter 换行 / 列表铺满 / 头部收拢 / viewport-fit / 文案去版本沿革）', file: 'scripts/accept-mobile-layout.mjs', tsx: true },
  { name: '综合页 + 手机下钻（成员/上下文合并 / 可折叠 / 同会话再进 / 档案卡层级）', file: 'scripts/accept-combo-panel.mjs', tsx: true },
  { name: '设置界面页 + 会话段倒序限高（搬家 / 两条保存路径 / 8 条口径 / 页签横滑）', file: 'scripts/accept-ui-tab.mjs', tsx: true },
  { name: '文件页四件（排序 / 上一级 / md 渲染 / 右键菜单 / 本机限制）', file: 'scripts/accept-file-manager.mjs', tsx: true },
  { name: 'v0.13.4 占位三态（pass / noop_with_trace / empty_completion / L1 留痕 / 重试三边界 / 存量迁移）', file: 'scripts/accept-turn-outcome.mjs', tsx: false },
  { name: 'v0.13.4 epoch（依赖面 / 假时钟 / 链内逐字节一致 / why 快照 / 重启不变）', file: 'scripts/accept-epoch.mjs', tsx: true },
  { name: 'v0.13.4 附件级判据（四条读路径 / 两处实现不漂 / 混合附件）', file: 'scripts/accept-attachments.mjs', tsx: true },
  { name: 'v0.13.5 幻觉传染（UNTRUSTED 围栏 / 来源标记 / 别人的话带说话人 / 视角不同角色不同）', file: 'scripts/accept-provenance.mjs', tsx: true },
  { name: 'v0.14 文件能力（路径沙盒 / 配额回收站 / 编码 / 索引 / 围栏 / 长回复兜底 / 存量回填）', file: 'scripts/accept-files.mjs', tsx: true },
  { name: 'v0.14.5 共享区（用户侧：发布 / 直传 / 浏览 / 软删 / 索引当场生效 / agent 仍只读）', file: 'scripts/accept-shared.mjs', tsx: true },
  { name: 'v0.14.6 额外只读区（挂载校验 / agent 只读 / 符号链接跳出 / 撤掉摘索引 / 重启保留）', file: 'scripts/accept-extra.mjs', tsx: true },
  { name: 'v0.14.7 回复超时（默认 60s / 全局可配 / 0=不设 / 部分文字保留 / 重启持久化）', file: 'scripts/accept-turn-timeout.mjs', tsx: true },
  { name: 'v0.14.8 工具后续（只给思考时催一次 / 催了还空不假装成功 / 普通空回复不重试）', file: 'scripts/accept-tool-continuation.mjs', tsx: true },
  { name: 'v0.14.9 空闲自动锁（5/10/30/60/从不上锁 / 白名单外 400 / 重启持久化 / 接线）', file: 'scripts/accept-autolock.mjs', tsx: true },
  { name: 'v0.14.10 工具预算（单次读/每轮读/轮数可配 / 截断补偿 / limit:0 / 16MiB / 接线）', file: 'scripts/accept-tool-budget.mjs', tsx: true },
  { name: 'v0.14.11 私聊去重 + 会话归档（复用 DM / 解归档 / 取消归档 / 标题编辑 / 接线）', file: 'scripts/accept-sessions.mjs', tsx: true },
  { name: 'v0.21.16 往指定会话段发消息（落段 / 409-400 / 不许回落建段 / preview 同口径 / after_anchor / 两个发送入口）', file: 'scripts/accept-send-target.mjs', tsx: true },
  { name: 'v0.21.17 中途说的话不被抹掉（累加 / 占位与 pass 不进正文 / pass 判据 / 断流出口 / 三态 / 源码闸）', file: 'scripts/accept-turn-utterance.mjs', tsx: true },
  { name: 'v0.15.0 agent 发布区（发布名分配 / 写权限闸 / 配额 / 真删 / 索引 owner / 提示词原样喂 write_file）', file: 'scripts/accept-publish.mjs', tsx: true },
  { name: 'v0.15.1 截断可见（finish=length 落 body.truncated / 空正文说「截断」不是「模型不说」/ 半截 JSON 参数不执行 / 报错文案）', file: 'scripts/accept-truncation.mjs', tsx: true },
  { name: 'v1.2 间隔线工具名（三分叉 / 按次数计 / 共 N 次算术 / 4+ 种列 3 个）', file: 'scripts/accept-spoken-tools.mjs', tsx: true },
  { name: 'v1.2 rethink 字数上限（描述有 2500/1500 / 超限报错不截断 / 原文不动 / 三段各自生效）', file: 'scripts/accept-memory-rethink.mjs', tsx: true },
  { name: 'v1.2 表情清单可见性（删 LIST_LIMIT 闸 / list_stickers 查全集 / query 过滤 / 提示数字运行时算）', file: 'scripts/accept-stickers-visible.mjs', tsx: true },
  { name: 'v1.2 memory_grep（字面不融合 / 按 owner 隔离双向对照 / % 与 _ 转义 / memory_search 不变）', file: 'scripts/accept-memory-grep.mjs', tsx: true },
  { name: 'v0.15.1 记忆规矩（静态段三条 / L3 空着要写一版 / 反思挡过程残渣 / 好洞察照写）', file: 'scripts/accept-memory-rules.mjs', tsx: true },
  { name: 'v1.7.4 工具调用残渣（纯函数 15 / 前缀与句末标点 / 围栏豁免 / 不重试 / 空正文三态 / 记账照记）', file: 'scripts/accept-tool-residue.mjs', tsx: true },
  { name: 'v1.7.4 门控说话人（用户名字 / 别人的话 / 自己标我 / 外部带·外部 / 无 ULID / local 不调模型）', file: 'scripts/accept-gate-speaker.mjs', tsx: true },
  { name: 'v0.17.0 文件编辑（stat / append_file / if_match / **并发只有一个成功** / 审计留痕）', file: 'scripts/accept-file-edit.mjs', tsx: true },
  { name: 'v0.17.0 文件审计（尾部窗口 / since 越窗必须说不全 / 坏行跳过 / 界面接线）', file: 'scripts/accept-audit.mjs', tsx: true },
  { name: 'v0.17.1 grep_file（行号 / glob 两义 / 500 截断 / 噪声跳过 / ReDoS 三层 / 卡住时服务仍活）', file: 'scripts/accept-grep.mjs', tsx: true },
  { name: 'v0.17.2 pdf 抽取（中文 CMap / 缓存键 / 200 页 / 扫描件≠加密≠坏文件 / 不进 FTS）', file: 'scripts/accept-pdf.mjs', tsx: true },
  { name: 'v0.18.0 路径识别（三个根 / 中文回退 / 左边界 / 代码块 / 行号 / 20 上限）', file: 'scripts/accept-filepaths.mjs', tsx: true },
  { name: 'v0.18.0 文件预览（64KB / .html·.svg 不给预览 / raw 头 / 成员校验 / 不写审计 / 限流）', file: 'scripts/accept-preview.mjs', tsx: true },
  { name: 'v0.18.1 工作区抽屉（只列一层 / 过滤 .trash / 500 上限 / 三个配额口径 / 接线）', file: 'scripts/accept-workbench.mjs', tsx: true },
  { name: 'v0.18.2 跨 agent 交接（合并成一条 / 节流 / append 不发 / 不触发新轮 / 不写 L2 / 留 4 条）', file: 'scripts/accept-handoff.mjs', tsx: true },
  { name: 'v0.19.0 模型档位（房间切档 / 省电档回退 / 门控摘要跟档 / preview / 账本 / 孤儿清理）', file: 'scripts/accept-model-tier.mjs', tsx: false },
  { name: 'v0.21 识图四档（off/vlm/self/both / 能力回退 / 图多活一轮 / 4MiB·12MiB 限额 / 去图重试 / 懒跑 singleflight）', file: 'scripts/accept-vision-modes.mjs', tsx: false },
  { name: 'v0.21.14/v0.21.15 识图上下文与重看（图滑出 L1 不静默 / 占位带短码 / out_of_context / 新会话不泄漏 / 窗口 0-1-2 / view_image 原图注入与越权 / 字节上限 / 附注触发与去重）', file: 'scripts/accept-vision-context.mjs', tsx: false },
  { name: 'v0.21.2 max_tokens 超限自动降档（供应商 400 带合法区间 → 降到上限重试一次 / 只降一次）', file: 'scripts/accept-max-tokens.mjs', tsx: false },
  { name: 'v0.21.4 撤回 + 钥匙不匹配（占位/正文剥离/2 分钟窗口/prompt 里读不到 / auto 不冒充解锁）', file: 'scripts/accept-revoke.mjs', tsx: true },
  { name: 'v0.21.5 长回复折叠 + 断流可见 + 手册续写（正文是全文 / 断在第 N 字落库 / 续写只对半截开放 / 估费两处不漂）', file: 'scripts/accept-continue.mjs', tsx: true },
  { name: 'v0.21.6 三个「少一根线」（省电档视觉可标 / 错误条会消失可关 / 草稿按会话存）', file: 'scripts/accept-ui-fixes.mjs', tsx: true },
  { name: 'turn 级 usage 累加 + send_file 去重（多轮工具记全账 / 流内重复帧不double / 文件只发一次）', file: 'scripts/accept-turn-usage.mjs', tsx: true },
  { name: '点名池边界（plus+@all 不静默 / truncatedMentions 不混装 / 预算按可发言人数 / reason 不误报）', file: 'scripts/accept-strategy-edges.mjs', tsx: true },
  { name: '原生 tool role 回灌（role:tool / id 对得上 / 不认的走文本 / extra 能逐家关掉）', file: 'scripts/accept-native-tool-role.mjs', tsx: true },
  { name: '每人每轮最多说几句（cap 回归 / 第二条真的落库 / merge 同受约束 / 点名豁免 / pass 不吃配额 / 冷却不自我锁）', file: 'scripts/accept-max-speaks.mjs', tsx: false },
  { name: 'v0.16.0 便携整包（中文空格括号路径 / 包内 node.exe / 数据跟包走 / 单实例 / 搬家闭环 / 包里没库没key）', file: 'scripts/accept-portable.mjs', tsx: false },
  { name: '局域网访问模式（令牌 / 限流 / DNS rebinding / mock 口关闭 / WS 握手）', file: 'scripts/accept-lan.mjs', tsx: false },
  { name: 'agent handle 唯一性 + 冲突契约（偶发红的根因）', file: 'scripts/accept-agents-handle.mjs', tsx: true },
  { name: '识图（VLM describe：缓存 / 失败不入缓存 / 不进记忆 / 每轮上限）', file: 'scripts/accept-vision.mjs', tsx: true },
  { name: '联网搜索（web_search：多调用回灌 / 降级 / 上限 / 不进记忆）', file: 'scripts/accept-websearch.mjs', tsx: true },
  { name: '恢复演练（备份 → 换干净目录恢复 → 重填 key → 还能聊）', file: 'scripts/accept-restore.mjs', tsx: true },
  { name: '成本单价快照（改价目不改历史 / 老账不回填）', file: 'scripts/accept-cost-snapshot.mjs', tsx: true },
  { name: '检索黄金集（28 条 query 的回归基线，含 29% 阴性对照）', file: 'scripts/accept-goldset.mjs', tsx: false },
  { name: '库血统（新建库 vs 老库：出生版本不许撒谎）', file: 'scripts/accept-lineage.mjs', tsx: false },
  { name: '导出与交付（html 导出 XSS / 三格式字段 / 备份可恢复）', file: 'scripts/accept-export.mjs', tsx: false },
  { name: '长跑 soak（上下文不爆 / 摘要链不退化 / DB 线性增长 / 无泄漏）', file: 'scripts/accept-soak.mjs', tsx: false },
  { name: 'v0.21.7 并行 runner 自身（清单唯一真源 / 两种断言行格式 / 注入失败必须红 / 只跑一套不假绿）', file: 'scripts/accept-runner-selftest.mjs', tsx: false },
  { name: 'v0.21.8 界面布局（列宽可拖 / 设置面板可最大化 / Agent 两栏 / 归档两块 / 「···」菜单 / 轮数上限 64）', file: 'scripts/accept-ui-layout.mjs', tsx: true },
  // ★ v0.21.9 新增四套
  { name: 'v0.21.9 浮层可移动（拖拖动夹边界 / 标题栏不飞出 / 非模态 / 误触吞掉）', file: 'scripts/accept-floatpos.mjs', tsx: true },
  { name: 'v0.21.9 右侧栏（三档宽度 / 收视口 / 级 0 不卸载 / 互斥 / 窄屏 sheet）', file: 'scripts/accept-rail.mjs', tsx: true },
  { name: 'v0.21.12 口令可见切换（真渲染 type/aria/tabIndex / 光标保留 / form / 三格 / 阴性不许 preventDefault）', file: 'scripts/accept-password-field.mjs', tsx: true },
  { name: 'v0.21.9 审计真分页（字节锚点 / 同毫秒不丢不重 / 轮转判得出来）', file: 'scripts/accept-paging.mjs', tsx: true },
  { name: 'v0.21.9 成本币种（汇率 / 美元录入 / 人工补充 / 重置不清人工）', file: 'scripts/accept-cost-fx.mjs', tsx: true },
  // ★ v0.21.11 新增一套
  { name: 'v0.21.11 左栏拖动排序（纯函数边界 / 整表覆盖 / 宽容合并 / CAS / 坏 JSON / 接线）', file: 'scripts/accept-chat-order.mjs', tsx: true },
  // ★ v0.21.18 新增两套（评审修复）
  { name: 'v0.21.18 静态兜底穿越 / activeTurns 泄漏 / store 接线 / extra junction 洞', file: 'scripts/accept-secfix.mjs', tsx: false },
  { name: 'v0.21.18 合并点两回归（disablePass 留字面量 / 失败占位句不进正文 / L1 人话）', file: 'scripts/accept-mergefix.mjs', tsx: true },
  { name: 'v0.21.19 记忆层越界（判重不吃 core / replace 三道闸 / 归属 / schema 收口 / 手动补录同口径）', file: 'scripts/accept-memfix.mjs', tsx: true },
  { name: 'v0.21.20 入口不设防（limit 钳位 / 孤儿游标 / 建群校验 / 表情 blob / 分叉事务）', file: 'scripts/accept-entryfix.mjs', tsx: false },
  { name: 'v0.21.21 评审 D 批（版本号 / core 进 FTS / LIKE 字面 / toAgentDto 单源 / latin1 / 围栏）', file: 'scripts/accept-dbatch.mjs', tsx: false },
  { name: 'v0.21.12 置顶+分类（ULID 进位 / 三 bug / 双模式 round-trip / 静态 fixture / 边界）', file: 'scripts/accept-pin-layout.mjs', tsx: true },
  { name: 'v0.21.12 孤儿数据（deleteChat 七表事务 / appendMessage 双校验 / 标哨兵不硬删 / 编排不炸 / clean-orphans 契约）', file: 'scripts/accept-orphans.mjs', tsx: true },
  { name: 'v0.21.12 反思开关（默认开 / 三道闸各拦各的 / manual 放行 / source 枚举 / 基线锚定 / 四调用点接线）', file: 'scripts/accept-reflect-toggle.mjs', tsx: true },
  { name: 'v0.21.12 消息菜单（动作表 id/顺序/disabled / 选区两项排最前 / prompt 带说话人 / Markdown 格式 / 一份表两处渲染）', file: 'scripts/accept-menu.mjs', tsx: true },
  { name: 'v0.21.13 计数对账（账本自检 / 名字集合 / SUITES.md 漂移 / --write 幂等 / --table 只读）', file: 'scripts/accept-counts.mjs', tsx: false },
  { name: 'v0.21.13 Markdown 第二轮（真渲染 XSS 14 / chip 修好 / GFM 表格 / 链接文字不包 chip / 工具卡 chipsOnly）', file: 'scripts/accept-markdown.mjs', tsx: true },
  // ★ v1.4.0 新增一套
  { name: 'v1.4.0 agent 默认值（前端 max_tokens 兜底 65536 / 与后端同口径 / 两处变异必红）', file: 'scripts/accept-agent-defaults.mjs', tsx: true },
  { name: 'v1.4.1 额外只读区大小写（旧小写配置能读 / 新挂归一 / 真 junction 仍拒 / 比较方式静态断言）', file: 'scripts/accept-extra-case.mjs', tsx: true },
  { name: 'v1.4.0 温度不发送（纯函数语义 / 源码接线 / 端到端抓请求体无该键 / 温度 0 与 null 取证 / 两处变异必红）', file: 'scripts/accept-temperature-unset.mjs', tsx: true },
  { name: 'v1.4.0 文件索引维护（mtime 口径同源 / 扫完不重索引 / 追加路径 / 两个调用点接线 / 逃生脚本真跑回收）', file: 'scripts/accept-fts-maintenance.mjs', tsx: true },
  // ★ v1.8.1 新增一套
  { name: 'v1.8.1 审查修复批（before 夹 floor / 占位过滤 / LAN 轮换 / .js 打开闸 / mention+权重 / 改口令事务 / 子轮收尾 / 回收站+发布区）', file: 'scripts/accept-review-fixes.mjs', tsx: true },
  { name: 'v1.9.0 计费口径（门控放行记账 / 账本记实际档 / 多跳逐跳定档求和 / 预算闸与账本同值）', file: 'scripts/accept-cost-attribution.mjs', tsx: true },
  { name: 'v1.9.0 性能守卫（pickLines 一次截断 / glob 线性与分隔符 / sharedUsage 环与深度 / name_filter 上限）', file: 'scripts/accept-perf-guards.mjs', tsx: true },
  { name: 'v1.9.0 前端水合与草稿（chatLayout 三处接线 / 草稿首挂载先读后写 / 草稿 localStorage 行为）', file: 'scripts/accept-ui-hydrate.mjs', tsx: true },
  { name: 'v1.9.1 口令口（失败限流共用计数 / 锁期不续期 / 异步 scrypt 不阻塞 / 改口令整段单飞）', file: 'scripts/accept-unlock-limit.mjs', tsx: true },
  { name: 'v1.9.2 路由拆分（144 条逐条对快照 / 域内顺序 / 编排接线 / 相对路径 / 变异能红）', file: 'scripts/accept-route-split.mjs', tsx: false },
  { name: 'v1.9.2 设置页拆分（47 声明基线 / 11 页签与渲染分支 / 跨文件引用 / 尺寸与变异）', file: 'scripts/accept-settings-split.mjs', tsx: false },
  // ★ v1.9.3（R1.5 插空池）新增四套
  { name: 'v1.9.3 turn.ts 声明瑕疵（useNativeToolRole 只声明一次且含 toolsForNative / turnStart 按 msgId 记 Map 三件套）', file: 'scripts/accept-turn-role.mjs', tsx: false },
  { name: 'v1.9.3 记忆扩展合并（标签并集去重 / 重要度取 max 不压低 / FTS 跟着重建 / 三个 extension 调用点真传下去）', file: 'scripts/accept-memory-extend.mjs', tsx: true },
  { name: 'v1.9.3 双实例（选端口先连一下·第二个实例顺延 / health 报 pid·port·instanceId / 启动器拒再起与收尸只收自己）', file: 'scripts/accept-instance-id.mjs', tsx: true },
  { name: 'v1.9.3 配置项真源表（重生成逐字节一致 / 28 规则键 / clamp 实测 / 19 环境变量三边相等 / 格式）', file: 'scripts/accept-config-doc.mjs', tsx: true },
  // ★ v1.9.4（R2a 纯结构）新增一套
  { name: 'v1.9.4 turn.ts 拆分与流式残渣守卫（目录结构 / re-export / 相对路径 / createStreamResidueGuard 边界与 O(N)）', file: 'scripts/accept-turn-split.mjs', tsx: true },
  // ★ v1.10.0（R2b 残渣解析恢复执行 + 通用审计写入器）新增一套
  { name: 'v1.10.0 残渣解析恢复执行（线性扫描器 / 仅 L0 零费只读 / 强制文本回灌 / 400·422 降级 / 通用审计写入器）', file: 'scripts/accept-residue-recover.mjs', tsx: true },
  // ★ v1.10.0（R3a 出站收口与刹车断流）新增两套
  { name: 'v1.10.0 出站收口（五层代理状态机 / 三环防 SSRF / 脱敏 / 双模代理 / TypeChecker AST 守卫）', file: 'scripts/accept-outbound.mjs', tsx: true },
  { name: 'v1.10.0 刹车断流（BrakeEpoch 六准入点 / 独立取消链 / Gate·工具·Ollama·视觉单飞引用计数）', file: 'scripts/accept-brake-abort.mjs', tsx: true },
  // ★ v1.12.0（R3b）新增一套
  { name: 'v1.12.0 出站代理配置（全局+按 provider / 凭据信封生命周期 / 热生效与 LRU16 / API+UI 守卫）', file: 'scripts/accept-proxy.mjs', tsx: true },
  // ★ OpenAI 兼容层工具调用 extra_content / thought_signature 透传（by 知鱼）
  { name: '工具签名透传（extra_content 两跳回灌 / 阴性零副作用 / 并行与缺 index 聚合 / 跨帧合并 / 源码接线）', file: 'scripts/accept-tool-thought-signature.mjs', tsx: true },
  // ★ v1.13.0 批 2：Anthropic 原生 Messages API Adapter
  { name: 'v1.13.0 Anthropic 原生 Adapter（请求头与缓存控制 / tool_result 前置 / 思考防 400 / 覆盖式 usage / redacted_thinking 签名两跳与重试保块 / tokens_cache_write 精确记账）', file: 'scripts/accept-provider-anthropic.mjs', tsx: true },
  // ★ v1.13.0 批 3：Google Gemini 原生 GenerateContent Adapter
  { name: 'v1.13.0 Gemini 原生 Adapter（URL 规范化与 /openai fail-closed / 思考世代分派与 off 防 400 / 分片合并与 thoughtSignature 两跳全量独占 / listModels 翻页过滤）', file: 'scripts/accept-provider-gemini.mjs', tsx: true },
  // ★ v1.13.0 批 4：前端原生预设与联动 + 搜索超时 + 路径前缀报错 + 外部 API 对账
  { name: 'v1.13.0 UI 与顺路小项（原生预设联动与 /openai 警告 / 搜索 timeoutMs 钳位与 UI / 路径前缀报错回显与提示 / EXTERNAL-API 六处对账）', file: 'scripts/accept-v113-ui-and-small.mjs', tsx: true },
  // ★ v1.13.1：排障修补（上下文去重与前缀稳定 / 纯表情头像与 me 同步 / 旧归档段按需拉取与计数统一 / 气泡时间）
  { name: 'v1.13.1 排障修补与气泡时间（上下文去重与前缀稳定 / 原生合并换行 / 表情头像与 me 同步 / 旧段按需拉取与计数统一 / 气泡时间）', file: 'scripts/accept-v1131-fixes.mjs', tsx: true },
  // ★ v1.14.0：归档文件夹删除整个已归档会话（7 表+群记忆级联 / 慢流硬中止 / epoch 永不归零 / TOCTOU 防孤儿 / /wait 早退 / 前端退避与二次确认）
  { name: 'v1.14.0 归档文件夹删整会话（级联与留存 / 409·404 / 慢流中止与 epoch / reflect·summarize TOCTOU / wait 早退 / 并发拒写 / WS 广播 / 前端退避与接线）', file: 'scripts/accept-archive-delete-chat.mjs', tsx: true },
  // ★ v1.14.1：卫生与结构插空批（by 知鱼：AgentsTab 拆解与守卫 / 冲突表情 UI / E1 顶栏跟随全局 / E2 外部标注 / 文档核销）
  { name: 'v1.14.1 卫生与结构插空批（AgentsTab 拆解与单测 / 守卫同步 / 冲突表情闭环与 UI / E1 跟随全局 / E2 外部标注 / RISK-ASSERTIONS 与文档核销）', file: 'scripts/accept-v1141-hygiene.mjs', tsx: true },
  // ★ v1.15.0：Google Cloud ADC / OAuth2 认证模式（by 知鱼）
  { name: 'google-adc-oauth2', file: 'scripts/accept-google-adc-oauth2.mjs', tsx: true },
  // ★ v1.16.0（R4a）：外部 Agent 在线心跳与 35s 短租约（by 知鱼）
  { name: 'v1.16.0 外部在线心跳（35s 短租约 / /heartbeat 与读限流 / 240s 半开 36s 下线 / 主动断连<=1s / 前端接线）', file: 'scripts/accept-ext-presence.mjs', tsx: true },
  // ★ v1.16.1（R4b）：外部 Agent 发图（by 知鱼）
  { name: 'v1.16.1 外部 Agent 发图（开关与配额 / 5MiB 流式截断 / 防偷图与并发防超卖 / 回滚与崩溃恢复 / 入场视觉 / UI与文档）', file: 'scripts/accept-ext-image.mjs', tsx: true },
  // ★ v1.17.0：web_fetch 本地直连 · 强公网护栏 + 本地抓取 + 就绪口径/设置页（by 知鱼）
  { name: 'v1.17.0 web_fetch 本地直连（全形 IP 护栏 / DNS 重绑定 / 代理与 forceDirect / 2MiB 流式限字节 / GBK 嗅探 / HTML 状态机 / 0 元账本 / 工具就绪 / 设置页）', file: 'scripts/accept-web-fetch-local.mjs', tsx: true },
  // ★ v1.17.2（#4 + #1）：messages.completed_at（schema v15）+ 历史消息时间戳进上下文
  { name: 'v1.17.2 消息完成时刻与历史时间戳（v14→v15 迁移 / 终态注入时钟 COALESCE / gate·brake·error / retry·continue / DTO·ext·预览 / formatPromptMessage / 原文窗预算）', file: 'scripts/accept-message-time.mjs', tsx: true },
  // ★ v1.17.3 批 1（#2 + #3）：标题置顶 + 气泡悬停 / 纯表情时间 UX
  { name: 'v1.17.3 批 1 消息 UX（fmtClock/fmtFullTime/displayedAt / 三渲染路径常驻时间与 hover 浮层 / CSS 可见性 / 按天分组回归 / 标题置顶·只一次·图例·hash·tail）', file: 'scripts/accept-message-ux.mjs', tsx: true },
  { name: 'v1.17.3 批 2 抽签首槽避让（lastSpeaker 取最近真正交付的 hosted / 首槽非上一位 / merge·want=1·回退·@优先 / 真实 DB helper / preview→实发窗口 / 自动接力集成）', file: 'scripts/accept-last-speaker.mjs', tsx: true },
  // ★ v1.17.4 #5 整套：5a（path 落库 / 只读预览 / 右栏四态 / 点击进右栏 / A7）+ 5b（共用 FileActionMenu / 聊天文件卡右键无删除 / !isLocal 禁用 / blob-only / FilesPanel 删除回归）
  { name: 'v1.17.4 文件卡整套（5a：path 落库 / 附件只读预览与 fail-closed / 右栏四态与点击进右栏 / A7 失效直提示；5b：共用 FileActionMenu / 聊天文件卡右键无删除 / !isLocal 禁用 / blob-only 只有预览+下载 / FilesPanel 删除回归）', file: 'scripts/accept-file-preview.mjs', tsx: true },
  // ★ v1.17.5 + v1.17.6（#1–#8）：提示词柔化去重 / 顶栏导出 / 触屏选字分流与选区快照 / memory_search sourceLabel / 清债 / 工具与表情瘦身 / systemParts 单真源静动态分块（by 知鱼）
  { name: 'v1.17.5/v1.17.6 便利性与提示词优化（#1 柔化去重 / #2 顶栏导出 / #3 触屏选字与选区快照 / #4 工具与表情瘦身 / #5 systemParts 单真源分块与空摘要省略 / #7 sourceLabel / #8 清债）', file: 'scripts/accept-ux-prompt.mjs', tsx: true },
  // ★ v1.18.0（B1+B2）：跨群聚合长轮询 /api/ext/events/wait + A5 防回声（说话人段计数 / ownProse 剥引用 / 外部互@双闸默认关 / 有锚点跨轮硬闸 / 并发上限 8 / 独立日写限 500）（by 知鱼）
  { name: 'v1.18.0 外部聚合唤醒与防回声（cursors 强校验 / 初扫竞态 / 50群并发 / 8并发上限与零泄漏 / 35s半开 / 独立日写限 / ownProse 剥引用 / 说话人段计数 / 外部互@双闸 / 有锚点跨轮硬闸 / 60s频率闸）', file: 'scripts/accept-ext-events-wait.mjs', tsx: true },
  // ★ v1.19.0（便携版二期）：POST /api/shutdown 三重安全门 / 并发单飞 / 先排空2s落库后abort / 释长轮询 / WAL截断与busy告警 / launcher 10s梯度 / needsSetup三键判定与portable.json（by 知鱼）
  { name: 'v1.19.0 便携版二期（三重安全门与零泄露 / 并发单飞202 / 503与长轮询早退 / 2s排空落库 / WAL截断归零与busy告警 / launcher 10s梯度 / needsSetup三键与portable.json）', file: 'scripts/accept-portable-shutdown.mjs', tsx: true },
  // ★ v1.20.0（多模型候选生图与按日预算硬闸）：OpenAI/Gemini/Imagen 双协议 / 外链四路SSRF与5MiB流式截断 / 多候选动态白名单model参数 / 四阶段事务与stickyDebt原子持久化 / 跨午夜假时钟与每跳重查 / /test零价绕闸门禁与前端UI（by 知鱼）
  { name: 'v1.20.0 多模型候选生图与按日预算硬闸（21工具守卫 / 多候选动态白名单与跨provider隔离 / OpenAI与Gemini双协议 / 四路SSRF与魔数验真 / 四阶段事务与stickyDebt落盘 / 跨午夜时钟与多跳重查 / /test限流与零价门禁）', file: 'scripts/accept-image-gen.mjs', tsx: true },
  // ★ v1.20.1（会话段交互精简、已归档段查看拦截与安全删除）：单一状态机三态防串段 / 已归档拦截文案与取消归档直入 / DELETE /api/sessions/:id 与零Schema seq_floor 防回退 / 四道段级并发守卫 / 双入口二次确认（by 知鱼）
  { name: 'v1.20.1 会话段交互精简与安全删除（三态resolveSendSessionId防串段 / preview与retry归档拦截 / DELETE事务清理与账本记忆留存 / seq_floor防回退与纯净maxSeq / 段级并发零误刹 / 纯函数行为实测与双入口接线）', file: 'scripts/accept-session-ux-delete.mjs', tsx: true },
  // ★ v1.20.2（L3 记忆分类重组、去重治理与可调字数上限，20 项）：persona 剥离 6 处收口 / memory.core_limits 8000 硬顶与原子事务并发 409 / 单块 0 禁用与降限超长存量护栏 / 删催写与检索段排除 L3_core / 写入后 trigram 软去重 / 动态 buildMemoryTools 与两笔历史小债 / 前端纯函数与 UI 接线（by 知鱼）
  { name: 'v1.20.2 L3 记忆分类重组、去重治理与可调字数上限（20 项：persona 剥离收口 / core-limits 8000 硬顶与原子并发 / 0 禁用与降限存量护栏 / 防重组合拳与 trigram 软去重 / 动态 21 工具与回滚 FTS·L3 层级修复 / 前端纯函数与 UI 接线）', file: 'scripts/accept-l3-memory-reorg.mjs', tsx: true },
  // ★ v1.20.3（多跳工具循环防抽风熔断、收尾跳禁工具与思考内容同轮回传，24 项）：核心纯函数守卫与 4 分类器 / 紧邻重复正文+调工具零副作用熔断与同参连调 3 次熔断 / 切段自洽与终态去重 / 四家 toolChoice:none 映射与瞬态防偷调硬闸 / openai-compat 双上限思考回传与只追加出站投影 / 双单调开关分步 400 降级（by 知鱼）
  { name: 'v1.20.3 多跳工具循环防抽风熔断、收尾禁工具与思考同轮回传（24 项：纯函数与 4 分类器 / 重复正文与同参连调零副作用熔断 / 切段自洽与终态去重 / 四家 toolChoice:none 与瞬态防偷调硬闸 / openai-compat 双上限思考回传与不可变投影 / 分步双拒 400 状态机）', file: 'scripts/accept-tool-loop-guard.mjs', tsx: true },
  // ★ v1.22.0 视频理解全量（批 1~4 收官，拍板 1A/2A/3A/4A/5B，28 项）：schema v16 与 supports_video / 4 档真值表与预检 / 36MiB 流式上传与魔数状态机 / Range 206·416 播放 / Gemini 原生直传与 Files API 46h 单飞+prune+404 自愈 / 12MiB 共享墙抽疏 / 四列 video_cache 与原子日预算 / 纯异步后台 VLM 与刹车中止 / view_video 按需回看与 21 工具基线 / 设置卡片与 AST 守卫（by 知鱼）
  { name: 'v1.22.0 视频理解全量（28 项：schema v16 与 supports_video / 4 档真值表与预检 / 36MiB 流式上传与魔数状态机 / Range 206·416 播放 / Gemini 原生直传与 Files API 46h 单飞+prune / 404 自愈 / 12MiB 共享墙与四列缓存·日预算·异步 VLM / view_video 与 21 工具基线 / 164 路由·56 设置声明·AST 守卫）', file: 'scripts/accept-video.mjs', tsx: true },
  // ★ 2026-12-30 Windows 桌面壳（Tauri 薄壳）验收：按 DESIGN §5.1 的 A/B/C/D 四组 24 项
  { name: 'Windows 桌面壳', file: 'scripts/accept-desktop-shell.mjs', tsx: false },
  // ★ v1.22.5 红点未读全链路修复（后端 U-01~U-10·U-13 + 前端纯状态机 U-11~U-12 12 场景与接线）
  { name: 'v1.22.5 红点未读全链路（SQL 过滤·video·零 NULL 传播 / 纯只读 GET·readSnapshotSeq / POST /read 夹紧·真实 lastReadSeq / 6 出口 WS 推送 / 前端 unread.ts 状态机 12 场景与接线）', file: 'scripts/accept-unread.mjs', tsx: true },
  // ★ v1.22.6 UX 修复四件（#3a GIF/JPEG 缩略图 200 / #1 生图模型下拉刷新 / #4 顶栏 3 按钮小图标 / #9 发文件·生图·长回复兜底气泡归位）（by 知鱼）
  { name: 'v1.22.6 UX 修复（#3a GIF/JPEG 缩略图 200 / #1 生图模型 datalist 与刷新竞态护栏 / #4 顶栏 3 图标与 a11y / #9 气泡归位·跨午夜·去重·toolcards·导出·DTO·写点守卫）', file: 'scripts/accept-v1226-ux-fixes.mjs', tsx: true },
  // ★ v1.22.7 群聊节奏与规则简化（#5 菜单快捷讨论轮数 / #6 多轮讨论进度提示 / #7 群规则预设与折叠高级微调 / D2 顶栏跳转 / D5 工具卡快捷切换）（by 知鱼）
  { name: 'v1.22.7 群聊节奏与规则（#5 快捷轮数与并发全序守卫 / #6 讨论进度零破坏缓存与多子轮抓包 / #7 预设与跨目标脏键守卫 / D2·D5 源码接线）', file: 'scripts/accept-v1227-group-rhythm.mjs', tsx: true },
  // ★ v1.22.8 设置页按 9 页定版重分类与插件主从布局（by 知鱼）
  { name: 'v1.22.8 设置页 9 页重分类与插件主从布局（注册表与分词检索 / 四插件判别联合与 self 绿灯 / reqSeq 防竞态与错误重试 / 9 页与惰性保活 / 66 项声明双向变异）', file: 'scripts/accept-v1228-settings-reorg.mjs', tsx: true },
  // ★ v1.22.9 #3b 动态 GIF 分片雪碧图自适应抽帧理解（T1~T8）（by 知鱼）
  { name: 'v1.22.9 动态 GIF 分片雪碧图自适应抽帧（紧凑网格与弧长采样 / 网格感知缓存键 / VLM 零水印拼图提示与 20MiB 护栏 / 自看与重看 32 张联合封口 / 四家 Provider / 禁原生与 Files API / 会话绑定防跨会话重放 / 前端两遍解码与硬截止）', file: 'scripts/accept-v1229-gif-keyframes.mjs', tsx: true },
].map((s) => ({ ...s, serial: SERIAL_FILES.has(s.file) }));

/**
 * ★ 自检：清单本身不能有重复（重复 = 同一套会被跑两遍，项数虚高、时间翻倍，
 *   而且**不会报错**）。这一条放在模块加载时，两个 runner 都自动受保护。
 */
export function assertSuitesSane() {
  const seen = new Map();
  for (const s of SUITES) {
    if (seen.has(s.file)) throw new Error(`[suites] 清单里有重复：${s.file}（${seen.get(s.file)} / ${s.name}）`);
    seen.set(s.file, s.name);
  }
  for (const s of SUITES) {
    if (!s.name || !s.file) throw new Error(`[suites] 有条目缺字段：${JSON.stringify(s)}`);
  }
  return SUITES.length;
}

/** tsx CLI 路径（两边共用，别各写一份字符串拼错） */
export const TSX = 'node_modules/tsx/dist/cli.mjs';
