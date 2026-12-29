-- v16：视频理解缓存与外部 Files API 句柄缓存（v1.21.0）

-- 1) 视频 VLM 描述缓存：四列复合主键 (blob_hash, provider_id, model_id, strategy)
CREATE TABLE IF NOT EXISTS video_cache (
  blob_hash    TEXT NOT NULL,
  provider_id  TEXT NOT NULL,
  model_id     TEXT NOT NULL,
  strategy     TEXT NOT NULL CHECK (strategy IN ('native','frames')),
  text         TEXT NOT NULL,
  tokens_in    INTEGER NOT NULL DEFAULT 0,
  tokens_out   INTEGER NOT NULL DEFAULT 0,
  cost         REAL NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_hit_at  INTEGER NOT NULL,
  hits         INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (blob_hash, provider_id, model_id, strategy)
);

CREATE INDEX IF NOT EXISTS idx_video_cache_at ON video_cache(last_hit_at);
CREATE INDEX IF NOT EXISTS idx_video_cache_hits ON video_cache(hits);

-- 2) 外部 Files API 远端文件句柄缓存（如 Gemini Files API 48h TTL）
CREATE TABLE IF NOT EXISTS video_provider_files (
  blob_hash    TEXT NOT NULL,
  provider_id  TEXT NOT NULL,
  file_uri     TEXT NOT NULL,
  file_name    TEXT NOT NULL,
  mime         TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  state        TEXT NOT NULL DEFAULT 'ACTIVE',
  uploaded_at  INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  PRIMARY KEY (blob_hash, provider_id)
);

CREATE INDEX IF NOT EXISTS idx_video_pfiles_exp ON video_provider_files(expires_at);
