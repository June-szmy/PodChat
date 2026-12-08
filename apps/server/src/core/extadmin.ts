// 外部 agent 的 L3 辅助管理：门控 / 聚合统计 / 笔记幂等（v1.1）
//
// 三个函数都是**纯判定或纯查询**，被 `api/ext.ts` 的两个路由调用。
// 拆出来是因为：门控要能被「双检」复用两次（进路由一次、写之前再一次），
// 统计要能被验收脚本直接断言字段（而不是靠 HTTP 反序列化去猜形状）。
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { chatRules, getAgent, getChat, listMembers } from './repo.js';
import { EXT_FINAL_SQL, getExternalSettings } from './external.js';

/**
 * ★★ v1.1：L3 辅助管理的门控 —— **全局 ∧ 本群**，两级都为真才放行。
 *
 *   | 全局 allow_admin | 本群 external_admin | 结果 |
 *   |---|---|---|
 *   | 关 | 任意 | 拒（`admin_off_global`）|
 *   | 开 | 关 | 拒（`admin_off_chat`）|
 *   | 开 | 开 | 放行 |
 *
 *   ★ 为什么两级都要：只给全局 → 「这个群不想让外部 agent 写笔记」没法单独关；
 *     只给群级 → 出事了没有总闸能一次全关。两级布尔是最小的够用模型。
 *   ★ **每次调用都现读**（不缓存）：权限变化必须立刻生效。双检也靠这一点 ——
 *     校验通过后、写之前再调一次，读到的是最新状态。
 */
export function adminGate(chatId: string): { ok: true } | { ok: false; reason: 'admin_off_global' | 'admin_off_chat' } {
  const settings = getExternalSettings();
  if (!settings.allowAdmin) return { ok: false, reason: 'admin_off_global' };
  const chat = getChat(chatId);
  if (!chat) return { ok: false, reason: 'admin_off_chat' };
  if (!chatRules(chat).external_admin) return { ok: false, reason: 'admin_off_chat' };
  return { ok: true };
}

export interface ChatStats {
  messages: {
    total: number;
    byKind: Record<string, number>;
    perDay: { date: string; n: number }[];
  };
  speakers: { agentId: string; name: string; count: number }[];
  rounds: { user: number; external: number; auto: number };
  cost: { total: number; byModel: { model: string; tokensIn: number; tokensOut: number; cost: number }[]; unpriced: boolean };
  members: { hosted: number; external: number };
}

/**
 * ★★ v1.1：本群最近 N 天的**聚合统计**（只回数字，不回原文）。
 *
 *   ★ `cost` 直接从 `cost_ledger` 汇（那是账本真源），不重算 `session.stats_json` ——
 *     后者只描述「当前这段」，跨天统计会漏掉旧段。
 *   ★ `unpriced`：账本里有 `cost IS NULL` 的行就为真 —— 「算不出钱」不能显示成「免费」。
 *   ★ `rounds` 按 `cost_ledger.trigger_source` 分三类，和成本页的口径一致
 *     （`external:*` = 外部触发、NULL = 用户/本站、`auto` = 自动接力）。
 */
export function chatStats(chatId: string, days: number): ChatStats {
  const db = getDb();
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  /**
   * ★ v1.8：统计**不算未定稿**。一轮开始就落的 `queued/streaming` 占位（正文为空）如果算进去，
   *   「消息量」「按天分桶」「谁说得最多」三个数会一起虚高（评审三人指到同一处）。
   *   状态 SQL 从 `core/external.ts` 派生，别在这里另写一份。
   */
  const FINAL = EXT_FINAL_SQL;

  // --- 消息量 ---
  const kinds = db
    .prepare(`SELECT kind, COUNT(*) AS n FROM messages WHERE chat_id=? AND deleted=0 AND created_at>=? AND ${FINAL} GROUP BY kind`)
    .all(chatId, since) as unknown as { kind: string; n: number }[];
  const byKind: Record<string, number> = {};
  let total = 0;
  for (const r of kinds) {
    byKind[r.kind] = r.n;
    total += r.n;
  }

  /**
   * 按天分桶。
   * ★ 用 SQLite 的 `date(created_at/1000,'unixepoch','localtime')` —— 在库里做比拉回来再算省内存，
   *   而且和「本地自然日」口径一致（用户看的是本地日期，不是 UTC）。
   */
  const perDay = db
    .prepare(
      `SELECT date(created_at/1000, 'unixepoch', 'localtime') AS d, COUNT(*) AS n
         FROM messages WHERE chat_id=? AND deleted=0 AND created_at>=? AND ${FINAL}
        GROUP BY d ORDER BY d`,
    )
    .all(chatId, since) as unknown as { d: string; n: number }[];

  // --- 谁说得最多（只算 agent 的正文）---
  const speakerRows = db
    .prepare(
      `SELECT sender_id AS id, COUNT(*) AS n FROM messages
        WHERE chat_id=? AND deleted=0 AND created_at>=? AND sender_kind='agent' AND kind='text' AND sender_id IS NOT NULL AND ${FINAL}
        GROUP BY sender_id ORDER BY n DESC LIMIT 20`,
    )
    .all(chatId, since) as unknown as { id: string; n: number }[];
  const speakers = speakerRows.map((r) => ({
    agentId: r.id,
    name: getAgent(r.id)?.name ?? '(已删除)',
    count: r.n,
  }));

  // --- 轮次来源 ---
  const roundRows = db
    .prepare(
      `SELECT CASE WHEN trigger_source IS NULL THEN 'user'
                   WHEN trigger_source LIKE 'external:%' THEN 'external'
                   ELSE trigger_source END AS src,
              COUNT(*) AS n
         FROM cost_ledger WHERE chat_id=? AND at>=? GROUP BY src`,
    )
    .all(chatId, since) as unknown as { src: string; n: number }[];
  const rounds = { user: 0, external: 0, auto: 0 };
  for (const r of roundRows) {
    if (r.src === 'user') rounds.user += r.n;
    else if (r.src === 'external') rounds.external += r.n;
    else rounds.auto += r.n;
  }

  // --- 成本 ---
  const costRows = db
    .prepare(
      `SELECT model_id AS model, SUM(tokens_in) AS tin, SUM(tokens_out) AS tout, SUM(cost) AS c,
              SUM(CASE WHEN cost IS NULL THEN 1 ELSE 0 END) AS unpriced_n
         FROM cost_ledger WHERE chat_id=? AND at>=?
        GROUP BY model_id`,
    )
    .all(chatId, since) as unknown as { model: string; tin: number; tout: number; c: number | null; unpriced_n: number }[];

  let costTotal = 0;
  let unpriced = false;
  const byModel = costRows.map((r) => {
    if (r.unpriced_n > 0 || r.c === null) unpriced = true;
    const c = r.c ?? 0;
    costTotal += c;
    return { model: r.model ?? '(未知)', tokensIn: r.tin ?? 0, tokensOut: r.tout ?? 0, cost: c };
  });

  // --- 成员构成 ---
  const memberIds = listMembers(chatId);
  let hosted = 0;
  let external = 0;
  for (const id of memberIds) {
    const ag = getAgent(id);
    if (!ag) continue;
    if (ag.kind === 'external') external += 1;
    else hosted += 1;
  }

  return {
    messages: { total, byKind, perDay: perDay.map((r) => ({ date: r.d, n: r.n })) },
    speakers,
    rounds,
    cost: { total: Number(costTotal.toFixed(6)), byModel, unpriced },
    members: { hosted, external },
  };
}

/**
 * ★★ v1.1：外部笔记的幂等查找 —— **独立窗口**。
 *
 *   ★ 为什么不复用 `findDedupedExternalMessage`：那个是在**最近 200 条任意外部消息**里找。
 *     而笔记是低频的 —— 一个话多的外部 agent 发 200 条消息就把它自己的笔记顶出窗口，
 *     于是重试会写重。这里只在 `systemKind='external_note'` 里找，不受发言量影响。
 */
export function findExternalNote(chatId: string, agentId: string, clientMsgId: string): { id: string; session_id: string } | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, session_id, body_json FROM messages
        WHERE chat_id=? AND sender_id=? AND deleted=0 AND kind='system_note'
        ORDER BY seq DESC LIMIT 100`,
    )
    .all(chatId, agentId) as unknown as { id: string; session_id: string; body_json: string }[];
  for (const r of row) {
    try {
      const body = JSON.parse(r.body_json) as { systemKind?: string; clientMsgId?: string };
      if (body.systemKind === 'external_note' && body.clientMsgId === clientMsgId) return { id: r.id, session_id: r.session_id };
    } catch {
      /* 坏行跳过 */
    }
  }
  return null;
}
