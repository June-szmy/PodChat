-- podchat schema v10（v0.14）：agent 文件能力
--
-- ★ 设计定稿见 docs/design/DESIGN-v0.14-files-draft2.md（第 4 版）。
--   这个文件只管**元数据与索引**；文件本体在磁盘上（data/files/…），不进库。
--
-- ★ 为什么要有 files 表而不是纯扫盘：
--   ① 配额要算得快（每次写盘都扫一遍 2000 个文件？不划算）
--   ② 软删/重建同名文件要能区分「第几代」（generation）
--   ③ FTS 分块要能定位回「哪个文件的哪几行」
--   ④ 审计要能回答「这个文件是谁写的、改过几次」
--
-- ★ files.path 存的是**归一化后的虚拟路径键**（小写 + 正斜杠），
--   展示用 display_path。理由：Windows 大小写不敏感，`Notes.md` 和 `notes.md`
--   是同一个文件，用原始大小写当唯一键会在配额/索引/审计三处各算一遍。
--
-- Created by Zhili
-- Executive Produced by June

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,              -- ulid；★ 路径只是属性，改名/重建都是新 id
  agent_id TEXT NOT NULL,           -- 'shared' 表示用户共享区（不属于任何 agent）
  path TEXT NOT NULL,               -- 归一化键（小写 + 正斜杠），唯一性靠它
  display_path TEXT NOT NULL,       -- 原样展示（大小写保持）
  generation INTEGER NOT NULL DEFAULT 1,
  size INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  hash TEXT,                        -- 内容 sha256 前 16 位（判断「改了没」用）
  encoding TEXT,                    -- utf-8 / gbk / binary
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER,
  UNIQUE(agent_id, path, generation)
);

CREATE INDEX IF NOT EXISTS idx_files_agent_path ON files(agent_id, path, generation);
CREATE INDEX IF NOT EXISTS idx_files_live ON files(agent_id, deleted);
CREATE INDEX IF NOT EXISTS idx_files_mtime ON files(agent_id, mtime);

-- 分块：每块 1~2KB / 约 200 行，带行号范围
CREATE TABLE IF NOT EXISTS file_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL,
  chunk_idx INTEGER NOT NULL,
  line_start INTEGER NOT NULL,
  line_end INTEGER NOT NULL,
  text TEXT NOT NULL,
  UNIQUE(file_id, chunk_idx)
);

CREATE INDEX IF NOT EXISTS idx_file_chunks_file ON file_chunks(file_id);

-- 全文索引（trigram，和 messages_fts / memories_fts 同一套分词）
-- ★ rowid 显式对齐 file_chunks.id，这样删块时能按 rowid 精确摘索引
CREATE VIRTUAL TABLE IF NOT EXISTS file_text_fts USING fts5(text, tokenize="trigram");
