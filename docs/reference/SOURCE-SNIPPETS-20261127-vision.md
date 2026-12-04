# 源码摘录 · 识图上下文与重看（2026-11-27，给评审看的，不是规格）

> 用途：评审只挂载了 `extra/docs`（**读不到源码**），所以把方案涉及的「判据所在的那几段」抄出来。
> **一律以仓库原文为准，行首数字是真实行号**，和 `PLAN-20261127-图片上下文与重看-v1.md` 里引用的行号一致。
> 基线：v0.21.13 / schema v11 / 85 套 3022 项全绿。**本轮代码一行未改。**
> by 知理 · 2026-11-27

---

## 目录

| 节 | 位置 | 是什么 |
|---|---|---|
| §1 | `core/visioninline.ts:87-109` | 候选计数 `countInlineCandidates`：走库，只认 `round_token`，不知道 L1 窗口 |
| §2 | `core/visioninline.ts:145-200` | `planInlineImages` 的窗口判定 + `hasCandidates` 从哪来 |
| §3 | `core/turn.ts:288-321` | 识图四档顺序：走库的计数（290）决定「进不进这一步」，picked 的选图（311）才在里面 |
| §4 | `core/turn.ts:1516-1527` | `findPrevUserRoundToken`：只回溯**一个** user turn |
| §5 | `core/turn.ts:1215-1241` | `body.vision` 只在 `hasImageTurn` 为真时写 —— 静默点 |
| §6 | `core/context.ts:762-801` | 装配窗口：`anchor = summary_until_seq`，791 行 `.filter((m) => m.seq > anchor)` |
| §7 | `core/summarize.ts:288-293` + :462-470 | 摘要只摘 `seq > anchor` 的那些（`all`），`take` 是它的前缀 |
| §8 | `core/context.ts:200-215` | `renderMessageText` 的收尾：一条消息在 L1 里到底渲染成什么 |
| §9 | `core/filetools.ts:431-444` + :45-60 | `read_attachment` 对图片只回 `imageText` 描述，443 行明写「读不了原图」 |
| §10 | `providers/openai.ts:26-26` | `role:'tool'` 只能带字符串 —— 图塞不进去（方案 §7.3 第 3 条的源码依据） |
| §11 | `core/turn.ts:905-944` | 原生工具回灌：assistant.tool_calls + role:'tool' 成对压进 `ctx.messages` |
| §12 | `core/vision.ts:576-632` | `describeOne`：单张描述 + 写回 `body.imageText` + `vision_cache` 复用 |
| §13 | `core/visionmode.ts:10-39` | `VisionMode` / `VisionFallback` / `VisionDropReason` 三个枚举（方案要往里加值） |
| §14 | `core/types.ts:35-50` | `MessageBody` 的确切形状：**没有** `vision` 字段 |
| §15 | `core/vision.ts:160-200` | `vision_cache` 读写：键是 `(blob_hash, model_id)` |

---

## §1 `core/visioninline.ts:87-109` — 候选计数 `countInlineCandidates`：走库，只认 `round_token`，不知道 L1 窗口

```ts
87: /** 消息表里「存活窗口内的合格图」数量 —— 给 L1 预算预留用（不依赖 assemble 的 picked） */
88: export function countInlineCandidates(chatId: string, roundTokens: (string | null | undefined)[]): number {
89:   const tokens = roundTokens.filter((t): t is string => !!t);
90:   if (!tokens.length) return 0;
91:   try {
92:     const placeholders = tokens.map(() => '?').join(',');
93:     const rows = getDb()
94:       .prepare(`SELECT body_json FROM messages WHERE chat_id = ? AND deleted = 0 AND round_token IN (${placeholders})`)
95:       .all(chatId, ...tokens) as { body_json: string }[];
96:     let n = 0;
97:     for (const r of rows) {
98:       try {
99:         const body = JSON.parse(r.body_json) as { attachments?: { mime?: string }[] };
100:         n += (body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('image/')).length;
101:       } catch {
102:         /* 坏行跳过 */
103:       }
104:     }
105:     return n;
106:   } catch {
107:     return 0;
108:   }
109: }
```

★ 这就是方案 §2 说的「候选算在库里」。它**完全不知道** `summary_until_seq` 存在。

---

## §2 `core/visioninline.ts:145-200` — `planInlineImages` 的窗口判定 + `hasCandidates` 从哪来

```ts
145:       : 'no_vision';
146: 
147:   /**
148:    * ★ 「本 turn 有新图就替换旧图」：先看当前 user turn 里有没有合格图；
149:    *   有 → 只带当前 turn 的；没有 → 才允许带上一个 user turn 的（多活一轮）。
150:    */
151:   const currentToken = args.roundTokens[0] ?? null;
152:   const prevTokens = new Set(args.roundTokens.slice(1).filter((t): t is string => !!t));
153:   const hasCurrentImage = picked.some((m) => {
154:     if (m.round_token !== currentToken) return false;
155:     if (VLM_SKIP_KINDS.has(m.kind)) return false;
156:     if (m.sender_kind === 'agent' && m.sender_id === agentId) return false;
157:     return imageAttachments(m).length > 0;
158:   });
159: 
160:   for (let mi = picked.length - 1; mi >= 0; mi--) {
161:     const m = picked[mi]!;
162:     const atts = imageAttachments(m);
163:     if (!atts.length) continue;
164:     const mine = m.sender_kind === 'agent' && m.sender_id === agentId;
165:     const skipKind = VLM_SKIP_KINDS.has(m.kind);
166:     /**
167:      * 存活窗口：当前/上一个 user turn 的图。
168:      * ★ agent 用 send_file 发的图没有 round_token（schema 那列留空），但它就是**这一轮**发的，
169:      *   不能让下一跳的 agent 当成「过期图」——所以 null round_token 的 agent 消息算当前窗口。
170:      */
171:     const inWindow =
172:       (!!m.round_token && m.round_token === currentToken) ||
173:       (!hasCurrentImage && !!m.round_token && prevTokens.has(m.round_token)) ||
174:       (m.sender_kind === 'agent' && !m.round_token);
175: 
176:     const slots: (ImageSlotStatus | undefined)[] = new Array(atts.length).fill(undefined);
177:     for (let i = 0; i < atts.length; i++) {
178:       // sticker 等权威文本消息：交给老渲染逻辑（它直接返回 label）
179:       if (skipKind) {
180:         slots[i] = undefined;
181:         continue;
182:       }
183:       // 自己发的消息渲染成 assistant，不带图（也不给占位）
184:       if (mine) {
185:         slots[i] = undefined;
186:         continue;
187:       }
188:       if (!inWindow) {
189:         slots[i] = { attached: false, reason: 'expired' };
190:         dropped.push({ msgId: m.id, imageIndex: i, name: atts[i]!.name, reason: 'expired' });
191:         continue;
192:       }
193:       hasCandidates = true;
194:       candidates.push({ msgId: m.id, imageIndex: i });
195:       const meta = blobMeta(atts[i]!.blob);
196:       if (!meta) {
197:         slots[i] = { attached: false, reason: 'describe_unavailable' };
198:         dropped.push({ msgId: m.id, imageIndex: i, name: atts[i]!.name, reason: 'describe_unavailable' });
199:         continue;
200:       }
```

★ 153-158 `hasCurrentImage` 从 **picked** 里找；171-174 `inWindow` 按 round_token；160 循环只走 **picked**；193 `hasCandidates = true` 只在真的遍历到窗口内的图时才置位。图不在 picked 里 → 布尔恒 false → 方案 §2 的「静默点」。

---

## §3 `core/turn.ts:288-321` — 识图四档顺序：走库的计数（290）决定「进不进这一步」，picked 的选图（311）才在里面

```ts
288:   const prevUserRoundToken = findPrevUserRoundToken(chat.id, opts.roundToken);
289:   const roundTokens = [opts.roundToken, prevUserRoundToken];
290:   const candidateCount = countInlineCandidates(chat.id, roundTokens);
291:   const shipsImages = visionDecision.capable && (visionDecision.effective === 'self' || visionDecision.effective === 'both');
292:   const reserveTokens = shipsImages ? Math.min(visionCfg.inlinePerTurn, candidateCount) * 1200 : 0;
293: 
294:   const buildCtx = (visionStatus?: Map<string, unknown>) =>
295:     assemble({
296:       agent,
297:       chat,
298:       members,
299:       caps,
300:       currentText: opts.triggerText,
301:       // ★ v0.6.1：显式把本轮 session 传进去，别让 assemble 自己猜 activeSession
302:       sessionId,
303:       reserveTokens,
304:       visionStatus: visionStatus as never,
305:     });
306: 
307:   let ctx = buildCtx();
308:   let visionPlan: InlinePlan | null = null;
309:   let visionPrepareFailed = 0;
310:   if (candidateCount > 0) {
311:     visionPlan = planInlineImages({ picked: ctx.picked, roundTokens, agentId: agent.id, decision: visionDecision, cfg: visionCfg });
312:     if (visionPlan.hasCandidates) {
313:       // 懒跑：盲 agent 补全部候选；能看的 agent 只补被丢的那几张（超限/被拒）
314:       const prep = await prepareVisionForTurn({ picked: ctx.picked, plan: visionPlan, decision: visionDecision, effective: visionDecision.effective });
315:       visionPrepareFailed += prep.failed;
316:       ctx = buildCtx(new Map(visionPlan.status));
317:       attachVisionParts(ctx, visionPlan);
318:     }
319:   }
320:   /** 这一轮带过图（含「图全被转述」的情况）——软闸与 body.vision 用它 */
321:   const hasImageTurn = !!visionPlan?.hasCandidates;
```

★ 两套口径就在 290 / 311 这两行分岔。另注意 292 行 `reserveTokens` **依赖** `candidateCount`，而 `reserveTokens` 又进 `assemble` 影响 picked —— 方案 §3.A.1 要「候选以 picked 为准」时，这个环必须先解掉。

---

## §4 `core/turn.ts:1516-1527` — `findPrevUserRoundToken`：只回溯**一个** user turn

```ts
1516: function findPrevUserRoundToken(chatId: string, currentRoundToken: string): string | null {
1517:   try {
1518:     const users = lastN(chatId, 30, { excludePass: true }).filter((m) => m.sender_kind === 'user');
1519:     const idx = users.findIndex((m) => m.round_token === currentRoundToken);
1520:     if (idx > 0) return users[idx - 1]!.round_token;
1521:     // 当前 user 消息不在窗口里（超长窗口）：退化成「最近一条 user 消息之前」
1522:     const fallback = users.filter((m) => m.round_token !== currentRoundToken).pop();
1523:     return fallback?.round_token ?? null;
1524:   } catch {
1525:     return null;
1526:   }
1527: }
```

★ 方案 §3.C 的 `windowTurns=2` 要「再往前一轮」，这个函数现在做不到（签名就只回一个 token）。§4 改动清单里没点它。

---

## §5 `core/turn.ts:1215-1241` — `body.vision` 只在 `hasImageTurn` 为真时写 —— 静默点

```ts
1215:   if (hasImageTurn && visionPlan) {
1216:     const fallbacks = new Set<string>();
1217:     if (visionDecision.fallback) fallbacks.add(visionDecision.fallback);
1218:     for (const d of visionPlan.dropped) fallbacks.add(d.reason);
1219:     if (visionPrepareFailed > 0) fallbacks.add('vlm_failed');
1220:     const seen = new Set<string>();
1221:     let described = 0;
1222:     for (const item of [...visionPlan.images.map((x) => ({ msgId: x.msgId, imageIndex: x.imageIndex })), ...visionPlan.dropped]) {
1223:       const key = `${item.msgId}#${item.imageIndex}`;
1224:       if (seen.has(key)) continue;
1225:       seen.add(key);
1226:       const desc = (getMessage(item.msgId)?.body.imageText?.[item.imageIndex] ?? '').trim();
1227:       if (desc) described += 1;
1228:     }
1229:     turnMetaBody.vision = {
1230:       mode: visionCfg.mode,
1231:       effective: visionDecision.effective,
1232:       images: visionPlan.images.length,
1233:       dropped: visionPlan.dropped.slice(0, 20),
1234:       described,
1235:       bytes: visionPlan.bytes,
1236:       base64Bytes: visionPlan.base64Bytes,
1237:       est_tokens: visionPlan.images.length * 1200,
1238:       ...(fallbacks.size ? { fallbacks: [...fallbacks] } : {}),
1239:       ...(visionRejectDetail ? { error: visionRejectDetail } : {}),
1240:     };
1241:   }
```

★ `hasImageTurn = !!visionPlan?.hasCandidates`（turn.ts:321）。图滑出 L1 后它恒 false，整块字段不写，连 `dropped[].reason=expired` 都不会有。方案 §3.A.3 要改的就是这里。

---

## §6 `core/context.ts:762-801` — 装配窗口：`anchor = summary_until_seq`，791 行 `.filter((m) => m.seq > anchor)`

```ts
762:   let usedVerbatim = 0;
763:   const limit = args.verbatimLimit ?? 60;
764:   const anchor = session.summary_until_seq ?? 0;
765:   /**
766:    * ★★ v0.6.1 修的真 bug（千问评审逼出来的，实测确认）：
767:    *   L1 原文窗以前是 **chat 级** —— `lastN(chat.id, ...)` 只按 chat_id 取，
768:    *   压根没按 session 过滤。后果是「新会话」和「分叉」都**没有真正清空上下文**：
769:    *   - 前端弹窗写着「之后的对话从空的上下文开始」，实测新 session 第一轮就带上了
770:    *     旧 session 的全部原文（探针：期待 2 条 / 17 token，实际 8 条 / 134 token）；
771:    *   - 分叉更糟：探针实测 11 条 / 178 token，分叉前的 HISTORY 全在里面，
772:    *     于是「岔出去对比两种说法」根本对比不了——两条时间线看到的东西一模一样。
773:    *   修法：按 session 过滤，并顺带排掉 `system_note`。
774:    *
775:    *   ★ 为什么 `system_note` 也要排：分叉的起点那条「↘ 这一条会话是从…岔出来的」
776:    *     是给**人看的**。而 DESIGN §5.2.1 明写它「不进 L1」——
777:    *     不排的话，agent 会在上下文里读到一句「你这条会话是从第 7 条岔出来的」，
778:    *     那是一句它看不懂也没有用的话（探针实测：3 条 / 38 token，多出来的正是它）。
779:    */
780:   /**
781:    * ★ v0.18.2：交接 note（`body.handoff`）是**给别的 agent 看的**，必须进 L1；
782:    *   而分叉标记那类 system_note 仍然不进（v0.6.1 的理由没变）。
783:    *   所以取的时候**不排 system_note**，取回来再按「是不是 handoff」筛 + 只留最近 4 条。
784:    *   ★ 多取 8 条，抵消被筛掉的那些 note 占掉的名额。
785:    */
786:   const recent = capHandoffNotes(
787:     lastN(chat.id, limit + 8, {
788:       excludePass: true,
789:       sessionId: session.id,
790:       excludeKinds: ['summary_marker', 'memory_op', 'tool_call'],
791:     }).filter((m) => m.seq > anchor),
792:     4,
793:   );
794:   // 从最新往回装，装不下就丢最老的
795:   for (let i = recent.length - 1; i >= 0; i--) {
796:     const m = recent[i]!;
797:     const t = estimateTokens(m.body.text);
798:     if (usedVerbatim + t > verbatimBudget) break;
799:     usedVerbatim += t;
800:     picked.unshift(m);
801:   }
```

★ 摘要把带图那条划到锚点之前后，picked 里就没有它了。793-801 从最新往回装、装不下就 break —— 所以 picked 还受 `verbatimBudget` 影响，**不等于**「锚点之后的全部」。

---

## §7 `core/summarize.ts:288-293` — 摘要只摘 `seq > anchor` 的那些（`all`），`take` 是它的前缀

```ts
288: 
289:   const anchor = session.summary_until_seq ?? 0;
290:   const all = visibleMessages(chat.id, { sessionId, limit: 5000 }).filter(
291:     (m) => m.seq > anchor && SUMMARY_KINDS.has(m.kind),
292:   );
293:   if (all.length === 0) return { ok: true, summary: session.summary ?? '', untilSeq: anchor, datesOk: true, attempts: 0 };
```

### 同文件 `:462-470`

```ts
462:    *   不能复用 `check`：模型两版都被拒、走了降级摘录时，`check` 里装的是
463:    *   **被拒那版**的伪造/缺失列表 —— 落库的却是降级摘录，两者对不上，
464:    *   审计里就会出现「datesOk=true 但 missing 有四条」这种自相矛盾的记录（实测踩到）。
465:    */
466:   const finalCheck = checkSummaryDates(summary, sourceDates);
467: 
468:   const untilSeq = take[take.length - 1]!.seq;
469:   getDb().prepare('UPDATE sessions SET summary=?, summary_until_seq=? WHERE id=?').run(summary, untilSeq, sessionId);
470: 
```

★ 468 行 `untilSeq = take[take.length - 1]!.seq` —— 直接取「这批的最后一条」，**包含刚发的那条图**。所以锚点可能正好落在图上或图之后。

---

## §8 `core/context.ts:200-215` — `renderMessageText` 的收尾：一条消息在 L1 里到底渲染成什么

```ts
200:   /**
201:    * ★ v0.21：self/both 档下，「这张图带没带 / 为什么没带」只有装配时知道，
202:    *   渲染按**图**的 status 组合：有描述 → 描述（带原图再加一句）；没描述 → 带图那句 / 占位。
203:    *   `visionStatus` 缺省时保持 v0.7 行为（有描述用描述，没有就「读不到」）。
204:    */
205:   const parts = judgeAttachments(atts, descs).map((s) => {
206:     if (s.kind !== 'image') return `[文件 ${s.name}]（内容你读不到，需要的话请让用户贴出关键内容）`;
207:     const st = visionStatus?.[s.imageIdx];
208:     if (!st) return s.desc ?? `[图片 ${s.name}]（这张图的内容你读不到，需要的话请让用户描述）`;
209:     if (s.desc) return st.attached ? `${s.desc}\n（原图已随这条消息给你）` : s.desc;
210:     if (st.attached) return ATTACHED_IMAGE_TEXT;
211:     return visionPlaceholder(st.reason);
212:   });
213:   const leftovers = leftoverDescs(atts, descs);
214:   return [text, ...parts, ...leftovers].filter(Boolean).join('\n');
215: }
```

★ 方案 §3.A.2 的「占位行」、§3.B 的 `[图 #ref]` 都要落在这条路径上（它是 L1 正文渲染的唯一入口，函数开头 139-152 是早退分支）。注意它按**每个附件**判 `visionStatus[s.imageIdx]`。

---

## §9 `core/filetools.ts:431-444` — `read_attachment` 对图片只回 `imageText` 描述，443 行明写「读不了原图」

```ts
431:       // ★ 跨群校验：messageId 是全局的，不校验就是一个隐蔽的越权通道
432:       if (msg.chat_id !== ctx.chatId) return fail(name, fileError('path_outside', '这条消息不在当前会话里，读不了'));
433:       const atts = msg.body.attachments ?? [];
434:       if (atts.length === 0) return fail(name, fileError('not_found', '这条消息没有附件'));
435:       const idx = Math.min(Math.max(0, Number(args.index ?? 0)), atts.length - 1);
436:       const att = atts[idx]!;
437:       if ((att.mime ?? '').startsWith('image/')) {
438:         const notes = Array.isArray(msg.body.imageText) ? msg.body.imageText : [];
439:         return {
440:           name,
441:           ok: true,
442:           brief: `第 ${idx + 1} 个附件是图片（描述：${String(notes[idx] ?? '还没识别').slice(0, 40)}）`,
443:           result: { ok: true, kind: 'image', name: att.name ?? att.blob.slice(0, 8), imageText: notes[idx] ?? null, note: '图片内容只能用识图描述，读不了原图' },
444:         };
```

★ 432 行是**跨群校验**（方案 §3.B 说沿用）；443 行那句 note 加了 `view_image` 之后就不准确了。

### 同文件 `:45-60`

```ts
45: export const FILE_TOOL_NAMES = new Set([
46:   'read_file',
47:   'list_dir',
48:   'search_files',
49:   'write_file',
50:   'append_file',
51:   'stat',
52:   'delete_file',
53:   'grep_file',
54:   'empty_trash',
55:   'send_file',
56:   'read_attachment',
57: ]);
58: 
59: export function isFileTool(name: string): boolean {
60:   return FILE_TOOL_NAMES.has(name);
```

工具名集合 `FILE_TOOL_NAMES`：新工具要同时进它和 `FILE_TOOLS`（63 行起）。

---

## §10 `providers/openai.ts:26-26` — `role:'tool'` 只能带字符串 —— 图塞不进去（方案 §7.3 第 3 条的源码依据）

```ts
26:       return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
```

★ 相邻的 28-39 行是 `assistant + tool_calls` 的写法：它和 tool 消息**必须成对相邻**，这是 §3.B「追加一条 user 消息」最危险的地方。

---

## §11 `core/turn.ts:905-944` — 原生工具回灌：assistant.tool_calls + role:'tool' 成对压进 `ctx.messages`

```ts
905:          *   ★ 为什么做成能力位（`Capabilities.nativeToolRole`）而不是全局切换：
906:          *     逐 provider 决定，认的走标准协议、不认的走文本 —— 行为只增量、不替换。
907:          */
908:         const useNativeToolRole = caps.nativeToolRole && !provRowsNativeDisabled;
909:         if (useNativeToolRole) {
910:           /**
911:            * ★ `toolCalls` 里带的是模型原始 id（`call_xxx`）；`argsOk=false` 的那些
912:            *   也要回一条 tool 消息 —— 少回一个，标准端点会报 `insufficient tool messages`。
913:            *   （这跟 v0.8 那条「有几个 tool_calls 就必须回几个结果」是同一个道理。）
914:            */
915:           ctx.messages.push({
916:             role: 'assistant',
917:             content: text || '',
918:             toolCalls: toolCalls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
919:           });
920:           for (const o of outcomes) {
921:             ctx.messages.push({ role: 'tool', toolCallId: o.callId, content: o.modelText });
922:           }
923:         } else {
924:           ctx.messages.push({ role: 'assistant', content: text || '（我调用了工具，结果见下一条）' });
925:           ctx.messages.push({
926:             role: 'user',
927:             content:
928:               '【工具结果】\n' +
929:               // ★ v0.8：web 工具走专门的渲染（URL 给全、标权威分和发布时间），
930:               //   记忆工具还是 JSON —— 它的结果本来就短，塞结构化更好用。
931:               // ★ v0.14：文件工具要给人话 + UNTRUSTED 围栏（读到的内容一律按 data 注入）。
932:               outcomes.map((o) => o.modelText).join('\n') +
933:               '\n\n基于这些结果继续回复用户。',
934:           });
935:         }
936:         rawToolAcc.clear();
937:         text = '';
938:         reasoning = '';
939:         continue;
940:       }
941: 
942:       /**
943:        * ★ 2026-11-23：工具轮数用完、模型还想调工具 —— **不许静默吃掉**。
944:        *
```

★ §3.B 的 `view_image` 是第一支「工具结果里想带图」的路径。注入点必须在**这批 tool 消息之后**，否则 OpenAI 兼容端点会 400（`tool_call_id` 配不上）。

---

## §12 `core/vision.ts:576-632` — `describeOne`：单张描述 + 写回 `body.imageText` + `vision_cache` 复用

```ts
576:   imageIndex: number,
577:   opts: { force?: boolean; budget?: { remaining: number } } = {},
578: ): Promise<{ ok: boolean; text?: string; cached?: boolean; failure?: DescribeFailure; detail?: string }> {
579:   const msg = getMessage(messageId);
580:   if (!msg) return { ok: false, failure: 'read_failed' };
581:   if (VLM_SKIP_KINDS.has(msg.kind)) return { ok: false, failure: 'not_image' };
582:   const atts = (msg.body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('image/'));
583:   const att = atts[imageIndex];
584:   if (!att) return { ok: false, failure: 'not_image' };
585: 
586:   const cfg = readVisionConfig();
587:   if (!visionReady(cfg)) return { ok: false, failure: 'no_config' };
588: 
589:   const key = `${att.blob}::${cfg.model_id}`;
590:   const existing = inflightDescribe.get(key);
591:   if (existing && !opts.force) {
592:     const r = await existing;
593:     return r.ok ? { ...r, cached: true } : r;
594:   }
595: 
596:   const task = (async () => {
597:     const r = await callVision(att.blob, { force: opts.force });
598:     if (!r.ok || !r.text) return r;
599:     // 命中缓存的不再记账/落缓存
600:     let cost = r.cost ?? 0;
601:     if (!r.cached) {
602:       cost = recordCost({
603:         kind: 'vision',
604:         providerId: cfg.provider_id,
605:         modelId: cfg.model_id,
606:         tokensIn: r.tokensIn ?? 0,
607:         tokensOut: r.tokensOut ?? 0,
608:         detail: `vision ${att.blob.slice(0, 8)}`,
609:       }).cost;
610:       cachePut({
611:         blobHash: att.blob,
612:         modelId: cfg.model_id!,
613:         providerId: cfg.provider_id,
614:         text: r.text,
615:         tokensIn: r.tokensIn ?? 0,
616:         tokensOut: r.tokensOut ?? 0,
617:         cost,
618:         cacheLimit: cfg.cacheLimit,
619:       });
620:     }
621:     // ★ 只填空位，不整段覆盖（别的图可能已经描述过）
622:     const fresh = getMessage(messageId);
623:     const list = Array.isArray(fresh?.body.imageText) ? [...(fresh!.body.imageText as string[])] : [];
624:     while (list.length < atts.length) list.push('');
625:     list[imageIndex] = withAnimated(`[图片：${r.text}]`, isAnimated(att.mime ?? ''));
626:     patchMessageBody(messageId, { imageText: list });
627:     return r;
628:   })().finally(() => {
629:     inflightDescribe.delete(key);
630:   });
631: 
632:   inflightDescribe.set(key, task);
```

★ 方案 §3.B 的「现跑一次 VLM 描述、命中缓存不重复花钱」就是它。注意它**写回消息体**（549/626 行 `patchMessageBody`），不是只返回文本 —— 写回会改变所有 agent 之后看到的 L1。

---

## §13 `core/visionmode.ts:10-39` — `VisionMode` / `VisionFallback` / `VisionDropReason` 三个枚举（方案要往里加值）

```ts
10: export type VisionMode = 'off' | 'vlm' | 'self' | 'both';
11: 
12: /** 模型视觉能力三态：没勾 / 没配对 = 按 no 处理 */
13: export type ModelVision = 'yes' | 'no' | 'unknown';
14: 
15: /** turn 级回退原因（图级原因在 body.vision.dropped[].reason） */
16: export type VisionFallback = 'no_vision_vlm' | 'no_vision_off' | 'vlm_unavailable' | 'vlm_failed';
17: 
18: /** ★ 图级命运（占位文案按它分叉；reason 拆细是为了不说谎） */
19: export type VisionDropReason =
20:   | 'over_size'
21:   | 'over_count'
22:   | 'over_bytes'
23:   | 'unsupported_format'
24:   | 'rejected'
25:   | 'expired'
26:   | 'no_vision'
27:   | 'vlm_failed'
28:   | 'describe_unavailable'
29:   | 'no_config'
30:   | 'off';
31: 
32: export interface VisionDecision {
33:   /** 本 turn 实际生效档（界面显示它，不显示配置档） */
34:   effective: VisionMode;
35:   /** 「这个 agent 能不能看原图」：modelCapable==='yes' && adapterSupportsImage */
36:   capable: boolean;
37:   /** 由配置档/能力回退出来的原因；没有就不写 */
38:   fallback?: VisionFallback;
39: }
```

★ 注意 `fallbacks` 是把 **turn 级 fallback** 和 **图级 reason** 混在一个 `string[]` 里的（turn.ts:1216-1219、1238）。方案 §4 写「`MessageBody.vision.fallbacks` 枚举加 `out_of_context`、`reviewed`」——服务端其实**没有这个枚举**，`fallbacks` 的类型在 `apps/web/src/lib/types.ts:136` 是 `string[]`。

---

## §14 `core/types.ts:35-50` — `MessageBody` 的确切形状：**没有** `vision` 字段

```ts
35: export interface MessageBody {
36:   text: string;
37:   /**
38:    * ★ v0.18.2：跨 agent 交接 note（A 发布文件后给同群 agent 的提示）。
39:    *   `true` = 这条 note 要进 L1（给 agent 看）；普通 `system_note`（分叉标记等）仍然不进。
40:    */
41:   handoff?: boolean;
42:   attachments?: { blob: string; name?: string; mime?: string; size?: number }[];
43:   /**
44:    * 图片描述（DESIGN §22，v0.7）。由识图模型看一次写回来，和 `text` 并列。
45:    * ★ 它**不进 FTS 索引、不进 L2/L3 记忆**：这是模型转述，可信度低于用户原话。
46:    * 进 L1 原文窗、进摘要输入 —— 那两处是「对话史」，不是「记忆」。
47:    */
48:   imageText?: string[];
49:   replyTo?: string | null;
50:   mentions?: string[];
```

★ 服务端是靠 `turn.ts:1163` 的 `Record<string, unknown>` 塞进去的，前端类型在 `apps/web/src/lib/types.ts:127-138`。方案说「`body.vision` 是既有字段」是对的，但别以为服务端有它的类型声明。

---

## §15 `core/vision.ts:160-200` — `vision_cache` 读写：键是 `(blob_hash, model_id)`

```ts
160: export interface CacheEntry {
161:   blob_hash: string;
162:   model_id: string;
163:   provider_id: string | null;
164:   text: string;
165:   tokens_in: number;
166:   tokens_out: number;
167:   cost: number;
168:   created_at: number;
169:   last_hit_at: number | null;
170:   hits: number;
171: }
172: 
173: /**
174:  * 查缓存。
175:  * ★ 键是 (blob_hash, model_id) —— 比 hub 多一个 model 维度。
176:  *   hub 明确写了「切模型也不重看，同一张图换模型仍吃旧描述」；
177:  *   在 podchat 里换更强的模型时旧描述会永远不更新，所以键里带 model。
178:  */
179: export function cacheGet(blobHash: string, modelId: string): CacheEntry | null {
180:   try {
181:     const row = getDb()
182:       .prepare('SELECT * FROM vision_cache WHERE blob_hash = ? AND model_id = ?')
183:       .get(blobHash, modelId) as unknown as CacheEntry | undefined;
184:     if (!row) return null;
185:     // 命中即记分（和记忆那套一个口径）
186:     getDb().prepare('UPDATE vision_cache SET hits = hits + 1, last_hit_at = ? WHERE blob_hash = ? AND model_id = ?').run(
187:       Date.now(),
188:       blobHash,
189:       modelId,
190:     );
191:     return row;
192:   } catch {
193:     // 表还没建（schema_v5 没跑）→ 当没缓存，不影响识图本身
194:     return null;
195:   }
196: }
197: 
198: /**
199:  * 写缓存 + 淘汰。
200:  *
```

★ 换识图模型不命中；同一张图换一条消息也命中。方案 §3.B 说「复用 `vision_cache`」时，要交代「capable 模型还跑不跑 VLM」——否则同一张图第一次重看会白花一次钱。

---

by 知理 · 2026-11-27