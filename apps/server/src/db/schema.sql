-- podchat schema v1（对齐 DESIGN.md §4）
-- P0 建全表（避免 P1/P2 再迁移），只启用 P0 需要的部分。
-- 注意：messages_fts / memories_fts 用 trigram；2 字中文查询会返回空，
--       检索必须走 FTS(>=3字) + LIKE(2字) 双路（DESIGN §8.4.1）。

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER NOT NULL
);

-- 供应商（一条 = 一个可用的端点 + 一把 key，加密存）
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  kind TEXT NOT NULL,              -- mock | openai-compat | anthropic | gemini | ollama | custom
  base_url TEXT NOT NULL,
  api_key_enc BLOB,                -- 信封加密后的密文（NULL = 不需要 key）
  key_dek_enc BLOB,                -- 被 KEK 包裹的 DEK
  extra_json TEXT,
  created_at INTEGER, updated_at INTEGER
);

-- 模型目录
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  provider_id TEXT REFERENCES providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  display_name TEXT,
  context_window INTEGER,
  max_output INTEGER,
  supports_tools INTEGER DEFAULT 0,
  supports_vision INTEGER DEFAULT 0,
  supports_video INTEGER NOT NULL DEFAULT 0,
  price_in REAL, price_out REAL,
  UNIQUE(provider_id, model_id)
);

-- Agent
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  handle TEXT UNIQUE,
  avatar_blob TEXT,
  avatar_thumb_blob TEXT,
  avatar_focus TEXT,
  accent_color TEXT,
  persona TEXT NOT NULL,
  persona_extra_json TEXT,
  kind TEXT NOT NULL DEFAULT 'hosted',
  provider_id TEXT,
  model_id TEXT,
  params_json TEXT,
  memory_policy_json TEXT,
  speak_weight REAL DEFAULT 1.0,
  last_spoke_at INTEGER,
  enabled INTEGER DEFAULT 1,
  created_at INTEGER
);

-- 会话容器
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- dm | group
  title TEXT,
  avatar_blob TEXT,
  avatar_thumb_blob TEXT,
  rules_json TEXT,
  shared_memory_json TEXT,
  pinned_json TEXT,
  archived INTEGER DEFAULT 0,
  created_at INTEGER, updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS chat_members (
  chat_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  role TEXT,
  joined_at INTEGER, left_at INTEGER,
  PRIMARY KEY(chat_id, member_id)
);

-- 会话实例
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL,            -- active | archived
  started_at INTEGER, ended_at INTEGER,
  summary TEXT,
  summary_until_seq INTEGER,
  forked_from TEXT,
  stats_json TEXT
);

-- 消息（append-only）
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sender_kind TEXT NOT NULL,       -- user | agent | system
  sender_id TEXT,
  kind TEXT NOT NULL,              -- text | pass | image | file | tool_call | tool_result |
                                   -- summary_marker | memory_op | system_note
  status TEXT NOT NULL DEFAULT 'done',  -- queued | streaming | done | error | interrupted | aborted
  attempt_idx INTEGER DEFAULT 0,
  round_token TEXT,
  body_json TEXT NOT NULL,
  usage_json TEXT,
  created_at INTEGER,
  completed_at INTEGER,            -- v15：agent 进入终态的时刻（NULL = 未完成 / 旧行，显示回退 created_at）
  deleted INTEGER DEFAULT 0,
  UNIQUE(chat_id, seq),
  UNIQUE(chat_id, round_token, sender_id, attempt_idx)
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_seq ON messages(chat_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);

-- 每个成员在每条 chat 的读游标
CREATE TABLE IF NOT EXISTS cursors (
  chat_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  last_read_seq INTEGER DEFAULT 0,
  notify_level TEXT DEFAULT 'all',
  PRIMARY KEY(chat_id, member_id)
);

-- 长期记忆
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,        -- agent | group | user
  owner_id TEXT NOT NULL,
  tier TEXT NOT NULL,              -- L3_core | L2_episodic | archival
  block TEXT,                      -- persona | user | relation | rules
  text TEXT NOT NULL,
  tags_json TEXT,
  importance REAL DEFAULT 0.5,
  provenance_json TEXT,
  source_kind TEXT,
  hits INTEGER DEFAULT 0, last_hit_at INTEGER,
  created_at INTEGER, updated_at INTEGER, superseded_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_memories_owner ON memories(owner_kind, owner_id, tier);

-- 记忆版本链与反思状态在 schema_v2.sql 里（幂等建表，老库跑一遍即升级）

-- 向量（P2a 不启用，表先建好）
CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id TEXT PRIMARY KEY,
  embedding_model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vec BLOB NOT NULL,
  embedded_at INTEGER
);

-- 设置与密文
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_enc BLOB,
  value_plain TEXT
);

-- 全文索引（trigram；2 字查询失效 → 双层兜底）
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize="trigram");
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tags, tokenize="trigram");
