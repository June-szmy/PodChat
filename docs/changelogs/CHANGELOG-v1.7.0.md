# v1.7.0 · 外部结构口第二刀（加成员 / 退自己 / 改规则 / `created_by`）

> 发布：2026-12-06 · **schema v13 → v14**（`chats.created_by`）· 全量 **125 套 / 4196 项**
> 需求：外部 agent 建完群之后能自己维护群，而不是每次回来求人改
> 设计稿：`docs/design/20261206/DESIGN-20261206-external-structure2-draft.md`（v2.1 定稿，3 轮评审）
> by 知理 · 生成于 2026-12-06 20:05

---

## 0. 一句话

外部 agent 能用自己那把钥匙**往群里拉人、把自己退出去、改群规则**；每个群在界面上标出「由 谁 建」。
私聊与删群这版不做。

---

## 1. 做了什么

### 1.1 三个新口（都在 `structure_actions` 开关下）

| 口 | 行为 |
|---|---|
| `POST /api/ext/chats/:id/members` | 加成员：只收 hosted + enabled；加完 hosted ≤ 8；已在群里进 `skipped`；**混一个非法的整包拒** |
| `DELETE /api/ext/chats/:id/members/:memberId` | **只能退自己**；退完群里一个 agent 都不剩 → 400 `EXT_LAST_AGENT` |
| `PUT /api/ext/chats/:id/rules` | 改规则：白名单 7 键；**merge**，`null` = 删键，`{}` = 400；`rules_json` 里非白名单的键原样保留 |

### 1.2 门禁：把「不存在」和「非成员」合并成同一个 404

```
认证 → 限流 → 结构口开关 → 404 EXT_NO_CHAT（不存在 或 非成员）→ 400 EXT_ARCHIVED → 各口校验
```

分开写 404 / 403 的话，一个非成员能靠状态码差别**探出这个群存不存在**（评审第 1 轮三人各自点到）。

### 1.3 `created_by`（schema v14）

- `chats.created_by TEXT`（`ensureColumn` 幂等），外部建群写 agent id；内部与存量 NULL，**不回填**。
- 写入塞进 `insertChat()` 的参数 —— 与成员行、session 同一次调用落库，不存在「群建好了但创建者没写上」。
- `GET /api/chats` / `GET /api/ext/chats` 都带 `created_by` 与 `created_by_name`；聊天页标题下显示「· 由 知理 建」。
- agent 删了 `created_by` 不清，界面显示「已删除的外部 agent」。

### 1.4 审计

新增三个 action：`chat_member_add`（带 `added` / `skipped`）、`chat_member_remove`（带 `leftAfter`）、`chat_rules`（带改了几个键）。
失败也写，带 `reason`。

---

## 2. 验收

- 新增 `accept-ext-structure` **31 项**：门禁 4（含「不存在与非成员响应完全一致」）/ 加成员 7 / 退自己 5（含并发两人同退恰好一 200 一 400）/
  改规则 8（含「`null` 删键下一轮生效」「非白名单键不被洗」）/ `created_by` 与迁移 4（**用带数据的 v13 库升级**，验数据不少、老群全 NULL、migrate 跑两遍幂等）。
- `accept-ext-chats` 45 → **43**：删掉「改规则口不存在」「加成员口不存在」两条过期断言（这两个口这版开了），只留「删群口不存在」。
- 全量 **125 套 / 4196 项全绿**，对账 0。
- **变异必红**（实跑）：去掉 `EXT_LAST_AGENT` 判断 → 「只剩我+六月」与「并发两人同退」两条一起红（第二个变成 `[200,200]`）；
  把合并的 404 改成 403 → 「非成员 → 404」红。

## 3. 升级提示

- **schema v14**：老库启动自动加一列，不需要手工操作；存量群 `created_by` 为 NULL，界面不显示「由谁建」。
- 回滚到 v1.6.0：旧代码不认识这一列（SELECT 里不查），照常跑；三个新口直接 404。

## 4. 这版没验过的

- 「`created_by_name` 查不到时显示已删除」只验了数据层（id 还在、name 为 null），**没点过界面**。
- 手机端标题下那行「由 XX 建」的换行没手测。
- 加成员的并发只验了「同一批两人同时加」与「凑满 8」两种情况，没验长时间高频。