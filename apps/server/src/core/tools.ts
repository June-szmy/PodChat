// 5 个记忆工具（DESIGN §8.2）：memory_search / insert / replace / rethink / forget
// tools='native' 走 function calling；'text-protocol' 走 <tool>{…}</tool> 解析；'none' 全禁用
//
// Created by Zhili
// Executive Produced by June
import type { ToolSchema } from '../providers/types.js';
import type { Agent } from './types.js';
import {
  retrieve,
  insertMemory,
  replaceMemory,
  writeCoreBlock,
  checkCoreDedupe,
  forgetMemory,
  dedupe,
  supersedeMemory,
  bumpMemory,
  /** ★ v1.1：短 id（后 8 位）→ 完整 id 的唯一后缀匹配；歧义不猜 */
  findMemoryByShortId,
  /** ★ v1.2：字面检索（memory_grep），只查自己的 */
  grepMemories,
  type CoreBlock,
  type Memory,
} from './memory.js';
import { CORE_LIMIT_DEFAULTS, readCoreLimits, type CoreLimits } from './core-limits.js';
import { readUserProfile } from './user.js';

function buildRethinkTool(limits: CoreLimits): ToolSchema {
  const relOn = limits.relation > 0;
  const rulesOn = limits.rules > 0;

  let blockEnum: CoreBlock[];
  let description: string;
  if (relOn && rulesOn) {
    blockEnum = ['relation', 'rules'];
    description = `整块重写 L3 核心块（非追加）：relation（关系沉淀：动态称呼/约定/梗/雷区，上限 ${limits.relation} 字）与 rules（纠偏守则：被明确纠正后的长期行为约束，上限 ${limits.rules} 字）。沉淀出长期默契、被纠偏或发现旧 L3 与新事实出入时主动更新，没实质变化/一次性闲聊别改，改写时保留未变条目；严禁复述人设、系统提示词或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。`;
  } else if (relOn) {
    blockEnum = ['relation'];
    description = `整块重写 L3 核心块（非追加）：仅 relation 启用（关系沉淀：动态称呼/约定/梗/雷区，上限 ${limits.relation} 字）；rules 已禁用（上限为 0）。沉淀出长期默契或旧 L3 与新事实出入时主动更新，没实质变化/一次性闲聊别改，改写时保留未变条目；严禁复述人设、系统提示词或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。`;
  } else if (rulesOn) {
    blockEnum = ['rules'];
    description = `整块重写 L3 核心块（非追加）：仅 rules 启用（纠偏守则：被明确纠正后的长期行为约束，上限 ${limits.rules} 字）；relation 已禁用（上限为 0）。被纠偏或旧 L3 与新事实出入时主动更新，没实质变化/一次性闲聊别改，改写时保留未变条目；严禁复述人设、系统提示词或用户资料卡；超限直接整块报错（不是截断），请压回限内再写。`;
  } else {
    blockEnum = ['relation', 'rules'];
    description = '当前 L3 核心块（relation / rules）均已禁用（上限为 0），本工具暂不可写入。';
  }

  return {
    name: 'memory_rethink',
    description,
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'string', enum: blockEnum, description: '要重写的块' },
        full_text: { type: 'string', description: '整块新内容（非增量）' },
      },
      required: ['block', 'full_text'],
    },
  };
}

/** 按当前 L3 上限动态构建记忆工具表（配置不变时字节级确定，零 Prompt Cache 抖动） */
export function buildMemoryTools(limits: CoreLimits = readCoreLimits()): ToolSchema[] {
  return [
    {
      name: 'memory_search',
      description:
        '语义检索长期记忆（L2 档案 + L3 core）。命中带时间与来源（标「推断」只作线索）；行首 8 位短 id 可用于 replace/forget。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索短语或关键词；少于 3 个字会退化为模糊匹配' },
          limit: { type: 'number', description: '返回条数，默认 5，最多 20' },
        },
        required: ['query'],
      },
    },
    {
      name: 'memory_grep',
      description: '按字面子串精确搜你自己的记忆（不切词、不做语义联想，新的在前）；查话题语义用 memory_search。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要匹配的字面字符串' },
          limit: { type: 'number', description: '返回条数，默认 20，最多 100' },
        },
        required: ['pattern'],
      },
    },
    {
      name: 'memory_insert',
      description: '新增 L2 记忆（写前自动查重）。闲聊、群梗和用户说过的事都可记，不限于实用信息。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '一句话内容，别写段落' },
          tags: { type: 'array', items: { type: 'string' }, description: '检索标签' },
          importance: {
            type: 'number',
            description: '0~1：闲聊梗 ≈ 0.3；偏好/事实 ≈ 0.5；约定/雷区/纠正 ≈ 0.8；核心人设 ≈ 1',
          },
        },
        required: ['text'],
      },
    },
    {
      name: 'memory_replace',
      description: '改写已有 L2 记忆（保留版本链），用于用户纠正或发现旧记忆与新事实出入时修正旧条；支持完整 id 或 8 位短 id。',
      parameters: {
        type: 'object',
        properties: {
          memory_id: { type: 'string', description: '完整 id 或尾 8 位短 id' },
          new_text: { type: 'string', description: '新内容' },
          reason: { type: 'string', description: '改写原因' },
        },
        required: ['memory_id', 'new_text'],
      },
    },
    buildRethinkTool(limits),
    {
      name: 'memory_forget',
      description: '软删一条记忆（保留审计），用户明确要求忘掉时用；支持完整 id 或 8 位短 id。',
      parameters: {
        type: 'object',
        properties: {
          memory_id: { type: 'string', description: '完整 id 或尾 8 位短 id' },
          reason: { type: 'string' },
        },
        required: ['memory_id'],
      },
    },
  ];
}

export const MEMORY_TOOLS: ToolSchema[] = buildMemoryTools(CORE_LIMIT_DEFAULTS);

export interface ToolOutcome {
  name: string;
  ok: boolean;
  result: unknown;
  /** 给 UI 的一行人话 */
  brief: string;
}

export interface ToolContext {
  agent: Agent;
  chatId: string;
  sessionId: string;
  /**
   * ★ v0.21：这一轮带过图（候选图 >0，含被转述的）。
   *   用途：L2 写入打 `fromImageTurn` 标记（结构性标记，不判断因果）；
   *   `memory_rethink` 在带图轮直接拒错。
   */
  fromImageTurn?: boolean;
}

/** 执行一次工具调用。返回会给回灌给模型的 observation */
export function runMemoryTool(name: string, args: Record<string, unknown>, ctx: ToolContext): ToolOutcome {
  const { agent } = ctx;
  switch (name) {
    case 'memory_search': {
      const query = String(args.query ?? '');
      const limit = Math.min(Number(args.limit ?? 5) || 5, 20);
      const hits = retrieve('agent', agent.id, query, { limit });
      return {
        name,
        ok: true,
        brief: `memory_search("${query.slice(0, 16)}") → ${hits.length} 条`,
        result: {
          hits: hits.map((h) => ({
            id: h.memory.id,
            text: h.memory.text,
            tags: h.memory.tags,
            source: h.memory.sourceKind,
            ...(h.memory.sourceKind === 'inferred'
              ? { sourceLabel: '推断（推测线索，非原话）' }
              : h.memory.sourceKind === 'imported'
                ? { sourceLabel: '导入（外部资料，未核实）' }
                : {}),
            when: new Date(h.memory.createdAt).toISOString(),
            score: Number(h.score.toFixed(3)),
            hits: h.memory.hits,
          })),
        },
      };
    }
    case 'memory_insert': {
      const text = String(args.text ?? '').trim();
      if (!text) return { name, ok: false, brief: 'memory_insert：空内容被拒', result: { error: 'text 不能为空' } };

      // ★ 写前判重（DESIGN §8.3 护栏 3，v0.5.3 改成三选一）
      //   以前只有「重复就跳过」一个出口 —— 会把「改取值」和「加信息」一起吞掉。
      //   现在分四档：duplicate（只记账）/ extension（并进旧条）/ conflict（旧的作废、换新的）/ new（新写）
      const verdict = dedupe('agent', agent.id, text);

      if (verdict.kind === 'duplicate') {
        // ★ v0.6.2：以前这里只 return 一个 `action:'bumped'` 的字面量，
        //   bumpMemory 压根没调 —— 「已记账、命中 +1」是嘴上说的
        //   （KNOWN-ISSUES 第 5 条）。现在真的记账，并把 bump 后的值回给模型，
        //   否则模型看到的 hits 永远是旧的，它自己也无法判断这条被重复提过几次。
        const bumped = bumpMemory(verdict.existing.id);
        return {
          name,
          ok: true,
          brief: `memory_insert：与已有记忆重复，已记账（命中 ${bumped?.hits ?? '?'} 次，重要度 ${bumped?.importance?.toFixed(2) ?? '?'}）`,
          result: {
            skipped: true,
            action: 'bumped',
            existing_id: verdict.existing.id,
            existing_text: verdict.existing.text,
            similarity: Number(verdict.similarity.toFixed(3)),
            hits: bumped?.hits,
            importance: bumped?.importance,
          },
        };
      }

      if (verdict.kind === 'extension') {
        // 新串包含旧串（加尾巴 / 补一句）→ 并进旧条，旧文本留在版本链里
        // ★★ v1.9.3（C8）：新内容带的 tags / importance 也要并进去 ——
        //   以前只改正文，于是「这次新加的信息」对应的标签与权重直接丢了（KNOWN-ISSUES §一 #4）。
        const mergedTags = Array.isArray(args.tags) ? (args.tags as string[]).map(String) : [];
        const m = replaceMemory(verdict.existing.id, text, `扩展：${verdict.reason}`, {
          addTags: mergedTags,
          importance: typeof args.importance === 'number' ? args.importance : undefined,
        });
        return {
          name,
          ok: true,
          brief: `memory_insert：把新内容并进了已有记忆（${verdict.reason}）`,
          result: { action: 'extended', existing_id: verdict.existing.id, merged_text: text, ok: m.ok },
        };
      }

      if (verdict.kind === 'conflict') {
        // 同一件事换了取值（日期/数字/否定词）→ 旧的作废，写新的，旧的 superseded_by 指向新条
        const tags0 = Array.isArray(args.tags) ? (args.tags as string[]).map(String) : [];
        const fresh = insertMemory({
          ownerKind: 'agent',
          ownerId: agent.id,
          text,
          tags: tags0.length ? tags0 : verdict.existing.tags,
          importance: typeof args.importance === 'number' ? args.importance : verdict.existing.importance,
          sourceKind: 'said',
          provenance: { sessionId: ctx.sessionId, speaker: agent.name, ...(ctx.fromImageTurn ? { fromImageTurn: true } : {}) },
        });
        supersedeMemory(verdict.existing.id, fresh.id, `被新记忆取代：${verdict.reason}`);
        return {
          name,
          ok: true,
          brief: `memory_insert：旧记忆作废、写入新版（${verdict.reason}）`,
          result: { action: 'superseded', new_id: fresh.id, superseded_id: verdict.existing.id, reason: verdict.reason },
        };
      }

      const tags = Array.isArray(args.tags) ? (args.tags as string[]).map(String) : [];
      const mem = insertMemory({
        ownerKind: 'agent',
        ownerId: agent.id,
        text,
        tags,
        importance: typeof args.importance === 'number' ? args.importance : 0.6,
        sourceKind: 'said',
        provenance: { sessionId: ctx.sessionId, speaker: agent.name, ...(ctx.fromImageTurn ? { fromImageTurn: true } : {}) },
      });
      const near = verdict.nearMiss?.filter((n) => n.similarity > 0.6) ?? [];
      return {
        name,
        ok: true,
        brief: `已记住：${text.slice(0, 24)}${near.length ? `（另有 ${near.length} 条相似记忆）` : ''}`,
        result: {
          id: mem.id,
          ok: true,
          // ★ 相似但没到判定线的，把 id 给出来：让 agent 能主动 memory_replace 而不是一直加新的
          ...(near.length ? { similar: near.map((n) => ({ id: n.existing.id, text: n.existing.text.slice(0, 60), similarity: Number(n.similarity.toFixed(3)) })) } : {}),
        },
      };
    }
    case 'memory_replace': {
      const rawRef = String(args.memory_id ?? '');
      const newText = String(args.new_text ?? '');
      /**
       * ★★ v1.1：先把「短 id」解析成完整 id（**唯一后缀匹配**）。
       *   注入块和 search 结果现在都显示 id 的**后 8 位**，模型会直接拿它来改。
       *   ★ 歧义**绝不猜**：命中多条就拒并把候选列出来 —— 猜错是静默改错别人（或自己另一条）的数据。
       */
      const found = findMemoryByShortId('agent', agent.id, rawRef);
      if (!found.ok) {
        return {
          name,
          ok: false,
          brief: found.error === 'ambiguous' ? `改写失败：\`${rawRef}\` 匹配到多条记忆` : `改写失败：找不到记忆 \`${rawRef}\``,
          result:
            found.error === 'ambiguous'
              ? { error: 'ambiguous', message: `「${rawRef}」匹配到多条记忆，请传完整 id`, candidates: found.candidates }
              : { error: 'not_found', message: `找不到「${rawRef}」。先用 memory_search 拿准确 id（会显示尾 8 位）` },
        };
      }
      const id = found.id;
      /** ★ v0.21.19：带上归属 —— agent 只能改自己的；空串与 L3 core 由 `replaceMemory` 里那三道闸拦 */
      const r = replaceMemory(id, newText, String(args.reason ?? ''), { requireOwner: { kind: 'agent', id: agent.id } });
      return {
        name,
        ok: r.ok,
        brief: r.ok ? `改写记忆 ${id.slice(-8)}` : `改写失败：${r.error}`,
        result: r.ok ? { ok: true, id } : { error: r.error },
      };
    }
    case 'memory_grep': {
      /**
       * ★★ v1.2：字面检索。**只查自己的**（`agent` + 它的 id），不做跨 agent。
       *   空 pattern 由 `grepMemories` 拒绝（返回 0 条 + 明确回执）。
       */
      const pattern = String(args.pattern ?? '');
      if (!pattern.trim()) {
        return {
          name,
          ok: false,
          brief: 'memory_grep：pattern 是空的',
          result: { error: 'pattern 不能为空。要按字面找就用这个工具给一个字符串；要按语义找用 memory_search。' },
        };
      }
      const limit = args.limit !== undefined ? Number(args.limit) : 20;
      const r = grepMemories('agent', agent.id, pattern, { limit });
      const more = r.matched > r.hits.length ? `，还有 ${r.matched - r.hits.length} 条没显示（加大 limit）` : '';
      return {
        name,
        ok: true,
        brief: `字面命中 ${r.matched} 条 / 你这个 agent 的活记忆共 ${r.total} 条`,
        result: {
          ok: true,
          pattern,
          /** ★ 回执分三个数，别混：matched=命中、total=你的活记忆总数、returned=这次给了几条 */
          matched: r.matched,
          total: r.total,
          returned: r.hits.length,
          note: `字面命中 ${r.matched} 条（你这个 agent 的活记忆共 ${r.total} 条）${more}`,
          memories: r.hits.map((m) => ({
            id: m.id,
            shortId: m.id.slice(-8),
            text: m.text,
            tier: m.tier,
            createdAt: m.createdAt,
          })),
        },
      };
    }
    case 'memory_rethink': {
      /**
       * ★ v0.21：带图轮不写 L3 核心块（低频、高危；图里的字可能诱导）。
       *   工具仍在 schema 里，只是这一轮调用返回明确拒错 —— 不删工具，避免 schema 变化抖缓存。
       */
      if (ctx.fromImageTurn) {
        return {
          name,
          ok: false,
          brief: 'memory_rethink：带图轮不写核心记忆',
          result: { error: '这一轮带过图片，先不写 L3 核心记忆；要记就用 memory_insert 记到 L2。' },
        };
      }
      const block = String(args.block ?? '') as CoreBlock;
      const fullText = String(args.full_text ?? '');
      // ★ by:'agent' —— persona 会被拒（DESIGN §8.2 护栏 1）
      const r = writeCoreBlock(agent.id, block, fullText, { by: 'agent', sessionId: ctx.sessionId });
      if (!r.ok) {
        return {
          name,
          ok: false,
          brief: `重写 ${block} 被拒：${r.error}`,
          result: { error: r.error },
        };
      }
      const dedupeWarning = checkCoreDedupe(fullText, {
        persona: agent.persona,
        userBio: readUserProfile().bio.trim(),
      });
      return {
        name,
        ok: true,
        brief: `重写 core.${block}（${fullText.length} 字）`,
        result: {
          ok: true,
          block,
          chars: fullText.length,
          ...(dedupeWarning ? { dedupeWarning } : {}),
        },
      };
    }
    case 'memory_forget': {
      const rawRef = String(args.memory_id ?? '');
      /** ★★ v1.1：同 `memory_replace` —— 短 id 走唯一后缀匹配，歧义不猜 */
      const found = findMemoryByShortId('agent', agent.id, rawRef);
      if (!found.ok) {
        return {
          name,
          ok: false,
          brief: found.error === 'ambiguous' ? `遗忘失败：\`${rawRef}\` 匹配到多条记忆` : `遗忘失败：找不到记忆 \`${rawRef}\``,
          result:
            found.error === 'ambiguous'
              ? { error: 'ambiguous', message: `「${rawRef}」匹配到多条记忆，请传完整 id`, candidates: found.candidates }
              : { error: 'not_found', message: `找不到「${rawRef}」。先用 memory_search 拿准确 id（会显示尾 8 位）` },
        };
      }
      const r = forgetMemory(found.id, String(args.reason ?? ''), { requireOwner: { kind: 'agent', id: agent.id } });
      return { name, ok: r.ok, brief: r.ok ? `忘掉一条记忆 ${found.id.slice(-8)}` : `取消失败：${r.error}`, result: r.ok ? { ok: true, id: found.id } : { error: r.error } };
    }
    default:
      return { name, ok: false, brief: `未知工具 ${name}`, result: { error: 'unknown tool' } };
  }
}

/** text-protocol 降级：从正文里解析 <tool>{…}</tool>（DESIGN §2.8） */
export function parseTextProtocol(text: string): { calls: { name: string; args: Record<string, unknown> }[]; cleanText: string } {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const re = /<tool>\s*(\{[\s\S]*?\})\s*<\/tool>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    try {
      const obj = JSON.parse(m[1]!) as { name?: string; args?: Record<string, unknown> };
      if (obj.name) calls.push({ name: obj.name, args: obj.args ?? {} });
    } catch {
      /* 解析失败就当普通文本 */
    }
  }
  return { calls, cleanText: text.replace(re, '').trim() };
}

export type { Memory };
