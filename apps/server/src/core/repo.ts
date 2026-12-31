// 数据访问层：所有 SQL 集中在这里（单写者队列保证顺序）
//
// Created by Zhili
// Executive Produced by June
import { getDb, type DB } from '../db/index.js';
import { isDeliveredMessage } from './brakes.js';
import { ftsLiteral } from './fts.js';
import { ulid } from './ulid.js';
import type {
  Agent,
  Chat,
  ChatRules,
  LastMessagePreview,
  Message,
  MessageBody,
  MessageKind,
  MessageRow,
  MessageStatus,
  ProviderRow,
  ProviderSafe,
  Session,
  SenderKind,
  Usage,
} from './types.js';
import { DEFAULT_RULES } from './types.js';

const now = () => Date.now();

/**
 * ★★ v0.21.16：**L1 原文窗的 kind 排除表 —— 唯一真源**（`assemble()` 和 `after_anchor` 共用）。
 *
 *   为什么拆成两个常量：L1 的排除发生在**两个阶段**，混成一个必然写错。
 *     ① 查询层就排掉：`summary_marker` / `memory_op` / `tool_call` / `tool_result`（它们不是对话内容）。
 *        ★ `tool_result`（v1.22.4 补入）：落库留痕摘要仅供时间线查阅，本轮多跳工具结果由内存 `role: 'tool'`
 *          原生回灌，无需也不应以 `assistant`/`user` 文本灌进跨轮 L1 导致模型模仿工具摘要行或挤占上下文窗口。
 *        ★ `system_note` **不在这层** —— v0.18.2 特意让 handoff note 能进来（`context.ts:865-870`）。
 *     ② 后置过滤：`capHandoffNotes()` 把**非 handoff** 的 `system_note` 全丢掉，handoff 只留最近 4 条。
 *
 *   于是「L1 最终看不到哪些 kind」= ① + `pass`（`excludePass`）+ `system_note`（② 的净效果）。
 *   `after_anchor` 数的是「锚点后还有几条原文」，必须用**净效果**那一列；
 *   用查询层那一列会数进一堆系统消息，提示该出的时候不出。
 *
 *   ★ 别再各写一份：`context.ts` 里那份字面量数组已经改成 import 这一个常量。
 */
export const L1_QUERY_EXCLUDED_KINDS = ['summary_marker', 'memory_op', 'tool_call', 'tool_result'] as const;

/** L1 最终**看不到**的 kind（查询层 + 后置过滤的净效果） */
export const L1_EFFECTIVE_EXCLUDED_KINDS = [...L1_QUERY_EXCLUDED_KINDS, 'pass', 'system_note'] as const;

/** 给 SQL 用的 IN 列表（常量集中在一处，别让两条 SQL 各拼各的） */
const L1_EFFECTIVE_KIND_SQL = L1_EFFECTIVE_EXCLUDED_KINDS.map((k) => `'${k}'`).join(',');

/**
 * ★★ v1.13.1（P3）：时间线可见消息的唯一 SQL 谓词真源（`visibleMessages` 与 `listSessions` 共用）。
 *   - 基础条件：未删除，或已撤回的 text/sticker 墓碑；排除 pass。
 *   - `includeToolResult === false` 时额外排除 `tool_result`（与 UI 时间线可见条数对齐）。
 */
export function timelineVisibleWhereSql(opts: { includeToolResult: boolean }): string {
  const base = "(deleted = 0 OR (deleted = 1 AND kind IN ('text','sticker'))) AND kind <> 'pass'";
  return opts.includeToolResult ? base : `${base} AND kind <> 'tool_result'`;
}

/** 预设头像池（与 apps/web/public/preset-avatars 对应；原图在 avatar/） */
const PRESET_POOL: { slug: string; accent: string }[] = [
  { slug: 'deepseek', accent: '#4D6BFE' },
  { slug: 'qwen', accent: '#615CED' },
  { slug: 'claude', accent: '#D97757' },
  { slug: 'chatgpt', accent: '#10A37F' },
  { slug: 'gemini', accent: '#8E75F0' },
  { slug: 'grok', accent: '#4A4A4A' },
  { slug: 'glm', accent: '#5B7FD4' },
  { slug: 'kimi', accent: '#3B5BA9' },
  { slug: 'seed', accent: '#8B5CF6' },
];

function pickBySeed(seed: string): { slug: string; accent: string } {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return PRESET_POOL[h % PRESET_POOL.length]!;
}

/** 新 agent 没指定头像时，按 id 稳定分配一个预设（同一 id 永远同一张） */
function fallbackPreset(seed: string): string {
  return `preset:${pickBySeed(seed).slug}`;
}

function autoAccent(seed: string): string {
  return pickBySeed(seed).accent;
}

/**
 * ★★ 2026-11-26：`refill` 已删（枚举收窄成 `once | merge`），但**老库里还有这个值**——
 *   实测 live 库 2 个群仍在用它（v0.19 模型档位、v0.18 文件工作台）。
 *   所以解析层要把它归一化成 `once`，否则老库读出来就是一个类型外的值。
 *
 * ★ 打 WARN 但**按 chatId 去重只打一次**：
 *   `parseRules` 每次读 chat 都会跑（列表接口、每个子轮开头都会重读），
 *   不去重的话日志一屏全是它（千问 / 吉米奈 / 小克都提了这条）。
 *
 * ★ 只对 `refill` 打 WARN。**缺 `max_speaks_per_agent` 不打** ——
 *   live 库 13 个会话全都缺这个字段，那不是迁移异常，那是「默认值」的定义本身。
 */
const refillWarned = new Set<string>();

function normalizePoolMode(raw: unknown, chatter: string): 'once' | 'merge' {
  if (raw === 'merge') return 'merge';
  if (raw === 'refill') {
    if (!refillWarned.has(chatter)) {
      refillWarned.add(chatter);
      // eslint-disable-next-line no-console
      console.warn(`[rules] ${chatter}: pool_mode='refill' 已废弃（等价 once），已按 once 运行。下次保存规则时会写回 once。`);
    }
    return 'once';
  }
  return 'once';
}

/**
 * 解析群规则。
 *
 * ★ v0.5.4：只认 DEFAULT_RULES 里有的键。
 *   以前是 `{ ...DEFAULT_RULES, ...JSON.parse(json) }` —— 老库里已经废弃的键
 *   （比如删掉的 `relevance_gate`）会被原样带出来，于是「删掉的字段」永远删不干净：
 *   API 还在回它、保存时又写回去。
 *   现在白名单过滤：未知键在解析时丢掉，下次保存规则时自然就从库里消失了。
 */
function parseRules(json: string | null | undefined, chatter = 'unknown'): Required<ChatRules> {
  if (!json) return { ...DEFAULT_RULES };
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    const out: Record<string, unknown> = { ...DEFAULT_RULES };
    for (const key of Object.keys(DEFAULT_RULES)) {
      if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
    }
    out.pool_mode = normalizePoolMode(out.pool_mode, chatter);
    return out as Required<ChatRules>;
  } catch {
    return { ...DEFAULT_RULES };
  }
}

function toMessage(row: MessageRow): Message {
  const { body_json, usage_json, ...rest } = row;
  let body: MessageBody = { text: '' };
  try {
    body = JSON.parse(body_json) as MessageBody;
  } catch {
    body = { text: body_json };
  }
  let usage: Usage | null = null;
  if (usage_json) {
    try {
      usage = JSON.parse(usage_json) as Usage;
    } catch {
      usage = null;
    }
  }
  return { ...rest, body, usage };
}

// ---------------------------------------------------------------- agents

export function listAgents(): Agent[] {
  return getDb().prepare('SELECT * FROM agents ORDER BY created_at ASC').all() as unknown as Agent[];
}

export function getAgent(id: string): Agent | null {
  return (getDb().prepare('SELECT * FROM agents WHERE id = ?').get(id) as unknown as Agent) ?? null;
}

export function getAgentByHandle(handle: string): Agent | null {
  return (getDb().prepare('SELECT * FROM agents WHERE handle = ?').get(handle) as unknown as Agent) ?? null;
}

export function insertAgent(input: Partial<Agent> & { name: string; persona: string }): Agent {
  const id = input.id || ulid();
  const handle = input.handle || `a${id.slice(-6).toLowerCase()}`;
  // 没指定头像时按名字稳定挑一个预设（同一名字永远同一张，看起来不随机）
  const autoPreset =
    input.avatar_thumb_blob === undefined && input.avatar_blob === undefined ? fallbackPreset(id) : (input.avatar_thumb_blob ?? null);
  getDb()
    .prepare(
      `INSERT INTO agents (id,name,handle,avatar_blob,avatar_thumb_blob,avatar_focus,accent_color,persona,
        persona_extra_json,kind,provider_id,model_id,params_json,memory_policy_json,speak_weight,last_spoke_at,enabled,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      input.name,
      handle,
      input.avatar_blob ?? autoPreset,
      input.avatar_thumb_blob ?? autoPreset,
      input.avatar_focus ?? '50% 30%',
      input.accent_color ?? autoAccent(id),
      input.persona,
      input.persona_extra_json ?? null,
      /**
       * ★ v0.20.0：外部 agent 也是 `agents` 表的一行，只是 `kind='external'`。
       *   它没有 provider/model（在别的进程里跑模型），一律落 null —— 存了也没人用，
       *   还会让 `resolveModel()` 以为它能被抽中。
       */
      input.kind === 'external' ? 'external' : 'hosted',
      input.kind === 'external' ? null : (input.provider_id ?? null),
      input.kind === 'external' ? null : (input.model_id ?? null),
      /**
       * ★ 2026-11-27（v0.21.13）：默认 `max_tokens` **1024 → 65536**（六月 11-25 拍）。
       *   1024 一轮工具调用就用完，新 agent 第一轮就被截断，显示成「没说话」。
       *   65536 在 DeepSeek 有效区间内；别家上限更低时 `turn.ts` 会读
       *   `valid range is [1, N]` 自动降档重试一次。存量 agent 用 `bump-max-tokens.mjs` 抬。
       */
      input.params_json ?? JSON.stringify({ temperature: 0.8, max_tokens: 65536 }),
      input.memory_policy_json ?? null,
      input.speak_weight ?? 1.0,
      null,
      input.enabled ?? 1,
      now(),
    );
  return getAgent(id)!;
}

export function updateAgent(id: string, patch: Partial<Agent>): Agent | null {
  const current = getAgent(id);
  if (!current) return null;
  const merged = { ...current, ...patch };
  getDb()
    .prepare(
      `UPDATE agents SET name=?,handle=?,avatar_blob=?,avatar_thumb_blob=?,avatar_focus=?,accent_color=?,persona=?,
        persona_extra_json=?,provider_id=?,model_id=?,params_json=?,memory_policy_json=?,speak_weight=?,enabled=?
       WHERE id=?`,
    )
    .run(
      merged.name,
      merged.handle,
      merged.avatar_blob,
      merged.avatar_thumb_blob,
      merged.avatar_focus,
      merged.accent_color,
      merged.persona,
      merged.persona_extra_json,
      merged.provider_id,
      merged.model_id,
      merged.params_json,
      merged.memory_policy_json,
      merged.speak_weight,
      merged.enabled,
      id,
    );
  return getAgent(id);
}

export function touchAgentSpoke(id: string): void {
  getDb().prepare('UPDATE agents SET last_spoke_at = ? WHERE id = ?').run(now(), id);
}

/**
 * 删 agent：**不硬删它学到的长期记忆**，只标哨兵。
 *
 * ★★ v0.21.12（六月拍板）：`memories` 里该 agent 的行标
 *   `superseded_by='__agent_deleted__'` —— 库里保留、检索不到、抽屉不显示。
 *
 *   为什么不做硬删：那些是 agent 学到的长期记忆，删了**没有恢复路径**；
 *   标记之后行还在库里，`scripts/restore-agent-memories.mjs` 能把它们挂回一个
 *   重建出来的同 handle agent（真的想清干净再手动删）。
 *
 * ★★ 三步顺序**不能反**（小克抓的）：
 *   ① 先 `SELECT id ... AND superseded_by IS NULL` **收集 id 列表**
 *   ② 再 `UPDATE ... SET superseded_by='__agent_deleted__'`
 *   ③ 最后**按 id 列表逐条**删 FTS 行
 *
 *   反过来的话，第 ① 步之后 `superseded_by IS NULL` 就选不到这些行了 → FTS 漏删。
 *   ★ 为什么一定要删 FTS：`forgetMemory()` / `supersedeMemory()` 两处先例**都删**，
 *     这里不删就是两套口径（实测 live 库真有 2 行「已标哨兵但 FTS 还在」的历史遗留）。
 *
 * ★ 为什么 `WHERE ... AND superseded_by IS NULL` 不能少（猫猫抓的）：
 *   不加的话，该 agent 原本 `'__forgotten__'`（用户主动忘掉的）和版本链上的旧行
 *   会被一起覆盖成 `'__agent_deleted__'` —— 恢复时就把「用户明确忘掉的东西」也还回来了。
 *
 * ★ 顺手记一行「谁被删了」到 settings（`memories.deleted_agent.<id>`，零 schema）：
 *   恢复脚本要按 handle 找重建后的 agent，而**旧 agent 的名字只在冗余里** ——
 *   不记这一行，人面对一串 ULID 根本选不出「我要恢复的是哪个」。
 */
export function deleteAgent(id: string): void {
  const db = getDb();
  const agent = getAgent(id);
  db.exec('BEGIN IMMEDIATE');
  try {
    // ① 先收集「活着的」记忆 id（UPDATE 之后这些行就选不到了）
    const rows = db
      .prepare("SELECT id FROM memories WHERE owner_kind='agent' AND owner_id=? AND superseded_by IS NULL")
      .all(id) as unknown as { id: string }[];

    // ② 标哨兵（带 IS NULL，护住原有的 __forgotten__ / 版本链）
    db.prepare(
      "UPDATE memories SET superseded_by='__agent_deleted__', updated_at=? WHERE owner_kind='agent' AND owner_id=? AND superseded_by IS NULL",
    ).run(now(), id);

    // ③ 逐条删 FTS（和 forgetMemory / supersedeMemory 一模一样）
    const delFts = db.prepare('DELETE FROM memories_fts WHERE rowid=(SELECT rowid FROM memories WHERE id=?)');
    for (const r of rows) delFts.run(r.id);

    db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    db.prepare('DELETE FROM chat_members WHERE member_id = ?').run(id);
    /**
     * ★ v0.20.0：外部 agent 的善后（§2.1.2）。
     *   key **软撤销**不物理删（`agent_gone` 这个 reason 才能被验到）；
     *   游标行物理删（游标是私有的读取位置，agent 没了没有意义，留着还会让 unread 数到一个不存在的读者）。
     */
    db.prepare("UPDATE external_keys SET revoked_at=?, revoked_reason='agent_deleted' WHERE agent_id=? AND revoked_at IS NULL").run(now(), id);
    db.prepare('DELETE FROM cursors WHERE member_id = ?').run(id);

    if (agent) {
      setSetting(`memories.deleted_agent.${id}`, {
        plain: JSON.stringify({ name: agent.name, handle: agent.handle, at: now() }),
      });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------------------------------------------------------------- external keys（v0.20.0）

/**
 * 外部 agent 的凭据行（§2.1 / §3.1）。
 * ★ 库里只有 `key_hash`（sha256 hex）和 `key_prefix`，**明文永不落库**、不进日志。
 */
export interface ExternalKeyRow {
  id: string;
  agent_id: string;
  name: string | null;
  key_hash: string;
  key_prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  revoked_reason: string | null;
}

export function insertExternalKey(input: {
  id?: string;
  agent_id: string;
  name?: string | null;
  key_hash: string;
  key_prefix: string;
}): ExternalKeyRow {
  const id = input.id || ulid();
  getDb()
    .prepare('INSERT INTO external_keys (id,agent_id,name,key_hash,key_prefix,created_at,last_used_at,revoked_at,revoked_reason) VALUES (?,?,?,?,?,?,NULL,NULL,NULL)')
    .run(id, input.agent_id, input.name ?? null, input.key_hash, input.key_prefix, now());
  return getExternalKey(id)!;
}

export function getExternalKey(id: string): ExternalKeyRow | null {
  return (getDb().prepare('SELECT * FROM external_keys WHERE id = ?').get(id) as unknown as ExternalKeyRow) ?? null;
}

/** 校验用：按 sha256 找一把「活着」的 key。撤销的也要返回（好回 `revoked` 而不是 `unknown`）。 */
export function getExternalKeyByHash(keyHash: string): ExternalKeyRow | null {
  return (getDb().prepare('SELECT * FROM external_keys WHERE key_hash = ?').get(keyHash) as unknown as ExternalKeyRow) ?? null;
}

export function listExternalKeys(agentId?: string): ExternalKeyRow[] {
  if (agentId) {
    return getDb().prepare('SELECT * FROM external_keys WHERE agent_id = ? ORDER BY created_at DESC').all(agentId) as unknown as ExternalKeyRow[];
  }
  return getDb().prepare('SELECT * FROM external_keys ORDER BY created_at DESC').all() as unknown as ExternalKeyRow[];
}

/** 记一次使用（鉴权成功后调，调用方自己节流到 60 秒一次，别每请求都写）。 */
export function touchExternalKey(id: string): void {
  getDb().prepare('UPDATE external_keys SET last_used_at = ? WHERE id = ?').run(now(), id);
}

/** 软撤销：不物理删，`revoked_reason` 留证据（'manual' / 'agent_deleted'）。 */
export function revokeExternalKey(id: string, reason = 'manual'): boolean {
  const r = getDb().prepare('UPDATE external_keys SET revoked_at=?, revoked_reason=? WHERE id=? AND revoked_at IS NULL').run(now(), reason, id);
  return Number(r.changes) > 0;
}

// ---------------------------------------------------------------- providers

export function listProviders(): ProviderRow[] {
  return getDb().prepare('SELECT * FROM providers ORDER BY created_at ASC').all() as unknown as ProviderRow[];
}

export function getProvider(id: string): ProviderRow | null {
  return (getDb().prepare('SELECT * FROM providers WHERE id = ?').get(id) as unknown as ProviderRow) ?? null;
}

export function toProviderSafe(row: ProviderRow, masked: string | null): ProviderSafe {
  const { api_key_enc, key_dek_enc, ...rest } = row;
  return { ...rest, has_key: !!api_key_enc, api_key_masked: masked };
}

export function insertProvider(input: {
  id?: string;
  label: string;
  kind: string;
  base_url: string;
  api_key_enc?: Uint8Array | null;
  key_dek_enc?: Uint8Array | null;
  extra_json?: string | null;
}): ProviderRow {
  const id = input.id || ulid();
  const ts = now();
  getDb()
    .prepare(
      `INSERT INTO providers (id,label,kind,base_url,api_key_enc,key_dek_enc,extra_json,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(id, input.label, input.kind, input.base_url, input.api_key_enc ?? null, input.key_dek_enc ?? null, input.extra_json ?? null, ts, ts);
  return getProvider(id)!;
}

export function updateProvider(
  id: string,
  patch: Partial<Pick<ProviderRow, 'label' | 'kind' | 'base_url' | 'api_key_enc' | 'key_dek_enc' | 'extra_json'>>,
): ProviderRow | null {
  const cur = getProvider(id);
  if (!cur) return null;
  const m = { ...cur, ...patch };
  getDb()
    .prepare('UPDATE providers SET label=?,kind=?,base_url=?,api_key_enc=?,key_dek_enc=?,extra_json=?,updated_at=? WHERE id=?')
    .run(m.label, m.kind, m.base_url, m.api_key_enc ?? null, m.key_dek_enc ?? null, m.extra_json ?? null, now(), id);
  return getProvider(id);
}

export function deleteProvider(id: string): void {
  getDb().prepare('DELETE FROM providers WHERE id = ?').run(id);
}

// ---------------------------------------------------------------- chats

/**
 * 会话列表。
 *
 * ★★ v0.21.12：加了**第二排序键 `id DESC`**（六月这一轮的三个必修 bug 之一）。
 *
 *   为什么必须要：`updated_at` 是毫秒，同一毫秒里建两个会话（比如「新会话」连点、
 *   或者测试脚本一口气建几个）它们的相对顺序就是**未定义**的 —— SQLite 不保证稳定，
 *   而「置顶/取消置顶」这一轮要靠这个顺序做断言：不稳定 = 验收随机红。
 *
 *   ★ 为什么是 `id DESC` 而不是 `rowid`：`chats` 表是 `id TEXT PRIMARY KEY`，
 *     rowid 是**隐式**的，`VACUUM` 可能重排它（小克在评审里点的）。
 *     `id` 是 ULID，字典序在同毫秒内也是递增的（另有 `nextRand` 保证不回绕），
 *     所以「更新的 id 排在前面」这条语义成立。
 *
 *   ★ 口径只说「**确定性全序**」，不说「id 等于时间序」：ULID 生成端在同毫秒
 *     极端情况下会推进逻辑毫秒（见 `ulid.ts` 的 nextRand），那时 id 和时间不完全同步。
 */
export function listChats(includeArchived = false): Chat[] {
  const sql = includeArchived
    ? 'SELECT * FROM chats ORDER BY updated_at DESC, id DESC'
    : 'SELECT * FROM chats WHERE archived = 0 ORDER BY updated_at DESC, id DESC';
  return getDb().prepare(sql).all() as unknown as Chat[];
}

export function getChat(id: string): Chat | null {
  return (getDb().prepare('SELECT * FROM chats WHERE id = ?').get(id) as unknown as Chat) ?? null;
}

/**
 * 左栏预览：每个 chat 最后一条**可见**消息。
 *
 * ★ 2026-12-01（六月报的「不是活跃窗口看不到最近消息」）：
 *   以前左栏只看当前会话的 `messages`，别的 chat 没数据，一直显示成员数/空白。
 *
 * ★ 为什么取每个 chat 的**前 3 条**再在 JS 里挑：`turn_outcome` 在 `body_json` 里，
 *   不能在 SQL 里用 `json_extract` 全表过滤（小克评审点名）；取 3 条足够跳过
 *   pass / noop / empty 这些不可见行，又不会把整表扫进内存。
 */
const PREVIEW_KINDS = ['text', 'image', 'file', 'sticker'] as const;

function previewOfRow(r: {
  id: string;
  seq: number;
  sender_kind: SenderKind;
  sender_id: string | null;
  kind: MessageKind;
  body_json: string;
  created_at: number;
  completed_at: number | null;
}): LastMessagePreview | null {
  let body: MessageBody;
  try {
    body = JSON.parse(r.body_json) as MessageBody;
  } catch {
    return null;
  }
  // pass / noop_with_trace / empty_completion 都不该成为预览
  if (body.turn_outcome) return null;
  let text = String(body.text ?? '').trim();
  if (!text) {
    const atts = Array.isArray(body.attachments) ? body.attachments : [];
    const img = atts.find((a) => (a.mime ?? '').startsWith('image/'));
    if (img) text = '[图片]';
    else if (atts.length) text = `[文件] ${atts[0]!.name ?? ''}`.trim();
  }
  if (!text) return null;
  return {
    id: r.id,
    seq: r.seq,
    sender_kind: r.sender_kind,
    sender_id: r.sender_id,
    kind: r.kind,
    text: text.slice(0, 120),
    // ★ v1.17.2：只有 agent 的预览时间取完成时刻（NULL 回退 created_at）；user / 其它 kind 不串列
    at: r.sender_kind === 'agent' ? (r.completed_at ?? r.created_at) : r.created_at,
  };
}

export function lastMessagePreviews(chatIds?: string[]): Map<string, LastMessagePreview> {
  const out = new Map<string, LastMessagePreview>();
  if (chatIds && chatIds.length === 0) return out;
  const where = chatIds?.length ? ` AND m.chat_id IN (${chatIds.map(() => '?').join(',')})` : '';
  const rows = getDb()
    .prepare(
      `SELECT * FROM (
         SELECT m.chat_id, m.id, m.seq, m.sender_kind, m.sender_id, m.kind, m.body_json, m.created_at, m.completed_at,
                ROW_NUMBER() OVER (PARTITION BY m.chat_id ORDER BY m.seq DESC) AS rn
         FROM messages m
         WHERE m.deleted = 0
           AND m.kind IN (${PREVIEW_KINDS.map(() => '?').join(',')})
           AND m.status NOT IN ('queued','streaming')${where}
       ) WHERE rn <= 3
       ORDER BY chat_id, seq DESC`,
    )
    .all(...PREVIEW_KINDS, ...(chatIds ?? [])) as unknown as {
    chat_id: string;
    id: string;
    seq: number;
    sender_kind: SenderKind;
    sender_id: string | null;
    kind: MessageKind;
    body_json: string;
    created_at: number;
    completed_at: number | null;
  }[];
  for (const r of rows) {
    if (out.has(r.chat_id)) continue;
    const p = previewOfRow(r);
    if (p) out.set(r.chat_id, p);
  }
  return out;
}

/** 单个 chat 的预览（创建/更新回执用；没有消息就 null） */
export function lastMessagePreview(chatId: string): LastMessagePreview | null {
  return lastMessagePreviews([chatId]).get(chatId) ?? null;
}

/**
 * 全局群规则（★ 2026-12-01）：存 `settings['chat_rules.global']`。
 *
 * ★ 只存**策略字段**；`safe_mode*` 是每个群的刹车，`model_tier`/`summary_mode`
 *   是每个群自己的档位，都不跟全局。`rules_mode` 也不进来（它描述「这条群跟不跟」）。
 */
const GLOBAL_RULES_KEY = 'chat_rules.global';
const GLOBAL_RULE_KEYS = [
  'speak_policy',
  'mention_mode',
  'pool_window',
  'pool_size',
  'pool_mode',
  'agent_can_pass',
  'gate_mode',
  'min_speakers',
  'max_speakers_per_round',
  'max_speaks_per_agent',
  'max_agent_chain',
  'maxAutoTurns',
  'poolBudget',
  'auto_continue',
  'cooldown_seconds',
  'cooldown_max',
  'cooldown_scope',
  'budget_max_tokens',
  'budget_max_cost',
  /** ★ v1.1：外部 agent 辅助管理的群级开关（必须在这里，否则存进去被 parseRules 丢掉） */
  'external_admin',
] as const satisfies readonly (keyof ChatRules)[];

const RULES_EPOCH_KEY = 'runtime.rules_epoch';
let currentRulesEpoch: number | null = null;
let epochBoundDb: DB | null = null;
let rulesRevSeq = 0;
const chatRulesRev = new Map<string, number>();
let globalRulesRev = 0;

/**
 * 进程启动初始化 DB 后（main.ts 紧接 migrate(db) 之后）显式调用；
 * 同步事务内原子读出 settings['runtime.rules_epoch']（缺省 0）、加 1 写回，
 * 绑定当前 DB handle 并重置内存 rulesRevSeq / globalRulesRev / chatRulesRev。
 */
export function initRulesEpoch(): number {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  let next: number;
  try {
    const raw = getSetting(RULES_EPOCH_KEY)?.plain;
    const prev = Math.max(0, Math.floor(Number(raw)) || 0);
    next = prev + 1;
    setSetting(RULES_EPOCH_KEY, { plain: String(next) });
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
  currentRulesEpoch = next;
  epochBoundDb = db;
  rulesRevSeq = 0;
  globalRulesRev = 0;
  chatRulesRev.clear();
  return next;
}

/**
 * 返回当前进程单调 rulesEpoch；若单测通过 setDb(freshMemoryDb()) / closeDb()
 * 切换了隔离 DB handle，自动对新库触发一次 initRulesEpoch()，确保测试绝不互相污染。
 */
export function getRulesEpoch(): number {
  const db = getDb();
  if (currentRulesEpoch === null || epochBoundDb !== db) {
    return initRulesEpoch();
  }
  return currentRulesEpoch;
}

export function bumpChatRulesRev(chatId: string): number {
  getRulesEpoch();
  const next = ++rulesRevSeq;
  chatRulesRev.set(chatId, next);
  return next;
}

export function getChatRulesRev(chatId: string, ownRulesMode: 'inherit' | 'custom'): number;
export function getChatRulesRev(chat: Chat): number;
export function getChatRulesRev(chatIdOrChat: string | Chat, ownRulesMode?: 'inherit' | 'custom'): number {
  getRulesEpoch();
  if (typeof chatIdOrChat === 'string') {
    const ownRev = chatRulesRev.get(chatIdOrChat) ?? 0;
    return ownRulesMode === 'inherit' ? Math.max(ownRev, globalRulesRev) : ownRev;
  }
  const ownRev = chatRulesRev.get(chatIdOrChat.id) ?? 0;
  const own = parseRules(chatIdOrChat.rules_json, chatIdOrChat.id);
  return chatIdOrChat.kind === 'group' && own.rules_mode === 'inherit'
    ? Math.max(ownRev, globalRulesRev)
    : ownRev;
}

export function readGlobalRules(): Required<ChatRules> {
  const row = getSetting(GLOBAL_RULES_KEY);
  if (!row?.plain) return { ...DEFAULT_RULES };
  return parseRules(row.plain, 'global');
}

export function writeGlobalRules(patch: Partial<ChatRules>): Required<ChatRules> {
  const next = readGlobalRules();
  for (const key of GLOBAL_RULE_KEYS) {
    const v = patch[key];
    if (v !== undefined && v !== null) {
      (next as unknown as Record<string, unknown>)[key] = v;
    }
  }
  setSetting(GLOBAL_RULES_KEY, { plain: JSON.stringify(next) });
  getRulesEpoch();
  globalRulesRev = ++rulesRevSeq;
  return next;
}

export function chatRules(chat: Chat): Required<ChatRules> {
  // ★ 2026-11-26：把 chatId 传下去，`refill` 废弃值那条 WARN 才能带上「是哪个群」
  const own = parseRules(chat.rules_json, chat.id);
  /**
   * ★ 2026-12-01：群规则「跟随全局 / 独立配置」。
   *   `inherit` 时策略字段吃全局，但刹车 / 模型档 / 摘要三态仍然只看本群 ——
   *   全局不能替某个群踩刹车，也不能替它切模型。
   */
  if (chat.kind !== 'group' || own.rules_mode !== 'inherit') return own;
  return {
    ...readGlobalRules(),
    rules_mode: 'inherit',
    safe_mode: own.safe_mode,
    safe_mode_until: own.safe_mode_until,
    safe_mode_reason: own.safe_mode_reason,
    safe_mode_at: own.safe_mode_at,
    model_tier: own.model_tier,
    summary_mode: own.summary_mode,
  };
}

export function listMembers(chatId: string): string[] {
  const rows = getDb()
    .prepare('SELECT member_id FROM chat_members WHERE chat_id = ? AND left_at IS NULL')
    .all(chatId) as unknown as { member_id: string }[];
  return rows.map((r) => r.member_id);
}

export function insertChat(input: {
  id?: string;
  kind: 'dm' | 'group';
  title?: string | null;
  members: string[];
  rules?: Partial<ChatRules>;
  /**
   * ★ v1.7：谁建的（外部 agent 的 id）。NULL = 不是外部建的（内部/存量）。
   *   ★ 与成员行、session 在同一次调用里落库 —— 不做「先建群再 UPDATE」，
   *     那种写法崩在中间会出现「群在、没有创建者」，事后无法补。
   */
  createdBy?: string | null;
}): Chat {
  const id = input.id || ulid();
  const ts = now();
  const db = getDb();
  const hasOwnRules = !!input.rules && Object.keys(input.rules).length > 0;
  const rules = {
    ...DEFAULT_RULES,
    /**
     * ★ 2026-12-01：新群默认跟随全局；**但调用方显式带了 rules 就按独立配置**
     *   （建群时手改过规则、API/测试建群都是这个意思）。
     *   存量群没有 rules_mode 字段 → parseRules 回落 custom，行为不变。
     */
    ...(input.kind === 'group' && !hasOwnRules ? { rules_mode: 'inherit' as const } : {}),
    ...(input.rules || {}),
  };
  db.prepare(
    `INSERT INTO chats (id,kind,title,avatar_blob,avatar_thumb_blob,rules_json,shared_memory_json,pinned_json,archived,created_at,updated_at,created_by)
     VALUES (?,?,?,?,?,?,?,?,0,?,?,?)`,
  ).run(id, input.kind, input.title ?? null, null, null, JSON.stringify(rules), JSON.stringify({}), null, ts, ts, input.createdBy ?? null);
  for (const m of input.members) addMember(id, m, 'member');
  // 每个 chat 自动建 session#1
  const sid = ulid();
  db.prepare('INSERT INTO sessions (id,chat_id,title,status,started_at,ended_at,summary,summary_until_seq,forked_from,stats_json) VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    sid,
    id,
    sessionTitle(ts),
    'active',
    ts,
    null,
    null,
    null,
    null,
    JSON.stringify({ tokens_in: 0, tokens_out: 0, cost: 0, turns: 0 }),
  );
  return getChat(id)!;
}

function sessionTitle(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} 新会话`;
}

/** v0.20.0：加成员时外部 agent 数量超限。路由层映射成 409 `EXT_TOO_MANY_IN_CHAT`。 */
export class ExternalMemberLimitError extends Error {
  readonly code = 'EXT_TOO_MANY_IN_CHAT';
  constructor(
    readonly chatId: string,
    readonly max: number,
  ) {
    super(`external member limit reached (max=${max})`);
    this.name = 'ExternalMemberLimitError';
  }
}

/** 每群外部 agent 上限（`settings.external.max_per_chat`，默认 1，范围 1..10）。 */
export function externalMemberLimit(): number {
  const raw = getSetting('external.max_per_chat')?.plain;
  const n = raw == null ? 1 : Number(raw);
  if (!Number.isInteger(n)) return 1;
  return Math.min(10, Math.max(1, n));
}

/**
 * 加成员。
 *
 * ★ v0.20.0 两处变化：
 *   ① **写 `joined_seq`** = 加进来的那一刻的 `maxSeq(chat)`（空群 0）。这是外部 agent 的
 *      读取下限：入群之前的历史看不见。**列是 NOT NULL DEFAULT 0**，不能用 NULL ——
 *      SQLite 的 `max()` 遇 NULL 会返回 NULL，读取下限直接算成空。
 *   ② **每群外部 agent 数上限**在这里判（`settings.external.max_per_chat`，默认 1）：
 *      三条加成员路径（建群带 members / POST members / PUT 改成员）都走这个函数，
 *      在路由层判会漏。计数与插入在同一个同步段里，Node 单线程不会插进来。
 *
 * ★ 重复加同一个人：**活着的成员保留原 `joined_seq`**（不能因为再点一次「保存」就把
 *   他变成「刚入群」）；已经 `left_at` 的重新加回来才拿新的（移出再拉回会丢中间那段，
 *   这是设计接受的副作用）。
 */
export function addMember(chatId: string, memberId: string, role = 'member'): void {
  const db = getDb();
  const seq = (db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id=?').get(chatId) as { n: number }).n;

  const agent = getAgent(memberId);
  if (agent?.kind === 'external' && agent.enabled === 1) {
    const already = db
      .prepare('SELECT 1 AS x FROM chat_members WHERE chat_id=? AND member_id=? AND left_at IS NULL')
      .get(chatId, memberId);
    if (!already) {
      const count = db
        .prepare(
          `SELECT COUNT(*) AS n FROM chat_members m JOIN agents a ON a.id=m.member_id
            WHERE m.chat_id=? AND m.left_at IS NULL AND a.kind='external' AND a.enabled=1`,
        )
        .get(chatId) as { n: number };
      const max = externalMemberLimit();
      if (count.n >= max) throw new ExternalMemberLimitError(chatId, max);
    }
  }

  db.prepare(
    `INSERT INTO chat_members (chat_id,member_id,role,joined_at,left_at,joined_seq) VALUES (?,?,?,?,NULL,?)
     ON CONFLICT(chat_id,member_id) DO UPDATE SET
       role=excluded.role,
       left_at=NULL,
       joined_seq=CASE WHEN chat_members.left_at IS NOT NULL THEN excluded.joined_seq ELSE chat_members.joined_seq END`,
  ).run(chatId, memberId, role, now(), seq);
}

export function removeMember(chatId: string, memberId: string): void {
  getDb().prepare('UPDATE chat_members SET left_at = ? WHERE chat_id = ? AND member_id = ?').run(now(), chatId, memberId);
}

/**
 * 改 chat 的元信息。
 *
 * ★ v0.11 加了头像两列：群聊能换头像了（DM 也能 —— 但 DM 的标题语义见下）。
 *
 * ★ DM 的 title 现在**可以是自定义的**（v0.11 六月拍板）：
 *   以前 DM 的 title 恒为 null，前端用「对方 agent 的名字」推出来。
 *   现在允许写一个自定义标题，显示规则是 `「agent名 - 自定义标题」`，
 *   没自定义就是纯 agent 名。**后端不拼这个名字**，它只存 title，
 *   显示由前端 `chatDisplayName()` 统一决定（不然导出、气泡、列表各拼一套）。
 */
export function updateChat(
  id: string,
  patch: {
    title?: string | null;
    rules?: Partial<ChatRules>;
    archived?: number;
    avatar_blob?: string | null;
    avatar_thumb_blob?: string | null;
  },
): Chat | null {
  const cur = getChat(id);
  if (!cur) return null;
  const own = parseRules(cur.rules_json, cur.id);
  const baseRules =
    cur.kind === 'group' && own.rules_mode === 'inherit' && patch.rules?.rules_mode === 'custom'
      ? chatRules(cur)
      : own;
  const rules = patch.rules ? JSON.stringify({ ...baseRules, ...patch.rules }) : cur.rules_json;
  getDb()
    .prepare('UPDATE chats SET title=?, rules_json=?, archived=?, avatar_blob=?, avatar_thumb_blob=?, updated_at=? WHERE id=?')
    .run(
      patch.title !== undefined ? patch.title : cur.title,
      rules,
      patch.archived ?? cur.archived,
      patch.avatar_blob !== undefined ? patch.avatar_blob : cur.avatar_blob,
      patch.avatar_thumb_blob !== undefined ? patch.avatar_thumb_blob : cur.avatar_thumb_blob,
      now(),
      id,
    );
  if (patch.rules) bumpChatRulesRev(id);
  return getChat(id);
}

/**
 * ★ v1.7：按「原样 merge」改 `rules_json`，**非白名单的键一个都不动**。
 *
 *   与 `updateChat({rules})` 的区别：那个走 `parseRules()`，只认识 `ChatRules` 类型里有的键，
 *   会把库里别的键洗掉。外部结构口只能改白名单那 7 个，别的键要原样留着。
 *
 *   `patch[k] = null` 表示**删掉这个键**（回默认），不是写成 null。
 */
export function patchChatRulesRaw(id: string, patch: Record<string, unknown>): Chat | null {
  const cur = getChat(id);
  if (!cur) return null;
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(cur.rules_json ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    raw = {};
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete raw[k];
    else raw[k] = v;
  }
  getDb().prepare('UPDATE chats SET rules_json=?, updated_at=? WHERE id=?').run(JSON.stringify(raw), now(), id);
  bumpChatRulesRev(id);
  return getChat(id);
}

export function touchChat(id: string): void {
  getDb().prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), id);
}

/**
 * 删会话：**一个事务，六张表全清**。
 *
 * ★★ v0.21.12 修的两个洞（六月这一轮的孤儿数据清理）：
 *
 *   ① **没有事务**。六条 DELETE 裸跑，中途崩了就留半截 ——
 *      比如 messages 删了、chats 还在，或者反过来留一堆没有宿主的行。
 *      现在整段包 `BEGIN IMMEDIATE`，失败整体回滚（`repo.ts` 里 appendMessage 早就有先例）。
 *
 *   ② **漏了 `reflect_state`**。实测 live 库 136 行里有 117 行是孤儿，
 *      全是「chat 早删了、反思状态还留着」—— `readState()` 会给不存在的 chat 建行，
 *      删 chat 时又没人清，越攒越多。
 *
 *   ★ 顺序也要紧：**先 `messages_fts` 后 `messages`**。
 *     FTS 的删除条件里带着 `SELECT rowid FROM messages WHERE chat_id=?`，
 *     反过来的话 messages 已经没了，子查询空 → FTS 行残留（小克点的）。
 *
 *   ★ 还有一张表这里**故意不碰**：`sticker_windows` 是 settings 里的键，
 *     路由那边单独调 `dropStickerWindow()`（v0.13.2 就这么分的），不并进来。
 */
export function deleteChat(id: string): { messages: number; sessions: number; groupMemories: number } {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    // 1. 群级记忆级联（先于 chats，绝不触碰 owner_kind IN ('agent', 'user')）
    const groupMemRows = db
      .prepare("SELECT id, rowid FROM memories WHERE owner_kind = 'group' AND owner_id = ?")
      .all(id) as unknown as { id: string; rowid: number }[];
    if (groupMemRows.length > 0) {
      const delMemFts = db.prepare('DELETE FROM memories_fts WHERE rowid = ?');
      const delMemRev = db.prepare('DELETE FROM memory_revisions WHERE memory_id = ?');
      const delMemVec = db.prepare('DELETE FROM memory_vectors WHERE memory_id = ?');
      for (const r of groupMemRows) {
        delMemFts.run(r.rowid);
        delMemRev.run(r.id);
        delMemVec.run(r.id);
      }
      db.prepare("DELETE FROM memories WHERE owner_kind = 'group' AND owner_id = ?").run(id);
    }

    // 2. 既有 7 表删除（先 messages_fts 后 messages）
    db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE chat_id = ?)').run(id);
    const delMsgs = db.prepare('DELETE FROM messages WHERE chat_id = ?').run(id);
    const delSessions = db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(id);
    db.prepare('DELETE FROM chat_members WHERE chat_id = ?').run(id);
    db.prepare('DELETE FROM cursors WHERE chat_id = ?').run(id);
    // ★ v0.21.12 补上：反思状态也是按 chat 存的，不删就是孤儿
    db.prepare('DELETE FROM reflect_state WHERE chat_id = ?').run(id);
    db.prepare('DELETE FROM chats WHERE id = ?').run(id);
    db.prepare('DELETE FROM settings WHERE key = ?').run(`chat.seq_floor.${id}`);
    db.exec('COMMIT');
    return {
      messages: Number(delMsgs.changes ?? 0),
      sessions: Number(delSessions.changes ?? 0),
      groupMemories: groupMemRows.length,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------------------------------------------------------------- sessions

export function activeSession(chatId: string): Session {
  // ★ 分叉会让 chat 上同时存在多个 active（两条时间线并存是对的）。
  //   这里必须取「最新开始的」那条，否则用户点完分叉、下一条消息可能落回旧时间线。
  //   started_at 同毫秒时用 rowid 兜底（ulid 不保证排序）。
  const row = getDb()
    .prepare("SELECT * FROM sessions WHERE chat_id = ? AND status = 'active' ORDER BY started_at DESC, rowid DESC LIMIT 1")
    .get(chatId) as unknown as Session | undefined;
  if (row) return row;
  const ts = now();
  const sid = ulid();
  getDb()
    .prepare('INSERT INTO sessions (id,chat_id,title,status,started_at,ended_at,summary,summary_until_seq,forked_from,stats_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(sid, chatId, sessionTitle(ts), 'active', ts, null, null, null, null, JSON.stringify({ tokens_in: 0, tokens_out: 0, cost: 0, turns: 0 }));
  return getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(sid) as unknown as Session;
}

/**
 * v0.20.0：**外部写路径专用的段解析**（§4.4.0）。
 *
 * ★ 和 `activeSession()` 的区别是**零副作用**：找不到 active 段时返回 `null`，
 *   绝不 INSERT 新段。外部脚本凭一条 POST 复活一个用户已经收起来的会话 = 副作用越界。
 * ★ 和用户发送的区别：用户发送走 `resolveSendSession()`（`orchestrator.ts`），
 *   它默认落 `activeSession()`（会建段）；外部写不跟这条。
 */
export function resolveExtSendSession(chatId: string): Session | null {
  const row = getDb()
    .prepare("SELECT * FROM sessions WHERE chat_id = ? AND status = 'active' ORDER BY started_at DESC, rowid DESC LIMIT 1")
    .get(chatId) as unknown as Session | undefined;
  return row ?? null;
}

/**
 * 最新一段（含已归档），**只读**（§4.3.2：全归档 chat 里 scope=session 读最新一段）。
 * ★ 和 `activeSession()` 的区别同 `resolveExtSendSession`：零副作用。
 */
export function latestSession(chatId: string): Session | null {
  const row = getDb()
    .prepare('SELECT * FROM sessions WHERE chat_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
    .get(chatId) as unknown as Session | undefined;
  return row ?? null;
}

export function getSession(id: string): Session | null {
  return (getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as Session) ?? null;
}

export function listSessions(chatId: string): (Session & { message_count: number; after_anchor: number })[] {
  // ★ v0.14.11：带上每段的消息数（会话面板要标「这一段多少条」，否则用户只能靠标题猜）
  /**
   * ★★ v0.21.16：再带一列 `after_anchor` —— 「这一段里、摘要锚点之后、还能进 L1 的原文有几条」。
   *
   *   用途只有一处：前端点「在这段里继续」时，判断要不要提醒「接着写主要依据摘要」。
   *   ★ **不许当「L1 实际条数」展示**，它有两处已知偏差、方向相反（见 `PLAN-20261128…-v2` §2.2.2）：
   *     · L1 只取 `limit + 8` 条再滤锚点 → 这一列**偏大**（最多 8 条）；
   *     · handoff note 最多留 4 条，这一列没算 → **偏小**（≤4 条）。
   *     对 `<= 2` 的粗判据无实质影响，但它不是精确值。
   */
  const rows = getDb()
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM messages m
                WHERE m.chat_id = s.chat_id AND m.session_id = s.id AND m.deleted = 0
                  AND m.kind NOT IN (${L1_EFFECTIVE_KIND_SQL})
                  AND m.seq > COALESCE(s.summary_until_seq, 0)) AS after_anchor,
              COALESCE(cnt.c, 0) AS message_count
         FROM sessions s
         LEFT JOIN (SELECT session_id, COUNT(*) AS c FROM messages WHERE chat_id = ? AND ${timelineVisibleWhereSql({ includeToolResult: false })} GROUP BY session_id) cnt
           ON cnt.session_id = s.id
        WHERE s.chat_id = ?
        ORDER BY s.started_at ASC`,
    )
    .all(chatId, chatId) as unknown as (Session & { message_count: number; after_anchor: number })[];
  return rows;
}

/** 取消归档一个 session（v0.14.11）：状态回 active、清掉 ended_at，消息一条不动 */
export function unarchiveSession(sessionId: string): void {
  getDb().prepare("UPDATE sessions SET status='active', ended_at=NULL WHERE id=?").run(sessionId);
}

/**
 * ★★ v0.21.16：**「我要把消息写进哪一段」** —— 发送目标段的只读解析。
 *
 *   ★★ 三件事写死在这个函数里，谁绕过去谁造 bug：
 *
 *   ① **只读**。绝不能写成 `getSession(id) ?? activeSession(chatId)`。
 *      `activeSession()`（上面 500 行）在**找不到 active 段时会 `INSERT` 一行新 session** ——
 *      把「找不到」翻译成「建一个新的」。那样「往已归档段发消息」会静默开出一个空段再把话写进去，
 *      比 409 坏一个量级（用户以为写进了旧段，其实时间线上多了一段）。
 *
 *   ② **`chat_id` 必须在 WHERE 里**，不能查出来再比。拿 B chat 的段 id 发 A chat，
 *      这里直接查不到 —— 少一条「先找到再拒绝」的分支要维护。
 *
 *   ③ **状态不是 active 就拒**，不替用户做「顺手取消归档」的决定。
 *      自动取消归档等于静默改状态，正是本次要修的那类毛病。
 */
export type SendTarget = { ok: true; session: Session } | { ok: false; code: SendTargetErrorCode };
export type SendTargetErrorCode = 'session_not_found' | 'session_archived';

export function findSessionForSend(chatId: string, sessionId: string): SendTarget {
  const row = getDb().prepare('SELECT * FROM sessions WHERE id = ? AND chat_id = ?').get(sessionId, chatId) as
    | (Session & { status: string })
    | undefined;
  if (!row) return { ok: false, code: 'session_not_found' };
  if (row.status !== 'active') return { ok: false, code: 'session_archived' };
  return { ok: true, session: row as Session };
}

/**
 * 发送目标段不可用（归档 / 不属于本 chat）。
 *
 * ★ 为什么单独一个错误类：路由要按 code 分**两个不同的状态码**（409 / 400），
 *   而其它错误（库坏了、磁盘满）不能一起吞 —— 那才是把真故障藏起来。
 *   和 `ChatGoneError` 一个套路（只接这一种）。
 */
export class SendTargetError extends Error {
  readonly code: SendTargetErrorCode;
  constructor(code: SendTargetErrorCode) {
    super(code === 'session_archived' ? '这段已经归档了' : '这个会话段不属于当前聊天（或者已经不存在了）');
    this.name = 'SendTargetError';
    this.code = code;
  }
}


/**
 * 找「我 + 这个 agent」已经存在的私聊（v0.14.11）。
 *
 * ★ 为什么要有：`insertChat` 每次都是 INSERT，所以「设置 → 会话」里点两次同一个 agent
 *   就会堆出两个私聊（11-22 live 库里同一个 agent 有 4 个）。要去重只能按**成员集合**找：
 *   DM 的成员恒为 2（我 + 一个 agent），所以「2 人 且 含这个 agent」就是同一个私聊。
 * ★ 归档着的那种也算「存在」——复用时顺手解归档，用户点进来看到历史，而不是一片空白。
 * ★ 老数据里已经有重复的不自动合并（要把消息和 session 搬过去，风险大），只保证以后不再新增。
 */
export function findDmWithAgent(agentId: string): Chat | null {
  const row = getDb()
    .prepare(
      `SELECT c.* FROM chats c
        WHERE c.kind = 'dm'
          AND (SELECT COUNT(*) FROM chat_members m WHERE m.chat_id = c.id AND m.left_at IS NULL) = 2
          AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = c.id AND m.member_id = ? AND m.left_at IS NULL)
        ORDER BY c.created_at ASC, c.rowid ASC
        LIMIT 1`,
    )
    .get(agentId) as unknown as Chat | undefined;
  return row ?? null;
}

/** 归档一个 session（改状态位，不删数据） */
export function archiveSession(sessionId: string): void {
  getDb().prepare("UPDATE sessions SET status='archived', ended_at=? WHERE id=?").run(now(), sessionId);
}

export type DeleteArchivedSessionResult =
  | { ok: true; id: string; chatId: string; deleted: { messages: number }; seqFloor: number }
  | { ok: false; reason: 'not_found' | 'not_archived' };

/**
 * 永久删除一个已归档 session（v1.20.1）：
 * 事务内复核 archived → 原子抬高 chat.seq_floor.<chatId> → 先删 messages_fts → 再删 messages → 最后删 sessions。
 * 明确保留 cost_ledger、memories（含 fts/revisions/vectors）、vision_cache、磁盘 blobs、chats/chat_members/cursors/reflect_state。
 */
export function deleteArchivedSession(sessionId: string): DeleteArchivedSessionResult {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as unknown as Session | undefined;
    if (!s) {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    if (s.status !== 'archived') {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'not_archived' };
    }

    const maxRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE chat_id = ? AND session_id = ?')
      .get(s.chat_id, s.id) as { m: number };
    const deletedMaxSeq = Number(maxRow?.m ?? 0);
    const oldFloor = readSeqFloor(s.chat_id);
    const nextFloor = Math.max(oldFloor, deletedMaxSeq);
    if (nextFloor > oldFloor) {
      db.prepare(
        'INSERT INTO settings (key,value_plain,value_enc) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain, value_enc=excluded.value_enc',
      ).run(`chat.seq_floor.${s.chat_id}`, String(nextFloor), null);
    }

    db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE chat_id = ? AND session_id = ?)').run(
      s.chat_id,
      s.id,
    );
    const delMsgs = db.prepare('DELETE FROM messages WHERE chat_id = ? AND session_id = ?').run(s.chat_id, s.id);
    db.prepare('DELETE FROM sessions WHERE id = ? AND chat_id = ?').run(s.id, s.chat_id);

    db.exec('COMMIT');
    return {
      ok: true,
      id: s.id,
      chatId: s.chat_id,
      deleted: { messages: Number(delMsgs.changes ?? 0) },
      seqFloor: nextFloor,
    };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** 这个 chat 里最晚开始的 session 的 started_at（分叉排 time 用） */
function latestStartedAt(chatId: string): number | null {
  const row = getDb().prepare('SELECT MAX(started_at) AS t FROM sessions WHERE chat_id = ?').get(chatId) as { t: number | null } | undefined;
  return row?.t ?? null;
}

/**
 * 开新会话：把该 chat 下**所有** active 归档，再建一个新的。
 *
 * ★ 2026-11-20 改：以前只归档 `activeSession()` 取到的那一条。
 *   分叉功能上线后可以同时存在多个 active（两条时间线并存本来是对的），
 *   但「新会话」的语义是「这段结束了，重新开始」——只归档一条会剩下孤立的 active，
 *   之后 `activeSession()` 取谁就变成了掷骰子。
 *   分叉不走这条（forkSession 自己插），所以这里全归档不影响分叉。
 */
export function startNewSession(chatId: string): Session {
  const ts = now();
  getDb().prepare("UPDATE sessions SET status='archived', ended_at=? WHERE chat_id=? AND status='active'").run(ts, chatId);
  const sid = ulid();
  getDb()
    .prepare('INSERT INTO sessions (id,chat_id,title,status,started_at,ended_at,summary,summary_until_seq,forked_from,stats_json) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(sid, chatId, sessionTitle(ts), 'active', ts, null, null, null, null, JSON.stringify({ tokens_in: 0, tokens_out: 0, cost: 0, turns: 0 }));
  return getSession(sid)!;
}

/**
 * 从某条消息分叉（DESIGN §5.2「分叉」/ §12.1 POST /api/sessions/:id/fork）。
 *
 * 语义定死（这一条最容易做歪）：
 *   - **新 session 是 active，源 session 保持原状**（不归档）。
 *     分叉是「另开一条时间线对比两种走向」，把源头归档等于把对照实验的对照组关了。
 *   - **不复制消息**。分叉产物是「一个起点」：新 session 从空上下文起步，
 *     只把 `forked_from` 记成 `源sessionId@seq`，附带一条 system_note 写清楚从哪儿岔的。
 *     复制消息会让「同一个 seq 在两条 session 里意思不同」，导出/审计全部失真。
 *   - **不搬摘要**。摘要与它的 `summary_until_seq` 是绑死的；搬过来要么锚点对不上，
 *     要么就等于把源会话的结论提前灌进分叉（那就不是「从头再走一遍」了）。
 *
 * 返回新 session + 分叉点（供前端提示「已从 11-19 20:13 那条岔出去」）。
 */
export function forkSession(
  chatId: string,
  fromSeq: number,
  sourceSessionId?: string,
): { ok: boolean; session?: Session; fromSeq?: number; error?: string } {
  const db = getDb();
  // ★ 从哪个 session 岔出去：显式指定优先（`/api/sessions/:id/fork` 走这条），
  //   不指定就取当前 active（`/api/chats/:id/fork` 走这条）。
  //   以前无脑取「最新的 active」—— 连着分叉两次时，第二次会把第一次的分叉当源头，悄悄认错爹。
  const source = (
    sourceSessionId
      ? db.prepare('SELECT * FROM sessions WHERE id = ? AND chat_id = ?').get(sourceSessionId, chatId)
      : db
          .prepare("SELECT * FROM sessions WHERE chat_id = ? AND status = 'active' ORDER BY started_at DESC LIMIT 1")
          .get(chatId)
  ) as unknown as Session | undefined;
  if (!source) return { ok: false, error: sourceSessionId ? '源 session 不存在' : 'chat 里没有 active session' };
  if (!Number.isFinite(fromSeq) || fromSeq <= 0) return { ok: false, error: 'fromSeq 必须是正数' };

  // 分叉点必须真的存在（否则「从第 999 条分叉」会造出一个悬空引用）
  const row = db.prepare('SELECT seq FROM messages WHERE chat_id = ? AND seq = ? AND deleted = 0').get(chatId, fromSeq) as
    | { seq: number }
    | undefined;
  if (!row) return { ok: false, error: `分叉点 seq=${fromSeq} 不存在（或已撤回）` };

  const ts = now();
  const sid = ulid();
  // 源 session 里这条 seq 之后的消息，就是「另一条路」—— 记个数给 UI 提示用
  const after = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND seq > ? AND deleted = 0').get(chatId, fromSeq) as {
    n: number;
  };
  // ★ started_at 加 1ms：同毫秒内连着分叉两次时，activeSession() 靠 (started_at, rowid)
  //   排序才不会取错时间线。分叉是低频动作，1ms 没有副作用。
  const startAt = Math.max(ts, Date.now(), (latestStartedAt(chatId) ?? 0) + 1);
  /**
   * ★★ v0.21.20（评审 §3.2）：**两条 INSERT 必须在同一个事务里**，`nextSeq()` 也要在事务内取。
   *
   *   以前裸着跑：session 行插进去、system_note 那条 INSERT 挂了（或进程在中间被 kill），
   *   就留下一个「没有分叉提示语、seq 也没分配」的空段；而 `nextSeq()` 读的是 max(seq)+1，
   *   两个进程（同一个库被两个 PodChat 实例打开时）能拿到同一个号，撞 `UNIQUE(chat_id,seq)`。
   *   和 `appendMessage()`（v0.21.12）同一个口径。
   */
  db.exec('BEGIN IMMEDIATE');
  try {
  db.prepare(
    'INSERT INTO sessions (id,chat_id,title,status,started_at,ended_at,summary,summary_until_seq,forked_from,stats_json) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(
    sid,
    chatId,
    `${sessionTitle(startAt)}（分叉自 seq ${fromSeq}）`,
    'active',
    startAt,
    null,
    null,
    null,
    `${source.id}@${fromSeq}`,
    JSON.stringify({ tokens_in: 0, tokens_out: 0, cost: 0, turns: 0, forkedFrom: { sessionId: source.id, seq: fromSeq, messagesAfter: after.n } }),
  );

  // 一条系统提示：它不进 FTS、不进摘要、不进 L1（kind='system_note' 全链路已排除），
  // 只在聊天流里留一行「你从这儿岔开了」，否则用户过两天完全不知道这条会话是哪来的。
  db.prepare(
    `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
  ).run(
    ulid(),
    chatId,
    sid,
    nextSeq(chatId),
    'system',
    null,
    'system_note',
    'done',
    0,
    null,
    JSON.stringify({ text: `↘ 这一条会话是从「${source.title}」第 ${fromSeq} 条岔出来的；源会话在那边继续。` }),
    null,
    ts,
  );
  db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  touchChat(chatId);
  return { ok: true, session: getSession(sid)!, fromSeq };
}

export function bumpSessionStats(sessionId: string, usage: Usage | null): void {
  if (!usage) return;
  const row = getSession(sessionId);
  if (!row) return;
  let stats: Record<string, unknown> = {};
  try {
    stats = row.stats_json ? (JSON.parse(row.stats_json) as Record<string, unknown>) : {};
  } catch {
    stats = {};
  }
  stats.tokens_in = ((stats.tokens_in as number) || 0) + (usage.tokens_in || 0);
  stats.tokens_out = ((stats.tokens_out as number) || 0) + (usage.tokens_out || 0);
  stats.cost = ((stats.cost as number) || 0) + (usage.cost || 0);
  stats.turns = ((stats.turns as number) || 0) + 1;
  getDb().prepare('UPDATE sessions SET stats_json=? WHERE id=?').run(JSON.stringify(stats), sessionId);
}

/** 合并写入 session.stats_json 的任意片段（debug 面板用 ctxLast） */
export function patchSessionStats(sessionId: string, patch: Record<string, unknown>): void {
  const row = getSession(sessionId);
  if (!row) return;
  let stats: Record<string, unknown> = {};
  try {
    stats = row.stats_json ? (JSON.parse(row.stats_json) as Record<string, unknown>) : {};
  } catch {
    stats = {};
  }
  Object.assign(stats, patch);
  getDb().prepare('UPDATE sessions SET stats_json=? WHERE id=?').run(JSON.stringify(stats), sessionId);
}

// ---------------------------------------------------------------- messages

function readSeqFloor(chatId: string): number {
  const raw = getSetting(`chat.seq_floor.${chatId}`)?.plain;
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** 历史高水位（现存最大 seq 与已删段 seq_floor 的较大值），专供 nextSeq 防回退 */
export function seqWatermark(chatId: string): number {
  return Math.max(maxSeq(chatId), readSeqFloor(chatId));
}

export function nextSeq(chatId: string): number {
  return seqWatermark(chatId) + 1;
}

/**
 * 当前最大 seq（空会话 = 0）。
 *
 * ★ v0.21.13：「标为已读」用这个，不用 `nextSeq() - 1` ——
 *   那个写法的语义是「下一条减一」，读代码的人得在脑子里绕一圈；
 *   而且 `seq` 有空洞时（撤销/清理）两者才刚好相等，语义上根本不该绑在一起。
 */
export function maxSeq(chatId: string): number {
  const row = getDb().prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id = ?').get(chatId) as { n: number };
  return row.n;
}

/**
 * FTS 只索引「人说的话」。
 *
 * ★ 2026-11-20 修的真 bug：以前只排除 pass，于是 tool_result 的 JSON 也被建了索引 ——
 *   搜「说话风格」会命中一条 `{"hits":[{"id":"...","text":"老大 11-16..."` 的机读串，
 *   排在真人回复旁边，等于把检索结果污染一半。
 *   system_note / summary_marker / memory_op 同理：它们不是对话内容，不该进检索。
 */
/**
 * ★ 哪些 kind 不进 FTS 索引。
 *
 *   `sticker` 在 v0.13 加进来：表情消息的 `body.text` 只是 `[deepseek肯定]` 这种标签，
 *   把它索引进全文检索没有意义 —— 搜「肯定」搜出一堆表情消息会淹没真正的对话。
 *   ★ 但它**进 L1 原文窗**（`excludePass` 那套不管它），因为「他发了个表情」确实是
 *     这段对话里发生过的事，摘要和上下文都该看得见。
 */
const FTS_EXCLUDED_KINDS = new Set(['pass', 'tool_result', 'tool_call', 'system_note', 'summary_marker', 'memory_op', 'sticker']);

/** 给 SQL 用的同一套排除条件（kind 常量集中在一处，别让 FTS 和 LIKE 两条路各写各的） */
const FTS_KIND_SQL = [...FTS_EXCLUDED_KINDS].map((k) => `kind <> '${k}'`).join(' AND ');

function indexable(kind: string, text: string): boolean {
  return !FTS_EXCLUDED_KINDS.has(kind) && !!text;
}

/**
 * ★★ v0.21.12：**往不存在的会话 / 已被删的 agent 写消息 → 抛这个错**。
 *
 *   为什么要有专用错误类而不是 `throw new Error('chat 不存在')`：
 *   调用方（`orchestrator` / `turn` / `filetools` / `handoff`）要按类型**只接这一种**，
 *   不能把「数据库锁超时」「磁盘满」这些真故障一起吞了 —— 那才是把错误藏起来。
 *
 *   `code` 分两种，因为两条链的处置不同：
 *     · `CHAT_GONE`  —— 会话被删了（旧标签页回执、在途轮次）
 *     · `AGENT_GONE` —— 会话还在，但发言的 agent 被删了
 *
 *   ★ 调用方约定（写在 `orchestrator.ts` 的头注里）：
 *     中间层（turn / filetools / handoff）**只允许 `if (e instanceof ChatGoneError) throw e;` 透传**；
 *     只有顶层（sendUserMessage / runSubRound / runForcedSpeaker / retryTurn）接住，
 *     接住后**结束该轮**、打一行 warn、**不刷聊天错误条、不重试**。
 */
export class ChatGoneError extends Error {
  readonly code: 'CHAT_GONE' | 'AGENT_GONE';
  constructor(code: 'CHAT_GONE' | 'AGENT_GONE', message: string) {
    super(message);
    this.name = 'ChatGoneError';
    this.code = code;
  }
}

export function appendMessage(input: {
  chatId: string;
  sessionId: string;
  senderKind: SenderKind;
  senderId: string | null;
  kind: MessageKind;
  status?: MessageStatus;
  roundToken?: string | null;
  attemptIdx?: number;
  body: MessageBody;
  usage?: Usage | null;
  id?: string;
  /** ★ v0.10.1：抽签元数据（只挂在 user 消息上；见 schema_v7.sql 的注释） */
  pickJson?: string | null;
  pickReason?: string | null;
}): Message {
  const db = getDb();
  const id = input.id || ulid();
  const ts = now();
  /**
   * ★ 提前把 ulid / now 算好在事务外是没问题的（它们不读库），
   *   但 **`nextSeq()` 必须进事务**（v0.21.12）——
   *   它读 `MAX(seq)`，放外面就是「算完 seq → 别人插一条 → 撞号」的经典竞态（猫猫点的）。
   */
  let seq = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    /**
     * ★★ v0.21.12 断源：**在事务里**校验会话还在（放外面就是 TOCTOU：
     *   查完存在 → 被删 → 照写，那个 02:46→18:50 的孤儿就是这么来的）。
     *
     *   ★ 为什么不给「跳过校验」的开关：开关就是下一个孤儿源。测试造数据请先造真 chat 行。
     */
    const chatRow = db.prepare('SELECT id FROM chats WHERE id=?').get(input.chatId) as { id: string } | undefined;
    if (!chatRow) {
      throw new ChatGoneError('CHAT_GONE', `会话已不存在（chat_id=${input.chatId}）`);
    }
    const sessRow = db
      .prepare('SELECT id FROM sessions WHERE id = ? AND chat_id = ?')
      .get(input.sessionId, input.chatId) as { id: string } | undefined;
    if (!sessRow) {
      throw new ChatGoneError('CHAT_GONE', `会话段已不存在（session_id=${input.sessionId}，chat_id=${input.chatId}）`);
    }
    /**
     * ★★ v0.21.12（小白抓的洞）：**chat 还在也不够** —— `deleteAgent()` 删的是
     *   `chat_members` 行，chat 本身还在。往这种会话里写 agent 消息不会被 chat 校验拦住。
     *   所以再查一条：agent 类 sender 必须在 `agents` 表里。
     *
     *   ★ 不会误杀正常消息（逐行核过 14 个调用点）：
     *     `system` 类 `senderId` 一律 null；`user` 类是 `USER_ID`（不查）。
     */
    if (input.senderKind === 'agent' && input.senderId) {
      const ag = db.prepare('SELECT id FROM agents WHERE id=?').get(input.senderId) as { id: string } | undefined;
      if (!ag) {
        throw new ChatGoneError('AGENT_GONE', `agent 已被删除（agent_id=${input.senderId}，chat_id=${input.chatId}）`);
      }
    }
    // ★ seq 在事务内分配，且放在两道校验之后（校验没过就不用白算）
    seq = nextSeq(input.chatId);
    db.prepare(
      `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,deleted,pick_json,pick_reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    ).run(
      id,
      input.chatId,
      input.sessionId,
      seq,
      input.senderKind,
      input.senderId,
      input.kind,
      input.status ?? 'done',
      input.attemptIdx ?? 0,
      input.roundToken ?? null,
      JSON.stringify(input.body),
      input.usage ? JSON.stringify(input.usage) : null,
      ts,
      input.pickJson ?? null,
      input.pickReason ?? null,
    );
    // ★ 只索引对话正文（pass / tool_result / system_note 等一律不进，见 FTS_EXCLUDED_KINDS）
    if (indexable(input.kind, input.body.text)) {
      db.prepare('INSERT INTO messages_fts (rowid, text) VALUES ((SELECT rowid FROM messages WHERE id = ?), ?)').run(id, input.body.text);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  /**
   * ★ `touchChat()` 留着（它更新 `updated_at`，是有意义的），但注意它**不再是**「chat 存活的证明」——
   *   以前它是 0 行空操作不报错，于是所有人都以为写进去了，其实 chat 早没了。
   */
  touchChat(input.chatId);
  return getMessage(id)!;
}

/** ★ v0.10.1：抽签元数据落库（挂在 user 消息上；见 schema_v7.sql） */
export function updatePickMeta(msgId: string, meta: unknown, reason: string): void {
  getDb()
    .prepare('UPDATE messages SET pick_json=?, pick_reason=? WHERE id=?')
    .run(meta === null ? null : JSON.stringify(meta), reason, msgId);
}

export function getMessage(id: string): Message | null {
  const row = getDb().prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

export function findByIdem(chatId: string, roundToken: string, senderId: string, attemptIdx = 0): Message | null {
  const row = getDb()
    .prepare('SELECT * FROM messages WHERE chat_id=? AND round_token=? AND sender_id=? AND attempt_idx=?')
    .get(chatId, roundToken, senderId, attemptIdx) as unknown as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

/**
 * 同 (round_token, sender) 的下一个 attempt_idx。
 * ★ min_speakers 强制发言时，那个 agent 本轮可能已经有一条 pass 了，
 *   再用 attempt_idx=0 会直接撞 UNIQUE 幂等键（实测踩到）。
 */
export function nextAttemptIdx(chatId: string, roundToken: string, senderId: string): number {
  const row = getDb()
    .prepare('SELECT COALESCE(MAX(attempt_idx), -1) AS n FROM messages WHERE chat_id=? AND round_token=? AND sender_id=?')
    .get(chatId, roundToken, senderId) as { n: number };
  return row.n + 1;
}

/**
 * ★ 唯一取消息入口：默认排除 pass（DESIGN §7.2 b 的硬规矩）。
 *
 * ★★ v0.21.4：多一个 `tombstones`。
 *   撤回过的消息以前被这里直接过滤掉，于是**界面上整条消失**、
 *   `MessageBubble` 里那段「（已撤回）」永远不会渲染。现在列表接口可以要「墓碑」：
 *   撤回行照给（DTO 会把正文剥空，只留 id/seq/sender/时间），
 *   而**上下文装配（L1/摘要/检索）走默认值，仍然一条都看不到** ——
 *   收回去的话，模型也不该还能读到。
 */
export function visibleMessages(
  chatId: string,
  opts: {
    excludePass?: boolean;
    sessionId?: string;
    beforeSeq?: number;
    limit?: number;
    includeDeleted?: boolean;
    /** 时间线视图要「已撤回」占位：带上撤回行（正文由 DTO 剥空） */
    tombstones?: boolean;
    /** 额外排除的 kind（L1 原文窗要排 system_note，见 DESIGN §5.2.1） */
    excludeKinds?: string[];
    /** ★ v1.8.1（F2）：默认只要「已定稿且有内容」；UI 消息列表显式开 true 才看得到占位 */
    includeUnfinished?: boolean;
  } = {},
): Message[] {
  const excludePass = opts.excludePass ?? true;
  const where: string[] = ['chat_id = ?'];
  const args: unknown[] = [chatId];
  if (!opts.includeDeleted && opts.tombstones && excludePass) {
    where.push(timelineVisibleWhereSql({ includeToolResult: true }));
  } else {
    if (!opts.includeDeleted) {
      if (opts.tombstones) {
        /**
         * 墓碑只给「人说的话」：tool_result / system_note / summary_marker 这些
         * 撤回之后留个「（已撤回）」没有意义，反而把时间线搅乱。
         */
        where.push("(deleted = 0 OR (deleted = 1 AND kind IN ('text','sticker')))");
      } else {
        where.push('deleted = 0');
      }
    }
    if (excludePass) where.push("kind <> 'pass'");
  }
  /**
   * ★★ v1.8.1（F2）：默认排掉「未定稿」和「占位」。
   *
   * 病灶（猫猫版审查 P1-1）：子轮开始前给所有 speaker 插 `queued` 空占位，
   * 而 L1 / 摘要 / 反思 / `lastAgentMessage` 都不排它 —— 刹车 1 恒空、
   * L1 出现空 assistant、水位线越过未定稿后把同轮回复永久吞掉。
   *
   * 判据不是「整类排 status」：
   *   · `queued/streaming` 一律排（还在写，谁都不该读到半截）；
   *   · `aborted` 只排「占位」（`placeholder:true` 或存量那句「（本轮提前收束：」）——
   *     用户点停止的 aborted 有半截正文，要留；
   *   · `interrupted` 只在正文为空时排 —— 掉电留下的僵尸占位排掉，
   *     用户点停止的半截 interrupted 要留。
   * ★ 用 `body_json LIKE` 而不是 `json_extract`：畸形 JSON 不会让整条查询抛。
   */
  if (!opts.includeUnfinished) {
    where.push("status NOT IN ('queued','streaming')");
    where.push(
      "NOT (status = 'aborted' AND (body_json LIKE '%\"placeholder\":true%' OR body_json LIKE '%\"text\":\"（本轮提前收束%'))",
    );
    where.push("NOT (status = 'interrupted' AND body_json LIKE '%\"text\":\"\"%')");
  }
  for (const k of opts.excludeKinds ?? []) {
    where.push('kind <> ?');
    args.push(k);
  }
  if (opts.sessionId) {
    where.push('session_id = ?');
    args.push(opts.sessionId);
  }
  if (opts.beforeSeq !== undefined) {
    where.push('seq < ?');
    args.push(opts.beforeSeq);
  }
  let sql = `SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY seq DESC`;
  if (opts.limit) {
    sql += ' LIMIT ?';
    args.push(opts.limit);
  }
  const rows = getDb().prepare(sql).all(...(args as never[])) as unknown as MessageRow[];
  return rows.map(toMessage).reverse();
}

/**
 * 按 seq 区间取消息（摘要段 / L1 原文窗用）。
 * ★ 群聊「它读到了什么」必须能精确复现：只给 seq 区间，不给「最近 N 条」这种模糊参数。
 */
export function messagesInRange(chatId: string, fromSeqExclusive: number, toSeqInclusive: number, opts: { excludePass?: boolean } = {}): Message[] {
  const excludePass = opts.excludePass ?? true;
  const where = ['chat_id = ?', 'deleted = 0', 'seq > ?', 'seq <= ?'];
  if (excludePass) where.push("kind <> 'pass'");
  const rows = getDb()
    .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY seq ASC`)
    .all(chatId, fromSeqExclusive, toSeqInclusive) as unknown as MessageRow[];
  return rows.map(toMessage);
}

export function lastN(chatId: string, n: number, opts: { excludePass?: boolean; sessionId?: string; excludeKinds?: string[]; includeUnfinished?: boolean } = {}): Message[] {
  return visibleMessages(chatId, {
    limit: n,
    excludePass: opts.excludePass ?? true,
    sessionId: opts.sessionId,
    excludeKinds: opts.excludeKinds,
    includeUnfinished: opts.includeUnfinished,
  });
}

/**
 * ★★ v1.13.1（P1）：为重试 / 续写精确回查本轮触发消息（不限 6 条深度）。
 *   1) 若 `roundToken` 非空，优先查同 chat + session + round_token 且 seq < beforeSeq 的用户或外部 agent 触发消息；
 *   2) 未命中时兜底查同 chat + session 且 seq < beforeSeq 的最近一条未删除用户消息。
 */
export function findTriggerMessageForReply(
  chatId: string,
  sessionId: string,
  beforeSeq: number,
  roundToken?: string | null,
): Message | null {
  const db = getDb();
  if (roundToken) {
    const byRound = db
      .prepare(
        `SELECT * FROM messages
          WHERE chat_id = ? AND session_id = ? AND round_token = ? AND seq < ?
            AND deleted = 0
            AND kind NOT IN ('pass','tool_result','system_note','summary_marker','memory_op')
            AND (sender_kind = 'user' OR (sender_kind = 'agent' AND sender_id IN (SELECT id FROM agents WHERE kind = 'external')))
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(chatId, sessionId, roundToken, beforeSeq) as unknown as MessageRow | undefined;
    if (byRound) return toMessage(byRound);
  }
  const fallback = db
    .prepare(
      `SELECT * FROM messages
        WHERE chat_id = ? AND session_id = ? AND seq < ?
          AND sender_kind = 'user' AND deleted = 0
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(chatId, sessionId, beforeSeq) as unknown as MessageRow | undefined;
  return fallback ? toMessage(fallback) : null;
}

/**
 * ★ v1.17.2（schema v15）：进入终态时写 `completed_at`（只写一次，COALESCE 保留最早的值）。
 *   `at` 缺省 = 当前时刻（生产）；隔离验收可注入固定时钟精确比较。
 *   streaming / queued / interrupted 不是「完成」—— 不碰 completed_at。
 */
export function updateMessageStatus(id: string, status: MessageStatus, at: number = Date.now()): void {
  if (status === 'done' || status === 'error' || status === 'aborted') {
    getDb().prepare('UPDATE messages SET status = ?, completed_at = COALESCE(completed_at, ?) WHERE id = ?').run(status, at, id);
  } else {
    getDb().prepare('UPDATE messages SET status = ? WHERE id = ?').run(status, id);
  }
}

/** 把消息改判成别的 kind（agent 回了 [pass] → kind='pass'，并从 FTS 摘掉） */
export function changeMessageKind(id: string, kind: MessageKind): void {
  getDb().prepare('UPDATE messages SET kind = ? WHERE id = ?').run(kind, id);
  if (kind === 'pass') {
    const row = getDb().prepare('SELECT rowid FROM messages WHERE id = ?').get(id) as { rowid: number } | undefined;
    if (row) getDb().prepare('DELETE FROM messages_fts WHERE rowid = ?').run(row.rowid);
  }
}

/**
 * 只补正文里的某几个字段（识图回写 body.imageText 用，DESIGN §22）。
 *
 * ★ 为什么不复用 `updateMessageBody`：那个函数会把**整个** body 覆盖掉，还要重写 FTS。
 *   识图是异步回来的，如果这期间消息正文被别的路径改过（重试、编辑），
 *   整覆盖会把别人的改动冲掉。这里读-改-写，只碰传进来的键。
 * ★ 不重写 FTS：`imageText` **不进索引**（DESIGN §22.6），索引不该因为它变。
 */
/**
 * ★★ v0.13.2：**「文本已经是权威描述」的 kind。**
 *
 *   对这类消息，`body.text` 就是唯一的事实来源 —— 任何路径都**不得**再往里写 `imageText`。
 *
 *   为什么按 kind 定义、而不是在每个调用点判 `kind === 'sticker'`：
 *   触发点会继续长出来（批量重试、全部重新识图、按 attachment 扫的补跑、以后的定时补描述），
 *   每加一个入口就漏一次。**闸要在写入侧，不在触发侧。**
 *
 *   `sticker`：用户上传表情时已经亲手写过 label，那张图是给人看的。
 *   再让 VLM 看一遍的后果：花一次钱 / 占「每轮 3 张」的额度把真该识图的照片挤掉 /
 *   VLM 转述写回 imageText，而 `renderMessageText` 会把它拼在正文前 ——
 *   agent 就看到「你说的描述 + 一句模型转述」，两种可信度的东西混在一起。
 */
export const TEXT_AUTHORITATIVE_KINDS = new Set(['sticker']);

export function patchMessageBody(id: string, patch: Partial<MessageBody>): Message | null {
  const cur = getMessage(id);
  if (!cur) return null;
  /**
   * ★★ 写入侧不变量：权威文本类消息不许被写 imageText。
   *   静默丢弃而不是抛错 —— 调用方（识图链路）不该因为这个整条挂掉，
   *   但**数据一定不能脏**。诊断信息留给调用方自己判（它已经会收到 `skipped`）。
   */
  const safePatch = { ...patch };
  if (TEXT_AUTHORITATIVE_KINDS.has(cur.kind) && safePatch.imageText !== undefined) {
    delete safePatch.imageText;
  }
  const next: MessageBody = { ...cur.body, ...safePatch };
  getDb().prepare('UPDATE messages SET body_json = ? WHERE id = ?').run(JSON.stringify(next), id);
  return getMessage(id);
}

export function updateMessageBody(id: string, body: MessageBody, usage?: Usage | null): void {
  const db = getDb();
  db.prepare('UPDATE messages SET body_json = ?, usage_json = ? WHERE id = ?').run(
    JSON.stringify(body),
    usage ? JSON.stringify(usage) : null,
    id,
  );
  const row = getDb().prepare('SELECT rowid, kind FROM messages WHERE id = ?').get(id) as { rowid: number; kind: string } | undefined;
  // ★ 与 appendMessage 同一套排除规则：只有对话正文进 FTS
  if (row && indexable(row.kind, body.text)) {
    db.prepare('DELETE FROM messages_fts WHERE rowid = ?').run(row.rowid);
    db.prepare('INSERT INTO messages_fts (rowid, text) VALUES (?, ?)').run(row.rowid, body.text);
  } else if (row) {
    // 改成不可索引的 kind（比如改成 pass）时，把旧索引摘掉
    db.prepare('DELETE FROM messages_fts WHERE rowid = ?').run(row.rowid);
  }
}

export function recallMessage(id: string): void {
  getDb().prepare('UPDATE messages SET deleted = 1 WHERE id = ?').run(id);
  const row = getDb().prepare('SELECT rowid FROM messages WHERE id = ?').get(id) as { rowid: number } | undefined;
  if (row) getDb().prepare('DELETE FROM messages_fts WHERE rowid = ?').run(row.rowid);
}

/** ★ 启动 reconcile：streaming/queued → interrupted（DESIGN §7.7） */
export function reconcileStale(): number {
  const db = getDb();
  const rows = db.prepare("SELECT id FROM messages WHERE status IN ('streaming','queued')").all() as unknown as { id: string }[];
  if (rows.length === 0) return 0;
  db.prepare("UPDATE messages SET status='interrupted' WHERE status IN ('streaming','queued')").run();
  return rows.length;
}

/**
 * v0.20.0：外部通道的读查询（§4.3）。
 *
 * ★ 单独一条而不是复用 `visibleMessages()`：那一版只能 `beforeSeq + limit`，
 *   没有 `since`、也没有「先按 kind 白名单过滤再取窗口」的顺序保证。
 * ★ `before` 模式取 DESC 再翻回升序（「往回翻一页」语义）；`since` 模式直接升序。
 */
export function extReadMessages(
  chatId: string,
  opts: { kinds: readonly string[]; floor: number; since?: number; before?: number; limit: number; sessionId?: string; finalOnly?: boolean },
): Message[] {
  const kinds = opts.kinds.map((k) => `'${k}'`).join(',');
  const where = ['chat_id=?', 'deleted=0', `kind IN (${kinds})`];
  const params: (string | number)[] = [chatId];
  /**
   * ★ v1.8.1（F1）：`floor` 是硬下界，任何读路径都不许越过去。
   *   v1.8 的 `before` 分支只加 `seq < before`，`since` 为 undefined 时完全没有下界 ——
   *   `?before=0` 一次能读出最多 200 条入群前/窗口外历史（P0）。
   */
  where.push('seq > ?');
  params.push(opts.floor);
  /**
   * ★ v1.8：`finalOnly` = 只要已定稿（`/wait` 用；读口还给未定稿，只是带 `status`）。
   *   状态 SQL 从 `core/external.ts` 派生，别在这里另写一份。
   */
  if (opts.finalOnly) where.push(`status NOT IN ('queued','streaming')`);
  if (opts.sessionId) {
    where.push('session_id=?');
    params.push(opts.sessionId);
  }
  if (opts.since !== undefined) {
    where.push('seq > ?');
    params.push(opts.since);
  }
  if (opts.before !== undefined) {
    where.push('seq < ?');
    params.push(opts.before);
  }
  const dir = opts.before !== undefined ? 'DESC' : 'ASC';
  const rows = getDb()
    .prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY seq ${dir} LIMIT ?`)
    .all(...params, opts.limit) as unknown as MessageRow[];
  const list = rows.map((r) => toMessage(r));
  return opts.before !== undefined ? list.reverse() : list;
}

/**
 * v0.20.0：外部写入的幂等查找（§4.4.1）。
 * ★ 必须按 `sender_id` 过滤：不然群里托管 agent 多跑几轮工具就能把 200 条窗口挤满，
 *   幂等会静默失效（第一轮吉米奈抓到的）。
 */
export function findDedupedExternalMessage(chatId: string, agentId: string, clientMsgId: string): Message | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM messages
        WHERE chat_id = ? AND sender_id = ? AND sender_kind = 'agent' AND deleted = 0
          AND seq > (SELECT COALESCE(MAX(seq), 0) - 200 FROM messages WHERE chat_id = ?)
          AND json_extract(body_json, '$.clientMsgId') = ?
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(chatId, agentId, chatId, clientMsgId) as unknown as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

/** v1.16.1（R4b）：检查该外部 agent 是否已有未删除消息消费过指定 uploadId。 */
export function hasMessageWithExtUploadId(agentId: string, uploadId: string): boolean {
  if (!agentId || !uploadId) return false;
  const row = getDb()
    .prepare(
      `SELECT 1 AS hit FROM messages
        WHERE sender_kind = 'agent' AND sender_id = ? AND deleted = 0
          AND body_json LIKE '%' || ? || '%'
          AND json_type(messages.body_json, '$.attachments') = 'array'
          AND EXISTS (
            SELECT 1 FROM json_each(messages.body_json, '$.attachments')
            WHERE json_extract(value, '$.extUploadId') = ?
          )
        LIMIT 1`,
    )
    .get(agentId, uploadId, uploadId) as { hit: number } | undefined;
  return row !== undefined;
}

/** v0.20：给已落库的消息补挂 round_token（外部 trigger:'round' 的顺序：先落库、claim 后才补）。 */
export function setMessageRoundToken(id: string, roundToken: string): void {
  getDb().prepare('UPDATE messages SET round_token = ? WHERE id = ?').run(roundToken, id);
}

export function countMessages(chatId: string): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND deleted = 0').get(chatId) as { n: number };
  return row.n;
}

export function lastAgentMessage(chatId: string, agentId: string): Message | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM messages
        WHERE chat_id=? AND sender_id=? AND sender_kind='agent' AND kind='text' AND deleted=0
          AND status NOT IN ('queued','streaming')
          AND NOT (status = 'aborted' AND (body_json LIKE '%"placeholder":true%' OR body_json LIKE '%"text":"（本轮提前收束%'))
          AND NOT (status = 'interrupted' AND body_json LIKE '%"text":""%')
        ORDER BY seq DESC LIMIT 1`,
    )
    .get(chatId, agentId) as unknown as MessageRow | undefined;
  return row ? toMessage(row) : null;
}

/**
 * ★ v1.17.3（#6）：最近一条「真正发出去」的 hosted agent 可见消息的发送者。
 *
 *   lastSpeaker 的定义不是「最后一条 agent 行」也不是「最后被抽中的人」：
 *   - 必须 sender_kind='agent'、agents.kind='hosted'、deleted=0；
 *   - 必须 isDeliveredMessage() 为真（status='done'，且 text 正文非空 / sticker/file/image）——
 *     user / external / pass / tool_result / system_note / queued / streaming /
 *     error / aborted / 撤回 / 空正文都自然忽略；
 *   - 按 seq DESC 取第一条满足者；无历史（或空会话）→ undefined，不排除任何人。
 *
 *   ★ 判据复用 isDeliveredMessage()，不在 SQL 里另写一份 JSON 判据；
 *     SQL 只做粗筛（hosted join / deleted / status / kind），真正的「算不算交付」交给同一个函数。
 */
export function lastDeliveredSpeakerId(chatId: string): string | undefined {
  const rows = getDb()
    .prepare(
      `SELECT m.* FROM messages m
         JOIN agents a ON a.id = m.sender_id
        WHERE m.chat_id = ?
          AND m.sender_kind = 'agent'
          AND m.deleted = 0
          AND a.kind = 'hosted'
          AND m.status = 'done'
          AND m.kind IN ('text','sticker','file','image')
        ORDER BY m.seq DESC`,
    )
    .all(chatId) as unknown as MessageRow[];
  for (const row of rows) {
    const m = toMessage(row);
    if (isDeliveredMessage(m)) return m.sender_id ?? undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------- 未读 / 置顶

/** 人类侧未读计数的唯一交付 kind 白名单（`unreadCount`、`unreadByChat`、`humanReadCapSeq` 共用） */
export const HUMAN_UNREAD_KINDS = ['text', 'image', 'video', 'file', 'sticker'] as const;

const HUMAN_UNREAD_KIND_SQL = HUMAN_UNREAD_KINDS.map((k) => `'${k}'`).join(',');

/**
 * ★★ v1.22.5：人类侧未读过滤的唯一 SQL 谓词真源（`unreadCount` 与 `unreadByChat` 共用，要求表别名为 `m`）。
 *   - 仅计交付类 kind（排除 `pass` / `tool_call` / `tool_result` / `memory_op` / `summary_marker` / `system_note`）；
 *   - 排除未定稿（`queued` / `streaming`）；
 *   - 零 SQL 三值逻辑 `NULL` 传播 & 畸形 JSON 容错：用 `CASE WHEN json_valid(...) THEN COALESCE(...) ELSE 0 END`
 *     确保正常 `aborted`（无 `placeholder` 字段）半截正文与 `interrupted` 非空正文不被误滤。
 */
export const UNREAD_DELIVERED_WHERE_SQL = [
  'm.deleted = 0',
  `m.kind IN (${HUMAN_UNREAD_KIND_SQL})`,
  "m.status NOT IN ('queued','streaming')",
  "NOT (m.status = 'aborted' AND (CASE WHEN json_valid(m.body_json) THEN COALESCE(json_extract(m.body_json, '$.placeholder'), 0) = 1 ELSE 0 END OR m.body_json LIKE '%\"text\":\"（本轮提前收束%'))",
  "NOT (m.status = 'interrupted' AND CASE WHEN json_valid(m.body_json) THEN COALESCE(json_extract(m.body_json, '$.text'), '') = '' ELSE 0 END)",
].join(' AND ');

// 与 orchestrator.ts 的 USER_ID 同值，避免 core/repo ↔ core/orchestrator 循环依赖
const USER_ID = 'user:june';

function unreadSelfWhereSql(memberId: string): string {
  return memberId === USER_ID
    ? "m.sender_kind <> 'user' AND (m.sender_id IS NULL OR m.sender_id <> ?)"
    : '(m.sender_id IS NULL OR m.sender_id <> ?)';
}

/** 未读条数：seq 大于本人读游标的、非自己发的、已定稿交付且未删的消息（DESIGN §10.3 未读红点） */
export function unreadCount(chatId: string, memberId: string): number {
  const cursor = getCursor(chatId, memberId);
  const selfWhere = unreadSelfWhereSql(memberId);
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m
        WHERE m.chat_id = ? AND m.seq > ? AND ${UNREAD_DELIVERED_WHERE_SQL} AND ${selfWhere}`,
    )
    .get(chatId, cursor, memberId) as { n: number };
  return row.n;
}

/** 每个 chat 的未读数（会话列表一次取完，别 N+1；与 `unreadCount` 共用 `UNREAD_DELIVERED_WHERE_SQL`） */
export function unreadByChat(memberId: string): { chatId: string; count: number }[] {
  const selfWhere = unreadSelfWhereSql(memberId);
  const rows = getDb()
    .prepare(
      `SELECT c.id AS chatId,
              (SELECT COUNT(*) FROM messages m
                WHERE m.chat_id = c.id AND ${UNREAD_DELIVERED_WHERE_SQL}
                  AND m.seq > COALESCE((SELECT last_read_seq FROM cursors WHERE chat_id = c.id AND member_id = ?), 0)
                  AND ${selfWhere}) AS count
       FROM chats c WHERE c.archived = 0`,
    )
    .all(memberId, memberId) as unknown as { chatId: string; count: number }[];
  return rows.filter((r) => r.count > 0);
}

/**
 * 人类侧读游标推进上限（v1.22.5）：
 *   若会话中存在未删且未定稿（`queued` / `streaming`）的交付类消息，上限夹紧在最早一条之前（`firstPending - 1`），
 *   避免游标越过流式回复导致定稿后漏未读；否则为 `maxSeq(chatId)`。
 */
export function humanReadCapSeq(chatId: string): number {
  const row = getDb()
    .prepare(
      `SELECT MIN(seq) AS firstPending FROM messages
        WHERE chat_id = ? AND deleted = 0
          AND kind IN (${HUMAN_UNREAD_KIND_SQL})
          AND status IN ('queued','streaming')`,
    )
    .get(chatId) as { firstPending: number | null } | undefined;
  if (row?.firstPending != null) return Math.max(0, row.firstPending - 1);
  return maxSeq(chatId);
}

/** 置顶 / 免打扰：存在 chats.pinned_json 里，不新增表（DESIGN §10.3） */
export interface ChatFlags {
  pinned?: boolean;
  muted?: boolean;
}

export function chatFlags(chat: Chat): ChatFlags {
  if (!chat.pinned_json) return {};
  try {
    return JSON.parse(chat.pinned_json) as ChatFlags;
  } catch {
    return {};
  }
}

/**
 * 改会话标志位（pinned / muted 等，存在 `chats.pinned_json` 里）。
 *
 * ★★ v0.21.12 必修 bug：**不许顺手刷 `updated_at`**。
 *
 *   以前这里是 `UPDATE chats SET pinned_json=?, updated_at=?` —— 于是「点一下置顶」
 *   就等于「这个会话刚有活跃」，它会从列表十几位跳到最前。
 *   而这一轮的方向恰恰是「置顶项之间按活跃时间排」：
 *   置顶动作本身改了活跃时间，等于**用户一置顶，它就自己跑到置顶块最上面**，
 *   完全不是用户想要的。
 *
 *   ★ 这条也是验收 §2.4 的 ① round-trip 里能失败的断言之一：
 *     置顶前快照 A、取消后快照 B 必须逐行相等 —— `updated_at` 被刷过就 A≠B。
 */
export function setChatFlags(chatId: string, patch: ChatFlags): ChatFlags {
  const chat = getChat(chatId);
  if (!chat) return {};
  const next = { ...chatFlags(chat), ...patch };
  getDb().prepare('UPDATE chats SET pinned_json=? WHERE id=?').run(JSON.stringify(next), chatId);
  return next;
}

// ---------------------------------------------------------------- cursors

export function getCursor(chatId: string, memberId: string): number {
  const row = getDb().prepare('SELECT last_read_seq FROM cursors WHERE chat_id=? AND member_id=?').get(chatId, memberId) as
    | { last_read_seq: number }
    | undefined;
  return row?.last_read_seq ?? 0;
}

export function setCursor(chatId: string, memberId: string, seq: number): void {
  getDb()
    .prepare('INSERT INTO cursors (chat_id,member_id,last_read_seq) VALUES (?,?,?) ON CONFLICT(chat_id,member_id) DO UPDATE SET last_read_seq=excluded.last_read_seq')
    .run(chatId, memberId, seq);
}

/**
 * v1.0.1：**单调不减**地推游标（外部通道 `POST /read` 专用）。
 *
 * ★ 为什么不能复用 `setCursor()`：那个是「设成这个值」，两个 tab / 一次往回翻页
 *   就能把 `last_read_seq` 倒退回去，未读数会突然变大、已读的消息又变未读。
 *   这里用 `MAX(旧值, 新值)`，**只前进不后退**（评审千问/小嘎都要求写死这条）。
 *
 * 返回推进后的值，调用方据此回执（`moved: false` 表示本来就 >= 目标）。
 */
export function advanceCursor(chatId: string, memberId: string, seq: number): { lastRead: number; moved: boolean } {
  const db = getDb();
  const target = Math.max(0, Math.floor(seq));
  const prev = (db.prepare('SELECT last_read_seq AS n FROM cursors WHERE chat_id=? AND member_id=?').get(chatId, memberId) as
    | { n: number }
    | undefined)?.n ?? 0;
  if (target <= prev) return { lastRead: prev, moved: false };
  db.prepare(
    'INSERT INTO cursors (chat_id,member_id,last_read_seq) VALUES (?,?,?) ON CONFLICT(chat_id,member_id) DO UPDATE SET last_read_seq=excluded.last_read_seq',
  ).run(chatId, memberId, target);
  return { lastRead: target, moved: true };
}

// ---------------------------------------------------------------- settings

export function getSetting(key: string): { plain: string | null; enc: Uint8Array | null } | null {
  const row = getDb().prepare('SELECT value_plain, value_enc FROM settings WHERE key = ?').get(key) as
    | { value_plain: string | null; value_enc: Uint8Array | null }
    | undefined;
  if (!row) return null;
  return { plain: row.value_plain, enc: row.value_enc };
}

export function setSetting(key: string, value: { plain?: string | null; enc?: Uint8Array | null }): void {
  getDb()
    .prepare('INSERT INTO settings (key,value_plain,value_enc) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value_plain=excluded.value_plain, value_enc=excluded.value_enc')
    .run(key, value.plain ?? null, value.enc ?? null);
}

// ---------------------------------------------------------------- search

/**
 * 消息检索：≥3 字走 FTS5 trigram，2 字走 LIKE（DESIGN §8.4.1）。
 *
 * ★ 两条路都排除「非对话 kind」（pass / tool_result / system_note…）。
 *   以前只排除 pass，于是搜索会命中 tool_result 里那条 `{"hits":[…` 的机读串。
 *
 * ★★ v0.7（DESIGN §22.6）：**LIKE 兜底必须抠掉 body_json 里的 `imageText`**。
 *   识图描述写在 body_json 里，而 LIKE 是扫整段 JSON 的 —— 实测搜「橘猫」会把
 *   图片消息全捞回来。这正好违反「描述不进 FTS、不进检索」这条口径。
 *   所以 LIKE 这段改成扫「去掉 imageText 之后的 JSON」：
 *     - 先按 seq 取候选（只扫对话 kind、有长度上限），
 *     - 在 JS 里把 imageText 抠掉再比对。
 *   代价是这个兜底路径要从 SQL 里搬到 JS（全表扫变成「取最近 N 条再比」），
 *   但它本来就只在小查询（2 字）与 FTS 不够时才跑，量可控。
 */
export function searchMessages(chatId: string, query: string, limit = 20): Message[] {
  const q = query.trim();
  if (!q) return [];
  const db = getDb();
  const chars = Array.from(q).length;
  const kindFilter = `(${FTS_KIND_SQL})`;
  let ids: string[] = [];
  if (chars >= 3) {
    try {
      const rows = db
        .prepare(
          `SELECT m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid
           WHERE messages_fts MATCH ? AND m.chat_id = ? AND m.deleted = 0 AND ${kindFilter}
           ORDER BY bm25(messages_fts) LIMIT ?`,
        )
        .all(ftsLiteral(q), chatId, limit) as unknown as { id: string }[];
      ids = rows.map((r) => r.id);
    } catch {
      ids = [];
    }
  }
  if (ids.length < limit) {
    // ★ LIKE 兜底也必须排除同样的 kind —— FTS 里没有不代表 LIKE 扫不到（DESIGN §7.2 b 的硬规矩）
    // ★ v0.7：再加一条「不扫 imageText」（见上面的注释）
    const rows = db
      .prepare(
        `SELECT id, body_json FROM messages WHERE chat_id = ? AND deleted = 0 AND ${kindFilter}
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(chatId, Math.max(200, limit * 20)) as unknown as { id: string; body_json: string }[];
    for (const r of rows) {
      if (ids.length >= limit) break;
      if (ids.includes(r.id)) continue;
      if (searchableJson(r.body_json).includes(q)) ids.push(r.id);
    }
  }
  return ids.map((id) => getMessage(id)).filter((m): m is Message => !!m);
}

/**
 * 把 body_json 里的 `imageText` 抠掉，得到一个「检索可见」的串。
 * 抓不住 JSON 结构时退回原文（宁可多命中，也不要让检索静默失效）。
 */
function searchableJson(bodyJson: string): string {
  try {
    const o = JSON.parse(bodyJson) as Record<string, unknown>;
    if (!('imageText' in o)) return bodyJson;
    delete o.imageText;
    return JSON.stringify(o);
  } catch {
    return bodyJson;
  }
}
