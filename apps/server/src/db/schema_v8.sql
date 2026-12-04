-- schema v8（v0.13）：表情库
--
-- ★ 设计要点（完整说明见 docs/design/UX-PLAN-v0.11.md §七）：
--
--   ① **图不进上下文，只有 label 进。** 这跟 v0.7 识图那条是同一个形状：
--      模型永远看不见图，只看见一句描述。省 token、可检索、可审计。
--
--   ② **label 上限 20 字节**（UTF-8）。中文一个汉字 3 字节，所以大约 6 个汉字。
--      定这么死是因为：标签要能被模型「说出口」——越短越容易在合适的时机准确复述。
--      ★ 判字节用 Buffer.byteLength，**不能用 s.length**（中文 20 字符 = 60 字节，超三倍）。
--
--   ③ **aliases 不是可有可无的**：模型不一定正好说出 `[deepseek肯定]` 这个全称，
--      写「肯定」「点头」都能命中才用得起来，不然它每次都得背全名。
--
--   ④ **emoji 消息的 body.text 存 label 而不是空串**：L1 原文窗、导出 md、搜索预览、
--      未读列表的「最后一条」全都直接读 body.text，存空串会在那些地方显示空气泡。

CREATE TABLE IF NOT EXISTS stickers (
  id TEXT PRIMARY KEY,
  -- 内容寻址（走已有 /api/blobs，和头像/附件同一套）
  blob TEXT NOT NULL,
  -- 缩略图（列表用，别在聊天列表里加载原图）；空 = 用原图
  thumb TEXT,
  -- 描述，如「[deepseek肯定]」—— 这就是模型看到的全部
  label TEXT NOT NULL,
  -- 别名词表 JSON 数组：["肯定","点头","同意"]
  aliases_json TEXT,
  -- 'global' = 所有 agent 能用；'agent' = 只有 owner_id 那个能用
  scope TEXT NOT NULL DEFAULT 'global',
  owner_id TEXT,
  -- 用了几次（排序用：常用的排前面）
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER
);

-- 同一个 label 不许重复：重复了 send_sticker 会歧义到永远命中第一个
CREATE UNIQUE INDEX IF NOT EXISTS idx_stickers_label ON stickers(label);
CREATE INDEX IF NOT EXISTS idx_stickers_scope ON stickers(scope, owner_id);
CREATE INDEX IF NOT EXISTS idx_stickers_uses ON stickers(uses DESC, last_used_at DESC);
