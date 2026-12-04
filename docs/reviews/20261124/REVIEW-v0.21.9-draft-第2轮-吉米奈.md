# 评审：PodChat v0.21.9 设计稿 v1.2（第二轮，吉米奈）

> 评审对象：shared/review-DESIGN-v0.21.9-ui-draft-v1.2.md（1191 行，已读完）
> 评审方式：同一个群（v0.21.9 设计稿评审群 · 第二轮），三人同看，独立作答

---

已读完 1191 行。本喵直接按你要的四块交卷：

---

### ① 复核结论

1. **§7.5 `folded` 标记：不完全对（漏了 404 当场重试的执行顺序）**
   - 概念代码把 `no_tools`、404、`latchedFlag` 三个 `folded = true` 写在了计算 `effectiveReasoning` 之前，但实际链路里 `effectiveReasoning` 在发请求前（`turn.ts:224`）就算死了，而 404 回退（`turn.ts:536`）是在请求发出去撞墙后的 `catch` 里触发的。
   - **照这个写法会发生什么**：异模型省电档首次撞 404、当场回退重试主档的那一发请求，如果没在重试分支里**显式重算** `effectiveReasoning`（以及清掉 §7.9 新加的 `body.tier.reasoning`），照样会把省电档的 `reasoning_effort` 夹带进主档，气泡还会出现「回退主档 + `省电档(low)`」的矛盾。而且验收 §7.12 #6 只测了 `no_tools` 回退，漏测了 404 当场重试。

2. **§7.4 闩锁消费点：补得对，但还有两处要核实的潜在洞**
   - **其一：`turn.ts:212` 的 `no_tools` 回退点**。如果主档自己就不支持 tools，且这条分支只判了 `choice.tier === 'alt' && altLacksTools` 没带 `model !== agent.model_id` 守卫，同模型 alt 会“自己回退给自己”——既写假 `runtimeFallback='no_tools'`，又把 `folded` 置 `true` 顺手废掉思考降档。
   - **其二：`preview-round`**（§7.9 提过）。如果发送前预览也会读全局闩锁来预报回退，没加 `choice.modelId !== agent.model_id` 守卫的话，别的 agent 撞了 404 后，同模型 agent 在预览里照样串台。

3. **§5.4 `mark` 指纹 + `stale`：不对，有三处坏点；但不用放弃分页交互**
   - **坏点 1**：`AuditWindowMark` 里塞了个 `rotated: boolean`（0533 行），指纹本身存布尔值没法比对换没换文件，得存 `ino`（也别用 `mtime`，一写就变）。
   - **坏点 2**：`seq` 是**相对当前 4MB 尾部切片的 0 起行号**（§5.2）。文件 >4MB 后，新写入把窗口左端挤掉几行，如果新旧首行恰好同毫秒，`fromTs` 没变导致 `stale` 漏检，但整批数据的 `seq` 已经整体前移，拿旧 `anchor.seq` 去比直接错页。
   - **坏点 3**：文件在 4MB~10MB 区间只要群里在干活，几乎每次翻页窗口都在右滑，`stale` 会把用户反复踹回第 1 页，根本翻不到第 2 页以后。
   - **建议**：不用放弃「第 N 页 / 共 M 页」，直接利用 `files.jsonl` append-only 特性——第 1 页记住 `{ endBytes, ino }`，后续翻页后端固定读 `[max(0, endBytes - 4MB), endBytes]` 这段不变的字节流（首行截断已有 `lines.slice(1)` 兜底）。零缓存、不需要 `anchor {ts,seq}`、不怕窗口滑动，只有真正轮转/清空（`size < endBytes` 或 `ino` 变了）才 `stale`。

4. **§2.4 约束② `y <= 0`：不对（不等号写反 + 缺左右把手余量）**
   - **照这个写法会发生什么**：屏幕坐标顶部是 0、往下为正，写 `y <= 0`（0206 行 & 验收 #10）会把浮层死死锁在屏幕上方外面；正确是 `y >= 0`。另外 `y + h >= FLOAT_HANDLE_MIN` 在 `y >= 0` 时恒成立，防掉出下沿应是 `y <= vh - FLOAT_HANDLE_MIN`。顺带注意 §11.2 #6「浮层比视口高 → `y = 0`」要分清是**视口坐标 `rect.y = 0`** 还是 `offset.y = 0`——高浮层 flex 居中时 `offset.y = 0` 顶边已经是负数，标题栏一开场就在屏幕外。
   - **左右方向需要加宽约束**：只留 `40px` 时，**往左拖到底**右上角的 ✕ 按钮（~32–40px，还加了 `stopPropagation()`）正好把这 40px 占满，用户抓不到标题栏空白区，拖不回来（只能点 ✕ 关掉）。左右至少要留「✕ 宽 + 把手宽」（80~100px）。

---

### ② 驳回表里你错了的一条

- **「小克：砍掉 anchor 三件套，改行号/字节位置分页」——这条你错了（驳回行号对，一刀驳回字节位置错）。**
  - 你按「字节位置对不齐 JSON 行边界」驳回，但根本不需要按字节切每一页——只需要用首次的 `endBytes + ino` 锁死 4MB 切片右边界，切出来的切片内部照样走现有 `lines.slice(1)` + 内存 offset 分页。
  - 照你现在保留 `{ts, seq} + mark` 的写法实现，就会在 4MB~10MB 阶段踩中上面说的「同毫秒丢首行导致 `seq` 错位」和「活跃写入下每次翻页都被 `stale` 踹回第 1 页」两个真 bug。
- 其余几条（`contentW` 双 key、测试数量预估、接线断言）你的驳回理由站得住，本喵不挑刺。

---

### ③ 这轮新引入的问题（按严重度）

1. **【严重】§6.3.4 美元视图「混合口径相加」会炸穿所有维度汇总表**
   - `totalCost` / `byDay` / `byKind` / `byPurpose` 目前都是服务端聚出一个人民币总和，前端过一遍 `formatMoney(cny, ctx)`。
   - 改成「API 按当前汇率、人工 USD 按录入原值相加」后，前端拿到 `byDay` 或 `byPurpose.manual` 的单一人民币数根本拆不开里面有多少锁死的美元原值——要么明细里显示 `$100`、上面汇总表算成 `$102.86` 自己跟自己打架；要么把所有聚合接口全部拆成「浮动人民币 + 锁死美元」双字段，彻底污染原本干净的 `formatMoney` 单一真源。
   - **建议**：所有聚合与总额统一走当前汇率 `cny / rate`，只在人工明细行的副标保留录入原值（如 `$102.86（原录 $100）`），既诚实又不炸账。

2. **【中重】§7.6 归一化 `norm()` 把省电档「留空（继承主档）」和 `'off'` 混成一回事**
   - 按 §7.5，`choice.reasoning` 为空时运行时会**回落继承主档 `params.reasoning`**；为 `'off'` 时才会显式覆盖主档。
   - 但 §7.6 写了 `norm(v) = v === 'off' ? '' : (v ?? '')` 直接拿 `norm(entry.reasoning)` 比 `norm(agent.reasoning)`。结果：主档 `high` + 省电档**留空**，`norm('') !== 'high'` **不报 warning**，可实际跑起来继承了 `high`，一分钱没省！
   - **修法**：先算省电档实际生效值 `const effAlt = entry.reasoning || agent.reasoning`，再比 `norm(effAlt) === norm(agent.reasoning)`。

3. **【中】§3.9 `railWidth` 签名漏了左栏宽 `leftW`，且缩宽规则自相矛盾**
   - 约束写 `视口 - 左栏 - 侧栏 >= 280`，但 `railWidth(c, navW, contentW, open, viewportW)` 根本没传 `leftW`，左栏一调宽聊天区照样被压破 280px。
   - 而且方案 A 是原地展开（级 0 用 `navW`、级 1 用 `contentW`，不同时存在），0429 行写「先压 `contentW`，压到 380 还不行就压 `navW`」毫无意义（0416 行也把 `左栏 268 + contentW 520` 误写成了 `navW + contentW`）。直接按当前态宽度与 `viewportW - leftW - 280` 取小即可。
   - （顺带提醒一句：升 v11 新增 `kind='manual'` 前，核查下 `cost_ledger.kind` 有没有旧 SQLite `CHECK` 约束，有的话只加列不够，得迁表。）

---

### ④ 一句话结论

**主骨架已经很扎实了，但还不能直接开工**——把这 5 个点（404 重试重算、`endBytes+ino` 锁审计切片、`y >= 0` + 水平余量、撤回美元混合相加、`norm` 改比实际生效值）快速落一版 v1.2.1 钉死口径，就能直接动工。