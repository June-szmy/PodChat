# v0.19.0 · 模型档位：一个群一次点击切「高档 / 省电」

> by 知理 · 2026-11-23 · 设计稿 `docs/design/DESIGN-v0.19-models-draft.md`（v5，四轮三人评审）
> **无 schema 变更**（省电档存 `settings.llm.alt_models`）
> ★ 本版只落「房间档」；用途档（gate/摘要用便宜模型）与 404 轮级闩锁留到 v0.19.1。

## 0. 为什么

以前模型只绑在 agent 上（`turn.ts` 一句 `const model = agent.model_id`）：

- 一个群三个 agent，从评审档切到闲聊档要**改三次设置**，还容易忘；
- 后台调用（门控 / 摘要 / 反思）也全用主模型 —— 设计 §9.2 早写着「摘要用便宜模型」，实现里没有；
- 谁在答、为什么回退，界面上看不出来。

## 1. 概念：三层解析，但本版只做前两层

| 名字 | 存在哪 | 本版 |
|---|---|---|
| 主档 primary | `agents.model_id`（已有） | ✅ |
| 省电档 alt | `settings.llm.alt_models[agentId] = {provider_id, model_id}` | ✅ |
| 房间档 | `chats.rules_json.model_tier` = `primary` / `alt` | ✅ |
| 用途档 | `settings.llm.utility_model` | ⏳ 能存、还没接线（v0.19.1） |

**为什么省电档存 settings 不升 schema**：它是配置不是事实，跟 `turn_timeout_ms` / `autolock_minutes` 同类；
v10 → v11 要动 migrate / 便携包 / 恢复演练三处，收益只有少一次 JSON 读。

**为什么值里要存 provider_id**：不是为了支持跨家（解析时校验必须同 provider），
是为了**发现配置过期** —— 改完 agent 的 provider 之后，旧模型名不能拿去请求新家。

## 2. 解析规则（唯一入口 `core/modeltier.ts`）

```
resolveModel(agent, rules) -> { providerId, modelId, tier, fallback? }
```

1. `model_tier` 缺省 → 主档，**不记 fallback**（正常态，消息体里连 `tier` 都不写）；
2. `model_tier` 非法 → 主档 + `fallback='bad_tier'`；
3. `tier='alt'`：
   - 没配 → 主档 + `no_alt`；
   - provider 对不上 / 模型不在已拉取列表 → 主档 + `bad_alt`；
   - 否则用省电档。
4. **纯配置解析**：不碰网络、不读「本轮挂没挂工具」。

### 2.1 工具能力回退（`no_tools`）

由 turn 层追加，不放进 `resolveModel`：

- 省电档 `models.supports_tools=0`（或 adapter 的 caps 说 `none`），且主档支持工具 → 本轮回主档，`body.tier.fallback='no_tools'`；
- 请求体里**真的带着 tools**（验收盯了 `tools` 数组长度，不是只断言返回文案）；
- 理由：静默丢工具会让读文件/联网整轮失效，比多花一次钱严重。

> 顺手修的一个洞：`capabilitiesFor()` 对 openai-compat 一律报 `native`，
> 只看它会漏掉「目录里标了不支持工具」的模型 —— 所以 turn 层同时查 `models.supports_tools`。

## 3. 调用点（全部走解析）

| 调用点 | 用哪档 |
|---|---|
| 聊天 turn | 房间档 |
| 抽人门控 | 房间档（门控只需文本，不需要工具能力） |
| 增量摘要 | 房间档 |
| **反思** | **固定主档**（六月拍板：写长期记忆，不省这点钱） |
| `preview-round` | 房间档（返回值新增 `models[]`，给出每个人实际会用哪个模型） |

**整轮快照**：`runRound` 在 user turn 开始时解析一次，子轮/接龙都读这份；轮中间切档下一轮才生效。

## 4. 成本与界面

- 账本 `model_id` 记**实际**模型；`costForCall()` 按实际模型单价算（原来 `costForAgent` 会按主档算，省电档省了多少钱会从这里错起）；
- 气泡用量行显示：`模型 · 省电档` / `回退:no_tools`；
- 聊天头加 `模型 · 高档/省电` 开关（紧跟刹车）；
- 设置 → Agent 加「省电模型」下拉（只能选同一 provider 已拉取的模型；窗口偏小 / 不支持工具会提示）；
- 设置 → Agent 加「思考等级」（不设置/关/低/中/高，映射到 `reasoning_effort` 等字段，供应商不认就忽略）。

## 5. 服务端口

- `GET /api/model-tiers`：省电档、用途档、每个 agent 的候选模型；
- `PUT /api/model-tiers`：**先全部校验再落盘**；空值 = 清除（不是 400）；非空但不在列表 = 400；
- 改 agent 的 provider / 删 agent 时清掉它的省电档；启动时清一次孤儿 key（幂等）。

## 6. 验收（`accept-model-tier` 34 项）

- 默认主档：请求体 `model=P`，消息体**不写** `tier`（阴性对照）；
- 切省电档：请求体 `model=B`，`body.tier.model=B`；没配省电档的 agent 回落 `P + no_alt`；
- 省电档不支持工具：回主档 + `no_tools` + **请求体真有 tools**；
- 门控 / 摘要 / preview 全部跟房间档；
- 账本按实际模型分开记；
- 保存校验：provider 不一致 / 未知模型 / 同主档 各 400；空值清除；
- 坏配置：provider 过期 → `bad_alt`、非法档位 → `bad_tier`，都回落主档且留痕；
- 只切档位不覆盖 `safe_mode`（read-modify-write）；
- 重启后房间档还在；启动清孤儿 key、**非孤儿 key 还在**；
- 假端点录每次请求的 model —— 不是只看返回值。

## 7. 诚实边界

- **用途档能存但没接线**：`PUT /api/model-tiers` 接受 `utility_model`，但门控/摘要还没读它（v0.19.1 接）；
- **404 轮级闩锁没做**：模型下线时这一轮会报错，不会自动回主档；v0.19.1 补；
- **跨 provider 的省电档不支持**：解析时 `bad_alt` 拦掉；
- **窗口只警告不拦截**：切档时若省电档窗口更小，会提示，但长对话真超窗时按现有错误路径报；
- **换档会丢一次 prompt 缓存**（3S 静态前缀按模型缓存）——房间级切换可接受，所以不提供每条消息切；
- **思考等级不是所有供应商都认**：认不出的会忽略该字段，不会报错；
- 旧库 `rules_json` 里没有 `model_tier` 的房间，读出来就是 `primary`，行为与 v0.18.2 一致。

## 8. 同日收尾追加：思考等级可自定义 + 省电档专属思考值

六月上手试了之后提的两点：

1. **思考等级支持自定义**：下拉多了「自定义…」，可以填任意值（如 `minimal` / `xhigh`，≤40 字符），
   服务端不再把 `params.reasoning` 限成四档枚举，原样进 `reasoning_effort`；认不认是供应商的事。
2. **省电档专属思考等级（`alt_reasoning`）**：省电档条目从 `{provider_id, model_id}` 扩成
   `{provider_id, model_id, reasoning?}`；房间切到省电档且**真的用了省电档**时，用这个值覆盖 agent 的
   `params.reasoning`；回退主档（`no_tools` / `bad_alt` / …）时用主档自己的设置——**回退就是回退，不夹带**。

- 设置页「省电模型」下面多一行「省电档思考」：留空 = 跟 agent 设置，预设同上，也支持自定义（失焦/回车保存）。
- 验收：把两条断言并进已有的 `accept-model-tier` 项（套件仍是 **34 项**）——
  默认轮请求体 `reasoning_effort=xhigh`（自定义值原样传）；切省电档后带 `minimal`；
  `no_tools` 回退时思考值跟着回主档。
