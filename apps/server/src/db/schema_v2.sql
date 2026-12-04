-- podchat schema v2（P2a 记忆骨架）
-- 幂等：全部 IF NOT EXISTS；v1 的老库直接跑一遍即可升级
--
-- Created by Zhili
-- Executive Produced by June

-- 记忆版本链（core 编辑 / 记忆改写的 before/after）
CREATE TABLE IF NOT EXISTS memory_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_memory ON memory_revisions(memory_id, at DESC);

-- 反思状态（水位线 / 计数 / 每日预算）
CREATE TABLE IF NOT EXISTS reflect_state (
  chat_id TEXT PRIMARY KEY,
  reflected_upto_seq INTEGER DEFAULT 0,
  reflected_upto_message_id TEXT,
  turns_since INTEGER DEFAULT 0,
  tokens_since INTEGER DEFAULT 0,
  importance_since REAL DEFAULT 0,
  last_reflect_at INTEGER,
  daily_budget_used INTEGER DEFAULT 0,
  daily_budget_day TEXT
);
