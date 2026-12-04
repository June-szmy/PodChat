-- podchat schema v3（成本账本）
-- 幂等：IF NOT EXISTS；v1/v2 的老库直接跑一遍即可升级
--
-- 为什么要有这张表：`messages.usage_json` 只记得住「对话 turn」和「门控 pass」，
-- 而摘要、反思这两类后台调用根本不产消息 —— 它们的钱以前记在 session.stats_json 里，
-- 但没有地方按天 / 按模型 / 按种类聚合，成本面板就永远算不平。
--
-- Created by Zhili
-- Executive Produced by June

CREATE TABLE IF NOT EXISTS cost_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  -- chat | summary | reflect | other
  kind TEXT NOT NULL,
  chat_id TEXT,
  session_id TEXT,
  provider_id TEXT,
  model_id TEXT,
  tokens_in INTEGER DEFAULT 0,
  tokens_out INTEGER DEFAULT 0,
  -- 人民币（¥），按 models 表里「元/百万 token」的价目算出来；没配价就是 0
  cost REAL DEFAULT 0,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_cost_at ON cost_ledger(at DESC);
CREATE INDEX IF NOT EXISTS idx_cost_kind ON cost_ledger(kind, at DESC);
