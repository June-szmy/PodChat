-- v6：成本账本的「单价快照」（千问第四轮评审点出来的）
--
-- 问题：账本存的是算好的 `cost`，没存「当时用的单价」。
--   好处是改了价目不会重算历史（面板读的就是存下来的 cost，这点本来是对的）；
--   坏处是**再也没有任何证据能解释某条历史账为什么是那个数** ——
--   DESIGN §11.5 说「价目是当时的价」，可数据上根本没留着当时的价。
--
-- 所以补四列单价快照 + 一个版本号。历史行这三类列都是 NULL，UI 上标「早期记录无单价快照」，
-- 不许静默按现价回填 —— 那等于伪造证据。
--
-- 这四列用 index.ts 的 ensureColumn 加（SQLite 的 ALTER TABLE 不支持 IF NOT EXISTS，
-- 重复执行会抛 duplicate column，所以统一走 pragma 判断）。
-- 本文件只放注释和索引，保持「每个 schema 文件都能被 readSql 读到」这个形态。

CREATE INDEX IF NOT EXISTS idx_cost_model ON cost_ledger(model_id, at DESC);
