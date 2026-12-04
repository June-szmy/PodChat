# CHANGELOG v0.21.4 —— 撤回真的撤回了 + 「钥匙不对」不再冒充「锁着」

> 日期：2026-11-23
> 前置：v0.21.3
> 验收：新增 `accept-revoke` **51 项**；全量见文末。
> schema 不变（**v10**）；`DESIGN_VERSION` → `v0.21.4`。

## 一、用户报的两句话

> 「现在供应商测试连通423，provider 配置不可用看看什么问题」
> 「撤回按钮点了也没撤回」

两件看起来无关的事，共同点是：**路由都在、库里也都动了，只有用户看不到。**

## 二、供应商 423：不是锁着，是「钥匙用错了」

### 现场取证

`POST /api/providers/:id/test` 对四家真实供应商一律回 **423 Locked**：

```json
{"ok":false,"detail":"Unsupported state or unable to authenticate data"}
```

那句 detail 是 **AES-GCM 认证失败**的原文 —— 它压根不是「锁着」的意思，是「这把钥匙解不开这堆密文」。

### 真因

`settings.crypto.mode = auto`，但库里 provider 的 `api_key_enc` / `key_dek_enc` 是用 **口令 `podchat-smoke`** 包的。
两把钥匙不是同一套，于是：

1. 启动时 `maybeAutoUnlock()` 只判 `mode === 'auto'`，然后 `loadOrCreateMasterKey()` → `unlockAuto(mk)`，
   **一步校验都没有**就 `keyring.setKek(mk)`；
2. 结果：`/api/lock-state` 说 `locked:false`（看着一切正常），
   真去用 key 时 `decryptSecret()` 每条都 GCM 失败；
3. 路由 `catch (e) { reply.code(423) }` —— 把「钥匙不对」显示成「锁着」。用户去解锁 → 解不开（问题不在锁）。

**钥匙是怎么来的**：11-22 的临时探针脚本 `tmp/run-deepseek-probe.mjs` 调了 `loadOrCreateMasterKey()`。
这个函数**没有就新建**：于是在 `%APPDATA%\podchat\master.key` 凭空生出一把跟库毫无关系的钥匙（21:33:26），
顺带把模式写成了 `auto`。**一次探针，污染了整台机器的解锁路径。**

### 修法（四层，缺一层都还会复发）

| # | 改哪 | 怎么改 |
|---|---|---|
| 1 | `crypto/vault.ts` `unlockAuto()` | **先过哨兵**再 setKek。哨兵验不过 → `crypto.mode` 改回 `passphrase`、`ok:false` + 原因。能不能解锁由**哨兵**说，不由配置行说 |
| 2 | `crypto/vault.ts` `autoUnlockCandidates()` | 新增：读 `<configHome>/master.key`，**不存在就不造**（`ensure` 显式传 true 才创建）。临时脚本再也不会顺手生一把 |
| 3 | `providers/index.ts` | `providerConfig()` 抛两个不同的错：`VaultLockedError`（真锁着）/ `VaultKeyMismatchError`（钥匙不对）。`/test` 与 `/models` 据此回 **423** vs **409 KEY_MISMATCH**，并给一句人话修法 |
| 4 | `POST /api/unlock` | 口令解锁成功后**把 `crypto.mode` 写回 `passphrase`**。模式是**结果**不是配置——谁能解开哨兵，模式就是谁 |

`core/turn.ts` 也拆了文案：钥匙不对时不再让用户「去解锁」，而是「用当初那个口令，或给这家重填一次 key」。

### 现场修复

`data/app.db` 的 `crypto.mode` 从 `auto` 改回 `passphrase`（`tmp/fix-vault-mode.mjs`，幂等、`--dry` 可预览）；
`%APPDATA%\podchat\master.key` **保留**（它既没害处也不再被无脑信任，留着当证据）。

修后实测四家全通：

```
DeepSeek     连通，2 个模型
Qwen_api     连通，191 个模型
Qwen-plan    连通，23 个模型
open-design  连通，57 个模型
```

## 三、撤回：三处一起坏，所以「点了没反应」

### 三个漏点

| # | 位置 | 症状 |
|---|---|---|
| 1 | `store.recall()` | 只 `await api.recall()`，**回执连看都没看**，本地 `messages` 一个字段没动 → 界面无反应 |
| 2 | `visibleMessages()` | 列表按 `deleted = 0` 过滤 → 重开会话**整条消失**，`MessageBubble` 里那段「（已撤回）」是**死代码** |
| 3 | WS 广播 | 推的是 `message_status`，`status` 还是 `done`。前端只认 status → 别的窗口要刷新才看得出被撤回 |

三处都不报错，所以「全绿」跟这件事从来没有关系。

### 修法

1. **判据抽成纯函数** `core/recall.ts` 的 `canRecall()`（验收直接 import，和 `timeline` / `autolock` 一个路子）：
   - 自己的消息 **2 分钟**窗口（严格大于才拒，正好 2:00 仍可撤）；
   - agent 的消息**随时可撤**（它不是别人的号）；
   - 已撤回 → `already_recalled`；不存在 → `not_found`。
2. **路由**：按 `canRecall` 回 404 / 409 + `reason` + 人话；成功返回 `deleted:1`，广播带 `deleted:1`。
3. **DTO**：撤回行**只回标识，正文/附件/why/usage 一律剥空**。撤回就是撤回，不留后门看内容。
4. **列表接口**多一个 `tombstones` 口径（只对 `text` / `sticker` 这类「人说的话」生效），
   让时间线能画「（已撤回）」。
5. **前端**：`store.recall()` 按回执改本地（`deleted:1` + `body:{text:''}`）；WS 的 `deleted` 分支同款；
   `MessageBubble` 两个重复的「撤回」按钮合成一个（带 title 说明窗口）。

### 关键的一条阴性断言

「库里标了 deleted」不等于「模型看不到了」。所以验收里起了个**录请求体的假端点**：

1. 先发一句带暗号的话 → 断言**第一轮 prompt 里真的有这个暗号**（否则下面的阴性断言毫无意义）；
2. 撤回它 → 再发一句 → 断言**第二轮的 prompt 里没有这个暗号**（且新那句话在）。

这就是「库里没有 ≠ 上下文里没有」那条教训的正面用法（`RISK-ASSERTIONS` #1）。

## 四、验收（新增 51 项）

`scripts/accept-revoke.mjs`，已进 `accept-all.mjs`。分段：

| 段 | 项数 | 验什么 |
|---|---|---|
| ② | 7 | `canRecall` 四边界（含「正好 2 分钟仍可撤」与「agent 随时可撤」） |
| ③ | 7 | 撤回后库里 `deleted=1`、**时间线上还在**、DTO 正文剥空、WS 带 `deleted:1` |
| ④ | 3 | 检索搜不到它 + **正向对照**（没撤回的那句仍能搜到，证明检索没坏） |
| ④b | 5 | 假端点录请求体：**撤回的话不进 prompt**、新的话在 |
| ⑤ | 4 | 重复撤回 / 超窗口 / 不存在三条拒绝 + **被拒后库里不动** |
| ⑥ | 2 | agent 消息随时可撤、占位与剥空 |
| ⑦ | 5 | 接线断言（store 改本地、api 带 deleted、WS 分支、按钮只一个、占位在渲染路径上） |
| ⑧ | 9 | 伪造 auto + 错 `master.key`：**不假装解锁**、退回口令模式、日志说清原因、锁着不许写 key、模式幂等 |
| ⑨ | 6 | **阳性对照**：钥匙对了 auto 真能解、provider key 真解得开；再换错钥匙又能退回 |

★ ⑧/⑨ 是成对的：只有 ⑧（错钥匙不解锁）是阳性断言的话，把整个 auto 模式删掉也照样绿。

## 五、诚实边界

- 「点撤回按钮」这个**点击本身**没有被端到端验证（没有 jsdom 跑界面）。验到的是：
  接口行为 + WS 事件 + 三处源码接线。这是当前项目一贯的口径（见 `RISK-ASSERTIONS` #11）。
- 2 分钟窗口是**对齐 QQ 的拍板**，不是技术限制：`RECALL_WINDOW_MS` 一处常量，要改就改这里。
- `master.key` 里的错钥匙**没有自动删除**：留着当证据，也因为「删别人的钥匙」不该由代码替用户决定。
  它现在唯一的影响是启动时多一行日志。

## 六、文件清单

新增：
- `apps/server/src/core/recall.ts`（判据纯函数）
- `scripts/accept-revoke.mjs`（51 项）

改动：
- `apps/server/src/crypto/vault.ts`（`unlockAuto` 过哨兵 / `autoUnlockCandidates` 不造钥匙）
- `apps/server/src/providers/index.ts`（`VaultLockedError` / `VaultKeyMismatchError`）
- `apps/server/src/main.ts`（`maybeAutoUnlock` 用新逻辑，不再 `loadOrCreateMasterKey`）
- `apps/server/src/api/routes.ts`（`/unlock` 写回模式；`/test`、`/models` 分 423/409；`/recall` 重写；列表带 tombstones）
- `apps/server/src/core/repo.ts`（`visibleMessages({ tombstones })`）
- `apps/server/src/core/dto.ts`（撤回行剥正文）
- `apps/server/src/core/turn.ts`（钥匙不对的文案）
- `apps/server/src/core/types.ts`（`message_status.deleted`）
- `apps/web/src/lib/api.ts` / `lib/store.ts` / `components/MessageBubble.tsx`
- `apps/server/src/db/index.ts`（`DESIGN_VERSION` → v0.21.4）
- `scripts/accept-all.mjs`（挂上新套）
- `scripts/accept-grep.mjs`（**测试自身的修**：health 探测先预热一次再计时，见第七节）
- **37 个 `scripts/accept-*.mjs` + `smoke-p0.mjs`**（写死的 `const PORT = 146xx` → `await freePort(146xx)`，见第八节）

## 七、顺手修的一条「假红」：grep 的 health 探测

第一轮全量 **64/65**：唯一红的是 `accept-grep` 的
「★★ 而且没有一次探测被卡住（最长 < 400ms）」，实测 497ms / 675ms，单独复跑也红。

对 **live 服务**做同一件事（先打一次，再连打 20 次）：**第一次 532ms，后面全是 1~2ms**。

所以被测出来的是「这条 TCP 连接第一次建立 + undici 连接池预热」的固定开销，
第一次探测恰好落在计时窗口里 —— 不是「主线程被正则卡住」。
断言的本意是「worker 在搜正则时事件循环还转得动」，那就该排除建连这一次。

改法：**计时前先预热一次**，阈值**一点没放**（仍然 400ms）。复跑：最长 73ms，39/39 绿。

## 八、顺手修的第二条「假红」：37 套脚本写死端口

第二轮全量 **64/65**：这次红的是 `accept-goldset` 的
「[NG] 冷启动（独立端口 14631）— ECONNREFUSED 127.0.0.1:14631」。

不是服务坏了：**14631 落在 Windows 的排除/保留端口段里 bind 不上**，
服务端 `findFreePort()` 自动顺延到 14632，脚本还在轮询 14631 ——
症状看着像「服务没起来」，其实是「跑错端口」。

这个坑 HANDOFF 第一节早就写过（「验收别写死端口，用 `scripts/lib/port.mjs`」），
但当时只有 6 套改了，剩下 **37 套（含 `smoke-p0`）** 还是写死的。
这次一次性换掉：

```js
// 以前
const PORT = 14631;
// 现在
import { freePort } from './lib/port.mjs';
const PORT = await freePort(14631);
```

（`freePort(n)` 保留原值当**兜底**：系统分配失败时才用它。）

★ 换完逐套单独复跑确认没有连带破坏：smoke-p0 / reconcile / queue / brakes / p1 / cost / attach / dedupe /
summary / timeline / safemode / models / p1b / p2a / recall / mention-edges / user-profile / export /
stickers / sticker-cache / sticker-norm / fork / soak / autolock / tool-budget / tool-continuation /
truncation / memory-rules / sessions / publish / model-tier / vision-modes / max-tokens / agents-handle / websearch
—— 全绿。

> ★ 这两条（七、八）跟 v0.21.4 主题是同一件事：
> **红的不一定是产品坏了，绿的也不一定是产品好了 —— 得看清断言到底在测什么。**

by 知理 · 生成于 2026-11-23 23:40 · 末次更新 2026-11-24 00:45（补第七、八节）
