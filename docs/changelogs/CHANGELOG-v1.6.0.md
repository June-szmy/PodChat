# v1.6.0 · 分档计价（长上下文溢价）

> 发布：2026-12-06 · **schema v12 → v13**（新表 `model_price_tiers` + `cost_ledger.tier_min_tokens`）· 全量 **124 套 / 4167 项**
> 需求方原话（2026-12-04 拍板「做」）：
> 「有些模型输入超过 N tokens 就换一档更贵的价（长上下文溢价）……现在长请求永远按便宜档记，账偏低」
> by 知理 · 生成于 2026-12-06 17:40

---

## 0. 一句话

价目表可以给一个模型配多档价：输入达到阈值就按那一档的价**整单**算；没有档的模型行为一个字不变。
账本记下每一笔命中的是哪一档，改价之后历史账照样解释得清。

---

## 1. 起因

`models` 只有一列 `price_in/price_out`，`costOf()` 直接乘。可不少家是「输入超 N tokens 就整单换贵档」——
**长请求永远按便宜档记，账偏低**，而且偏得最多的时候恰好是上下文最长的那些轮次（也是最贵的那些）。

---

## 2. 做了什么

### 2.1 表（schema v13）

```sql
CREATE TABLE IF NOT EXISTS model_price_tiers (
  id TEXT PRIMARY KEY,
  model_pk TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  min_tokens_in INTEGER NOT NULL CHECK (min_tokens_in > 0),
  price_in REAL NOT NULL,
  price_out REAL, price_cached REAL, price_cache_write REAL,
  UNIQUE(model_pk, min_tokens_in)
);
CREATE INDEX IF NOT EXISTS idx_tiers_model ON model_price_tiers(model_pk, min_tokens_in DESC);
```

- **没有档行 = 完全按 `models` 那几列**，存量行为不变。
- 档内某列为 NULL → 回落 `models` 对应列（不假装免费）。
- `min_tokens_in > 0`：0 档等于基础价，那种配置应该留在 `models` 里。
- 删模型 → 档位随 `ON DELETE CASCADE` 一起走（验收里有「没有孤儿档」那条）。

### 2.2 `priceOf()` 多一个入参

```ts
priceOf(providerId, modelId, tokensIn: number | null)
  → { in, out, cached, cacheWrite, tierMinTokens }
```

- **`tokensIn` 必传**（不是可选参数）：漏传不会报错，账会静默按便宜档记 —— 宁可编译期就红。
- **口径：与 `costOf` 的 `tokensIn` 是同一个数，含缓存命中部分。** 依据是 `costOf` 本来就用
  `tokensIn - cached` 算全价（说明入参含缓存），各家的门槛也按总输入算。
- 匹配：`min_tokens_in <= tokensIn` 里**最大**的一档（含等号）。
- 四个调用点：`costOf`（传）、`recordCost`（传 `tin`）、`costSummary.currentPrice`（传 `null`，它是「现价」不是单次价）、
  设置页回显（传 `null`）。

### 2.3 账本快照

- `cost_ledger` 加 `tier_min_tokens INTEGER`（`ensureColumn`，幂等）。
- **只记阈值，不记档位 id**：整组替换会重生成 id，记了必悬空。
- NULL 的二义性靠 `price_stamped` 分：`1` + NULL = 命中基础价；`0` = 升级前的早期账（不回填）。
- 顺手修掉一个老问题：`recordCost` 以前先 `priceOf` 取快照、再 `costOf` 内部又查一次价（两次之间改价会对不上）。
  现在抽出 `costFromPrice(p, …)`，**只查一次**。

### 2.4 设置页

价目表下方多一块「分档」：可加/删档，列分别是 `输入 ≥` / 档输入价 / 档输出价 / 档缓存价 / 档写缓存。
留空的列回落基础价。

`PUT /api/prices` 的 `tiers` 语义：**不传 = 不动**；`[]` = 清空；数组 = 整组替换。
值域不合法 → **400 `TIERS_INVALID`**，回执指出第几档哪个字段（不静默纠正）：
`min_tokens_in` 正整数且不重复；`price_in` 必填、`>= 0`（**0 是合法的免费档**）；其余三列给了就 `>= 0`。
**不做「只能越贵」的单调性拦截** —— 公式只看阈值不看价，挡了会拦掉批量折扣这类真实配置。

---

## 3. 验收

- 新增 `accept-price-tiers` **26 项**：无档=旧行为 / 恰等阈值含等号 / 差一 / 多档取最大 / 档内 NULL 回落 /
  缓存按总输入命中 / 快照写 `tier_min_tokens` 与档价 / 老账 `price_stamped=0` 不回填 / 改档价不改历史 /
  `tiers` 三态 / 重复阈值 400 / 四列负价 400 / `price_in=0` 放行 / 删模型级联删档 / 面板 `currentPrice` 用基础价且 `hasTiers` / 重启后档还在。
- 全量 **124 套 / 4167 项全绿**，`accept-count` 对账 0。
- **变异必红**（实跑两次）：
  - `min_tokens_in <= ?` 改成 `< ?` → 「恰等于阈值」立刻红；
  - 用 `tokensIn - cached` 去匹配 → 「缓存按总输入命中」立刻红。
- 顺带同步的既有断言：6 套「服务起来 schema 12」的断言、`accept-cost-fx` 的源码断言（`SCHEMA_VERSION = 13`）、
  `accept-portable` 的更新日志断言（要含当前版本）。
- 一次并行全量里 `accept-model-tier` 曾报 63/64，单跑与随后全量都 64/64 —— 未定位，记为并行下的偶发。

---

## 4. 升级提示

- **schema 13**：老库启动自动迁移（只建表 + 加一个可空列），不需要手工操作。
- 没配档的模型一分钱不变。配了档的模型，**只有之后的新调用**按档价算，历史账不动。
- 回滚到 v1.5.1：旧代码能打开 v13 库（不会拒开、也不会把版本号改小），但回滚期间新产生的账按基础价算、
  长请求会偏低 —— 这是回滚的已知代价，写进 `KNOWN-ISSUES.md`。

## 5. 这版没验过的

- 真·长上下文溢价模型的真实档位：本机价目表里没有配三档的真实模型，验收用的是造价目。
- 设置页多档的排布只做了桌面宽度；手机端的折叠与换行没手测。
- 「仍要新建」类交互不涉及本版；分档的保存是整组提交，没有做「只改一档」的增量接口。