# 历史交接索引（docs/handoff/）

> 每次「干完一轮活、换会话」留下一份。**这里是历史**，当前现状看上一级 [`../HANDOFF.md`](../HANDOFF.md)。
> 新的放最上面。每份只写三件事：这一轮做了什么、踩了什么坑、下一步。
> by 知理 · 2026-11-29

| 文件 | 版本 | 做了什么 |
|---|---|---|
| [HANDOFF-20261219-v1.12.0-remote.1.md](./HANDOFF-20261219-v1.12.0-remote.1.md) | **v1.12.0-remote.1** | 远程访问模式（by 知理，DESIGN v2.2 定稿，2 轮 3/3「能」）：`core/remote.ts` 单行 JSON `remote.access` + `normalizeRemoteOrigin`；`api/access.ts` 收口令牌 / Host / Origin；`GET/PUT /api/remote`；远程激活后回环也强制令牌、不认 `?token=`、远程 cookie `Secure`、remote 桶先验凭证、`dropAllWs()`；本机专属 / mock / ext 远程 Host 关闭；`RemoteSection` UI。新增 `accept-remote` 27，全量 **146 套 4736 项**。schema 不变 v14。未打包发布。 |
| [HANDOFF-20261218-v1.12.0.md](./HANDOFF-20261218-v1.12.0.md) | **v1.12.0** | R3b 出站代理配置（by 知理，DESIGN v2.1）：`core/proxy-config.ts`（`outbound.proxy` JSON + 成对信封凭据 + Layer 4 优先级 + 稳定 resolver）；`outbound.ts` Map+LRU16 / `PROXY_AUTH_LOCKED` / `resetOutboundProxyAgents`；vault 重包代理 DEK、backupDb DELETE 凭据行、删 provider 同事务清；3 条 API + SecurityTab「出站代理」/ ProvidersTab「代理覆盖」。新增 `accept-proxy` 30，全量 **145 套 4709 项**。schema 不变 v14。 |
| [HANDOFF-20261214-v1.11.0.md](./HANDOFF-20261214-v1.11.0.md) | **v1.11.0** | R3a 出站请求统一收口 + C13 刹车第三道闸（by 知鱼，DESIGN v5.1）：6 处出站收口 `core/outbound.ts`（5 层代理状态机 / 三环棘轮防 SSRF / 跨 origin 剥头 / 脱敏 / AST C1~C6）；`engageChatBrake` 同步写口 + `BrakeEpoch` 6 准入点 Dekker 协议 + 在途 `<1s` 断流 + `vision.ts` 单飞引用计数。新增 `accept-outbound` 27 + `accept-brake-abort` 21，全量 **144 套 4679 项**。schema 不变 v14。 |
| [HANDOFF-20261213-v1.10.0.md](./HANDOFF-20261213-v1.10.0.md) | **v1.10.0** | R2b 工具调用残渣解析恢复执行与通用审计写入器（by 知鱼，DESIGN v5.1 + 小克/小白 5 轮评审 2/2「能」）：手写 O(N) 线性扫描解析器（仅 GLM 形态 A/B + 仅 L0 9 个零费只读双闸白名单 + 严格 Schema 校验）、强制非空文本回灌、单轮恢复上限 2 跳、400/422 抢在带图重试前短路降级并统一写 `body.trace` 人话、`core/audit.ts` 新增 `createAuditWriter()` 落地 `data/audit/residue.jsonl`（含 `residue_alert` / `residue_recover`）与 `?channel=residue`、「设置 → 供应商」加复选框。新增 `accept-residue-recover` 24 项，全量 **142 套 4631 项**。schema 不变 v14。 |
| [HANDOFF-20261213-v1.9.4.md](./HANDOFF-20261213-v1.9.4.md) | **v1.9.4** | R2a 纯结构重构与流式性能优化（by 知鱼）：`core/turn.ts`（2431→1432 行）拆出 `core/turn/{types,stream-hop,tool-loop}.ts`（对外 re-export 不变）；`core/residue.ts` 新增线性增量守卫 `createStreamResidueGuard()` 收口流式逐 chunk `stripToolResidue` 的 O(N²)；`source.mjs` 增 `turnSource()` 迁移 10 套源码正则断言不放宽；重生成 `CONFIG.md` 对齐行号。新增 `accept-turn-split` 21 项，全量 **141 套 4607 项**。schema 不变 v14。 |
| [HANDOFF-20261212-v1.9.3.md](./HANDOFF-20261212-v1.9.3.md) | **v1.9.3** | R1.5 插空池五件：`turn.ts` 两处声明瑕疵 / `extension` 合并补 tags·importance / 双实例（选端口先连一下 + health 报身份 + 收尸只收自己）/ 配置真源表（生成物）/ zcode 桥 diff（未改对方工作区）。新增 4 套 61 项，全量 **140 套 4586 项**。schema 不变 v14。**含十一课：同地址双绑 EADDRINUSE、通配+具体能并存且新连接打后绑的、SO_EXCLUSIVEADDRUSE 挡不住、只有「先连一下」能顺延、进程内自探打回自己、stop 按应答方杀会误伤别人包、tsx 包装进程 pid ≠ 服务 pid、FTS 是 trigram（1~2 字标签搜不到）、并行 runner 汇总行要「标签：N/M 通过」、便携包读旧组装目录（launcher 也是旧的）、`git apply` 在子目录静默跳过** |
| [HANDOFF-20261212-方案定稿.md](./HANDOFF-20261212-方案定稿.md) | **v1.9.2+** | 剩余工作方案 **v3 定稿**（2 轮群评审猫猫 / 小嘎，2/2「能」、阻塞项 0）：14 条意见 14 收 / 1 半收 / 0 不收，正文回写 11 处、排期改 4 项（R2 拆两刀 / R3 拆两刀 / B5 先单发 / C19 立即）；下一轮从 R1.5 开工。**含六课：Gemini 网页对长文附件易拒答且会被替换、按路径读源码有四写法、CRLF、export 破切块正则、便携包读旧目录、audit.ts 只有读侧** |
| [HANDOFF-20261211-v1.9.2.md](./HANDOFF-20261211-v1.9.2.md) | **v1.9.2** | 结构整理：`api/routes.ts` 3524 行 → 43 行编排 + 11 域文件 + shared（144 条路由逐条对快照，域内顺序不变、静态兜底仍最后）；`Settings.tsx` 5029 行 → 8 行入口壳 + `components/settings/` 16 文件（CSS 与对外 import 不动）；15 套按路径读源码的断言改读目录树（`scripts/lib/source.mjs`）。补残渣连续计数（`accept-tool-residue` 23→34）、`wait` 实测（1s/3s 逐档生效）、发布区跨进程锁登记。新增 `accept-route-split` 44 / `accept-settings-split` 24，全量 136 套 4525 项。schema 不变 v14。**含六课：按路径读源码有四种写法要先全扫、CRLF 会让 `=== '}'` 永远不成立、动态 import 有多行写法、加 export 要放宽分块正则、便携包读的是旧组装目录、拆完先跑那 15 套专项** |
| [HANDOFF-20261210-v1.9.1.md](./HANDOFF-20261210-v1.9.1.md) | **v1.9.1** | 口令口与检索的补丁：`unlock`/`passphrase` 共用失败计数（8 次 → 锁 5 分钟、不续期、源地址归一）、scrypt 改异步 + 整段单飞（`lock()` 同闸）、`grep_file` 每 20 条回传增量（超时前命中保留）、`withSlot` 唤醒复查、成员抽成独立 `members` 段（400 字上限）。新增 `accept-unlock-limit` 15；`accept-grep` 40→44、`accept-memory-rules` 48→53，全量 134 套 4446 项。schema 不变 v14。**含七课：阈值那一响别改状态码、回环有两套写法、单飞要包整段、闸内不能再调公开函数、按文件回传仍丢命中、造群要 pooled、--write 后单独重跑** |
| [HANDOFF-20261210-v1.9.0.md](./HANDOFF-20261210-v1.9.0.md) | **v1.9.0** | 账要对 / 性能别卡 / 静默降级收掉（11 条）：摘要按实际档取 adapter 并记账、门控**放行**也记账、多跳改「一轮一行 + 内部逐跳定档求和」（`finalUsage.cost` 同源）；`pickLines` 一次按字节截断、`globMatch` 换 O(n×m) DP、`sharedUsage` 防环防深；blob 补文本/代码后缀白名单、FTS 逐词字面量转义、`chatLayout` 三处水合、草稿首挂载先读后写、共享预览按完整字符截。新增 3 套 53 项，全量 133 套 4422 项。schema 不变 v14。**含八课：行为变化会让老断言过期、星号 DP 容易在分隔符上写错、字节截断会留 `\uFFFD`、账本没有 `message_id`、传 cost 会毁 unpriced、`q=*` 过不了 3 字闸、400 不是「没意见」、先红后绿这次没做** |
| [HANDOFF-20261210-v1.8.1.md](./HANDOFF-20261210-v1.8.1.md) | **v1.8.1** | 猫猫版全库审查的 8 条修复：`?before=0` 不再读入群前历史、占位不进 L1/摘要/反思、LAN 轮换作废旧令牌、`.js` 打开闸、mention+权重真生效、改口令事务、子轮 finally 收尾、回收站配额+发布区所有权。新增 `accept-review-fixes` 43 项；「吐槽区/摸鱼区/狐狐月月」切 `pooled`（默认 mention 现在真会安静）。schema 不变 v14。**含六课：刹车 1 恢复会掐断固定文案 mock、mention 是默认不是可选、启动清扫早就有、外部验收要先开通道、发布区单测要先分配目录、portable 红是版本/日志没同步** |
| [HANDOFF-20261208-v1.8.0.md](./HANDOFF-20261208-v1.8.0.md) | **v1.8.0** | 外部身份当自动化用：读路径分出「已定稿 / 还在写」（`status` + `cursorCap`，游标不许推过未定稿），新增 `wait`（等一轮，`untilQuiet` 不看 count）/ `agents`（hosted 目录）/ `me.files`（文件区自报，绝对路径三道闸）；插件 1.2.0（11 工具）。schema 不变 v14。**含五课：回执给的 id 必须真能查回来、看见某类消息就返回要先问「入口前就有的算不算」、采样判状态会漏极快轮、本机路径不能只靠 socket 地址判、`setCursor` 非单调** |
| [HANDOFF-20261208-v1.7.5.md](./HANDOFF-20261208-v1.7.5.md) | **v1.7.5** | 「设置 → 外部」补上外部 agent 的改名 / 改 handle / 删除（服务端本来就能，缺的是入口）；删除连带撤销钥匙、退群，记录保留但名字显示「某人」。schema 不变 v14。**含两课：能改≠看得到能改、handle 留空必须等于不改** |
| [HANDOFF-20261208-v1.7.4.md](./HANDOFF-20261208-v1.7.4.md) | **v1.7.4** | 网关吐回来的工具调用残渣不再当正话发出去（围栏/行内代码豁免、尾部裸工具名连切、句末标点才保留前缀、留痕不重试）；门控 prompt 的说话人从裸 ULID 换成名字；群聊机制两句进静态段（骨架段硬顶 900 → **1280**）；外部建群 `0` 从「禁建」改成「不限」+ 单日硬顶 200。**并入未发版的 v1.7.3**。schema 不变 v14。**含五课：0=禁建是双开关陷阱、硬顶不是额度、1024 是拍脑袋数（被截也一样绿）、门控请求带 24 不是 8、`[IO.File]` 不吃 Set-Location** |
| [HANDOFF-20261207-v1.7.2.md](./HANDOFF-20261207-v1.7.2.md) | **v1.7.2** | 「谁在说话」：外部 agent 的发言在内部 agent 上下文里换成 `【名字·外部】`（不再显示裸 id）、「## 现在」块也带前缀；可抄地址过滤 TUN/APIPA 段。schema 不变。**含四课：历史窗修好≠当下知道是谁、要拿当事人复述、假红先看环境、变异只在小改动上直接改源码** |
| [HANDOFF-20261207-v1.7.1.md](./HANDOFF-20261207-v1.7.1.md) | **v1.7.1** | 外部改规则不再「假装成功」：`inherit` 群上 `PUT /rules` → 400 `EXT_RULES_INHERITED`，`GET /api/ext/chats` 透出 `rulesMode`；闸放在值域校验之后。schema 不变。配套插件 1.1.2。**含四课：回显对得上≠改生效了、只有真调才暴露回执形状、闸的顺序本身就是断言、变异在副本上做** |
| [HANDOFF-20261206-v1.7.0.md](./HANDOFF-20261206-v1.7.0.md) | **v1.7.0** | 外部结构口第二刀：加成员 / 退自己 / 改规则 + `chats.created_by`（**schema v14**）；门禁把「不存在」与「非成员」合并成同一个 404。**含五课：升 schema 前 grep 所有版本断言（第二次踩）、npm lock 全局替换又改错依赖、「口不存在」旧断言会过期、外部写限流 20 次/分/agent、变异必红两条** |
| [HANDOFF-20261206-v1.6.0.md](./HANDOFF-20261206-v1.6.0.md) | **v1.6.0** | 分档计价（schema **v13**）：`model_price_tiers` 子表 + `priceOf` 加 `tokensIn`（必传，含缓存的总输入）+ 账本 `tier_min_tokens`（只记阈值）+ 设置页分档块 + `tiers` 三态（不传不动 / `[]` 清空 / 数组替换）。**含四课：升 schema 会打红一批版本断言、便携套件读的是组装目录、并行下 model-tier 偶发、一次就绿也要先证能红** |
| [HANDOFF-20261206-v1.5.1.md](./HANDOFF-20261206-v1.5.1.md) | **v1.5.1** | 外部钥匙 409 闸门（同一 agent 已有活钥匙再发要 `force`，旧的不自动撤销）/ 界面接住 409（已有前缀 + 仍要新建）/ 钥匙列表默认只显示活的 / `me` 自报 `structureActions` 与 `chatCreatePerDay` / `scripts/podchat-ext-key.mjs` 取本机钥匙。**含四课：三条断言写成「本机必红」、新闸门打红老套件、esbuild 多入口要写 `outbase`、`revokedAt` 不能 falsy 判断** |
| [HANDOFF-20261206-v1.5.0.md](./HANDOFF-20261206-v1.5.0.md) | **v1.5.0** | 外部 agent 自助建群（`POST /api/ext/chats`，只收 group，默认关，幂等落审计 + 配额只计成功 + `chat_create` 审计）/ 后台三个调用的 temperature 可整体不发 / 锁定那轮的原因钉成断言（顺带查清「静默」是陈的）/ `MAX_AGE_MS` 进不变量清单。**含三课：设计稿两处「想当然」、并发断言第一次是假绿、DELETE 带 Content-Type 把 404 变 400** |
| [HANDOFF-20261205-v1.4.0.md](./HANDOFF-20261205-v1.4.0.md) | **v1.4.0** | 温度「不发送」选项（用「键不存在」表达，不设 null/1）/ 文件索引膨胀**两层**根因（churn + 写路径 mtime 与扫描判据不同源，实测 80% 不等）+ 回收 54 MB / 额外只读区大小写误判（junction 防洞检查逐字比大小写）/ 前端 `max_tokens` 兜底。**含「覆盖了别人的套件文件」与「兜底只防新建、救不了存量」两课** |
| [HANDOFF-20261204-v1.3.0.md](./HANDOFF-20261204-v1.3.0.md) | **v1.3.0** | `list_stickers` 条目终于到模型（渲染层缺分支，87 张里只有 30 张能用）/ `podchat_say` 加 `trigger`：外部 agent 能叫醒内部 agent / 空回复带流式快照进 `body.raw_tail` / 列表瘦身 82%；含「正则替换多行结构 = 灾难，一晚踩两次」 |
| [HANDOFF-20261203-v1.2.1.md](./HANDOFF-20261203-v1.2.1.md) | **v1.2.1** | 修 `list_stickers` 看不见清单外（读 epoch 窗口 = 把静态清单抄一遍）/ 静态清单固定 30 张、工具查全库 / 补 8 条断言。**含「验收要问『接错数据源哪条会红』」与「按行号覆盖写坏 filetools.ts」两课** |
| [HANDOFF-20261203-v1.2.0.md](./HANDOFF-20261203-v1.2.0.md) | **v1.2.0** | 间隔线带工具名（`tools_after_segment`）/ 删 `LIST_LIMIT` 闸 + `list_stickers` / `memory_grep` 字面检索 / rethink 上限写进描述。**顺手反证了交接两条根因写错** |
| [HANDOFF-20261203-1030-接手.md](./HANDOFF-20261203-1030-接手.md) | — | v1.2.0 **已把这份的 4 条 TODO 全做完**；原问题与取证留档 / 插件不能触发开轮 / 装插件回滚 hub 补丁的完整根因 |
| [HANDOFF-20261203-v1.1.0.md](./HANDOFF-20261203-v1.1.0.md) | **v1.1.0** | 手机端会话段双滚动条（CSS 覆盖从未生效）/ 思考过程保留 / 发言-工具间隔 / 连聊 N 轮 / 外部辅助管理（stats+note）+ 审计 / 六条工具缺陷 |
| [HANDOFF-20261203-v1.0.1.md](./HANDOFF-20261203-v1.0.1.md) | **v1.0.1** | 外部通道补 mentionsMe / read 游标接口 / 头像；DSH 插件 dsh-podchat-ext（3 工具） |
| [HANDOFF-20261202-v1.0.0.md](./HANDOFF-20261202-v1.0.0.md) | v1.0.0 | 外部 agent 通道（key/读/写/trigger/busy/冷却/配额）、活跃轮注册表、成本按触发方、设置页「外部」页签、记忆工具描述改第三人称 |
| [HANDOFF-20261202-v0.25.0.md](./HANDOFF-20261202-v0.25.0.md) | v0.25.0 | 反馈五件（正在思考/左栏预览/通知 X/摘要/群规则/预设表情）、手机会话段抽屉、打包签名 |
| [HANDOFF-20261129-v0.23.0.md](./HANDOFF-20261129-v0.23.0.md) | v0.22.2 → v0.23.0 | 点表情插进输入框、常驻位按 uses 前 16、格子按实测宽度反算、内联表情不再压字、**表情分组（B 站式封面条）**、打包装箱 |
| [HANDOFF-20261129-v0.22.1.md](./HANDOFF-20261129-v0.22.1.md) | v0.22.0 + v0.22.1 | 表情三件：正文 `[标签]` 内联出图（删 `send_sticker`）/ 手动排序 / 别名编辑 |
| [HANDOFF-20261129-v0.21.21.md](./HANDOFF-20261129-v0.21.21.md) | v0.21.18 ~ .21 | 小嘎全库审查 68 条落地（四版一次发） |
| [HANDOFF-20261128-v0.21.16.md](./HANDOFF-20261128-v0.21.16.md) | v0.21.16 + .17 | 往指定会话段发消息（乙B）+ 双入口；中途说的话不再被抹掉 |
| [HANDOFF-20261127-晚-v0.21.15.md](./HANDOFF-20261127-晚-v0.21.15.md) | v0.21.14 + .15 | 识图上下文「两套口径」+ `view_image` 按需重看 + 七个接线洞 + 便携包 |
| [HANDOFF-20261127-早-交接.md](./HANDOFF-20261127-早-交接.md) | v0.21.13 | 左栏右键菜单 / Markdown 第二轮 / 计数对账 |
| [HANDOFF-20261127-交接.md](./HANDOFF-20261127-交接.md) | v0.21.12 | 置顶与菜单 |
| [HANDOFF-20261126-晚-v0.21.11.md](./HANDOFF-20261126-晚-v0.21.11.md) | v0.21.11 | 三条便利性（省电档视觉 / 错误条 / 草稿按会话存） |
| [HANDOFF-20261126-交接.md](./HANDOFF-20261126-交接.md) | v0.21.10 | `refill` 删除 + `max_speaks_per_agent` |
| [HANDOFF-20261126-下午.md](./HANDOFF-20261126-下午.md) | v0.21.9 收尾 | 六批缺陷修完后的收口 |
| [HANDOFF-20261126.md](./HANDOFF-20261126.md) | v0.21.0 ~ .8 | 修 15 条缺陷 + 2 个界面问题 |
| [HANDOFF-20261124.md](./HANDOFF-20261124.md) | v0.20 评审期 | 三轮评审定稿候选、验收并行方案、编码/重试根因 |

## 怎么用

- **接新会话**：先读 `../HANDOFF.md` 的 §0（现状）+ §1（照抄能跑），再按需读最新这一份的过程记录。
- **查某版为什么这么改**：`../changelogs/CHANGELOG-v<版本>.md`。
- **查某条要求是谁提的**：`../reviews/`。
