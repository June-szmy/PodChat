// 增量滚动摘要（DESIGN §9.2）：锚点 summary_until_seq 保证不重摘、不漏摘
// ★ 摘要里必须保留绝对日期（11-16），否则三天后永远想不起是哪天（DESIGN §8.5）
//
// v0.6 追加「日期保真自愈」（本轮 ①）：
//   以前只把「必须保留绝对日期」写进 prompt，没有任何验证 —— 模型写「前几天」也照收，
//   于是 §8.5 那条验收（3 天前的事，内容和时间都对）只能靠运气。
//   现在三档：
//     ① 第一次按规则摘 → 过 checkSummaryDates() 就落库；
//     ② 不过 → 带着「你上一版违反了哪条」重试一次；
//     ③ 还不过 → 降级成**原文摘录**（每条带 MM-DD 绝对日期，不丢信息），并记 degraded=true。
//   降级产物一定带绝对日期，这是「宁可丑也不能丢时间」的取舍。
//
// Created by Zhili
// Executive Produced by June
import { adapterFor, providerConfig } from '../providers/index.js';
import { getAgent, getChat, getSession, listMembers, patchSessionStats, touchChat, visibleMessages, chatRules } from './repo.js';
import { formatAgentDisplayName } from './dto.js';
import { isChatDeleting, isSessionDeleting } from './brake-control.js';
import { readTurnTimeoutMs, sendBackgroundTemperature } from './limits.js';
import { summaryEnabled } from './summaryswitch.js';
import { resolveModel } from './modeltier.js';
import { pickUtility, markUtilityFailure } from './utility.js';
import { checkBackgroundBudget } from './daily-budget.js';
import { getDb } from '../db/index.js';
import { userName } from './user.js';
import { judgeAttachments, leftoverDescs, leftoverVideoDescs } from './attachments.js';
import type { Agent, Chat, Message } from './types.js';

export interface SummaryResult {
  ok: boolean;
  summary?: string;
  untilSeq?: number;
  tokens?: { in: number; out: number };
  /** 这次摘要花了多少钱（元）；没配价是 0，priced=false 说明「不知道」而不是「免费」 */
  cost?: number;
  priced?: boolean;
  /** 日期保真检查是否通过（降级摘录也算通过——它逐条带绝对日期） */
  datesOk?: boolean;
  /** 采信前试了几次（1 = 一次过；2 = 重试后过；3 = 降级） */
  attempts?: number;
  /** 是否走了降级摘录 */
  degraded?: boolean;
  /** 模型两版都违反的规则（审计用） */
  violations?: string[];
  /** 摘要里出现、原文里没有的日期（模型编的，v0.6.1） */
  fabricated?: string[];
  /** 原文里有、摘要里丢掉的日期（v0.6.1） */
  missing?: string[];
  /** 自愈率：这次是不是「重试一次才过」（v0.6.1） */
  healed?: boolean;
  reason?: string;
  error?: string;
}

const SUMMARY_MAX_TOKENS = 300;
const SUMMARY_INPUT_MAX_MESSAGES = 60;
/** 锚点后累计字节超过这个值 ≈ 3 万 token（中文 3 字节/字）；只当触发阈值，不当计费 */
const SUMMARY_TRIGGER_BYTES = 90_000;
/** 摘要失败后 10 分钟内不再自动触发（收费模型下「失败不清零」会变成每轮重试） */
const SUMMARY_FAIL_BACKOFF_MS = 10 * 60_000;

/** 「相对日期」词表：摘要里出现这些就说明时间会漂 */
const RELATIVE_DATE_WORDS = [
  '前几天',
  '前两天',
  '昨天',
  '前天',
  '大前天',
  '上周',
  '上上週',
  '上个月',
  '上月',
  '最近几天',
  '这几天',
  '那几天',
  '不久之前',
  '刚才',
  '今天早上',
];

/** 绝对日期：11-16 / 11-16 20:13 / 2026-11-16 */
const ABS_DATE_RE = /(?:20\d{2}-)?\d{1,2}-\d{1,2}/;

/**
 * 从文本里抽出所有绝对日期，归一化成 `MM-DD`（去年的年份抹掉，个位数补零）。
 *
 * ★ v0.6.1 新增：这是「防造假日」的地基。
 *
 * 为什么非要有它：原来的检查只问「有没有绝对日期、有没有相对词」。
 * 于是模型为了让摘要「看起来合规」，完全可以**编一个日期**——原文里根本没有 11-17，
 * 它写一个 11-17 进去，验证器照样放行。这比写「前几天」严重一个量级：
 * 前者是信息缺失（看得出来），后者是**信息伪造**（看不出来，还会进 L2、进检索、滚进下一轮摘要）。
 *
 * 归一化的必要性：模型可能写 `2026-11-16`、`11/16`、`11月16日`、`11-6`，
 * 原文渲染出来是 `11-16`。不归一化的话，**正确的日期也会被误判成伪造**。
 */
export function datesInText(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  for (const m of text.matchAll(/(?:20\d{2}\s*[-/年]\s*)?(\d{1,2})\s*[-/月]\s*(\d{1,2})(?:\s*日)?/g)) {
    const mm = Number(m[1]);
    const dd = Number(m[2]);
    if (!(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) continue;
    out.add(`${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`);
  }
  return out;
}

/** 摘要只摘「人说的话」：图片折算成 [图片]，工具/系统噪音整段不进摘要 */
const SUMMARY_KINDS = new Set(['text', 'image', 'file']);

function fmtDate(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3040-\u30ff]/.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.7 + other / 4);
}

/** 日期保真检查：有绝对日期 + 没相对日期词 + **不编日期** + **关键日期不丢** */
export interface DateCheck {
  ok: boolean;
  hasAbsDate: boolean;
  relative: string[];
  /** 摘要里有、原文里没有的日期（= 模型编的） */
  fabricated: string[];
  /** 原文里有、摘要里丢了的日期（= 信息缺失） */
  missing: string[];
}

/**
 * 完整的日期校验。`sourceDates` 是**被压缩的那段原文**渲染出来的日期集合（ground truth）。
 *
 * 三条都要过：
 *   ① 有绝对日期、没有相对时间词（原口径）
 *   ② 摘要日期 ⊆ 原文日期（防伪造）—— 这是千问评审点出来的那个洞
 *   ③ 原文日期 ⊆ 摘要日期（防缺失）—— 允许极少量例外，见 DROP_TOLERANCE
 *
 * 为什么 ③ 允许例外：一段 60 条消息可能跨 5 天，摘要只有 300 token，
 * 逼它把每一天都写进去会挤掉真正的内容。所以「丢一两个日期」不算失败（只记审计），
 * 但「编一个日期」**一次都不许**。
 */
export function checkSummaryDates(text: string, sourceDates?: Set<string>): DateCheck {
  const hasAbsDate = ABS_DATE_RE.test(text);
  const relative = RELATIVE_DATE_WORDS.filter((w) => text.includes(w));
  let fabricated: string[] = [];
  let missing: string[] = [];
  if (sourceDates && sourceDates.size > 0) {
    const got = datesInText(text);
    fabricated = [...got].filter((d) => !sourceDates.has(d));
    missing = [...sourceDates].filter((d) => !got.has(d));
  }
  // ★ 伪造是硬失败；缺失超过一半也算失败（说明它压根没在写时间）
  const dropRatio = sourceDates && sourceDates.size > 0 ? missing.length / sourceDates.size : 0;
  const ok = hasAbsDate && relative.length === 0 && fabricated.length === 0 && dropRatio <= 0.5;
  return { ok, hasAbsDate, relative, fabricated, missing };
}

/**
 * 摘要渲染用的一行：绝对日期 + 说话人 + 正文（图片折算成 [图片] + 描述）。
 *
 * ★ v0.7（DESIGN §22.6）：图片描述**要进摘要**。它是文本，天然能用；
 *   而且用户发图问问题这件事本身就有信息量，摘要里只剩一个 `[图片]` 等于把它丢了。
 *   注意这是「对话史」的一部分，不是「记忆」——L2 那边仍然不收（§22.6 的口径）。
 */
/**
 * ★ v0.13.4：export 出去只为让 `accept-attachments.mjs` 验四条读路径里的「摘要输入」那条。
 *   别在业务代码里 import 它。
 */
export function renderLine(m: Message, nameOf: (id: string | null) => string): string {
  const descs = Array.isArray(m.body.imageText) ? m.body.imageText.filter(Boolean) : [];
  const videoDescs = Array.isArray(m.body.videoText) ? m.body.videoText.filter(Boolean) : [];
  const atts = m.body.attachments ?? [];
  /**
   * ★ v0.13.4：附件按**每个附件**交代（同 `context.renderMessageText` / `exporter.exportBody`）。
   *   以前是「kind === 'image' 就整条渲染成 [图片] + 全部描述」——
   *   一条消息里两张图只识别了一张时，摘要会以为两张都有描述。
   */
  const slots = judgeAttachments(atts, descs, videoDescs);
  const attLines = slots.map((s) =>
    s.kind === 'image'
      ? `[图片] ${s.desc ?? '（未识别）'}`
      : s.kind === 'video'
        ? `[视频 ${s.name}] ${s.desc ?? '（未识别）'}`
        : `[文件] ${s.name}（内容未解析）`,
  );
  const leftovers = [...leftoverDescs(atts, descs), ...leftoverVideoDescs(atts, videoDescs)];
  const body =
    slots.length || leftovers.length
      ? [m.body.text.slice(0, 240), ...attLines, ...leftovers].filter(Boolean).join(' ')
      : m.body.text.slice(0, 240);
  return `${fmtDate(m.created_at)} ${nameOf(m.sender_id)}：${body}`;
}

function buildPrompt(prevSummary: string | null, lines: string[], complaint?: string[], sourceDates?: Set<string>): string {
  const parts = [
    '把【已有摘要】和【新对话段】合并成一份新的结构化摘要。',
    '',
    '硬性要求：',
    '1. 总长度 ≤ 300 token。',
    '2. 四条分栏：已定 / 已做 / 未决 / 原话（关键原话用引号保留）。',
    '3. **必须保留绝对日期**（例：11-16 晚上），不要写「前几天」「昨天」。这条最重要——不写日期，三天后就再也想不起是哪天。',
    '4. 只写事实，不写你的评价。',
    '5. **日期只能从下面【新对话段】和【已有摘要】里出现过的抄**，一个都不许自己编。',
  ];
  if (sourceDates && sourceDates.size > 0) {
    // ★ 把「唯一合法的日期池」显式给它。这比只说「不许编」有用得多——
    //   模型不知道哪些日期是本段真实存在的，就只能靠自己脑补。
    parts.push(`   本段可用的日期只有：${[...sourceDates].sort().join('、')}`);
  }
  if (complaint?.length) {
    parts.push(
      '',
      `★ 你上一版违反了第 3 / 5 条：${complaint.join('；')}。`,
      ' 这一版每一处时间都必须写成「MM-DD」或「MM-DD HH:mm」，一个相对词都不许有，也不许出现上面日期池以外的日期。',
    );
  }
  parts.push('', '【已有摘要】', prevSummary || '（还没有摘要）', '', '【新对话段】', ...lines);
  return parts.join('\n');
}

/** 降级摘录：不靠模型，逐条带绝对日期，保证时间不丢 */
export function buildFallbackSummary(prevSummary: string | null, lines: string[]): string {
  const head = prevSummary
    ? `已定/已做（此前摘要保留）：${prevSummary.replace(/\s+/g, ' ').slice(0, 220)}`
    : '已定/已做（此前无摘要）';
  const kept = lines.slice(-24).map((l) => `- ${l}`);
  return [
    head,
    '未决 / 原话（以下是原文摘录，摘要模型两次都用了相对时间，已降级）：',
    ...kept,
  ].join('\n');
}

/** 把校验结果翻成人能读的违规项（进审计 + 进重试 prompt） */
function violationsOf(c: DateCheck): string[] {
  return [
    ...c.relative,
    !c.hasAbsDate ? '（整段没有任何绝对日期）' : '',
    ...c.fabricated.map((d) => `${d}（原文里没有这个日期）`),
    c.missing.length > 0 ? `（丢了 ${c.missing.length} 个原文日期：${c.missing.slice(0, 5).join('、')}）` : '',
  ].filter(Boolean);
}

/** 重试时喂给模型的「你上一版错在哪」 */
function complaintOf(c: DateCheck): string[] {
  const out: string[] = [];
  if (c.relative.length) out.push(...c.relative.map((w) => `「${w}」这个相对词`));
  if (c.fabricated.length) out.push(...c.fabricated.map((d) => `「${d}」这个日期原文里根本没有（不许编）`));
  if (!c.hasAbsDate) out.push('整段没有任何绝对日期');
  if (out.length === 0) out.push('（时间写法不合规）');
  return out;
}


/**
 * 确定性事实块：**不靠模型**，机械算出来，100% 可靠、零调用、零幻觉。
 *
 * ★ v0.6.1 新增（千问评审建议）。作用是给摘要兜一个「时间锚」，即使模型那部分
 *   一个日期都没写、或者写坏了，看摘要的人也能立刻知道**这段覆盖到哪一天**。
 *
 *   为什么不是「让模型再写一遍」：模型重写还是可能编日期。事实块是算出来的，
 *   它写不出幻觉——消息的 `created_at` 就是硬事实。
 *
 * ★ 覆盖区间取的是**整个 session 的起点 → 这次摘到的最后一条**，不是这一批 delta。
 *   （soak 实测：只取 delta 会出现「[覆盖 11-20 ~ 11-20，共 4 条消息]」挂在
 *   一段聊了 60 轮的摘要末尾，读的人会以为这份摘要只覆盖了 4 条消息。）
 */
export function factBlock(first: Message | null, last: Message | null, total: number): string {
  if (!last || total <= 0) return '';
  const from = fmtDate(first?.created_at ?? last.created_at).slice(0, 5);
  const to = fmtDate(last.created_at);
  return `[覆盖 ${from} ~ ${to}，累计 ${total} 条消息]`;
}

/** 摘要里可能残留旧的事实块；写新的之前先剥掉，免得一段摘要挂好几行这种尾巴 */
const FACT_BLOCK_RE = /\n*\[覆盖 [^\]]*\]\s*$/;

export function stripFactBlock(text: string): string {
  return text.replace(FACT_BLOCK_RE, '').trim();
}

/**
 * 触发一次增量摘要：把「已有摘要 + 锚点之后的新消息」合成新的结构化摘要。
 * 不重摘全文（token 爆炸 + 不稳定），只摘 delta（DESIGN §9.2）。
 */
/** 进程内并发锁：同一 session 同一时刻只允许一次摘要（手动/自动共用） */
const summaryInFlight = new Set<string>();

/**
 * ★ 2026-12-01：摘要入口。并发锁在这里，`summarizeSessionInner` 只管干活。
 *   两个子轮同时触发时，第二个直接返回 `summary_in_flight`，不花第二份钱。
 */
export async function summarizeSession(
  sessionId: string,
  opts: { agentId?: string; maxMessages?: number; retryOnBadDates?: boolean } = {},
): Promise<SummaryResult> {
  if (summaryInFlight.has(sessionId)) {
    return { ok: false, error: '这条会话正在摘要，等它跑完' };
  }
  summaryInFlight.add(sessionId);
  try {
    return await summarizeSessionInner(sessionId, opts);
  } finally {
    summaryInFlight.delete(sessionId);
  }
}

async function summarizeSessionInner(
  sessionId: string,
  opts: { agentId?: string; maxMessages?: number; retryOnBadDates?: boolean } = {},
): Promise<SummaryResult> {
  const session = getSession(sessionId);
  if (!session) return { ok: false, error: 'session 不存在' };
  const chat = getChat(session.chat_id);
  if (!chat || isChatDeleting(chat.id)) return { ok: false, reason: 'chat_gone', error: 'chat 不存在' };

  const anchor = session.summary_until_seq ?? 0;
  const all = visibleMessages(chat.id, { sessionId, limit: 5000 }).filter(
    (m) => m.seq > anchor && SUMMARY_KINDS.has(m.kind),
  );
  if (all.length === 0) return { ok: true, summary: session.summary ?? '', untilSeq: anchor, datesOk: true, attempts: 0 };

  // ★ 整个 session 的消息量（事实块要写「累计 N 条」，不是「这批 N 条」）：
  //   soak 实测过只写 delta 会变成「[覆盖 X ~ X，累计 4 条]」挂在一份 60 轮的摘要末尾。
  const sessionAll = visibleMessages(chat.id, { sessionId, limit: 5000 }).filter((m) => SUMMARY_KINDS.has(m.kind));

  // 用哪个 agent 的模型来摘要：优先指定，其次本会话第一个有 provider 的成员
  const agent = pickSummarizerAgent(chat, opts.agentId);
  if (!agent) {
    return { ok: false, error: '没有可用的摘要模型（先给某个 agent 配 provider/model）' };
  }
  /**
   * ★ v0.19：摘要跟房间档（用途档是 v0.19.1 的事）。
   *   以前这里直接读 `agent.model_id`，切了省电档摘要还在烧主档的钱。
   */
  const choice = resolveModel(agent, chatRules(chat));
  if (!choice.providerId || !choice.modelId) {
    return { ok: false, error: '没有可用的摘要模型（先给某个 agent 配 provider/model）' };
  }

  const take = all.slice(0, opts.maxMessages ?? SUMMARY_INPUT_MAX_MESSAGES);
  const lines = take.map((m) => renderLine(m, (id) => senderName(m, id)));
  /**
   * ★ 原文里的日期集合（ground truth，防模型编日期的唯一依据）。
   *   从 `renderLine()` 渲染出来的行里抽 —— 那些行的前缀就是 `MM-DD HH:mm`，
   *   所以这个集合天然等于「模型看得见的日期」。
   *   ★ 已有摘要里的日期也要并进来：增量摘要会把旧摘要原样带进 prompt，
   *     旧摘要里合法的日期本来就不在这段新原文里，不并进去会把正确继承误判成伪造。
   */
  const sourceDates = datesInText([session.summary ?? '', ...lines].join('\n'));

  // ★ 闭包里用捕获的局部常量，别直接读 agent.model_id ——
  //   跨函数边界 TS 不保留属性收窄（会报 string | null 不能赋给 string）
  const modelId = choice.modelId as string;
  let cfg;
  try {
    cfg = providerConfig(choice.providerId);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }

  /**
   * ★ v0.19.1：摘要优先用用途档。
   *   窗口预检在这里（摘要输入三段里最长）：窗口未知 → 不省这一次（utility_no_window）；
   *   超过 80% → 直接房间档（utility_too_small），不许「先超长再重试」花两次钱。
   */
  const inputTokens = estimateTokens([session.summary ?? '', ...lines].join('\n'));
  let useModel = modelId;
  let useCfg = cfg;
  /** ★ v1.9.0：实际用的 provider —— 记账要记「跑的那个」，不是房间档那个 */
  let usedProviderId = choice.providerId;
  let utilityNote: string | undefined;
  let usedUtility = false;
  const uPick = pickUtility('summary', inputTokens);
  if (uPick && 'picked' in uPick) {
    try {
      useCfg = providerConfig(uPick.picked.providerId);
      useModel = uPick.picked.modelId;
      usedProviderId = uPick.picked.providerId;
      usedUtility = true;
    } catch {
      utilityNote = 'utility_unavailable';
    }
  } else if (uPick) {
    utilityNote = uPick.skip;
  }

  const summaryBgBudget = checkBackgroundBudget(usedProviderId, 'summary');
  if (!summaryBgBudget.allowed) {
    return { ok: false, reason: 'daily_budget_exceeded', error: '日预算已达上限，已跳过摘要' };
  }

  const runOnce = async (prompt: string, m = useModel, c = useCfg): Promise<{ text: string; tin: number; tout: number; error?: string; code?: string }> => {
    // ★ v1.9.0：adapter 按**这一次调用**的 provider kind 现取。
    //   以前在函数外只建一次（还按房间档），用途档是 ollama/openai 跨 kind 时会用错请求格式。
    const adapter = adapterFor(c.kind);
    const base: { temperature?: number; max_tokens: number } = {
      max_tokens: SUMMARY_MAX_TOKENS,
      /** ★ v1.5：后台调用可整体关掉 temperature（有些上游模型不收这个字段，传了直接 400） */
      ...(sendBackgroundTemperature() ? { temperature: 0.3 } : {}),
    };
    const streamOnce = async (params: { temperature?: number; max_tokens: number; reasoning?: string }) => {
      let out = '';
      let tin = 0;
      let tout = 0;
      const bgTimeoutMs = Math.max(60_000, readTurnTimeoutMs());
      const signal = AbortSignal.timeout(bgTimeoutMs);
      for await (const chunk of adapter.stream(
        {
          model: m,
          messages: [{ role: 'user', content: prompt }],
          params,
          signal,
        },
        c,
      )) {
        if (chunk.delta) out += chunk.delta;
        if (chunk.usage) {
          tin = chunk.usage.tokens_in ?? 0;
          tout = chunk.usage.tokens_out ?? 0;
        }
      }
      return { text: out.trim(), tin, tout };
    };
    try {
      /**
       * ★ 2026-12-01：摘要显式关思考（`reasoning:'off'` → `reasoning_effort:'none'`）。
       *   不认这个值的兼容端点会 400；这一条只摘 300 token，不值得为它把 thinking 全烧在输出里。
       *   400 时去掉该字段重试一次（不退化成「摘要失败」）。
       */
      return await streamOnce({ ...base, reasoning: 'off' });
    } catch (e) {
      const err = e as Error & { status?: number; code?: string };
      if (err.status === 400) {
        try {
          return await streamOnce(base);
        } catch (e2) {
          const err2 = e2 as Error & { code?: string };
          return { text: '', tin: 0, tout: 0, error: `摘要调用失败：${err2.message}`, code: err2.code };
        }
      }
      return { text: '', tin: 0, tout: 0, error: `摘要调用失败：${err.message}`, code: err.code };
    }
  };

  const attemptsLog: { at: number; durations: string[]; ok: boolean }[] = [];
  /**
   * ★ v1.9.0：摘要**每次尝试**的用量。两次尝试合并成一条账时会被按高价档整单重算，
   *   所以分跳记下来、由 `costOfHops` 逐跳定档求和（账本仍一行）。
   */
  const hopUsages: { providerId: string | null; modelId: string | null; tokensIn: number; tokensOut: number }[] = [];
  const pushHop = (p: string | null, m: string | null, r: { tin: number; tout: number }): void => {
    hopUsages.push({ providerId: p, modelId: m, tokensIn: r.tin, tokensOut: r.tout });
  };
  let tin = 0;
  let tout = 0;
  let attempts = 0;
  let violations: string[] = [];
  let chosen = '';
  let degraded = false;
  /** ★ 自愈率指标（千问建议）：重试过几次、降级过几次，累计到 session 上 */
  let healed = 0;

  let first = await runOnce(buildPrompt(session.summary, lines));
  pushHop(usedProviderId, useModel, first);
  /**
   * ★ v0.19.1：用途档失败 → 熔断 + **用房间档重试一次**。
   *   注意这里不是「摘要自愈」的第二次（那是日期违规才触发的），attempts 仍从 1 算。
   */
  if (first.error && usedUtility && uPick && 'picked' in uPick) {
    markUtilityFailure(uPick.picked.providerId, uPick.picked.modelId, first.code);
    utilityNote = 'utility_error';
    useModel = modelId;
    useCfg = cfg;
    usedProviderId = choice.providerId;
    usedUtility = false;
    first = await runOnce(buildPrompt(session.summary, lines), modelId, cfg);
    pushHop(choice.providerId, modelId, first);
  }
  tin += first.tin;
  tout += first.tout;
  attempts = 1;
  if (first.error) {
    markSummaryFailure(sessionId);
    return { ok: false, error: first.error };
  }

  let check = checkSummaryDates(first.text, sourceDates);
  if (first.text && check.ok) {
    chosen = first.text;
  } else {
    violations = violationsOf(check);
    attemptsLog.push({ at: Date.now(), durations: violations, ok: false });
    // ② 带着违规点重试一次（只重试一次：摘要不该比一次聊天还贵）
    if (opts.retryOnBadDates !== false) {
      const second = await runOnce(
        buildPrompt(session.summary, lines, complaintOf(check), sourceDates),
      );
      pushHop(usedProviderId, useModel, second);
      tin += second.tin;
      tout += second.tout;
      attempts = 2;
      if (second.error) {
        markSummaryFailure(sessionId);
        return { ok: false, error: second.error };
      }
      check = checkSummaryDates(second.text, sourceDates);
      if (second.text && check.ok) {
        chosen = second.text;
        healed = 1;
      } else {
        violations = violationsOf(check);
        attemptsLog.push({ at: Date.now(), durations: violations, ok: false });
      }
    }
    // ③ 还不过 → 降级摘录（必然带绝对日期）
    if (!chosen) {
      degraded = true;
      chosen = buildFallbackSummary(session.summary, lines);
    }
  }
  if (attemptsLog.length) attemptsLog.push({ at: Date.now(), durations: [], ok: !degraded });

  /**
   * ★ 确定性事实块：**永远追加**，不只在降级时。
   *
   *   理由：模型那部分即使「检查通过」也只是「没违规」，不代表它把每一段的时间都写全了。
   *   追加一行机械算出来的「这段覆盖 MM-DD ~ MM-DD，共 N 条」，成本为零，
   *   但让读者（和下一轮摘取的模型）永远有一个不可能错的时间锚。
   *
   *   以前这里只有降级摘录带日期，正常摘要靠模型自觉——千问指出「自愈可能造假日」之后，
   *   补的第一件事就是这个锚：**即使模型全编了，至少这一行是真的**。
   */
  const anchorBlock = factBlock(sessionAll[0] ?? null, take[take.length - 1] ?? null, sessionAll.length);
  // ★ 先剥掉上一版摘要末尾的旧事实块，再挂新的——不然聊 60 轮会挂 6 行这种尾巴
  const withAnchor = anchorBlock ? `${stripFactBlock(chosen)}\n\n${anchorBlock}` : stripFactBlock(chosen);

  const summary = withAnchor.trim();
  if (!summary) return { ok: false, error: '模型返回空摘要（推理模型可能把预算吃在 thinking 上）' };

  /**
   * ★ 用**最终落库的那条**重算一次校验。
   *   不能复用 `check`：模型两版都被拒、走了降级摘录时，`check` 里装的是
   *   **被拒那版**的伪造/缺失列表 —— 落库的却是降级摘录，两者对不上，
   *   审计里就会出现「datesOk=true 但 missing 有四条」这种自相矛盾的记录（实测踩到）。
   */
  const finalCheck = checkSummaryDates(summary, sourceDates);

  const untilSeq = take[take.length - 1]!.seq;
  const db = getDb();
  let chatGone = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const chatAlive = db.prepare('SELECT 1 FROM chats WHERE id = ?').get(chat.id);
    const sessAlive = db.prepare('SELECT 1 FROM sessions WHERE id = ? AND chat_id = ?').get(sessionId, chat.id);
    if (!chatAlive || !sessAlive || isChatDeleting(chat.id) || isSessionDeleting(sessionId)) {
      db.exec('ROLLBACK');
      chatGone = true;
    } else {
      db.prepare('UPDATE sessions SET summary=?, summary_until_seq=? WHERE id=?').run(summary, untilSeq, sessionId);
      db.exec('COMMIT');
    }
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  if (chatGone) {
    return { ok: false, reason: 'chat_gone' };
  }

  // ★ 摘要的费用进账本 + session.aux（成本面板要能看见「记忆系统自己花了多少」）
  //   ★ v0.6.1：detail 里带「几次」，成本面板靠它把「自愈重试」单独拆出来算钱
  const { recordCost } = await import('./cost.js');
  const ledger = recordCost({
    kind: 'summary',
    chatId: chat.id,
    sessionId,
    // ★ v1.9.0：记**实际跑的那档**（用途档或回落后的房间档），不是房间档常量
    providerId: usedProviderId,
    modelId: useModel,
    tokensIn: tin,
    tokensOut: tout,
    hops: hopUsages.length > 1 ? hopUsages : undefined,
    detail:
      (degraded ? 'summary（降级摘录）' : `summary（${attempts} 次）`) +
      (hopUsages.length > 1 ? `；hops=${hopUsages.length} tin=[${hopUsages.map((h) => h.tokensIn).join(',')}]` : '') +
      (utilityNote ? `；${utilityNote}` : ''),
  });
  const prevStats = safeStats(session.stats_json);
  const auxSummary = ((prevStats.aux as Record<string, { tokens_in?: number; tokens_out?: number; calls?: number }>)?.summary ?? {}) as {
    tokens_in?: number;
    tokens_out?: number;
    calls?: number;
  };
  /**
   * ★ 自愈率指标（千问建议）：`healCount / summaryCount`。
   *   为什么要看这个：如果长期 >30%，说明**prompt 该改**，而不是靠自愈硬扛——
   *   自愈每次多花一次摘要调用，而那是「用户没看见回复但花了钱」的费用（§11.5）。
   */
  const prevHeal = (prevStats.summaryHeal as { healed?: number; total?: number; degraded?: number }) ?? {};
  patchSessionStats(sessionId, {
    summaryBackoffUntil: 0,
    aux: {
      ...((prevStats.aux as Record<string, unknown>) ?? {}),
      summary: {
        tokens_in: (auxSummary.tokens_in ?? 0) + tin,
        tokens_out: (auxSummary.tokens_out ?? 0) + tout,
        calls: (auxSummary.calls ?? 0) + attempts,
      },
    },
    summaryHeal: {
      total: (prevHeal.total ?? 0) + 1,
      healed: (prevHeal.healed ?? 0) + healed,
      degraded: (prevHeal.degraded ?? 0) + (degraded ? 1 : 0),
    },
    summaryLast: {
      at: Date.now(),
      untilSeq,
      attempts,
      datesOk: finalCheck.ok,
      fabricated: finalCheck.fabricated,
      missing: finalCheck.missing,
      degraded,
      model: agent.model_id,
      tokens: { in: tin, out: tout },
      violations,
      history: attemptsLog,
    },
  });

  // 摘要本身也可被检索（搜不到原文时至少能搜到摘要）
  touchChat(chat.id);
  return {
    ok: true,
    summary,
    untilSeq,
    tokens: { in: tin, out: tout },
    cost: ledger.cost,
    priced: ledger.priced,
    datesOk: finalCheck.ok,
    fabricated: finalCheck.fabricated,
    missing: finalCheck.missing,
    attempts,
    /** ★ 自愈率：这次是「重试一次后过」还是「降级」或「一次过」 */
    healed: healed === 1,
    degraded,
    violations,
  };
}

function safeStats(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function senderName(m: Message, id: string | null): string {
  if (m.sender_kind === 'user') return userName();
  if (m.sender_kind === 'system') return '系统';
  const agent = id ? getAgent(id) : null;
  return agent ? formatAgentDisplayName(agent) : (id ?? '某人');
}

function pickSummarizerAgent(chat: Chat, preferId?: string): Agent | null {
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

/** 摘要失败后冷却 10 分钟；不清零计数器，避免「失败 → 下一轮立刻重试」的烧钱循环 */
function markSummaryFailure(sessionId: string): void {
  try {
    patchSessionStats(sessionId, { summaryBackoffUntil: Date.now() + SUMMARY_FAIL_BACKOFF_MS });
  } catch {
    /* 打冷却失败不该盖掉摘要本身的错 */
  }
}

/** 锚点后的积压（条数 / 字节）。摘要触发和 UI 的「积压 N 条」共用这一条 SQL。 */
function backlogOf(sessionId: string): { n: number; bytes: number } {
  const session = getSession(sessionId);
  if (!session) return { n: 0, bytes: 0 };
  const anchor = session.summary_until_seq ?? 0;
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(body_json)), 0) AS bytes
       FROM messages
       WHERE session_id = ? AND seq > ? AND deleted = 0
         AND kind IN ('text','image','file')`,
    )
    .get(sessionId, anchor) as { n: number; bytes: number };
}

/** 给设置页/会话卡用：锚点后还有多少条可摘 */
export function summaryBacklog(sessionId: string): number {
  return Number(backlogOf(sessionId).n ?? 0);
}

/**
 * 判断是否该触发摘要。
 *
 * ★★ 2026-12-01 修（六月+三人评审）：以前用 session **累计** `stats.turns/tokens`，
 *   摘完不重置 —— 过了阈值之后**每一轮**都可能再跑一次（实测 13 分钟 3 次，
 *   gemini 一次 thinking 打出 16194 输出）。现在只数**锚点之后**的积压：
 *   条数 ≥ turns 或 body 字节 > 90KB（≈3 万 token）才触发。
 *   ★ 不做 json_extract；`kind` 是列，`body_json` 只按长度估，够用且便宜。
 *   ★ 保留 `summaryBackoffUntil`：失败后 10 分钟内不自动重试。
 */
export function shouldSummarize(sessionId: string, turns = 20): boolean {
  const session = getSession(sessionId);
  if (!session) return false;
  if (!summaryEnabled(session.chat_id)) return false;
  const stats = safeStats(session.stats_json) as { summaryBackoffUntil?: number };
  if (Number(stats.summaryBackoffUntil ?? 0) > Date.now()) return false;
  const b = backlogOf(sessionId);
  return b.n >= turns || b.bytes > SUMMARY_TRIGGER_BYTES;
}

export { estimateTokens };
