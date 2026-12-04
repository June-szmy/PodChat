-- podchat schema v4（缓存计价 + 库血统）
-- 幂等：v4 只有「加列」，SQLite 的 ALTER TABLE ADD COLUMN 不幂等，
-- 所以真加列在 db/index.ts 的 ensureColumn() 里做（先查 pragma 再决定加不加），
-- 这个文件只放**新表**。
--
-- Created by Zhili
-- Executive Produced by June

-- 库血统：以后用户报 bug，第一个问题就是「你这库是哪版建的、哪版设计」
-- 放在 settings 里不够（settings 会被用户清），单独一张表留最早和最晚两条记录。
CREATE TABLE IF NOT EXISTS db_lineage (
  key TEXT PRIMARY KEY,
  value TEXT
);
