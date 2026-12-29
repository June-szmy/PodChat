// 反思（reflection）：双触发 + 水位线幂等 + 每日预算闸（DESIGN §8.3）
// 产物：带引用编号的洞察写回 L2 archival，source_kind='inferred'
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { adapterFor, providerConfig } from '../providers/index.js';
import { getAgent, getChat, getSetting, listMembers, setSetting, visibleMessages } from './repo.js';
import { formatAgentDisplayName } from './dto.js';
import { isChatDeleting } from './brake-control.js';
import { resolvePrimaryModel } from './modeltier.js';
import { insertMemory, replaceMemory, dedupe, supersedeMemory, bumpMemory, retrieve } from './memory.js';
import { userName } from './user.js';
import { readTurnTimeoutMs, sendBackgroundTemperature } from './limits.js';
import { checkBackgroundBudget } from './daily-budget.js';
import type { Agent, Chat } from './types.js';

// ★★ v0.21.12：反思**全局开关**（六月拍板）。存 `settings['llm.reflect_enabled']`（'1'/'0'，默认开）。
//
//   为什么是全局不是按群：反思写的是「这个 agent 的长期记忆」，
//   按群开关会出现「同一个 agent 在 A 群有记忆、B 群没有」这种没法解释的状态。
//
//   ★ 三道闸都要读它（只堵 reflect() 等于漏两条路）：
//     ① tickReflection() —— 计数不涨、不建行
//     ② shouldReflect()  —— 直接判 false
//     ③ reflect()        —— 只拦 auto/archive，放行 manual
//
//   ★ 基线锚定：**只在「关 → 开」这一跳**把每个 chat 的 reflected_upto_seq 推到当前 seq，
//     否则重开之后会把关闭期间聊的全量反思一遍（花钱、而且那些内容已经凉了）。
//     判断「是不是这一跳」必须在**事务里**读 prev（放外面就是 TOCTOU）。

/** 反思来源（必填，不给默认值 —— 忘传要变成编译错误 / 运行时抛错，不能静默拦截） */
export type ReflectSource = 'auto' | 'archive' | 'manual';
const REFLECT_SOURCES: readonly ReflectSource[] = ['auto', 'archive', 'manual'];

const REFLECT_ENABLED_KEY = 'llm.reflect_enabled';

/**
 * 读开关的**有效值**：settings 里没这个键 = 默认开。
 *
 * ★ 为什么不直接用 `getSetting()`（缺键返回 null）：
 *   `writeReflectEnabled(true)` 要靠它判「是不是从关到开」。
 *   用原始值的话，空库第一次点「开」会被当成「刚从关变开」→ 锚定一次，
 *   把已经聊过的消息全跳过（小白抓的）。
 */
export function readReflectEnabledRaw(): '1' | '0' {
  const row = getSetting(REFLECT_ENABLED_KEY);
  return row?.plain === '0' ? '0' : '1';
}

export function readReflectEnabled(): boolean {
  return readReflectEnabledRaw() === '1';
}

/** 反思开关的状态摘要（给设置页 / 面板用） */
export function reflectEnabledInfo(): { enabled: boolean; raw: '1' | '0' } {
  const raw = readReflectEnabledRaw();
  return { enabled: raw === '1', raw };
}

/**
 * 改开关。**只在「关 → 开」这一跳**做基线锚定，且**新值与锚定同一个事务**。
 *
 * 为什么同事务：不同事务的话，崩在「已写值、没锚定」中间会留下
 * 「开着但基线还是旧值」的状态 → 下一次自动反思把关闭期间全扫进去。
 */
export function writeReflectEnabled(enabled: boolean): { enabled: boolean; anchored: number } {
  const db = getDb();
  let anchored = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const prev = readReflectEnabledRaw(); // ★ 必须在事务【里面】读
    if (prev === '1' && enabled) {
      // 已经是开（含从没存过值）：什么都不做，更不锚定
      db.exec('ROLLBACK');
      return { enabled: true, anchored: 0 };
    }
    setSetting(REFLECT_ENABLED_KEY, { plain: enabled ? '1' : '0' });
    if (enabled) {
      // ★ 从关到开：所有 chat 的基线推到当前 seq（含「还没有 reflect_state 行」的）
      for (const chatId of listAllChatIds()) {
        // ★ 空群 MAX(seq) 是 NULL —— COALESCE 兜住（猫猫点的边界）
        const row = db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE chat_id=?').get(chatId) as { n: number };
        if (!readState(chatId)) continue; // 没行就建行；已删/删中跳过
        db.prepare('UPDATE reflect_state SET reflected_upto_seq=?, reflected_upto_message_id=NULL, turns_since=0, tokens_since=0, importance_since=0 WHERE chat_id=?').run(
          row.n,
          chatId,
        );
        anchored += 1;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { enabled, anchored };
}

function listAllChatIds(): string[] {
  return (getDb().prepare('SELECT id FROM chats').all() as unknown as { id: string }[]).map((r) => r.id);
}

/** 触发阈值（DESIGN §8.3）：取先到者 */
export const REFLECT_RULES = {
  turnsTrigger: 20, // 每 20 轮
  tokensTrigger: 30000, // 本会话累计 in+out > 30k
  importanceSumTrigger: 150, // ★ 是求和，不是单条
  windowMessages: 100, // 反思输入取最近 100 条
  dailyBudget: 5000, // 每天每群 token 上限
  /**
   * 最小反思间隔（防抖）。
   * ★ v0.5.3 新增：四个触发条件里「归档」不是计数器，归档动作可能连着发生
   *   （用户点「新建会话」→ 旧 session 归档；再点「归档」→ 又一次），
   *   没有冷却就会连着跑两次反思、重复烧 token。
   *   五分钟后才允许下一次，和「归零三个计数器」配合着用。
   */
  minIntervalMs: 5 * 60 * 1000,
};

export interface ReflectResult {
  ok: boolean;
  skipped?: string;
  written?: number;
  /** ★ v0.15.1：被「过程残渣」过滤器挡下的条数（挡下来的不写库，但要看得到） */
  filtered?: number;
  tokens?: { in: number; out: number };
  /** 这次反思花了多少钱（元）；没配价是 0（面板据 unpricedCalls 提示） */
  cost?: number;
  insights?: string[];
  error?: string;
}

interface ReflectState {
  chat_id: string;
  reflected_upto_seq: number;
  reflected_upto_message_id: string | null;
  turns_since: number;
  tokens_since: number;
  importance_since: number;
  last_reflect_at: number | null;
  daily_budget_used: number;
  daily_budget_day: string | null;
}

function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readState(chatId: string): ReflectState | null {
  if (!getChat(chatId) || isChatDeleting(chatId)) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM reflect_state WHERE chat_id=?').get(chatId) as unknown as ReflectState | undefined;
  if (row) {
    // 跨天重置预算
    if (row.daily_budget_day !== today()) {
      db.prepare('UPDATE reflect_state SET daily_budget_used=0, daily_budget_day=? WHERE chat_id=?').run(today(), chatId);
      row.daily_budget_used = 0;
      row.daily_budget_day = today();
    }
    return row;
  }
  db.prepare(
    'INSERT INTO reflect_state (chat_id,reflected_upto_seq,reflected_upto_message_id,turns_since,tokens_since,importance_since,last_reflect_at,daily_budget_used,daily_budget_day) VALUES (?,0,NULL,0,0,0,NULL,0,?)',
  ).run(chatId, today());
  return (db.prepare('SELECT * FROM reflect_state WHERE chat_id=?').get(chatId) as unknown as ReflectState | undefined) ?? null;
}

function writeState(chatId: string, patch: Partial<ReflectState>): boolean {
  const cur = readState(chatId);
  if (!cur) return false;
  const m = { ...cur, ...patch };
  getDb()
    .prepare(
      'UPDATE reflect_state SET reflected_upto_seq=?,reflected_upto_message_id=?,turns_since=?,tokens_since=?,importance_since=?,last_reflect_at=?,daily_budget_used=?,daily_budget_day=? WHERE chat_id=?',
    )
    .run(
      m.reflected_upto_seq,
      m.reflected_upto_message_id,
      m.turns_since,
      m.tokens_since,
      m.importance_since,
      m.last_reflect_at,
      m.daily_budget_used,
      m.daily_budget_day,
      chatId,
    );
  return true;
}

/**
 * 累加计数（每轮 turn 结束后调用）。
 *
 * ★★ v0.21.12：**闸①** —— 关着就直接 return。
 *   ★ 而且**不建 `reflect_state` 行**：关灯期间给每个聊过天的群都建一行假计数，
 *     重开时那些行会带着一堆 turns_since，看着像「关着也在攒」。
 */
export function tickReflection(chatId: string, opts: { tokens?: number; importance?: number } = {}): void {
  if (!readReflectEnabled()) return;
  const s = readState(chatId);
  if (!s) return;
  writeState(chatId, {
    turns_since: s.turns_since + 1,
    tokens_since: s.tokens_since + (opts.tokens ?? 0),
    importance_since: s.importance_since + (opts.importance ?? 0),
  });
}

/**
 * 是否该反思（取先到者）。
 *
 * ★ v0.5.3 补全：文档 §8.3 写了**四条**触发条件（轮数 / token / importance 求和 / 归档兜底），
 *   代码里只有前三条 —— 归档那条压根没接。千问评审注意到「四进三出」这个数字对不上，
 *   我去代码里对了一眼：**不是笔误，是真的漏了一条**。
 *   现在归档触发在 `/api/sessions/:id/archive` 里直接调 `reflect()`，
 *   并且加了最小间隔防抖（归档是动作，不是计数器，连着点会连跑两次）。
 */
export function shouldReflect(chatId: string): { yes: boolean; reason: string } {
  // ★★ v0.21.12：**闸②**
  if (!readReflectEnabled()) return { yes: false, reason: '反思已关闭' };
  const s = readState(chatId);
  if (!s) return { yes: false, reason: 'chat 不存在' };
  if (s.daily_budget_used >= REFLECT_RULES.dailyBudget) return { yes: false, reason: `今日预算已用完（${s.daily_budget_used}/${REFLECT_RULES.dailyBudget} token）` };
  // ★ 防抖：刚反思过就不再来一次（归档这种「动作型」触发尤其需要）
  if (s.last_reflect_at && Date.now() - s.last_reflect_at < REFLECT_RULES.minIntervalMs) {
    return { yes: false, reason: `距上次反思不足 ${REFLECT_RULES.minIntervalMs / 60000} 分钟` };
  }
  if (s.turns_since >= REFLECT_RULES.turnsTrigger) return { yes: true, reason: `轮数触发（${s.turns_since} 轮）` };
  if (s.tokens_since >= REFLECT_RULES.tokensTrigger) return { yes: true, reason: `token 触发（${s.tokens_since}）` };
  if (s.importance_since >= REFLECT_RULES.importanceSumTrigger) return { yes: true, reason: `重要性求和触发（${s.importance_since.toFixed(0)}）` };
  return { yes: false, reason: '未达阈值' };
}

/**
 * 跑一次反思：最近 100 条 → 生成 3 个显著问题 → 用问题再检索 → 写带引用编号的洞察。
 * 水位线保证只处理新区间；写前查重（>0.85 跳过）。
 */
export async function reflect(chatId: string, opts: { source: ReflectSource; agentId?: string }): Promise<ReflectResult> {
  /**
   * ★★ v0.21.12：`source` **必填**，而且**运行时校验枚举**（不只是「有没有」）。
   *
   *   为什么光有 tsc 不够：验收脚本走 tsx，**不做类型检查** ——
   *   忘传 / 传错在开发时是静默的，只有打包那一刻才炸。
   *   而「非空非法值」更隐蔽：`'oops'` 会让 `source !== 'auto' && source !== 'archive'`
   *   两个判断**全部放行**，等于关着也能跑，闸白装（小白抓的）。
   */
  if (!opts || !REFLECT_SOURCES.includes(opts.source as ReflectSource)) {
    throw new TypeError(`reflect: source 必须是 ${REFLECT_SOURCES.join('|')}，收到 ${String(opts?.source)}`);
  }
  const chat = getChat(chatId);
  if (!chat || isChatDeleting(chatId)) return { ok: false, error: 'chat 不存在' };
  // ★★ v0.21.12：**闸③** —— 关着不放行 auto/archive，但**手动仍能跑**（六月要的）
  if (opts.source !== 'manual' && !readReflectEnabled()) {
    return { ok: false, skipped: '反思已关闭' };
  }
  const agentId = opts.agentId;
  const state = readState(chatId);
  if (!state) return { ok: false, error: 'chat 不存在' };

  // ★ 预算闸
  if (state.daily_budget_used >= REFLECT_RULES.dailyBudget) {
    return { ok: false, skipped: `今日预算已用完（${state.daily_budget_used}/${REFLECT_RULES.dailyBudget}）` };
  }

  // ★ 最小间隔防抖（v0.5.3）。★ 必须放在 reflect() 里，不能只放在 shouldReflect() 里：
  //   归档触发是直接调 reflect() 的，不走 shouldReflect —— 只在那边判等于没判。
  //   （实测：连着归档两次，5 秒内跑了两次反思。这条是被验收脚本抓出来的。）
  if (state.last_reflect_at && Date.now() - state.last_reflect_at < REFLECT_RULES.minIntervalMs) {
    const waitMin = Math.ceil((REFLECT_RULES.minIntervalMs - (Date.now() - state.last_reflect_at)) / 60000);
    return { ok: false, skipped: `距上次反思不足 ${REFLECT_RULES.minIntervalMs / 60000} 分钟（还要等 ${waitMin} 分钟）` };
  }

  // ★ 水位线：只处理锚点之后的消息
  const since = visibleMessages(chatId, { limit: REFLECT_RULES.windowMessages }).filter((m) => m.seq > state.reflected_upto_seq);
  if (since.length < 4) return { ok: false, skipped: '新消息不足 4 条，跳过' };

  const agent = pickAgent(chat, agentId);
  /**
   * ★ v0.19：反思**固定主档**（六月拍板）——省电档不覆盖它。
   *   反思写的是长期记忆，便宜模型更容易写空话/过程残渣，坏一次不划算。
   */
  const choice = agent ? resolvePrimaryModel(agent) : null;
  if (!agent || !choice?.providerId || !choice.modelId) return { ok: false, error: '没有可用模型' };

  const reflectBgBudget = checkBackgroundBudget(choice.providerId, 'reflect');
  if (!reflectBgBudget.allowed) {
    return { ok: false, skipped: `日预算已达上限（${reflectBgBudget.code}），已跳过反思` };
  }

  let cfg;
  try {
    cfg = providerConfig(choice.providerId);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const adapter = adapterFor(cfg.kind);

  const numbered = since.map((m, i) => {
    const speakerAgent = m.sender_kind === 'user' ? null : (m.sender_id ? getAgent(m.sender_id) : null);
    const speaker = m.sender_kind === 'user' ? userName() : (speakerAgent ? formatAgentDisplayName(speakerAgent) : m.sender_id);
    return `[${i + 1}] ${speaker}：${m.body.text.slice(0, 200)}`;
  });

  const prompt = [
    '这是一段聊天记录。请做三件事：',
    '1. 提出 3 个「最显著的高层问题」（关于这段互动里值得长期记住的东西）。',
    '2. 针对每个问题，从记录里找出支撑的编号。',
    '3. 写出洞察：每条带引用编号，格式 `because of 1,2,8`。',
    '',
    '硬性要求：只写记录里能支撑的，不许编造。分不清的宁可不写。',
    '',
    /**
     * ★★ v0.15.1：挡住「过程残渣」。
     *
     *   实测小克那 16 条 `inferred` 记忆里，一半是「任务第 1 步是读 29.13 节」
     *   「助手用 read_file 读完了 07-文档」这种**操作流水** —— 反思把工具日志当成了洞察。
     *   这类东西进了长期记忆只会稀释检索：既不关于人，也不关于关系，明天就没用了。
     */
    '不要写进记忆的东西：',
    '- 操作过程与工具流水（读了哪个文件、调了什么工具、任务第几步、先做了 A 再做 B）。',
    '- 一次性的临时事实（今天几点、某个临时路径），除非它代表长期约定。',
    '值得写的只有四类：关于人的（偏好/性格/边界）、我们之间的关系与约定、我自己定下的规矩、以后还用得上的判断。',
    '',
    '输出 JSON（不要别的文字）：',
    '{"questions":["q1","q2","q3"],"insights":[{"text":"…","because":[1,2],"importance":0.7}]}',
    '',
    '【聊天记录】',
    ...numbered,
  ].join('\n');

  let raw = '';
  let tin = 0;
  let tout = 0;
  try {
    const bgTimeoutMs = Math.max(60_000, readTurnTimeoutMs());
    for await (const chunk of adapter.stream(
      {
        model: choice.modelId,
        messages: [{ role: 'user', content: prompt }],
        params: { max_tokens: 900, ...(sendBackgroundTemperature() ? { temperature: 0.4 } : {}) },
        signal: AbortSignal.timeout(bgTimeoutMs),
      },
      cfg,
    )) {
      if (chunk.delta) raw += chunk.delta;
      if (chunk.usage) {
        tin = chunk.usage.tokens_in ?? 0;
        tout = chunk.usage.tokens_out ?? 0;
      }
    }
  } catch (e) {
    return { ok: false, error: `反思调用失败：${(e as Error).message}` };
  }

  const used = tin + tout;
  const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? '';
  let parsed: { questions?: string[]; insights?: { text: string; because?: number[]; importance?: number }[] } = {};
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    const db = getDb();
    let gone = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const alive = db.prepare('SELECT 1 FROM chats WHERE id = ?').get(chatId);
      if (!alive || isChatDeleting(chatId)) {
        db.exec('ROLLBACK');
        gone = true;
      } else {
        writeState(chatId, { daily_budget_used: state.daily_budget_used + used, last_reflect_at: Date.now() });
        db.exec('COMMIT');
      }
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    if (gone) return { ok: false, skipped: 'chat_gone' };
    return { ok: false, error: '模型没返回合法 JSON（已记账）' };
  }

  let written = 0;
  let filtered = 0;
  const insights: string[] = [];
  const last = since[since.length - 1]!;
  const db = getDb();
  let chatGone = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const alive = db.prepare('SELECT 1 FROM chats WHERE id = ?').get(chatId);
    if (!alive || isChatDeleting(chatId)) {
      db.exec('ROLLBACK');
      chatGone = true;
    } else {
      for (const ins of parsed.insights ?? []) {
        const text = String(ins.text ?? '').trim();
        if (!text) continue;
        // ★ v0.15.1：代码层兜底 —— prompt 已经说了「不记工具流水」，但模型不一定听
        //   （小克那 16 条里一半是「任务第 1 步…」「助手用 read_file 读完了…」）。
        if (looksLikeProcessResidue(text)) {
          filtered++;
          continue;
        }
        // ★ 写前判重（v0.5.3：三选一，不是「重复就跳过」）
        //   ★★ 这里最容易出事：反思提炼出的洞察如果只是「旧结论换个说法」，
        //      以前会被静默丢掉，于是 L3 永远停在旧结论上。
        //      现在：duplicate 记账（这条被反复提到，是信号）、extension 合并、
        //      conflict 让旧的作废（用户改主意了，就该覆盖），只有 new 才新写。
        const verdict = dedupe('agent', agent.id, text);
        if (verdict.kind === 'duplicate') {
          // 反复想到同一件事 → 提升重要性 + 记一次命中，但不再写一条
          // （v0.6.2：bumpMemory 现在自己会封顶 1，别在外面再算一遍）
          bumpMemory(verdict.existing.id);
          continue;
        }
        /**
         * ★★ v1.1：引用编号**不再拼进 `text`**。
         *
         *   以前是 `withRef = `${text}（because of 1,2,4）`` 然后拿它去写库 ——
         *   于是每个反思出来的洞察正文都永久带着一串调试编号：
         *     · `memory_search` 每次都把它带出来（小嘎：五条里三行是这种噪音）；
         *     · 进了 FTS，搜「because」命中一堆；
         *     · 进了摘要/导出/上下文，占 token 且不带信息。
         *   这些编号只在**生成那一刻**指回那次的聊天记录，事后没人能复原它指的是哪几条。
         *   现在存进 `provenance.because`（结构化、不污染正文、需要时还能查）。
         */
        const becauseNums = Array.isArray(ins.because) ? ins.because : [];
        const withRef = text;
        const provBase = { sessionId: undefined, messageId: last.id, speaker: agent.name };
        const prov = becauseNums.length ? { ...provBase, because: becauseNums } : provBase;

        if (verdict.kind === 'extension') {
          // ★★ v1.9.3（C8）：反思带的标签与权重也并进去（以前只改正文，`reflection` 这个标签会丢）
          replaceMemory(verdict.existing.id, withRef, `反思扩展：${verdict.reason}`, {
            addTags: ['reflection', ...(parsed.questions ?? []).slice(0, 3)],
            importance: ins.importance ?? 0.5,
          });
          written++;
          insights.push(withRef);
          continue;
        }

        const mem = insertMemory({
          ownerKind: 'agent',
          ownerId: agent.id,
          text: withRef,
          tags: ['reflection', ...(parsed.questions ?? []).slice(0, 3)],
          importance: ins.importance ?? 0.5,
          sourceKind: 'inferred', // ★ agent 推断的要标出来（防幻觉传染）
          provenance: prov,
        });
        if (verdict.kind === 'conflict') {
          // 旧结论被新洞察取代：旧的作废（指向新条），审计链还在
          supersedeMemory(verdict.existing.id, mem.id, `反思更新：${verdict.reason}`);
        }
        written++;
        insights.push(withRef);
      }

      // 更新水位线 + 重置计数 + 记预算
      writeState(chatId, {
        reflected_upto_seq: last.seq,
        reflected_upto_message_id: last.id,
        turns_since: 0,
        tokens_since: 0,
        importance_since: 0,
        last_reflect_at: Date.now(),
        daily_budget_used: state.daily_budget_used + used,
      });
      db.exec('COMMIT');
    }
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  if (chatGone) {
    return { ok: false, skipped: 'chat_gone' };
  }

  // ★ 反思也是真花钱的（一次 900 max_tokens）：进成本账本，否则面板偏低
  const { recordCost } = await import('./cost.js');
  const ledger = recordCost({
    kind: 'reflect',
    chatId,
    providerId: choice.providerId,
    modelId: choice.modelId,
    tokensIn: tin,
    tokensOut: tout,
    detail: `反思写入 ${written} 条`,
  });

  return { ok: true, written, filtered, tokens: { in: tin, out: tout }, cost: ledger.cost, insights };
}

/**
 * ★ v0.15.1：「过程残渣」判据。
 *
 *   只挡**明显是操作流水**的句子；宁可漏，不要错杀真洞察（判据保守到只认模式串）。
 *   命中特征：提到具体工具名、提到「读了 …md」、提到「第 N 步」。
 */
export function looksLikeProcessResidue(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  // 工具名 + 动作：read_file / list_dir / search_files / write_file / send_file / memory_*
  if (/\b(read_file|list_dir|search_files|write_file|send_file|read_attachment|memory_insert|memory_search)\b/.test(t)) return true;
  // 「读了 X.md」「读完了某文档」
  if (/(读了|读完了|扫了一遍|搜到)\s*[`「"]?[\w\u4e00-\u9fa5./-]+\.(md|txt|json|ts|js|sql|log)/.test(t)) return true;
  // 「任务第 N 步」「第 1 步是」
  if (/第\s*\d+\s*步/.test(t)) return true;
  return false;
}

function pickAgent(chat: Chat, preferId?: string): Agent | null {
  if (preferId) {
    const a = getAgent(preferId);
    if (a?.provider_id) return a;
  }
  for (const id of listMembers(chat.id)) {
    const a = getAgent(id);
    if (a?.provider_id && a.model_id) return a;
  }
  return null;
}

export function reflectStateOf(chatId: string): ReflectState & { should: { yes: boolean; reason: string } } {
  const s = readState(chatId);
  if (!s) {
    return {
      chat_id: chatId,
      reflected_upto_seq: 0,
      reflected_upto_message_id: null,
      turns_since: 0,
      tokens_since: 0,
      importance_since: 0,
      last_reflect_at: null,
      daily_budget_used: 0,
      daily_budget_day: today(),
      should: { yes: false, reason: 'chat 不存在' },
    };
  }
  return { ...s, should: shouldReflect(chatId) };
}

export { retrieve };
