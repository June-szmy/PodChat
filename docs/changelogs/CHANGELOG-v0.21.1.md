# CHANGELOG v0.21.1 —— 补三个洞（视觉能力可写 / 成本重置 / 审计可读）

> 日期：2026-11-23
> 前置：v0.21.0（识图四档 + 工具预算去硬顶，见 `CHANGELOG-v0.21.0.md`）
> 验收：`accept-vision-modes` 47 → **53 项**、`accept-cost` 42 → **52 项**；全量 **63 套 / 2044 项**。
> schema 不变（仍是 v10）。

这一版全是六月用起来之后当场看出来的问题，没有一个是新功能。

---

## ① `supports_vision` 只做了「读」，没做「写」——识图 self 档等于没上线

**症状**：设置 → 识图选「agent 自己看」，预检报「这 4 个 agent 会回退（no_vision_vlm）」，
可这四个模型明明都能识图。

**根因**（两个洞叠在一起）：

1. `/api/prices` 的 PUT **没转发** `supports_vision` / `supports_tools` / `max_output`
   —— `upsertPrice()` 从 v0.9 起就支持这几列，路由层把它们丢了。所以连手调 API 都写不进去。
2. `upsertPrice()` 的 UPDATE **无条件**把 `context_window / max_output / supports_tools / supports_vision`
   写成 `input.x ?? null`。于是「只改价」的调用会把已经勾好的能力**清成 NULL**。
   这条比缺写入口更阴：光补 UI，用户改一次价勾选就没了。

**修法**：

- 路由转发三列，用 `flag()` / `num()` 区分「没传（undefined = 不动）」和「显式 null（= 清成未知）」；
- `upsertPrice()` 改成**按字段条件更新**：只有 `!== undefined` 才写；
- 设置 → Agent 加「视觉：未知 / 支持 / 不支持」三态（写 `models.supports_vision`）；
  未知 = 按不支持处理（保守；勾错成「支持」会让模型编造「我看到了」，所以默认不猜）；
- live 库把 deepseek-flash / qwen4-max / gemini-4-neon / claude-sonnet-5.5 勾成支持，预检表已空。

**新增 6 条断言**（`accept-vision-modes`）：

| # | 断言 |
|---|---|
| 1 | `PUT /api/prices` 能存 `supports_vision` |
| 2 | 读回来是 1（没被别的字段顺手清成 NULL） |
| 3 | **只改价不会清掉 `supports_vision`**（回归老 UPDATE） |
| 4 | 预检立刻把它从「会回退」里拿掉 |
| 5 | 勾上之后请求体真的带 image part（images=1） |
| 6 | 设成 `null`（未知）→ 又回到「会回退」 |

---

## ② 成本页加「重置」

- `POST /api/cost/reset`，body 必须 `{confirm:true}`，否则 400（防误触/脚本手滑）；
  返回 `{ok, removed}`。
- **只删 `cost_ledger`**。不动的四样（写进接口注释，也在界面上说了）：
  `messages.usage_json`（每条消息自己那次调用的用量）、`sessions.stats_json`（会话累计，预算闸读它）、
  `models` 价目表、`vision_cache`（缓存统计的「累计花费」是另一份数）。
- 设置页成本标题栏加「重置」：**点两下确认**（不用弹窗打断），旁边有「取消」。
  tooltip 写清「只清账本，其余不动」。

**新增 10 条断言**（`accept-cost`），重点是阴性：

- 不带 confirm → 400；
- 清完 `totalCost=0 / calls=0 / byKind·byModel·byChat 全空`；
- **消息上的 usage 还在**、价目表还在、消息条数没变；
- 清完再花一次还能正常记账（表没写坏）。

---

## ③ 文件审计的「谁」显示的是 ULID

- 原来 `<td>{r.agentId}</td>` —— 一串 `01M847…`，人认不出是哪个 agent。
- 现在：`whoLabel()` 翻成名字 + **后 6 位短码**；查不到（agent 已删）写「已删除的 agent」+ 短码；
  `user` 写「用户」；`title` 仍是完整 id（要复制时能拿到）。

---

## 诚实边界

1. **视觉能力靠手勾**，没有「测试按钮」验证模型真的读得懂（设计稿 §8.2 的 v1.1 项仍未做）。
   勾错成「支持」的风险写进 `KNOWN-ISSUES`。
2. **成本重置不可撤销**，也不区分时间范围（要「只清 30 天前」得另做）。
   清完之后历史消息上的用量角标仍在 —— 面板和消息角标从此对不上，这是设计（两份数据）。
3. 审计的短码冲突概率：后 6 位在单机几百个 agent 里基本不撞；真撞了两行都显示同一个短码，
   悬停的完整 id 仍能区分。
