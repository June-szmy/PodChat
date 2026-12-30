// 记忆：三层（L1 工作 / L2 情节 / L3 语义）+ 双路检索（DESIGN §8）
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { ftsLiteral } from './fts.js';
import { ulid } from './ulid.js';
import type { Agent } from './types.js';
import {
  CORE_LIMIT_DEFAULTS,
  coreLimit,
  readCoreLimits,
  type CoreBlock,
  type CoreLimitKey,
} from './core-limits.js';

export { coreLimit, type CoreBlock, type CoreLimitKey };

export type MemoryTier = 'L3_core' | 'L2_episodic' | 'archival';
export type OwnerKind = 'agent' | 'group' | 'user';

/**
 * L3 core 两块定义（v1.20.2：persona 已彻底剥离出 L3，回归 Agent 人设字段）。
 * 这里的 limit 为默认值，运行时上限一律动态读取 `readCoreLimits()`。
 */
export const CORE_BLOCKS: { block: CoreBlock; owner: 'agent'; description: string; limit: number }[] = [
  {
    block: 'relation',
    owner: 'agent',
    description: '关系沉淀：与用户及群成员之间的动态称呼、长期约定、共同梗、相处雷区与默契（随对话主动维护，新旧出入以新事实为准；严禁复述人设、系统提示词与用户资料卡，不记一次性流水）',
    limit: CORE_LIMIT_DEFAULTS.relation,
  },
  {
    block: 'rules',
    owner: 'agent',
    description: '纠偏守则：对话中被用户明确纠正、指导后形成的长期行为、输出与协作约束（随对话主动维护，冲突以最新纠偏为准；严禁复述人设与系统提示词已有约束）',
    limit: CORE_LIMIT_DEFAULTS.rules,
  },
];

export interface MemoryRow {
  id: string;
  owner_kind: OwnerKind;
  owner_id: string;
  tier: MemoryTier;
  block: CoreBlock | null;
  text: string;
  tags_json: string | null;
  importance: number;
  provenance_json: string | null;
  source_kind: 'said' | 'inferred' | 'imported' | null;
  hits: number;
  last_hit_at: number | null;
  created_at: number;
  updated_at: number;
  superseded_by: string | null;
}

export interface Memory {
  id: string;
  ownerKind: OwnerKind;
  ownerId: string;
  tier: MemoryTier;
  block: CoreBlock | null;
  text: string;
  tags: string[];
  importance: number;
  provenance: {
    sessionId?: string;
    messageId?: string;
    speaker?: string;
    quoted?: string;
    /**
     * ★★ v1.1：反思洞察的「凭什么」——引用编号。
     *
     *   以前这串编号被**直接拼进 `text`**（`（because of 1,2,4）`），于是：
     *     · 每次 `memory_search` 都把这段调试串带出来（小嘎实测「五条命中里三行是这种噪音」）；
     *     · 它进了 FTS 索引，搜「because」能命中一堆；
     *     · 它进了摘要 / 导出 / 上下文，占 token 还不携带任何信息。
     *   编号只在**生成那一刻**有意义（指回那次的聊天记录编号），事后毫无用处。
     *   现在存这里 —— 结构化、可查、不污染正文。
     */
    because?: number[];
  } | null;
  sourceKind: 'said' | 'inferred' | 'imported' | null;
  hits: number;
  lastHitAt: number | null;
  createdAt: number;
  updatedAt: number;
  supersededBy: string | null;
}

function toMemory(r: MemoryRow): Memory {
  return {
    id: r.id,
    ownerKind: r.owner_kind,
    ownerId: r.owner_id,
    tier: r.tier,
    block: r.block,
    text: r.text,
    tags: r.tags_json ? (JSON.parse(r.tags_json) as string[]) : [],
    importance: r.importance,
    provenance: r.provenance_json ? (JSON.parse(r.provenance_json) as Memory['provenance']) : null,
    sourceKind: r.source_kind,
    hits: r.hits,
    lastHitAt: r.last_hit_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    supersededBy: r.superseded_by,
  };
}

// ---------------------------------------------------------------- L3 core 块

/** 读某 agent 的 L3 core 两块（relation / rules），绝不做读时截断 */
export function readCoreBlocks(
  agent: Agent,
): {
  block: CoreBlock;
  owner: 'agent';
  text: string;
  limit: number;
  disabled: boolean;
  overLimit: boolean;
  description: string;
}[] {
  const db = getDb();
  const limits = readCoreLimits();
  return CORE_BLOCKS.map((def) => {
    const row = db
      .prepare("SELECT * FROM memories WHERE owner_kind='agent' AND owner_id=? AND tier='L3_core' AND block=? AND superseded_by IS NULL")
      .get(agent.id, def.block) as unknown as MemoryRow | undefined;
    const text = row?.text ?? '';
    const limit = limits[def.block];
    const disabled = limit === 0;
    const overLimit = limit > 0 && text.length > limit;
    return {
      block: def.block,
      owner: def.owner,
      text,
      limit,
      disabled,
      overLimit,
      description: def.description,
    };
  });
}

/**
 * ★★ v1.2（DESIGN-20261203-v1.2 §3.3）：**字面检索**（`memory_grep` 的实现）。
 *
 * 和 `retrieve()` 的根本区别：
 *   · 只跑一条 `LIKE`，**不切词、不跑 FTS、不做 RRF 融合**
 *   · 排序按 `created_at DESC`（新的在前），不按 score
 *   · 命中即命中 —— 没有「语义沾边」这种人话
 *
 * ★★ **隔离边界（第 3 轮评审 3/3 抓的设计洞）**：
 *   必须按 `owner_kind + owner_id` 过滤，**只查自己的**。
 *   依据：`listMemories()`（上面 `:468`）与 `runLike()`（`:647`）的每条读路径都带 owner 条件，
 *   `retrieve()` 从签名到 SQL 全程按 owner 过滤 —— 全库**没有任何跨 agent 读记忆的路径**。
 *   照「全库」实现会直接泄漏别人的记忆（实测 `because of` 的 11 条分属小白 6 / 千问 5）。
 *
 * @param pattern 字面子串（`%` `_` `\` 会被转义成字面量，不是通配符）
 * @returns 命中的记忆（新的在前）+ 这个 owner 的活记忆总数
 */
export function grepMemories(
  ownerKind: OwnerKind,
  ownerId: string,
  pattern: string,
  opts: { limit?: number } = {},
): { hits: Memory[]; total: number; matched: number } {
  const raw = String(pattern ?? '');
  /** ★ 空 pattern 一律拒绝：LIKE '%%' 会命中全表，把上下文挤爆 */
  if (!raw.trim()) return { hits: [], total: 0, matched: 0 };

  const db = getDb();
  const limit = Math.max(1, Math.min(100, Math.floor(Number(opts.limit ?? 20)) || 20));

  /**
   * ★★ 转义必须和 `runLike()` 一致（`memory.ts:646` 那边修过同一个 bug）：
   *   直接 `%${term}%` 会让「50%」变成「以 50 开头」、「a_b」的 `_` 变单字通配 ——
   *   参数化挡住了注入，但没挡住**通配符**，命中面被悄悄放大。
   */
  const like = `%${raw.replace(/[\\%_]/g, '\\$&')}%`;

  const total = (
    db
      .prepare('SELECT COUNT(*) AS c FROM memories WHERE owner_kind=? AND owner_id=? AND superseded_by IS NULL')
      .get(ownerKind, ownerId) as unknown as { c: number }
  ).c;

  const matched = (
    db
      .prepare(
        "SELECT COUNT(*) AS c FROM memories WHERE owner_kind=? AND owner_id=? AND superseded_by IS NULL AND text LIKE ? ESCAPE '\\'",
      )
      .get(ownerKind, ownerId, like) as unknown as { c: number }
  ).c;

  const rows = db
    .prepare(
      "SELECT * FROM memories WHERE owner_kind=? AND owner_id=? AND superseded_by IS NULL AND text LIKE ? ESCAPE '\\' ORDER BY created_at DESC, id DESC LIMIT ?",
    )
    .all(ownerKind, ownerId, like, limit) as unknown as MemoryRow[];

  return { hits: rows.map(toMemory), total, matched };
}

/**
 * 重写一个 L3 core 块（memory_rethink 语义：整块替换，不是追加）。
 * ★ v1.20.2：动态读取上限；limit===0 禁用态拒错不删存量；超限报错不截断原文不动。
 */
export function writeCoreBlock(
  agentId: string,
  block: CoreBlock,
  text: string,
  opts: { by: 'agent' | 'user'; reason?: string; sessionId?: string } = { by: 'agent' },
): { ok: boolean; error?: string; memory?: Memory } {
  if ((block as string) === 'persona') {
    return { ok: false, error: 'persona 已归属 Agent 人设字段，请改用 PUT /api/agents/:id 修改' };
  }
  const def = CORE_BLOCKS.find((d) => d.block === block);
  if (!def) return { ok: false, error: `未知的 core 块：${block}` };
  const limit = coreLimit(block);
  if (limit === 0) {
    return { ok: false, error: `L3 块 ${block} 已禁用（上限为 0），无法写入` };
  }
  if (text.length > limit) {
    return { ok: false, error: `超出 ${limit} 字上限（当前 ${text.length} 字），请压缩后再写` };
  }

  const db = getDb();
  const existing = db
    .prepare("SELECT * FROM memories WHERE owner_kind='agent' AND owner_id=? AND tier='L3_core' AND block=? AND superseded_by IS NULL")
    .get(agentId, block) as unknown as MemoryRow | undefined;

  const now = Date.now();
  if (existing) {
    // 留 diff（revisions 表），再原地替换
    db.prepare('INSERT INTO memory_revisions (memory_id,before,after,reason,at) VALUES (?,?,?,?,?)').run(
      existing.id,
      existing.text,
      text,
      opts.reason ?? '',
      now,
    );
    db.prepare('UPDATE memories SET text=?, updated_at=? WHERE id=?').run(text, now, existing.id);
    /** ★ v0.21.21：core 块改写时 FTS 也要跟着换（以前只动 memories，索引里还是旧文本） */
    db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').run(existing.id);
    db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)').run(
      existing.id,
      text,
      ['core', block].join(' '),
    );
    const row = db.prepare('SELECT * FROM memories WHERE id=?').get(existing.id) as unknown as MemoryRow;
    return { ok: true, memory: toMemory(row) };
  }
  const id = ulid();
  db.prepare(
    `INSERT INTO memories (id,owner_kind,owner_id,tier,block,text,tags_json,importance,provenance_json,source_kind,hits,last_hit_at,created_at,updated_at,superseded_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,0,NULL,?,?,NULL)`,
  ).run(
    id,
    'agent',
    agentId,
    'L3_core',
    block,
    text,
    JSON.stringify(['core', block]),
    0.8,
    opts.sessionId ? JSON.stringify({ sessionId: opts.sessionId }) : null,
    'said',
    now,
    now,
  );
  /**
   * ★ v0.21.21（评审 D 批）：**core 块也要进 FTS**。
   *   以前 `writeCoreBlock()` 只写 `memories`，`memories_fts` 里永远没有这几行 ——
   *   于是「rules 里写过的规矩」在 FTS 那条腿上永远搜不到（只能靠 LIKE 全表扫）。
   *   同 `insertMemory()` 一个口径：tags 走 `tags.join(' ')`。
   */
  db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)').run(id, text, ['core', block].join(' '));
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(id) as unknown as MemoryRow;
  return { ok: true, memory: toMemory(row) };
}

/** 回滚 core 块到上一版（DESIGN §8.1 护栏 3；v1.20.2：禁用检查 + 正文 + revisions + FTS 同入单事务） */
export function rollbackCoreBlock(agentId: string, block: CoreBlock): { ok: boolean; error?: string; text?: string } {
  const def = CORE_BLOCKS.find((d) => d.block === block);
  if (!def) return { ok: false, error: `未知的 core 块：${block}` };
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (coreLimit(block) === 0) {
      db.exec('ROLLBACK');
      return { ok: false, error: `L3 块 ${block} 已禁用（上限为 0），无法回滚` };
    }
    const mem = db
      .prepare("SELECT * FROM memories WHERE owner_kind='agent' AND owner_id=? AND tier='L3_core' AND block=? AND superseded_by IS NULL")
      .get(agentId, block) as unknown as MemoryRow | undefined;
    if (!mem) {
      db.exec('ROLLBACK');
      return { ok: false, error: '这个 core 块还没有历史版本' };
    }
    const rev = db
      .prepare('SELECT * FROM memory_revisions WHERE memory_id=? ORDER BY at DESC, id DESC LIMIT 1')
      .get(mem.id) as { id: number; before: string; after: string; at: number } | undefined;
    if (!rev) {
      db.exec('ROLLBACK');
      return { ok: false, error: '没有可回滚的版本' };
    }
    const now = Date.now();
    db.prepare('INSERT INTO memory_revisions (memory_id,before,after,reason,at) VALUES (?,?,?,?,?)').run(
      mem.id,
      mem.text,
      rev.before,
      'rollback',
      now,
    );
    db.prepare('UPDATE memories SET text=?, updated_at=? WHERE id=?').run(rev.before, now, mem.id);
    db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').run(mem.id);
    db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)').run(
      mem.id,
      rev.before,
      ['core', block].join(' '),
    );
    db.exec('COMMIT');
    return { ok: true, text: rev.before };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback error */
    }
    throw err;
  }
}

export interface CoreDedupeHit {
  source: 'persona' | 'user_bio';
  snippet: string;
  score: number;
}

export interface CoreDedupeWarning {
  message: string;
  hits: CoreDedupeHit[];
}

const CORE_DEDUPE_THRESHOLD = 0.55;
const CORE_DEDUPE_MIN_LEN = 6;

function normForCoreDedupe(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

function charTrigrams(s: string): Set<string> {
  const chars = Array.from(s);
  const set = new Set<string>();
  for (let i = 0; i <= chars.length - 3; i++) {
    set.add(chars[i]! + chars[i + 1]! + chars[i + 2]!);
  }
  return set;
}

/**
 * 确定性轻量软去重检测（v1.20.2 §3.3）：
 * 单向字符 trigram 含入率 >= 0.55 且句子与参考源规范化长度均 >= 6 字时给出警告。
 * 仅在写入落盘成功后调用，绝不硬拒。
 */
export function checkCoreDedupe(
  text: string,
  sources: { persona?: string; userBio?: string },
): CoreDedupeWarning | null {
  const refs: { source: 'persona' | 'user_bio'; trigrams: Set<string> }[] = [];
  const pNorm = normForCoreDedupe(sources.persona ?? '');
  if (Array.from(pNorm).length >= CORE_DEDUPE_MIN_LEN) {
    refs.push({ source: 'persona', trigrams: charTrigrams(pNorm) });
  }
  const bNorm = normForCoreDedupe(sources.userBio ?? '');
  if (Array.from(bNorm).length >= CORE_DEDUPE_MIN_LEN) {
    refs.push({ source: 'user_bio', trigrams: charTrigrams(bNorm) });
  }
  if (refs.length === 0) return null;

  const sentences = text.split(/[\n。！？；;]+/);
  const hits: CoreDedupeHit[] = [];

  for (const raw of sentences) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const cNorm = normForCoreDedupe(trimmed);
    if (Array.from(cNorm).length < CORE_DEDUPE_MIN_LEN) continue;
    const cTri = charTrigrams(cNorm);
    if (cTri.size === 0) continue;

    let best: CoreDedupeHit | null = null;
    for (const ref of refs) {
      let overlap = 0;
      for (const t of cTri) {
        if (ref.trigrams.has(t)) overlap++;
      }
      const rawScore = overlap / cTri.size;
      if (rawScore >= CORE_DEDUPE_THRESHOLD) {
        const score = Number(rawScore.toFixed(2));
        if (!best || score > best.score) {
          best = {
            source: ref.source,
            snippet: trimmed.slice(0, 60),
            score,
          };
        }
      }
    }
    if (best) hits.push(best);
  }

  if (hits.length === 0) return null;
  hits.sort((a, b) => b.score - a.score);
  return {
    message: '检测到部分内容与人设或用户资料卡高度重合（已正常写入，下次重写时可精简去重）',
    hits: hits.slice(0, 3),
  };
}

export function coreBlockHistory(agentId: string, block: CoreBlock, limit = 20): { before: string; after: string; reason: string; at: number }[] {
  const db = getDb();
  const mem = db
    .prepare("SELECT id FROM memories WHERE owner_kind='agent' AND owner_id=? AND tier='L3_core' AND block=? AND superseded_by IS NULL")
    .get(agentId, block) as { id: string } | undefined;
  if (!mem) return [];
  return db
    .prepare('SELECT before,after,reason,at FROM memory_revisions WHERE memory_id=? ORDER BY at DESC LIMIT ?')
    .all(mem.id, limit) as unknown as { before: string; after: string; reason: string; at: number }[];
}

// ---------------------------------------------------------------- L2 archival

export function insertMemory(input: {
  ownerKind: OwnerKind;
  ownerId: string;
  text: string;
  tags?: string[];
  importance?: number;
  sourceKind?: 'said' | 'inferred' | 'imported';
  provenance?: Memory['provenance'];
  tier?: MemoryTier;
  /** 可选：写入时指定创建时间（导入旧记忆 / 补录历史用；不传就是现在） */
  createdAt?: number;
}): Memory {
  const db = getDb();
  const id = ulid();
  const now = Date.now();
  const createdAt = input.createdAt ?? now;
  // importance 先验（DESIGN §8.3 落地修正 3）：用户明说=8、agent 推断=4、系统事件=2
  const prior =
    input.importance ??
    (input.sourceKind === 'inferred' ? 0.4 : input.sourceKind === 'imported' ? 0.2 : 0.8);
  db.prepare(
    `INSERT INTO memories (id,owner_kind,owner_id,tier,block,text,tags_json,importance,provenance_json,source_kind,hits,last_hit_at,created_at,updated_at,superseded_by)
     VALUES (?,?,?,?,NULL,?,?,?,?,?,0,NULL,?,?,NULL)`,
  ).run(
    id,
    input.ownerKind,
    input.ownerId,
    input.tier ?? 'archival',
    input.text,
    JSON.stringify(input.tags ?? []),
    prior,
    input.provenance ? JSON.stringify(input.provenance) : null,
    input.sourceKind ?? 'said',
    createdAt,
    now,
  );
  if (input.tags?.length) {
    db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)').run(
      id,
      input.text,
      input.tags.join(' '),
    );
  } else {
    db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)').run(id, input.text, '');
  }
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(id) as unknown as MemoryRow;
  return toMemory(row);
}

/**
 * ★★ v1.1：**按「短 id」找记忆 —— 唯一后缀匹配**。
 *
 *   `memory_search` 和自动注入的「相关记忆」块现在都显示 **id 后 8 位**，
 *   agent 会把它直接丢给 `memory_replace` / `memory_forget`。所以这两个工具
 *   收到的可能是「完整 id」，也可能是「8 位尾串」。
 *
 *   ★ 为什么是**后缀**不是前缀：ULID = `10 位时间 + 16 位随机`（`ulid.ts:67-73`），
 *     前 10 位全是时间戳 —— **前缀天然重复**。实测 264 条 memories：
 *     前 6 位撞车 54/151 组（36%），后 8 位只撞 1 组。
 *     用前缀匹配会把「改 A 条」变成「改到了同毫秒的另一条」，那是**静默改错数据**，
 *     比拒绝服务糟糕得多。
 *
 *   ★ 但后缀也**不是绝对唯一**（264 条里有 1 组撞），所以：
 *     · 0 条命中 → 报 `not_found`，提示「先 memory_search 拿完整 id」；
 *     · 多条命中 → 报 `ambiguous` 并**列出候选**（让模型/人能选），**绝不猜**。
 *
 *   ★ 完整 id 走快速路径（先精确查，命不中就直返）—— 老调用方一个字节都不用改。
 */
export function findMemoryByShortId(
  ownerKind: OwnerKind,
  ownerId: string,
  ref: string,
): { ok: true; id: string } | { ok: false; error: 'not_found' | 'ambiguous'; candidates?: string[] } {
  const db = getDb();
  const raw = String(ref ?? '').trim();
  if (!raw) return { ok: false, error: 'not_found' };
  // 快速路径：完整 id 精确命中
  const exact = db.prepare('SELECT id FROM memories WHERE id=? AND owner_kind=? AND owner_id=?').get(raw, ownerKind, ownerId) as
    | { id: string }
    | undefined;
  if (exact) return { ok: true, id: exact.id };
  /**
   * 短 id：**后缀**匹配（`substr(id, -n)`）。
   * ★ 只认 6~12 位：太短会大面积撞（6 位以下放弃，让模型去 search），
   *   太长没必要（完整 id 走上面那条）。
   */
  if (raw.length < 6 || raw.length > 12) return { ok: false, error: 'not_found' };
  const rows = db
    .prepare(
      `SELECT id FROM memories
        WHERE owner_kind=? AND owner_id=? AND substr(id, -?) = ?
        LIMIT 10`,
    )
    .all(ownerKind, ownerId, raw.length, raw) as unknown as { id: string }[];
  if (rows.length === 0) return { ok: false, error: 'not_found' };
  if (rows.length > 1) return { ok: false, error: 'ambiguous', candidates: rows.map((r) => r.id) };
  return { ok: true, id: rows[0]!.id };
}

/**
 * ★ v1.9.3（C8）：合并标签 —— 旧标签在前、新标签追加，`trim` 后去重，空串丢掉。
 *
 *   纯函数，不经数据库（`accept-memory-extend` 直接 import 跑它）。
 *   ★ 不设上限：截断会把旧条已有的标签切掉，那是**丢数据**；数量由调用方（模型给的 tags）控制。
 */
export function mergeMemoryTags(oldTags: string[], addTags: string[]): string[] {
  const out: string[] = [];
  for (const t of [...oldTags, ...addTags]) {
    const s = String(t ?? '').trim();
    if (!s) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function replaceMemory(
  memoryId: string,
  newText: string,
  reason = '',
  opts: {
    requireOwner?: { kind: OwnerKind; id: string };
    /**
     * ★★ v1.9.3（C8）：**把新内容带的标签并进旧条**（extension 合并用）。不传＝标签一个字节不动。
     *
     *   以前这里只 `UPDATE memories SET text=?`，标签与重要度原样留着 ——
     *   于是「这次新加的信息」对应的标签消失，检索还按旧标签命中（KNOWN-ISSUES §一 #4）。
     */
    addTags?: string[];
    /**
     * ★★ v1.9.3（C8）：新内容带的重要度。**取 `max(旧, 新)`** —— extension 是「加信息」，
     *   不该因为一次顺带的提及，把一条重要的记忆压低。不传＝保留旧值。
     */
    importance?: number;
  } = {},
): { ok: boolean; error?: string; memory?: Memory } {
  const db = getDb();
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as unknown as MemoryRow | undefined;
  if (!row) return { ok: false, error: '记忆不存在' };
  /**
   * ★★★ v0.21.19：三道闸，评审 §3.1 的落地。
   *   ① **空串**：以前 `new_text=''` 会把任何一条（含 core 块）正文清空还不置 superseded ——
   *      从界面完全看不出来「这条被我写没了」；
   *   ② **L3 core 块**：只能整块重写（`writeCoreBlock`，带 1500 字上限 + persona 护栏），
   *      按条改写会让 rules/relation 被一句话顶掉；判重那条也一起拦了（dedupe 不再选 core）；
   *   ③ **归属**：agent 只能改自己的记忆。以前只按 id 查，谁拿到 id 都能改别人的。
   */
  if (!String(newText ?? '').trim()) {
    return { ok: false, error: '新内容不能是空串。要清空就用 memory_rethink 重写整块，或 memory_forget 遗忘这条' };
  }
  if (row.tier === 'L3_core') {
    return { ok: false, error: '这是一条 L3 核心块，不能按条改写 —— 用 memory_rethink 整块重写' };
  }
  if (opts.requireOwner && (row.owner_kind !== opts.requireOwner.kind || row.owner_id !== opts.requireOwner.id)) {
    return { ok: false, error: '这条记忆不属于我（只能改自己的）' };
  }
  const now = Date.now();
  /**
   * ★ v1.9.3（C8）：标签与重要度的合并。
   *   · 不传 `addTags` → 两者都保持原样（`memory_replace` 那条显式改写路照旧）；
   *   · 传了 → 标签取并集、重要度取 max（新值先夹到 [0,1]，不污染旧值）。
   */
  const hasAddTags = Array.isArray(opts.addTags) && opts.addTags.length > 0;
  const oldTags = row.tags_json ? (JSON.parse(row.tags_json) as string[]) : [];
  const mergedTags = hasAddTags ? mergeMemoryTags(oldTags, opts.addTags!) : oldTags;
  const tagsJson = hasAddTags ? JSON.stringify(mergedTags) : row.tags_json;
  const nextImportance =
    typeof opts.importance === 'number' && Number.isFinite(opts.importance)
      ? Math.min(1, Math.max(row.importance, opts.importance))
      : row.importance;
  db.prepare('INSERT INTO memory_revisions (memory_id,before,after,reason,at) VALUES (?,?,?,?,?)').run(memoryId, row.text, newText, reason, now);
  db.prepare('UPDATE memories SET text=?, tags_json=?, importance=?, updated_at=? WHERE id=?').run(newText, tagsJson, nextImportance, now, memoryId);
  db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').run(memoryId);
  db.prepare('INSERT INTO memories_fts (rowid, text, tags) VALUES ((SELECT rowid FROM memories WHERE id=?), ?, ?)').run(
    memoryId,
    newText,
    /**
     * ★ v1.9.3（C8）：FTS 的 tags 列统一写**空格分隔**（与 `insertMemory` 一致）。
     *   以前这里写 `row.tags_json` 的原始 JSON 串 —— 两种形态混着进同一列，
     *   平时靠分词器都能命中，但「这条到底带了哪些标签」从 FTS 里读出来是两种样子。
     */
    (hasAddTags ? mergedTags : oldTags).join(' '),
  );
  return { ok: true, memory: toMemory(db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as unknown as MemoryRow) };
}

export function forgetMemory(
  memoryId: string,
  reason = '',
  opts: { requireOwner?: { kind: OwnerKind; id: string } } = {},
): { ok: boolean; error?: string } {
  const db = getDb();
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as unknown as MemoryRow | undefined;
  if (!row) return { ok: false, error: '记忆不存在' };
  /** ★ v0.21.19：归属校验（同 `replaceMemory` 的第三道闸） */
  if (opts.requireOwner && (row.owner_kind !== opts.requireOwner.kind || row.owner_id !== opts.requireOwner.id)) {
    return { ok: false, error: '这条记忆不属于我（只能忘掉自己的）' };
  }
  const now = Date.now();
  db.prepare('INSERT INTO memory_revisions (memory_id,before,after,reason,at) VALUES (?,?,?,?,?)').run(memoryId, row.text, '', `forget: ${reason}`, now);
  db.prepare('UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?').run('__forgotten__', now, memoryId);
  db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').run(memoryId);
  return { ok: true };
}

/**
 * 把一条旧记忆标成「被新记忆取代」（DESIGN §8.3：冲突时旧条置 valid_to）。
 *
 * ★ 和 forget 的区别：forget 是「不要了」（superseded_by='__forgotten__'），
 *   supersede 是「它过时了，换成新的了」——指向新条 id，审计时能顺着链找到现在生效的那条。
 *   以前只有 forget，导致「更新时间」这件事只能靠删 + 加，链就断了。
 */
export function supersedeMemory(oldId: string, newId: string, reason = ''): { ok: boolean; error?: string } {
  const db = getDb();
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(oldId) as unknown as MemoryRow | undefined;
  if (!row) return { ok: false, error: '记忆不存在' };
  const now = Date.now();
  db.prepare('INSERT INTO memory_revisions (memory_id,before,after,reason,at) VALUES (?,?,?,?,?)').run(
    oldId,
    row.text,
    `→ ${newId}`,
    `supersede: ${reason}`,
    now,
  );
  db.prepare('UPDATE memories SET superseded_by=?, updated_at=? WHERE id=?').run(newId, now, oldId);
  db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)').run(oldId);
  return { ok: true };
}

/**
 * 提升一条记忆的重要性（反复被想到/被提到时用，不新增条目）。
 *
 * ★ 2026-11-20 修 KNOWN-ISSUES 第 5 条的根因（DESIGN 没变，所以没动 DESIGN_VERSION）：
 *   这个函数本身是对的，问题是**判重 duplicate 的两条路根本没有调它** ——
 *   `memory_insert`（agent）和手动补录 API 都直接 return 了一个
 *   `action:'bumped'` 的字面量，于是「已记账、命中 +1」是纯嘴上说的：
 *   hits 不动、importance 不动、last_hit_at 还是 null。
 *
 *   现在两件事一起改：
 *   ① 「重复即记账」这件事收敛到本函数，调用方只负责调；
 *   ② **返回 bump 之后整条记忆** —— 调用方的响应要能直接读到新 hits/importance，
 *      否则又变成「库里变了、外面看不见」，验收还是验不出来。
 *
 * @param importance 目标重要性；不传 = 在当前值上加 DEFAULT_BUMP（封顶 1）
 */
export const DEFAULT_BUMP = 0.05;

export function bumpMemory(memoryId: string, importance?: number): Memory | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as unknown as MemoryRow | undefined;
  if (!row) return null;
  const now = Date.now();
  const next = Math.min(1, Math.max(0, importance ?? row.importance + DEFAULT_BUMP));
  db.prepare('UPDATE memories SET importance=?, hits=hits+1, last_hit_at=?, updated_at=? WHERE id=?').run(next, now, now, memoryId);
  return toMemory(db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId) as unknown as MemoryRow);
}

/**
 * ★ v0.15.2：**已遗忘（软删）的条数**。
 *
 *   起因：六月看到 agent 卡片写「知理 57 条」，打开记忆抽屉只有 5 条，以为丢了。
 *   其实 52 条是 `forgetMemory()` 软删掉的（`superseded_by` 不为空，留审计、可回溯）——
 *   抽屉只列 `superseded_by IS NULL` 的，所以数不会对上。
 *   ★ 两个数都对，但**没人告诉用户这是两个数**。所以列表接口把它一起返回，界面上写明。
 */
export function countForgotten(ownerKind: OwnerKind, ownerId: string, tier?: MemoryTier): number {
  const db = getDb();
  const row = tier
    ? (db.prepare('SELECT COUNT(*) n FROM memories WHERE owner_kind=? AND owner_id=? AND tier=? AND superseded_by IS NOT NULL').get(ownerKind, ownerId, tier) as { n: number })
    : (db.prepare('SELECT COUNT(*) n FROM memories WHERE owner_kind=? AND owner_id=? AND superseded_by IS NOT NULL').get(ownerKind, ownerId) as { n: number });
  return row?.n ?? 0;
}

export function listMemories(ownerKind: OwnerKind, ownerId: string, tier?: MemoryTier): Memory[] {  const db = getDb();
  const sql = tier
    ? "SELECT * FROM memories WHERE owner_kind=? AND owner_id=? AND tier=? AND superseded_by IS NULL ORDER BY updated_at DESC"
    : "SELECT * FROM memories WHERE owner_kind=? AND owner_id=? AND superseded_by IS NULL ORDER BY updated_at DESC";
  const rows = (tier ? db.prepare(sql).all(ownerKind, ownerId, tier) : db.prepare(sql).all(ownerKind, ownerId)) as unknown as MemoryRow[];
  return rows.map(toMemory);
}

// ---------------------------------------------------------------- 关键词抽取（DESIGN §9.6）
//
// ★ 2026-11-20 实测发现的真 bug：用户问「我之前说过说话风格的事吗」，
//   把整句丢给 FTS5 trigram → 0 命中。因为 trigram 是「子串匹配」，
//   一句自然语言不可能是任何记忆的子串。
//   DESIGN §9.6 说得很清楚：检索段 = 关键词/标签命中（先跑）+ 向量召回（后加）。
//   这里补的就是「关键词/标签命中」这条腿。

/** 单字虚词（助词/介词/连词/代词）。只剥这些，不剥单字实词——剥「说」会把「说话风格」拆坏 */
const STOP_1 = new Set('的了着过吗呢吧啊呀哦嗯嘛啦呗是在有和跟与及或就都也还又很太最再才只把被让给对从到向为以于而且但却则我你他她它这那哪谁几'.split(''));

/** 多字虚词 / 泛化口头语。按长度降序剥，避免「之前」被「之」先吃掉 */
const STOP_N = [
  // 时间/程度
  '之前', '以前', '刚才', '刚刚', '现在', '后来', '然后', '已经', '曾经', '一直', '总是', '常常', '有时', '偶尔', '大概', '也许', '可能', '当天', '那天', '当时',
  // 疑问/指代
  '什么', '怎么', '为什么', '多少', '哪个', '哪里', '哪儿', '是不是', '有没有', '对不对', '好不好', '能不能', '要不要',
  // 泛化动词/名词（它们自己不是检索目标，但把整句粘在一起就没法切）
  '说过', '讲过', '聊过', '提过', '问过', '记得', '记不记得', '想起', '想起过', '知道', '告诉', '觉得', '认为',
  '时候', '事情', '东西', '样子', '意思', '问题', '内容', '情况', '方面', '地方',
  // 连接
  '因为', '所以', '但是', '不过', '而且', '或者', '如果', '虽然', '就是', '还是', '不是', '没有', '一个', '一下', '一点', '一遍', '一次',
].sort((a, b) => b.length - a.length);

const CJK = '\\p{Script=Han}';

/**
 * ★ v1.17.1（DESIGN §B）：英文极高频停用词。
 *   只剥虚词；application / default / credentials / fetch 这类技术词一个都不进表。
 *   单字符在长度闸（min=2）里统一丢掉。
 */
const STOP_EN = new Set(
  (
    'a an the and or but if of to in on at by for with from as is are was were be been being am ' +
    'do does did doing done have has had having i me my you your he him his she her it its we our they them their ' +
    'this that these those there here what which who whom when where why how not no so than then too very just ' +
    'can could will would shall should may might must about into over after before between through during above below ' +
    'under again further once all any both each few more most other some such only own same up down out off also ' +
    'because while until against'
  ).split(' '),
);

/**
 * 驼峰拆词（v1.17.1）：outboundFetch → outbound / Fetch；ECONNRESET 这种全大写串保持整段。
 * 只拆驼峰、不做任何滑窗——滑窗会把 outboundFetch 切成 utbo 这种噪声。
 */
const CAMEL_RE = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;

/**
 * 从一句人话里抽检索关键词。
 *
 * ★ v1.17.1（DESIGN §B）重写：
 *   1. 复合技术串（版本号 / 带点技术串 / 带路径的带点串）先预提取，各自成桶排最前；
 *      转义交给 retrieve 的 ftsLiteral（不在这里另造一套）；
 *   2. ASCII 段：按标点 / 下划线分块后，每块保留完整原词（小写）+ 驼峰子词（≥ min 字符），
 *      去单字符与极高频英文停用词；**禁止 4/3/2 滑窗**；
 *   3. CJK 段：沿用去中文停用词 + 4/3/2 滑窗（每段独立成桶）；
 *   4. 按段轮询配额（Round-Robin）：先每段第 1 个 key，再第 2 个……直到 limit（默认 16；
 *      retrieve 传 limit: 12 时就是 12），首段不再吃干配额。
 *
 * 目标不是分词（那要 native 依赖，DESIGN §8.4.1 明确禁），而是「够用的触发词」。
 */
export function extractKeys(text: string, opts: { min?: number; max?: number; limit?: number } = {}): string[] {
  const min = opts.min ?? 2;
  const maxLen = opts.max ?? 4;
  const limit = opts.limit ?? 16;
  if (limit <= 0) return [];

  const buckets: string[][] = [];
  const seen = new Set<string>();
  /** 进桶前统一做长度 / 英文停用词 / 去重闸 */
  const addTo = (bucket: string[], k: string): void => {
    if (k.length < min) return;
    if (STOP_EN.has(k)) return;
    if (seen.has(k)) return;
    seen.add(k);
    bucket.push(k);
  };

  // 1) 复合技术串预提取（按出现顺序）：版本号 v1.13.1、outbound.ts、core/outbound.ts
  const techRe = /(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/g;
  const techSpans: Array<[number, number]> = [];
  for (const m of text.matchAll(techRe)) {
    const start = m.index ?? 0;
    techSpans.push([start, start + m[0].length]);
    const bucket: string[] = [];
    addTo(bucket, m[0].toLowerCase());
    if (bucket.length) buckets.push(bucket); // 高优先级：排在所有普通段之前
  }

  // 技术串已经单独成 key：从正文里抹掉，免得 v1.13.1 再被 "." 切成 v1 / 13 这种低价值碎片
  let rest = '';
  let last = 0;
  for (const [start, end] of techSpans) {
    rest += text.slice(last, start) + ' ';
    last = end;
  }
  rest += text.slice(last);

  // 2) ASCII / CJK 分类切段；每段独立成桶（供第 4 步轮询）
  for (const m of rest.matchAll(new RegExp(`[A-Za-z0-9]+|${CJK}+`, 'gu'))) {
    const seg = m[0];
    const bucket: string[] = [];

    if (/^[A-Za-z0-9]/.test(seg)) {
      // 2a) ASCII 段：完整原词（小写）+ 驼峰子词；禁止 4/3/2 滑窗
      addTo(bucket, seg.toLowerCase());
      for (const piece of seg.match(CAMEL_RE) ?? []) addTo(bucket, piece.toLowerCase());
    } else {
      // 2b) CJK 段：沿用去中文停用词 + 4/3/2 滑窗（与 v1.17.0 之前完全一致）
      let body = seg;
      for (const w of STOP_N) if (body.includes(w)) body = body.split(w).join('\u0000');
      body = Array.from(body)
        .map((ch) => (STOP_1.has(ch) ? '\u0000' : ch))
        .join('');
      for (const run of body.split('\u0000')) {
        const chars = Array.from(run);
        if (chars.length < min) continue;
        if (chars.length <= maxLen) {
          addTo(bucket, run);
          continue;
        }
        // 长块：2~4 字滑窗（优先长窗口，长的区分度更高）
        for (let n = maxLen; n >= min; n--) {
          for (let i = 0; i + n <= chars.length; i++) addTo(bucket, chars.slice(i, i + n).join(''));
        }
      }
    }
    if (bucket.length) buckets.push(bucket);
  }

  // 3) 按段轮询（Round-Robin）：先轮流取每段第 1 个 key，再第 2 个……直到 limit
  const keys: string[] = [];
  for (let i = 0; keys.length < limit; i++) {
    let progressed = false;
    for (const bucket of buckets) {
      if (i >= bucket.length) continue;
      progressed = true;
      keys.push(bucket[i]);
      if (keys.length >= limit) break;
    }
    if (!progressed) break;
  }
  return keys;
}

// ---------------------------------------------------------------- 检索（双路 + RRF）

export interface RetrieveHit {
  memory: Memory;
  score: number;
  recency: number;
  importance: number;
  relevance: number;
  via: 'fts' | 'like' | 'both' | 'tag';
}

function recencyScore(lastHitAt: number | null, createdAt: number, now: number): number {
  // ★ 用「天」而不是「小时」衰减（0.995^h 对聊天太快，DESIGN §8.3 落地修正 2）
  const days = Math.max(0, (now - (lastHitAt ?? createdAt)) / 86400000);
  return Math.pow(0.995, days * 24) * 0.85 + 0.15;
}

/**
 * 检索：三路召回 —— 关键词（n-gram 切词，修整句 0 命中）/ 标签（§9.6 的 key=tags）/ LIKE 兜底，
 * 再 RRF 融合。
 *
 * ★ 2026-11-20 修的真 bug：以前是「把 query 原样丢给 FTS5 trigram」。
 *   trigram 是子串匹配，一句自然语言永远不可能是记忆的子串 —— 于是
 *   「我之前说过说话风格的事吗」这条 query 的检索段是 0 token，注入 0 条记忆。
 *   现在先切关键词，命中的三元组（说话风格）照样能召回；query 短的时候（≤4 字）
 *   仍然原样走 FTS/LIKE（那是用户/agent 直接给的检索词，不该被切碎）。
 */
export function retrieve(
  ownerKind: OwnerKind,
  ownerId: string,
  query: string,
  /**
   * ★ 2026-11-25：删掉 `scope?: 'all' | 'L2'` —— 它从加进签名那天起就**一次都没被读过**，
   *   传 `'L2'` 和不传完全一样。留着比没有更糟：它让调用方以为自己在过滤。
   *   真要做「L2 视角」得另起一个参数并真的接线（排除 `tier='L3_core'`），那是新功能不是清理。
   */
  opts: { limit?: number; since?: number; until?: number; agentId?: string; excludeTiers?: MemoryTier[] } = {},
): RetrieveHit[] {
  const q = query.trim();
  if (!q) return [];
  const db = getDb();
  const limit = opts.limit ?? 6;
  const now = Date.now();
  const chars = Array.from(q).length;
  const pool = Math.max(limit * 4, 20);
  const excludeTiers = opts.excludeTiers?.filter(Boolean) ?? [];
  const tierPlaceholders = excludeTiers.map(() => '?').join(',');

  const ftsIds: string[] = [];
  const likeIds: string[] = [];
  const tagIds: string[] = [];

  /** 跑一条 FTS 查询，把结果按 rank 顺序追加进 ftsIds（只对自己去重） */
  const runFts = (term: string): void => {
    const len = Array.from(term).length;
    if (len < 3) return; // trigram 对 2 字无效（DESIGN §8.4.1 实测），走 LIKE
    try {
      /**
       * ★ 2026-11-25：时间范围**三条路都要过滤**。
       *   以前只有 `runLike` 拼了 `since` / `until`，FTS 和标签路完全不管 ——
       *   于是「查 11-16 之后的事」时，FTS 命中的更早记忆照样回来。
       */
      const conds = ['memories_fts MATCH ?', 'm.owner_kind=?', 'm.owner_id=?', 'm.superseded_by IS NULL'];
      // ★ v1.9.0：按字面量转义（裸绑会让 `AND` / `(` / 未闭合引号变成语法错，被 catch 吞掉降级）
      const args: unknown[] = [ftsLiteral(term), ownerKind, ownerId];
      if (excludeTiers.length > 0) {
        conds.push(`m.tier NOT IN (${tierPlaceholders})`);
        args.push(...excludeTiers);
      }
      if (opts.since) {
        conds.push('m.created_at >= ?');
        args.push(opts.since);
      }
      if (opts.until) {
        conds.push('m.created_at <= ?');
        args.push(opts.until);
      }
      const rows = db
        .prepare(
          `SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
           WHERE ${conds.join(' AND ')}
           ORDER BY bm25(memories_fts) LIMIT ?`,
        )
        .all(...(args as never[]), pool) as unknown as { id: string }[];
      for (const r of rows) if (!ftsIds.includes(r.id)) ftsIds.push(r.id);
    } catch {
      /* 查询语法问题就当没命中，别让检索把主流程炸掉 */
    }
  };

  const runLike = (term: string): void => {
    /**
     * ★★ v0.21.21（评审 D 批）：**`%` `_` 要转义**。
     *   以前直接 `%${term}%` 拼进参数：搜「50%」等于「以 50 开头」，搜「a_b」的 `_` 变单字通配 ——
     *   参数化挡住了注入，但没挡住**通配符**，命中面被悄悄放大。
     *   `ESCAPE '\'` + 把 `\ % _` 三兄弟自己转义，才是「按字面匹配」。
     */
    const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    const conds = ['owner_kind=?', 'owner_id=?', 'superseded_by IS NULL', "text LIKE ? ESCAPE '\\'"];
    const args: unknown[] = [ownerKind, ownerId, like];
    if (excludeTiers.length > 0) {
      conds.push(`tier NOT IN (${tierPlaceholders})`);
      args.push(...excludeTiers);
    }
    if (opts.since) {
      conds.push('created_at >= ?');
      args.push(opts.since);
    }
    if (opts.until) {
      conds.push('created_at <= ?');
      args.push(opts.until);
    }
    const rows = db
      .prepare(`SELECT id FROM memories WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...(args as never[]), pool) as unknown as { id: string }[];
    /**
     * ★★ 2026-11-25 修的 P0 真 bug：**不要把「已经在别的路里出现过」的条目排掉**。
     *
     *   原来是 `if (!likeIds.includes(r.id) && !ftsIds.includes(r.id))` ——
     *   三路**两两互斥**，于是下面 `merge()` 里的
     *     · `score: cur.score + add`（多路分数叠加）
     *     · `via: 'both'`（多路印证）
     *   全部变成**永远跑不到的死代码**。
     *
     *   后果：一条被 FTS + LIKE + 标签三路同时命中的记忆，和只被一路命中的记忆，
     *   **拿到完全一样的分数**。RRF 的价值（多路印证更可信）一行都没实现。
     *
     *   现在只对**自己**去重，让三路各自保留自己的 rank，交给 `merge()` 去叠加。
     */
    for (const r of rows) if (!likeIds.includes(r.id)) likeIds.push(r.id);
  };

  /**
   * 查询词怎么来的（三条都跑，结果并进 RRF）：
   *   ① 短查询（≤4 字）：原样 —— 这是「检索词」，不是「一句话」
   *   ② 长查询：抽关键词，逐个当检索词
   *   ③ 关键词里的 2 字词走 LIKE 兜底（trigram 对 2 字失效）
   */
  const keys = chars <= 4 ? [q] : extractKeys(q, { limit: 12 });

  for (const k of keys) {
    const len = Array.from(k).length;
    if (len >= 3) runFts(k);
    else if (len === 2) runLike(k);
  }
  // 原文也试一次 LIKE：短查询或关键词恰好是原文片段时能补漏
  if (chars >= 3) runLike(q);

  // ★ 标签命中（DESIGN §9.6：「agent 的记忆条目带 tags，等价于 World Info 的 key」）
  {
    const samples = [...keys, q];
    const tagConds = ['owner_kind=?', 'owner_id=?', 'superseded_by IS NULL', 'tags_json IS NOT NULL', "tags_json <> '[]'"];
    const tagArgs: unknown[] = [ownerKind, ownerId];
    if (excludeTiers.length > 0) {
      tagConds.push(`tier NOT IN (${tierPlaceholders})`);
      tagArgs.push(...excludeTiers);
    }
    const rows = db
      .prepare(`SELECT id, tags_json, created_at FROM memories WHERE ${tagConds.join(' AND ')}`)
      .all(...(tagArgs as never[])) as unknown as { id: string; tags_json: string; created_at: number }[];
    for (const r of rows) {
      let tags: unknown;
      try {
        tags = JSON.parse(r.tags_json);
      } catch {
        continue;
      }
      if (!Array.isArray(tags)) continue;
      /**
       * ★ 2026-11-25：时间范围也要过滤（同 `runFts` 那条注释）。
       */
      if (opts.since && r.created_at < opts.since) continue;
      if (opts.until && r.created_at > opts.until) continue;
      const hit = tags.some((t) => typeof t === 'string' && t.length >= 2 && samples.some((s) => s.includes(t) || t.includes(s)));
      /**
       * ★★ 2026-11-25：**只对 tagIds 自己去重**，不再排除 fts/like 里出现过的。
       *   理由同 `runLike` 那段 —— 排掉就等于把 RRF 的多路叠加变成死代码。
       */
      if (hit && !tagIds.includes(r.id)) tagIds.push(r.id);
    }
  }

  // RRF 融合（DESIGN §8.4：score = Σ 1/(60 + rank)）
  const K = 60;
  /**
   * ★★ 2026-11-25：RRF 分数的**理论上界**，用来做绝对归一（见下面 `norm`）。
   *
   *   三路都排第 0 名时 `score = 3 × 1/(60+1)` —— 这是任何一条记忆能拿到的最大值。
   *   拿它做分母，「一路命中」= 1/3、「两路」= 2/3、「三路」= 1，尺度是绝对的、可比的。
   */
  const RRF_CEILING = 3 / (K + 1);
  const scores = new Map<string, { score: number; via: RetrieveHit['via'] }>();
  const merge = (ids: string[], via: RetrieveHit['via']): void => {
    ids.forEach((id, i) => {
      const add = 1 / (K + i + 1);
      const cur = scores.get(id);
      if (cur) {
        scores.set(id, { score: cur.score + add, via: cur.via === via ? via : 'both' });
      } else {
        scores.set(id, { score: add, via });
      }
    });
  };
  merge(ftsIds, 'fts');
  merge(likeIds, 'like');
  merge(tagIds, 'tag');
  // 同时被关键词和标签命中的，标成 both（和 fts+like 一个意思：多路印证，更可信）
  for (const [id, v] of scores) {
    if (v.via === 'tag' && (ftsIds.includes(id) || likeIds.includes(id))) scores.set(id, { score: v.score, via: 'both' });
  }

  const hits: RetrieveHit[] = [];
  for (const [id, { score, via }] of scores) {
    const row = db.prepare('SELECT * FROM memories WHERE id=?').get(id) as unknown as MemoryRow | undefined;
    if (!row) continue;
    const mem = toMemory(row);
    const rec = recencyScore(mem.lastHitAt, mem.createdAt, now);
    const imp = Math.min(1, Math.max(0, mem.importance));
    /**
     * ★★ 2026-11-25 修（吉米奈第三轮指出，我核了源码，她对）：
     *   `score` 是 RRF 分，单路最大才 `1/61 ≈ 0.0164`，三路也才 `0.049`；
     *   而 `rec` / `imp` 都归一在 `[0,1]`。原式 `rec*0.34 + imp*0.33 + score*0.33` 里，
     *   **相关性最多只能拉开 1.6% 的分差** —— 注释写的「三项各归一后等权」是假的，
     *   实际是「时间 + 重要性说了算，相关性基本不参与」。
     *
     *   ★ 但**不能用「本轮最高分」做相对归一**（我最初想的那版）：
     *     那样「本轮只有 1 条弱命中」也会被拉成 1.0，等于唯一的弱命中直接拿满分，
     *     会让「弱相关 + 很新」反超「强相关 + 稍旧」。
     *     现在用**理论上界** `RRF_CEILING` 做绝对归一：一路 0.33、两路 0.67、三路 1.0。
     */
    const norm = Math.min(1, score / RRF_CEILING);
    const total = rec * 0.34 + imp * 0.33 + norm * 0.33;
    /**
     * ★ `relevance` 对外仍回**原始 RRF 分**（`score`），不是归一值 ——
     *   `why` 面板和历史数据都按原始分量级解读，改口径会让老账对不上。
     */
    hits.push({ memory: mem, score: total, recency: rec, importance: imp, relevance: score, via });
  }
  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, limit);

  // 命中即记分
  for (const h of top) {
    db.prepare('UPDATE memories SET hits=hits+1, last_hit_at=? WHERE id=?').run(now, h.memory.id);
  }
  /**
   * ★ 2026-11-20 修（同 KNOWN-ISSUES 第 5 条那一族）：把「记分之后的值」同步回返回值。
   *
   *   以前这里只 UPDATE 库，返回的 `h.memory` 还是记分**之前**的快照 ——
   *   于是 `memory_search` 工具返回的 `hits` 永远比库里少 1，
   *   而「检索命中 +1」这件事在响应里根本看不见（验收也验不出来）。
   *   换新对象，别改调用方已经拿到的引用语义。
   */
  for (const h of top) {
    h.memory = { ...h.memory, hits: h.memory.hits + 1, lastHitAt: now };
  }
  return top;
}

/**
 * 写前判重：返回三选一，而不是「拦 / 不拦」二选一。
 *
 * ★ 2026-11-20 两轮修正：
 *
 *   **第一轮（我自己踩到的）**：只用 Jaccard 拦不住「原文 + 加个尾巴」。
 *   「…别用四字成语或对仗句收尾」vs「…收尾（第 63054 号测试样本）」Jaccard 只有 0.651，
 *   阈值 0.85 直接放过 → live 库里堆了 14 条几乎一样的记忆。
 *   修法：加「含入率」= 交集 / 较小集合。
 *
 *   **第二轮（千问评审点出来的，实测确认）**：纯含入率会**误杀反义和新信息**。
 *   实测 `"可以用四字成语"` → `"不可以用四字成语"` 的含入率 = 1.0，
 *   意思完全相反的一条记忆被当成重复静默丢掉了。
 *   `"每天 8 点起床"` → `"每天 8 点起床，但周末睡到 10 点"` 也是 1.0。
 *
 * ★ 所以现在的口径是：
 *   1. 先过三道守卫（极性 / 数字日期 / 长度比），任一触发就**不判重**，进 conflict 分支；
 *   2. 再看相似度，分 duplicate（几乎一样）/ extension（新串包含老串且有实质新增）/ new。
 *   3. **「重复」不等于「丢弃」**：duplicate 走 bump（这条被反复提到，是信号），
 *      conflict 走 supersede（旧的置 superseded_by 指向新的），只有 new 才真写新条目。
 *
 *   千问建议的长度下限（min trigram < 20 不用含入率）我**没有照抄**：
 *   实测真实 bug 那条原文是 28 个 trigram，下限取 20 刚好还能拦；但取 30 就漏了。
 *   我取 10——短串（<10 个 trigram，约 13 个汉字以内）统计量确实不可靠，
 *   但真实重复通常比这长，所以下限放低一点更安全。
 */

/** 否定/极性词。两侧「是否出现」不一致就判为语义可能相反，不判重 */
const POLARITY_WORDS = ['不', '别', '没', '无', '勿', '禁', '排除', 'except', 'never', 'not', "don't", '禁止', '避免', '勿'];

/** 抽数字与日期（11-16 / 2026-11-16 / 3 天 / 八点 这类都算） */
function numbersIn(s: string): string[] {
  const out: string[] = [];
  // 日期：11-16 / 2026-11-16 / 11/16
  for (const m of s.matchAll(/\d{1,4}[-/月]\d{1,2}(?:[-/日]\d{1,4})?/g)) out.push(m[0]);
  // 数字：8 / 10 / 3
  for (const m of s.matchAll(/\d+(?:\.\d+)?/g)) out.push(m[0]);
  // 中文数字后面的量词（八点、三天、两小时）
  for (const m of s.matchAll(/[一二三四五六七八九十百千万]+(?=[点天周月年个次条小时分秒])/g)) out.push(m[0]);
  return [...new Set(out)];
}

/** 这段文字有没有否定词 */
function hasNegation(s: string): boolean {
  return POLARITY_WORDS.some((w) => s.includes(w));
}

export type DedupeVerdict =
  | { kind: 'new'; nearMiss?: { existing: Memory; similarity: number }[] }
  | { kind: 'duplicate'; existing: Memory; similarity: number; reason: string }
  | { kind: 'extension'; existing: Memory; similarity: number; reason: string }
  | { kind: 'conflict'; existing: Memory; similarity: number; reason: string };

/**
 * 判断一条新记忆与已有记忆的关系。
 *
 * ★ 判定顺序很要紧（第一版写错过两次）：
 *
 *   1. **先认「同一句话换了取值」**：把数字抹成 `#`、去掉否定词、去标点之后
 *      两句完全一样，就是 conflict。这条**不依赖相似度阈值**——
 *      `11-16 → 11-19` 的 jac 只有 0.806、`可以 → 不可以` 只有 0.833，
 *      都够不到重复阈值，但它们是同一件事改了取值，必须能被认出来。
 *
 *   2. **再认「在加信息」**：老串的三元组被新串全包住（cont≈1）且长度明显不同，
 *      就是 extension。加尾巴、补一句、压缩都归这里。
 *      （不能靠「长度比 > 1.4」硬卡，1.37 倍的真扩展会被漏掉。）
 *
 *   3. **剩下的高相似才算 duplicate**。
 *
 * ★ 「相关」有个低门槛（jac > 0.45 或 cont > 0.6），低于它的根本不算同一条记忆，
 *   免得两条不相干的话被拿去比骨架。
 */
export function dedupe(ownerKind: OwnerKind, ownerId: string, text: string, opts: { threshold?: number } = {}): DedupeVerdict {
  const threshold = opts.threshold ?? 0.85;
  const db = getDb();
  /**
   * ★★★ v0.21.19（评审 §3.1）：**判重不许把 L3 core 块拉进来**。
   *
   *   以前只按 owner 过滤，于是 `relation` / `rules` 也在候选里：一条普通 `memory_insert`
   *   只要新文本和 rules 块的三元组含入率≈1（`extension` 的判据 `cont≈1` 是双向的），
   *   就会走 `replaceMemory(rules_id, 新文本)` 把**整块 rules 覆盖成一句话** ——
   *   绕过 `writeCoreBlock` 的 1500 字上限，也绕过「rethink=整块重写 / insert=档案新增」的分工。
   *   conflict 分支更狠：直接把 core 块 superseded 掉（`readCoreBlocks` 立刻变空）。
   *   core 块只有一个合法写入口：`writeCoreBlock()`（带长度上限、带所有者护栏）。
   */
  const rows = db
    .prepare(
      "SELECT * FROM memories WHERE owner_kind=? AND owner_id=? AND tier <> 'L3_core' AND superseded_by IS NULL ORDER BY updated_at DESC LIMIT 200",
    )
    .all(ownerKind, ownerId) as unknown as MemoryRow[];
  const a = grams(text);
  /**
   * ★★ v0.6.1：trigram 为空（新串 < 3 字）时**不能直接判 new**。
   *
   *   以前这里 `return {kind:'new'}`，于是 `别迟到` → `迟到` 会造出两条相反记忆并存。
   *   短串没有 trigram 可比，但还有一条判定不需要相似度：**归一化后逐字相同 + 极性翻转**。
   *   所以空串时只跑「精确骨架比对」，比对不上才判 new。
   */
  const newNormEarly = normalizeForCompare(text);
  if (a.size === 0) {
    for (const r of rows) {
      const sameSkeleton = newNormEarly === normalizeForCompare(r.text) && text.trim() !== r.text.trim();
      if (sameSkeleton && hasNegation(text) !== hasNegation(r.text)) {
        return { kind: 'conflict', existing: toMemory(r), similarity: 0, reason: '否定词加了或去了（短串，无 trigram 可比）' };
      }
    }
    return { kind: 'new' };
  }
  const newLen = text.trim().length;
  const newNorm = normalizeForCompare(text);
  /** 相似但没到判定线的候选：拿回来让人/agent 自己看一眼，别静默放行 */
  const nearMiss: { existing: Memory; similarity: number }[] = [];

  for (const r of rows) {
    const b = grams(r.text);
    if (b.size === 0) continue;
    let inter = 0;
    for (const g of a) if (b.has(g)) inter++;
    const union = a.size + b.size - inter;
    const jac = union > 0 ? inter / union : 0;
    const minSize = Math.min(a.size, b.size);
    const cont = minSize > 0 ? inter / minSize : 0;
    const sim = Math.max(jac, cont);

    // ---------- ① 冲突：骨架相同、取值不同 ----------
    //   ★ 这条**不看相似度**，只看「抹平取值之后是不是同一句」。
    //     因为冲突恰恰是「长得像但意思变了」——按相似度筛会把它们筛掉：
    //     `以后写东西别用四字成语` → `以后写东西可以用四字成语`
    //     的 jac 只有 0.6 出头，用手写阈值去卡必然漏。
    //     抹平数字/否定词/标点后如果能逐字对上，那两句就是同一件事的两种取值，
    //     这个判定是精确的，不需要阈值兜底。
    //
    //   ★★ v0.6.1：长度闸从「一刀切 ≥6 字」改成「≥6 字**或**极性翻转」。
    //
    //     为什么改（千问第三轮评审点出，实测复现）：短串反义被长度闸挡在门外，
    //     掉进第②步 extension，于是「用户改主意」被当成「用户在加信息」——
    //       `用四字成语`→`不用四字成语`（抹平后 5 字）→ extended，同一 id 原地改文本
    //       `要加班`→`不要加班`（抹平后 3 字）→ extended，同上
    //     两个后果：① 不写 superseded_by，审计链上没有「旧主张被取代」这个动作；
    //     ② replaceMemory 是原地 UPDATE，created_at 都不变，那条记忆看起来「一直是这么说的」。
    //
    //     为什么不是「把 6 降到 2」：`3 天`→`5 天` 会被判成「同一件事改了取值」而 supersede，
    //     方向正好反了（那是两件事，不是改主意）。而「加了个『不』」不管多短，
    //     一定是在撤销旧主张，这个语义判断不依赖长度。
    const oldNorm = normalizeForCompare(r.text);
    const skeletonEqual = newNorm === oldNorm && text.trim() !== r.text.trim();
    // 极性翻转：只有一边有否定/极性词。★ 骨架必须相同才认（否则「每周开会」→「每周开会，别迟到」
    // 这种真·加信息会被误判成冲突——实测过，不误伤）
    const polarityFlipped = hasNegation(text) !== hasNegation(r.text);
    if (skeletonEqual && (Math.min(newNorm.length, oldNorm.length) >= 6 || polarityFlipped)) {
      const why: string[] = [];
      const oldNums = numbersIn(r.text);
      const newNums = numbersIn(text);
      if (oldNums.join(',') !== newNums.join(',')) why.push(`数字/日期变了（${oldNums.join(',') || '无'} → ${newNums.join(',') || '无'}）`);
      if (polarityFlipped) why.push('否定词加了或去了');
      return { kind: 'conflict', existing: toMemory(r), similarity: sim, reason: why.join('；') || '骨架相同但取值不同' };
    }

    // ---------- ② 扩展：包含关系 + 长度有实质变化 ----------
    const oldLen = r.text.trim().length;
    const ratio = oldLen > 0 ? newLen / oldLen : 1;
    const contained = cont >= 0.99;
    if (contained && oldLen > 0 && (ratio > 1.05 || ratio < 0.95)) {
      return {
        kind: 'extension',
        existing: toMemory(r),
        similarity: sim,
        reason: `${ratio > 1 ? '新串比旧的多' : '新串比旧的少'} ${Math.abs(newLen - oldLen)} 字，在${ratio > 1 ? '加' : '压缩'}信息`,
      };
    }

    // ---------- ③ 其余高相似 = 重复 ----------
    const hit = jac > threshold || (minSize >= 10 && cont > 0.92);
    if (hit) {
      return {
        kind: 'duplicate',
        existing: toMemory(r),
        similarity: sim,
        reason: `几乎一样（jac=${jac.toFixed(2)} cont=${cont.toFixed(2)}）`,
      };
    }

    // 没到判定线但已经很像（0.55 以上）→ 记成 nearMiss，交给调用方决定
    if (cont > 0.55 || jac > 0.45) nearMiss.push({ existing: toMemory(r), similarity: sim });
  }

  nearMiss.sort((x, y) => y.similarity - x.similarity);
  return nearMiss.length ? { kind: 'new', nearMiss: nearMiss.slice(0, 3) } : { kind: 'new' };
}

/**
 * 归一化：把「同一句话的不同取值」抹平，用来做精确冲突判定。
 *   - 数字（含日期）→ `#`
 *   - 否定/极性词 → 去掉
 *   - 空白与标点 → 去掉
 * 抹平后完全相同的两句，只可能是「同一件事换了取值」。
 */
function normalizeForCompare(s: string): string {
  let t = s.replace(/\d+/g, '#');
  for (const w of POLARITY_WORDS) if (w) t = t.split(w).join('');
  return t.replace(/[\s，。、！？；：""''（）()【】\[\]—…·,.:;!?'"]/g, '');
}

/** 兼容旧调用：只要「是不是重复」（duplicate / extension / conflict 都算"别写新的"） */
export function isDuplicate(ownerKind: OwnerKind, ownerId: string, text: string, threshold = 0.85): Memory | null {
  const v = dedupe(ownerKind, ownerId, text, { threshold });
  return v.kind === 'new' ? null : v.existing;
}

function grams(s: string): Set<string> {
  const clean = s.replace(/\s+/g, ' ').trim();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= clean.length; i++) out.add(clean.slice(i, i + 3));
  return out;
}
