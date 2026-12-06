-- schema v13（v1.6.0）：分档计价
--
-- 问题：有些模型「输入超过 N tokens 就整单换一档更贵的价」（长上下文溢价）。
-- 以前 `models` 只有一列 `price_in/price_out`，`costOf()` 直接乘 —— **长请求永远按便宜档记，账偏低**。
--
-- 设计（docs/plans/20261206/PLAN-20261206-v1.5.1-v1.6.md 批次 B）：
--   · 没有档行 = 完全按 `models` 那几列，存量行为一个字不变
--   · 匹配规则：取 `min_tokens_in <= tokensIn` 里**最大**的一档（含等号）
--   · 档内某列为 NULL → 回落 `models` 对应列（不假装免费）
--   · `min_tokens_in` 必须 > 0：0 档等于基础价，那种配置应该留在 `models` 里
--
-- ★ 建表全 IF NOT EXISTS：老库直接补即可。
-- ★ `cost_ledger.tier_min_tokens` 用 db/index.ts 的 ensureColumn 加（SQLite 的 ALTER TABLE
--   不支持 IF NOT EXISTS，重跑会炸）。
--
-- Created by Zhili
-- Executive Produced by June

CREATE TABLE IF NOT EXISTS model_price_tiers (
  id TEXT PRIMARY KEY,
  -- 指 models(id)：一个价目行只有一个 pk
  model_pk TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  -- 输入达到这个数才落进本档（含）
  min_tokens_in INTEGER NOT NULL CHECK (min_tokens_in > 0),
  -- 档内价（元/百万 token）；input 必填，其余为空则回落 models
  price_in REAL NOT NULL,
  price_out REAL,
  price_cached REAL,
  price_cache_write REAL,
  UNIQUE(model_pk, min_tokens_in)
);

-- 命中查询是「某模型里 min_tokens_in <= ? 的最大一档」，倒序索引正好
CREATE INDEX IF NOT EXISTS idx_tiers_model ON model_price_tiers(model_pk, min_tokens_in DESC);