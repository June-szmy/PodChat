# v1.7.1 · 外部改规则不再「假装成功」

> 发布：2026-12-07 · **schema 不变（v14）** · 全量 **125 套 / 4201 项**
> 需求：六月 2026-12-07「可以，做完 1.7.1 可以收尾了，release 也发一个」
> 起因：2026-12-07 用真 key 调 `dsh-podchat-ext` 时抓到 —— 改规则回 200，值却没生效
> by 知理 · 生成于 2026-12-07 03:30

---

## 0. 一句话

群在「跟随全局」时，外部改规则从「回 200 但没用」改成**直接 400 `EXT_RULES_INHERITED`**，
并且 `GET /api/ext/chats` 把 `rulesMode` 透出来，调用方不必试探一次才知道。

---

## 1. 病灶

`PUT /api/ext/chats/:id/rules` 收 7 个策略键、merge 进本群 `rules_json`、回 200。
但 `chatRules()`（`repo.ts:586`）在 `chat.rules_mode === 'inherit'` 时**整份策略字段取自全局**，
本群刚写的值被盖住 —— 回显是全局值、行为也是全局值，只有一个 200 是真的。

而 `rules_mode` 不在 `EXT_RULE_KEYS` 白名单里，外部身份**切不了**这个模式，
所以默认建的群（`insertChat` 对「不带规则建群」写 `rules_mode:'inherit'`）上，
外部 agent 改那 7 个键**一个都改不动**，每次都吃 200。

真调现场：写 `pool_size=3` → 回显 `4`；库副本查 `rules_json` 确实是 3，但 `GET /api/ext/chats` 的生效值与行为都是 4。

## 2. 做了什么

| 改动 | 位置 |
|---|---|
| `inherit` 群上 `PUT /rules` → 400 `EXT_RULES_INHERITED` | `api/ext.ts`（值域校验之后） |
| `GET /api/ext/chats` 每个群带 `rulesMode: 'inherit'\|'custom'\|null`（DM 为 null） | `api/ext.ts` |
| 接口速查补 §5.2「建群与结构面」+ 10 个错误码（v1.5/v1.7 的口之前没进这份文档） | `docs/reference/EXTERNAL-API.md` |
| `dsh-podchat-ext` 1.1.1 → **1.1.2**：认这个码，并回「群是跟随全局，去群设置切独立配置」 | 插件仓（另计版本） |

**顺序**：继承闸放在值域校验之后 —— 参数错的仍回 `EXT_BAD_RULE` / `EXT_BAD_REQUEST`，
只有「参数对但改不动」才回 `EXT_RULES_INHERITED`。

**为什么不做 `rules_mode` 进白名单**：那等于外部 key 能把群的行为模式在「跟随全局 / 独立」之间翻，
权限比「改几个数值」大一圈。要用这个能力，得单独评审。

## 3. 验收

- `accept-ext-structure` 31 → **36 项**（新 §④b 五条）：
  `inherit` 群 `rulesMode` 是 inherit / 带规则建的群是 custom / 改规则回 400 `EXT_RULES_INHERITED` /
  被拒后库里没写进要改的值 / **参数校验在继承闸之前**（`{}` 仍是 `EXT_BAD_REQUEST`、值域非法仍是 `EXT_BAD_RULE`）。
- 定向回归：`accept-ext-structure` 36/36、`accept-ext-chats` 43/43。
- 全量 **125 套 / 4201 项全绿**，`accept-count` 对账 0。
- **变异必红**（实跑）：拿掉继承闸 → 「400 EXT_RULES_INHERITED」红；把闸提到值域校验之前 → 「参数校验在继承闸之前」红。

## 4. 升级提示

- **schema 不变**，老库直接开。
- 行为变化只有一处：以前吃 200 的「inherit 群改规则」现在吃 400。按 200 当成功、又不看回显的调用方会开始看到 400 —— 那正是它本来该看到的。
- 回滚到 v1.7.0：接口形状兼容（多出的 `rulesMode` 字段旧代码不读）；插件 1.1.2 在 v1.7.0 上照旧跑（`EXT_RULES_INHERITED` 不会出现，兜底的「回显不一致」提示还在）。

## 5. 这版没验过的

- 界面层没动，前端没有「跟随全局」的显式提示 —— 用户仍然只在改规则被拒时才从文案知道。
- `rulesMode` 只验了 group 与 DM 两种（DM 给 null），**没验**「群里 `rules_mode` 被手改成别的值」这种脏数据。
