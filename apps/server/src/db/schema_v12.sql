-- schema v12（v0.20.0）：外部 agent 通道
--
-- ★ 设计定稿见 docs/design/DESIGN-v0.20-external-draft.md v2.5（§2.1 / §2.5）。
--
--   这一版只有一张新表 + 两个加列（加列在 db/index.ts 的 ensureColumn 里）：
--     · external_keys         —— 外部 agent 的凭据（本文件）
--     · chat_members.joined_seq   —— 入群游标（INTEGER NOT NULL DEFAULT 0）
--     · cost_ledger.trigger_source —— 谁触发的那一轮（TEXT，NULL = 用户/本站自己）
--
--   ★ 为什么必须升版本（不是「加了可空列」这种废话）：
--     旧代码读到 sender_kind='agent' 但 agents 里没有 provider/model 的行会按托管 agent 算，
--     抽人、成本、摘要、反思全都会给出错误答案。新表 + 新身份语义 = 旧代码不认识的世界。
--
--   ★ key 只存 sha256 与前缀，明文只在创建响应里出现一次（§3.1）。
--     撤销是软撤销（revoked_at 非 NULL），不物理删——`agent_gone` 这个 reason 才能被验到。

CREATE TABLE IF NOT EXISTS external_keys (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  -- 给人看的备注名（「DSH 桌面」「笔记本」），可以为空
  name TEXT,
  -- sha256(完整 key) 的 hex；明文不落库
  key_hash TEXT NOT NULL UNIQUE,
  -- pk_ext_ + 随机段前 6 位，给日志/界面认出「是哪把」
  key_prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  -- 非 NULL = 已撤销；不物理删，留证据
  revoked_at INTEGER,
  -- 'manual'（人工撤销）/ 'agent_deleted'（删 agent 时软撤销）
  revoked_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_external_keys_agent ON external_keys(agent_id);
-- 活着（未撤销）的 key 才参与校验，按 agent 找活钥匙是热路径
CREATE INDEX IF NOT EXISTS idx_external_keys_live ON external_keys(agent_id) WHERE revoked_at IS NULL;
