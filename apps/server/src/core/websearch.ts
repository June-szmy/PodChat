// 联网搜索：web_search / web_fetch（DESIGN §23，v0.8）
//
// Created by Zhili
// Executive Produced by June
//
// 一句话：自己声明 `web_search` 普通 function 工具，服务端去调 DeepSeek 的原始搜索 API。
//
// 为什么不用 deepseek_web_search 那个服务端工具（它免费）：
//   ★ 实测「不能和 function 工具共存」—— 同时声明联网工具 + memory_search 时，
//     模型跑去调 memory_search，tool_search=0，一次都没搜。
//     agent 天生带 5 个记忆工具，绕法只能是「这一轮不给 function 工具」，
//     而那等于把「查记忆」和「上网搜」做成互斥的二选一 —— 实际对话里这两件事经常是连着的。
//   ★ 还有就是：服务端工具搜回来的东西进了加密 signature，出错没法复现。
//     我们这个要能存库、能拿 URL 做活性检查、能对着结果重跑。
//
// 为什么这条路能跨模型：
//   搜索执行在服务端，模型只负责「发起调用」和「读结果」。
//   实测拿 deepseek-v4-pro（它自己 400 不支持服务端联网工具）跑通了 —— 与会话模型是哪家无关。
import { getProvider, getSetting, setSetting } from './repo.js';
import { providerConfig } from '../providers/index.js';
import { recordCost } from './cost.js';
import { OutboundError, outboundText, sanitizeErrorText } from './outbound.js';
import type { ToolSchema } from '../providers/types.js';

// ---------------------------------------------------------------- 配置

export interface SearchConfig {
  enabled: boolean;
  provider_id: string | null;
  /** 单次返回几条 */
  maxResults: number;
  /** 要不要正文（贵在 token 不在搜索费） */
  needContent: boolean;
  /** 每轮最多搜几次，防跑飞 */
  maxCallsPerTurn: number;
  timeoutMs: number;
}

export const DEFAULT_SEARCH: SearchConfig = {
  enabled: false,
  provider_id: null,
  maxResults: 5,
  needContent: false,
  maxCallsPerTurn: 3,
  timeoutMs: 20000,
};

const SETTING_KEY = 'search.config';

export function readSearchConfig(): SearchConfig {
  const row = getSetting(SETTING_KEY);
  if (!row?.plain) return { ...DEFAULT_SEARCH };
  try {
    const p = JSON.parse(row.plain) as Partial<SearchConfig>;
    return {
      ...DEFAULT_SEARCH,
      ...p,
      maxResults: Math.min(50, Math.max(1, Number(p.maxResults ?? DEFAULT_SEARCH.maxResults) || 5)),
      maxCallsPerTurn: Math.max(1, Number(p.maxCallsPerTurn ?? DEFAULT_SEARCH.maxCallsPerTurn) || 3),
      timeoutMs: Math.min(120000, Math.max(3000, Number(p.timeoutMs ?? DEFAULT_SEARCH.timeoutMs) || DEFAULT_SEARCH.timeoutMs)),
    };
  } catch {
    return { ...DEFAULT_SEARCH };
  }
}

export function writeSearchConfig(patch: Partial<SearchConfig>): SearchConfig {
  const cur = readSearchConfig();
  const next: SearchConfig = {
    ...cur,
    ...patch,
    maxResults: Math.min(50, Math.max(1, Number(patch.maxResults ?? cur.maxResults) || cur.maxResults)),
    maxCallsPerTurn: Math.max(1, Number(patch.maxCallsPerTurn ?? cur.maxCallsPerTurn) || cur.maxCallsPerTurn),
    timeoutMs: Math.min(120000, Math.max(3000, Number(patch.timeoutMs ?? cur.timeoutMs) || cur.timeoutMs)),
  };
  setSetting(SETTING_KEY, { plain: JSON.stringify(next) });
  return next;
}

/** 配好了没有（有 enabled + 一条真实存在的 provider） */
export function searchReady(cfg: SearchConfig = readSearchConfig()): boolean {
  return !!(cfg.enabled && cfg.provider_id && getProvider(cfg.provider_id));
}

// ---------------------------------------------------------------- 工具声明

/**
 * 给模型的工具描述。
 * ★ 措辞很重要：模型得知道「什么时候该搜」。写「你可以搜索」它可能永远不用；
 *   写具体场景（版本号、发布时间、是否还在维护）它才抓得准。
 */
export const WEB_TOOLS: ToolSchema[] = [
  {
    name: 'web_search',
    description:
      '搜索互联网上的实时信息。**当你不确定某件事的最新情况时用它**：某个模型/软件的最新版本、发布时间、某个项目是否还在维护、最近发生的新闻、某个报错的最新解法。一次可以只搜一个查询；如果你要查几个不同的东西，也可以在一轮里发多个调用。结果里带 URL 和发布时间，回答时请给出你实际用到的 URL。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            '搜索词。支持这些语法：site:github.com 限定站点、-site:example.com 排除站点、-词 排除词、"精确短语"、lang:zh,en、after:2025-01-01 限定日期。',
        },
        count: { type: 'number', description: '返回几条，默认 5，最多 20' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    description:
      '抓取一个网页的正文（返回 Markdown）。当用户给了你一个链接、或搜索结果里有一条你需要看全文时才用。不要一次抓很多个，一次一个。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整的 http/https URL' },
      },
      required: ['url'],
    },
  },
];

// ---------------------------------------------------------------- 调 API

interface SearchItem {
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  date?: string | null;
  authority?: number;
  rerank_score?: number;
}

function apiBase(cfg: ProviderConfigLike): string {
  const base = (cfg.baseUrl ?? '').replace(/\/+$/, '');
  // provider 的 base_url 可能是 https://api.deepseek.com 或 …/v1
  if (/\/v1$/.test(base)) return base;
  return `${base}/v1`;
}

interface ProviderConfigLike {
  id?: string;
  kind: string;
  baseUrl: string;
  apiKey: string | null;
  extra: Record<string, unknown>;
}

async function callTool(
  path: '/tools/search' | '/tools/fetch',
  body: Record<string, unknown>,
  cfg: SearchConfig,
  signal?: AbortSignal,
): Promise<{ ok: boolean; json?: unknown; error?: string; ms: number; status: number }> {
  const t0 = Date.now();
  if (!cfg.provider_id) return { ok: false, error: '未配置搜索 provider', ms: 0, status: 0 };
  let prov: ProviderConfigLike;
  try {
    prov = providerConfig(cfg.provider_id);
  } catch (e) {
    return { ok: false, error: (e as Error).message, ms: Date.now() - t0, status: 0 };
  }
  if (!prov.apiKey) return { ok: false, error: '搜索 provider 没有 key（或未解锁）', ms: Date.now() - t0, status: 0 };

  const url = `${apiBase(prov)}${path}`;
  const secrets = [prov.apiKey];
  try {
    const res = await outboundText(
      url,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${prov.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      {
        purpose: path === '/tools/fetch' ? 'web_fetch' : 'web_search',
        providerId: prov.id ?? cfg.provider_id,
        providerKind: prov.kind,
        timeoutMs: cfg.timeoutMs,
        redactSecrets: secrets,
      },
    );
    const text = res.text;
    const ms = Date.now() - t0;
    if (!res.ok) {
      // 402 余额不足 / 429 限速 / 5xx —— 都给模型一句话，别抛
      let msg = `HTTP ${res.status}`;
      try {
        const j = JSON.parse(text) as { error?: { message?: string } };
        if (j?.error?.message) msg = `${msg}: ${sanitizeErrorText(j.error.message.slice(0, 120), secrets)}`;
      } catch {
        msg = `${msg}: ${sanitizeErrorText(text.slice(0, 120), secrets)}`;
      }
      return { ok: false, error: msg, ms, status: res.status };
    }
    return { ok: true, json: JSON.parse(text), ms, status: res.status };
  } catch (e) {
    if (e instanceof OutboundError) {
      if (e.abortCause === 'external' || e.code === 'ABORTED') throw e;
      if (e.abortCause === 'timeout' || e.code === 'TIMEOUT') {
        return { ok: false, error: `搜索超时（${cfg.timeoutMs}ms）`, ms: Date.now() - t0, status: 0 };
      }
      return { ok: false, error: e.message, ms: Date.now() - t0, status: 0 };
    }
    const err = e as Error;
    if (signal?.aborted) {
      const abortErr = new Error('出站请求已中止');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const isAbort = err.name === 'AbortError' || /abort/i.test(err.message ?? '');
    return { ok: false, error: isAbort ? `搜索超时（${cfg.timeoutMs}ms）` : sanitizeErrorText(err.message, secrets), ms: Date.now() - t0, status: 0 };
  }
}

/**
 * 搜索。返回给模型的形状是**固定的**（DESIGN §23.7）：
 * 每条都有完整 URL、发布时间、权威分 —— 不许截断 URL。
 */
export async function searchWeb(
  query: string,
  opts: { count?: number; cfg?: SearchConfig; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; results?: SearchItem[]; error?: string; ms: number; cost: number }> {
  const cfg = opts.cfg ?? readSearchConfig();
  const q = String(query ?? '').trim();
  if (!q) return { ok: false, error: 'query 不能为空', ms: 0, cost: 0 };

  const count = Math.min(20, Math.max(1, Number(opts.count ?? cfg.maxResults) || cfg.maxResults));
  const r = await callTool('/tools/search', { query: q, count, need_content: cfg.needContent }, cfg, opts.signal);

  // 搜索按**成功请求次数**计费（千次 5 元）；失败/空结果不计费
  let cost = 0;
  if (r.ok) {
    const items = ((r.json as { results?: SearchItem[] })?.results ?? []) as SearchItem[];
    if (items.length > 0) {
      cost = recordCost({
        kind: 'search',
        providerId: cfg.provider_id,
        modelId: null,
        tokensIn: 0,
        tokensOut: 0,
        // ★ 搜索是「按次」计费，不是按 token。0.005 元/次 = 千次 5 元。
        cost: 0.005,
        detail: `search count=${count}`,
      }).cost;
      return {
        ok: true,
        ms: r.ms,
        cost,
        results: items.slice(0, count).map((it) => ({
          title: it.title,
          url: it.url,
          snippet: it.snippet,
          summary: it.summary,
          content: cfg.needContent ? it.content : undefined,
          site_name: it.site_name ?? null,
          date: it.date ?? null,
          authority: it.authority ?? -1,
          rerank_score: it.rerank_score,
        })),
      };
    }
    // 空结果也算成功请求，但不计费
    return { ok: true, results: [], ms: r.ms, cost: 0 };
  }
  return { ok: false, error: r.error, ms: r.ms, cost: 0 };
}

/** 抓一个网页的正文（Markdown） */
export async function fetchPage(url: string, opts: { cfg?: SearchConfig; signal?: AbortSignal } = {}): Promise<{ ok: boolean; title?: string; content?: string; error?: string; ms: number; cost: number }> {
  const cfg = opts.cfg ?? readSearchConfig();
  const u = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'url 必须是 http/https 开头', ms: 0, cost: 0 };

  const r = await callTool('/tools/fetch', { url: u }, cfg, opts.signal);
  if (!r.ok) return { ok: false, error: r.error, ms: r.ms, cost: 0 };
  const j = r.json as { title?: string; content?: string };
  const content = String(j?.content ?? '');
  if (!content) return { ok: false, error: '拿不到网页正文', ms: r.ms, cost: 0 };

  const cost = recordCost({
    kind: 'search',
    providerId: cfg.provider_id,
    modelId: null,
    tokensIn: 0,
    tokensOut: 0,
    cost: 0.005,
    detail: `fetch ${u.slice(0, 60)}`,
  }).cost;

  // 正文可能很长；给模型的那份截到 6000 字（够用，又不至于把上下文吃掉）
  return { ok: true, title: j?.title ?? '', content: content.slice(0, 6000), ms: r.ms, cost };
}

// ---------------------------------------------------------------- 给模型的渲染

/**
 * 把搜索结果渲染成给模型看的文本。
 *
 * ★ URL 一律给全（DESIGN §23.7）：上一轮实测过「模型编 URL」是真实风险
 *   （编的 404、真的 200），所以答案里每个链接都必须能追溯到这里的一条。
 * ★ `date` 为 null 时明确写「时间未知」：让模型自己决定要不要信一个没日期的结果。
 */
export function renderSearchForModel(query: string, results: SearchItem[]): string {
  if (!results.length) return `搜索「${query}」没有结果。`;
  const lines: string[] = [`搜索「${query}」，${results.length} 条结果：`];
  results.forEach((r, i) => {
    const auth = typeof r.authority === 'number' && r.authority >= 0 ? `权威分 ${r.authority}${r.authority >= 3 ? '（极高）' : ''}` : '权威分未知';
    const date = r.date ? r.date.slice(0, 10) : '时间未知';
    lines.push('');
    lines.push(`${i + 1}. ${r.title ?? '（无标题）'}`);
    lines.push(`   ${r.url ?? '（无链接）'}`);
    lines.push(`   ${date} · ${auth}${r.site_name ? ` · ${r.site_name}` : ''}`);
    const body = r.summary || r.snippet || '';
    if (body) lines.push(`   ${body.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (r.content) lines.push(`   正文节选：${r.content.replace(/\s+/g, ' ').slice(0, 400)}`);
  });
  return lines.join('\n');
}

// ---------------------------------------------------------------- 执行入口（turn.ts 调）

export interface WebToolOutcome {
  name: string;
  ok: boolean;
  brief: string;
  result: unknown;
}

/**
 * 执行一个 web 工具调用。
 * ★ 任何失败都包装成 `{ok:false, error}` 返回，**绝不抛** ——
 *   搜索是锦上添花，它挂了不能把整轮对话带崩（DESIGN §23.8）。
 */
export async function runWebTool(
  name: string,
  args: Record<string, unknown>,
  budget: { used: number; max: number },
  signal?: AbortSignal,
): Promise<WebToolOutcome> {
  if (budget.used >= budget.max) {
    return {
      name,
      ok: false,
      brief: `${name}：本轮搜索次数已用完（${budget.max} 次）`,
      result: { error: `本轮搜索次数已用完（${budget.max} 次），请基于已有信息回答，或告诉用户你需要再搜一次` },
    };
  }
  budget.used++;

  if (name === 'web_search') {
    const query = String(args.query ?? '').trim();
    const r = await searchWeb(query, { count: typeof args.count === 'number' ? args.count : undefined, signal });
    if (!r.ok) {
      return { name, ok: false, brief: `web_search("${query.slice(0, 20)}") 失败：${r.error}`, result: { error: r.error } };
    }
    return {
      name,
      ok: true,
      brief: `web_search("${query.slice(0, 20)}") → ${r.results?.length ?? 0} 条 / ${r.ms}ms`,
      result: { query, count: r.results?.length ?? 0, results: r.results },
    };
  }

  if (name === 'web_fetch') {
    const url = String(args.url ?? '').trim();
    const r = await fetchPage(url, { signal });
    if (!r.ok) {
      return { name, ok: false, brief: `web_fetch 失败：${r.error}`, result: { error: r.error } };
    }
    return {
      name,
      ok: true,
      brief: `web_fetch(${url.slice(0, 30)}) → ${r.content?.length ?? 0} 字 / ${r.ms}ms`,
      result: { url, title: r.title, content: r.content },
    };
  }

  return { name, ok: false, brief: `未知工具 ${name}`, result: { error: 'unknown tool' } };
}

/** 这个工具名是不是 web 工具 */
export function isWebTool(name: string): boolean {
  return name === 'web_search' || name === 'web_fetch';
}

/** 当前该注入哪些工具（给 turn.ts 用） */
export function webToolsIfReady(): ToolSchema[] {
  return searchReady() ? WEB_TOOLS : [];
}
