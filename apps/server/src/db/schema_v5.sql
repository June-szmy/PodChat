-- v5：识图缓存（DESIGN §22.4，v0.7 新增）
--
-- 为什么单独建表而不是像 onebot-hub 那样存 JSON 文件：
--   podchat 已经有 SQLite 和迁移机制，存表能 SQL 查、能按时间清、不用整文件重写，
--   还能顺手记下这张图花了多少钱（成本面板 §11.5 要按用途聚合）。
--
-- ★ 缓存键是 (blob_hash, model_id) 两列，比 hub 多一个 model 维度。
--   hub 明确写了「切模型也不重看，同一张图换模型仍吃旧描述」——在它那儿没问题，
--   因为它只有一个默认识图模型；但在 podchat 里换更强的模型时，旧描述会永远不更新。
--   代价是换模型多花一遍钱，但那是用户主动换的。

CREATE TABLE IF NOT EXISTS vision_cache (
  blob_hash   TEXT NOT NULL,          -- blobs/ 下的内容哈希（内容寻址，就是 sha256）
  model_id    TEXT NOT NULL,
  provider_id TEXT,
  text        TEXT NOT NULL,          -- 描述正文
  tokens_in   INTEGER DEFAULT 0,
  tokens_out  INTEGER DEFAULT 0,
  cost        REAL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  last_hit_at INTEGER,
  hits        INTEGER DEFAULT 0,
  PRIMARY KEY (blob_hash, model_id)
);

CREATE INDEX IF NOT EXISTS idx_vision_cache_at ON vision_cache(created_at);
CREATE INDEX IF NOT EXISTS idx_vision_cache_hits ON vision_cache(hits DESC);
