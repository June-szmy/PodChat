// 成本：价目表 + 记账 + 聚合（DESIGN §14 P3 的「成本面板」）
//
// 三件事说清楚：
//
// ① **价目单位是「元 / 百万 token」**（跟各家官网一致），落库字段是
//    `models.price_in` / `models.price_out`。算一次调用时除以 1e6。
//
//    ★★ v0.21.9 推翻了原来那句「为什么不做币种换算」。
//    原话是：「这就是个本地单人应用，换算汇率只会让『花了多少』变糊」——
//    那条在**账本**上仍然成立（下面 ④ 说的第一原则），但**录入**上不成立：
//    用户手里的价目表很多是美元标价（OpenRouter / 官方英文页），
//    以前只能自己拿计算器乘完再填，填完就再也说不清「这个数怎么来的」。
//    所以现在：**录入时可以选美元，录入那一刻按当时汇率折成人民币存**，
//    并且记下 `price_currency` 说明「这个人民币价是按美元录进来的」。
//
// ② **账本（cost_ledger）和消息里的 usage 是两份数据，各管一段**：
//    - `messages.usage_json` 是「这条回复花了什么」，气泡角标用；
//    - `cost_ledger` 是「这台机器一共花了什么」，成本面板用。
//    摘要 / 反思这些**不产消息**的后台调用只进账本 —— 以前它们只写
//    session.stats_json，没有按天 / 按模型 / 按种类的聚合，面板永远算不平。
//
// ③ **没配价不报错，只记 token**。第一次跑起来全是 0 元是正常的 ——
//    面板会显式标「N 次调用未配价」，别让人以为「免费」。
//
// ④ ★★ **第一原则：账本金额永远是人民币。**（v0.21.9 之后依然成立）
//    `cost_ledger.cost` 是唯一真钱，美元显示全是换算、绝不回写。
//    汇率变了**不重算历史** —— 那等于篡改证据（同 v0.9 单价快照的口径）。
//
// Created by Zhili
// Executive Produced by June
import { getDb } from '../db/index.js';
import { getSetting, setSetting } from './repo.js';
import type { Agent } from './types.js';

/** 汇率配置的 settings 键 */
const FX_KEY = 'cost.fx';
/** 默认显示单位 */
const UNIT_KEY = 'cost.unit';

export type CostUnit = 'cny' | 'usd';

/** 汇率：1 美元 = 多少人民币。<= 0 / 非有限 = 未设 */
export interface FxConfig {
  cnyPerUsd: number;
}

export function readFx(): FxConfig {
  try {
    const got = getSetting(FX_KEY);
    const raw = got?.plain ?? null;
    if (!raw) return { cnyPerUsd: 0 };
    const v = JSON.parse(raw) as { cnyPerUsd?: number };
    const n = Number(v?.cnyPerUsd);
    if (!Number.isFinite(n) || n <= 0 || n > 1000) return { cnyPerUsd: 0 };
    return { cnyPerUsd: n };
  } catch {
    return { cnyPerUsd: 0 };
  }
}

/** 汇率设没设。没设 = 不允许切美元视图（不是回落后装作没事）。 */
export function rateReady(rate: number): boolean {
  return Number.isFinite(rate) && rate > 0 && rate <= 1000;
}

export function writeFx(cnyPerUsd: number): { ok: true } | { ok: false; error: string } {
  const n = Number(cnyPerUsd);
  if (!Number.isFinite(n) || n <= 0) return { ok: false, error: '汇率要是大于 0 的数字' };
  if (n > 1000) return { ok: false, error: '汇率太大了（上限 1000），是不是小数点点错了' };
  setSetting(FX_KEY, { plain: JSON.stringify({ cnyPerUsd: n }) });
  return { ok: true };
}

/**
 * 把「用户填的金额」折成人民币入库。
 * @returns null = 汇率未设，调用方必须报 400（**不能**静默按 0 存）
 */
export function toStored(amount: number, unit: CostUnit, rate: number): number | null {
  const a = Number(amount);
  if (!Number.isFinite(a)) return null;
  if (unit === 'cny') return a;
  if (!rateReady(rate)) return null;
  return a * rate;
}

/** 人民币 → 显示单位（只用于展示，绝不回写） */
export function fromStored(cny: number, unit: CostUnit, rate: number): number {
  const v = Number(cny);
  if (!Number.isFinite(v)) return 0;
  if (unit === 'cny' || !rateReady(rate)) return v;
  return v / rate;
}

export interface PriceRow {
  provider_id: string | null;
  model_id: string;
  display_name: string | null;
  context_window: number | null;
  max_output: number | null;
  supports_tools: number | null;
  supports_vision: number | null;
  price_in: number | null;
  price_out: number | null;
  /** 缓存命中价（元/百万 token）。NULL = 该模型没有单独的缓存价，按 price_in 算 */
  price_cached?: number | null;
  /** 写缓存价（Anthropic 的 cache_creation，通常比普通输入更贵） */
  price_cache_write?: number | null;
  /**
   * ★ v0.21.9：这个单价**录入时**用的币种（`CNY`/`USD`）；NULL = 老数据，按人民币理解。
   *   ★ 它只解释「这个人民币单价当时是怎么来的」，不是「可以按当前汇率重算一遍」。
   */
  price_currency?: string | null;
}

export interface LedgerEntry {
  /** v0.20：谁触发的那一轮（'user' / 'external:<agentId>' / 'system:<用途>'）；旧账 NULL，不回填 */
  triggerSource?: string | null;
  /**
   * 粗分类：chat（含门控 pass）/ summary / reflect / vision / search / other。
   * 细分类在 detail 里。
   *
   * ★★ v0.21.9 新增 `'manual'`（人工补充的前期花费）。
   *   ★ 为什么用**新枚举值**而不是 `kind='other'` + `detail` 前缀：
   *     · `byPurpose` 要单独看「人工」这一项，靠 `detail` 前缀判断是把结构化数据塞进自由文本；
   *     · 删除鉴权要认 `kind='manual'`，前缀匹配迟早误伤别的人工备注。
   *   ★ 也正因为「旧代码不认识这个值」，**这才是这版必须升 schema 版本的真理由**
   *     （加可空列不需要升，加枚举值需要 —— 旧代码会把它算进聚合但不算进 calls）。
   */
  kind: 'chat' | 'summary' | 'reflect' | 'vision' | 'search' | 'other' | 'manual';
  chatId?: string | null;
  sessionId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  tokensIn?: number;
  tokensOut?: number;
  /**
   * ★ 缓存计价（v0.6.1，千问评审）：3S 整套设计就是吃 prompt cache 的。
   *   缓存命中的输入 token 单价通常只有普通的 1/4~1/10，按普通价算会**系统性高估**，
   *   而且高估得最多的恰好是我们优化得最好的那部分。
   */
  tokensCached?: number;
  tokensCacheWrite?: number;
  /** 显式给成本（已经算过的场景）；不给就按价目表算 */
  cost?: number;
  detail?: string | null;
  /**
   * ★ v0.21.9：人工补充「录入时的原值 + 币种」。
   *   只用来在明细行写「录入 $100 · 当前约 $102.86」——
   *   **汇总永远按当前汇率换算**，不按这个原值锁死（混合口径会把账算糊）。
   */
  entryAmount?: number | null;
  entryCurrency?: 'CNY' | 'USD' | null;
}

// ---------------------------------------------------------------- 价目表（models 表）

/**
 * 取某个 provider 下某个 model 的价目（元/百万 token）。
 *
 * ★ 缓存价（v0.6.1）：`price_cached` 和 `price_cache_write` 可以为 NULL——
 *   NULL 的含义是「这个模型没有单独的缓存价」，此时缓存 token 按 `price_in` 算
 *   （保守口径：不假装便宜）。填了才用它。
 */
export function priceOf(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
): { in: number; out: number; cached: number | null; cacheWrite: number | null } | null {
  if (!modelId) return null;
  const db = getDb();
  const row = (
    providerId
      ? db.prepare('SELECT price_in, price_out, price_cached, price_cache_write FROM models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId)
      : db
          .prepare('SELECT price_in, price_out, price_cached, price_cache_write FROM models WHERE model_id = ? ORDER BY (price_in IS NULL) LIMIT 1')
          .get(modelId)
  ) as { price_in: number | null; price_out: number | null; price_cached?: number | null; price_cache_write?: number | null } | undefined;
  if (!row) return null;
  if (row.price_in == null && row.price_out == null) return null;
  return { in: row.price_in ?? 0, out: row.price_out ?? 0, cached: row.price_cached ?? null, cacheWrite: row.price_cache_write ?? null };
}

/**
 * 按价目表算钱（元）。没配价返回 null —— 调用方要能区分「0 元」和「不知道」。
 *
 * ★ 缓存口径（v0.6.1）：provider 报的 `tokens_in` 通常**已经包含**缓存命中的部分
 *   （OpenAI 的 `prompt_tokens` 就包含 `cached_tokens`），所以这里把缓存那部分
 *   从全价里**减掉**、再加回缓存价。不减的话就对缓存那部分收了两遍钱。
 */
export function costOf(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
  tokensIn: number,
  tokensOut: number,
  cache?: { cached?: number; cacheWrite?: number },
): number | null {
  const p = priceOf(providerId, modelId);
  if (!p) return null;
  const cached = Math.max(0, cache?.cached ?? 0);
  const cacheWrite = Math.max(0, cache?.cacheWrite ?? 0);
  const cachedPrice = p.cached ?? p.in; // 没配缓存价就按普通价，不假装便宜
  const cacheWritePrice = p.cacheWrite ?? p.in;
  // 全价部分 = 总输入 - 缓存命中（缓存写通常**不计入** prompt_tokens 之外，按 Anthropic 口径单算）
  const fullPriceIn = Math.max(0, tokensIn - cached);
  return (fullPriceIn * p.in + cached * cachedPrice + cacheWrite * cacheWritePrice + tokensOut * p.out) / 1_000_000;
}

/** 给 agent 算一次调用的钱（agent 自带 provider_id/model_id） */
export function costForAgent(
  agent: Agent,
  tokensIn: number,
  tokensOut: number,
  cache?: { cached?: number; cacheWrite?: number },
): number | null {
  return costOf(agent.provider_id, agent.model_id, tokensIn, tokensOut, cache);
}

/**
 * ★ v0.19：按「实际调用的模型」算钱。
 *   省电档的 model 和 agent.model_id 可能不是同一个，继续用 costForAgent 会按主档单价算 ——
 *   省电档省了多少钱、账本为什么对不上，都会从这里错起。
 */
export function costForCall(
  providerId: string | null,
  modelId: string | null,
  tokensIn: number,
  tokensOut: number,
  cache?: { cached?: number; cacheWrite?: number },
): number | null {
  return costOf(providerId, modelId, tokensIn, tokensOut, cache);
}

export function listPrices(filter: { providerId?: string; modelId?: string } = {}): PriceRow[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.providerId) {
    where.push('provider_id = ?');
    args.push(filter.providerId);
  }
  if (filter.modelId) {
    where.push('model_id = ?');
    args.push(filter.modelId);
  }
  const sql = `SELECT provider_id, model_id, display_name, context_window, max_output, supports_tools, supports_vision,
                      price_in, price_out, price_cached, price_cache_write, price_currency
               FROM models ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY provider_id, model_id`;
  return getDb().prepare(sql).all(...(args as never[])) as unknown as PriceRow[];
}

/**
 * upsert 一条价目（models 表同时是「模型目录」，所以顺带能存上下文窗口等能力）。
 * 主键是 `id`（TEXT），UNIQUE(provider_id, model_id) —— 所以按 (provider_id, model_id) 找，
 * 有就更新、没有就插。
 *
 * ★ v0.6.1：缓存价两个字段用 `undefined` / `null` 区分语义：
 *   - `undefined` → **不动**（老客户端 PUT 只传 price_in/price_out 时不要把缓存价清空）
 *   - `null`      → 显式清成「没有单独缓存价，按普通输入价算」
 */
export function upsertPrice(input: {
  provider_id: string;
  model_id: string;
  display_name?: string | null;
  context_window?: number | null;
  max_output?: number | null;
  supports_tools?: boolean | null;
  supports_vision?: boolean | null;
  price_in?: number | null;
  price_out?: number | null;
  price_cached?: number | null;
  price_cache_write?: number | null;
  /** ★ v0.21.9：这个单价录入时用的币种；undefined = 不动，null = 显式清 */
  price_currency?: string | null;
}): PriceRow {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM models WHERE provider_id = ? AND model_id = ?').get(input.provider_id, input.model_id) as
    | { id: string }
    | undefined;
  const id = existing?.id ?? `m_${Math.random().toString(36).slice(2, 10)}`;
  if (existing) {
    /**
     * ★ v0.21 修的真 bug：以前这条 UPDATE 把 `context_window / max_output / supports_tools / supports_vision`
     *   **无条件写成 `input.x ?? null`** —— 于是「只想改价」的调用（老设置页就是这么调的）
     *   会把已经勾好的视觉/工具能力**清成 NULL**，识图的 self 档立刻全员回退 vlm。
     *   现在这四个字段只在**真的给了**（!== undefined）时才更新；给 null 才是「清成未知」。
     */
    db.prepare(
      `UPDATE models SET display_name=?, price_in=?, price_out=?
       WHERE id=?`,
    ).run(input.display_name ?? null, input.price_in ?? null, input.price_out ?? null, id);
    if (input.context_window !== undefined) {
      db.prepare('UPDATE models SET context_window=? WHERE id=?').run(input.context_window, id);
    }
    if (input.max_output !== undefined) {
      db.prepare('UPDATE models SET max_output=? WHERE id=?').run(input.max_output, id);
    }
    if (input.supports_tools !== undefined) {
      db.prepare('UPDATE models SET supports_tools=? WHERE id=?').run(input.supports_tools == null ? null : input.supports_tools ? 1 : 0, id);
    }
    if (input.supports_vision !== undefined) {
      db.prepare('UPDATE models SET supports_vision=? WHERE id=?').run(input.supports_vision == null ? null : input.supports_vision ? 1 : 0, id);
    }
    // ★ 缓存价单独一条 SQL：`COALESCE(?, col)` 会把「显式传 null（= 清空）」也当成「不动」，
    //   实测踩到——想清空缓存价却毫无效果。所以只有**真的给了**这个字段才更新，
    //   给了 null 就是清成 NULL（= 该模型没有单独缓存价，按输入价算）。
    if (input.price_cached !== undefined) {
      db.prepare('UPDATE models SET price_cached=? WHERE id=?').run(input.price_cached, id);
    }
    if (input.price_cache_write !== undefined) {
      db.prepare('UPDATE models SET price_cache_write=? WHERE id=?').run(input.price_cache_write, id);
    }
    // ★ v0.21.9：录入币种。同样只在「真的给了」时才动。
    if (input.price_currency !== undefined) {
      db.prepare('UPDATE models SET price_currency=? WHERE id=?').run(input.price_currency, id);
    }
  } else {
    db.prepare(
      `INSERT INTO models (id,provider_id,model_id,display_name,context_window,max_output,supports_tools,supports_vision,price_in,price_out,price_cached,price_cache_write,price_currency)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      input.provider_id,
      input.model_id,
      input.display_name ?? null,
      input.context_window ?? null,
      input.max_output ?? null,
      input.supports_tools == null ? null : input.supports_tools ? 1 : 0,
      input.supports_vision == null ? null : input.supports_vision ? 1 : 0,
      input.price_in ?? null,
      input.price_out ?? null,
      input.price_cached ?? null,
      input.price_cache_write ?? null,
      input.price_currency ?? null,
    );
  }
  return listPrices({ providerId: input.provider_id, modelId: input.model_id })[0]!;
}

export function deletePrice(providerId: string, modelId: string): boolean {
  const r = getDb().prepare('DELETE FROM models WHERE provider_id = ? AND model_id = ?').run(providerId, modelId);
  return Number(r.changes) > 0;
}

// ---------------------------------------------------------------- 账本

/**
 * 记一笔。cost 不传就按价目表算；没配价记 0 并把 unpriced 标进 detail。
 *
 * ★ v0.9（千问第四轮评审）：除了算出来的 `cost`，还要把**当时用的单价**抄一份进账本。
 *   存 `cost` 保证「改价目不改历史」，存单价快照保证「改完还能解释历史」——
 *   缺了后者，上个月的账就变成了一堆没人知道怎么来的数字。
 *
 *   `price_stamped=1` 表示这一条带快照；老数据是 0，UI 要显式区分，
 *   **绝不按现价回填**（那是伪造证据）。
 */
export function recordCost(e: LedgerEntry): { cost: number; priced: boolean } {
  const tin = e.tokensIn ?? 0;
  const tout = e.tokensOut ?? 0;
  const cached = Math.max(0, e.tokensCached ?? 0);
  const cacheWrite = Math.max(0, e.tokensCacheWrite ?? 0);
  let cost: number;
  let priced: boolean;
  // ★ 单价快照：只在「按价目算」的那条路上有；调用方直接给 cost 的（识图/搜索这种按次计费的）没有单价
  let snap: { in: number; out: number; cached: number | null; cacheWrite: number | null } | null = null;
  if (typeof e.cost === 'number') {
    cost = e.cost;
    priced = true;
  } else {
    snap = priceOf(e.providerId, e.modelId);
    const c = costOf(e.providerId, e.modelId, tin, tout, { cached, cacheWrite });
    cost = c ?? 0;
    priced = c !== null;
  }
  if (tin === 0 && tout === 0 && cost === 0) return { cost: 0, priced }; // 空记账不写噪音
  const detail = priced ? (e.detail ?? null) : [e.detail, 'unpriced'].filter(Boolean).join(' ');
  getDb()
    .prepare(
      `INSERT INTO cost_ledger (at,kind,chat_id,session_id,provider_id,model_id,tokens_in,tokens_out,cost,detail,tokens_cached,tokens_cache_write,
        price_in_snapshot,price_out_snapshot,price_cached_snapshot,price_cache_write_snapshot,price_stamped,entry_amount,entry_currency,trigger_source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      Date.now(),
      e.kind,
      e.chatId ?? null,
      e.sessionId ?? null,
      e.providerId ?? null,
      e.modelId ?? null,
      tin,
      tout,
      cost,
      detail,
      cached,
      cacheWrite,
      snap ? snap.in : null,
      snap ? snap.out : null,
      snap ? snap.cached : null,
      snap ? snap.cacheWrite : null,
      snap ? 1 : 0,
      e.entryAmount ?? null,
      e.entryCurrency ?? null,
      e.triggerSource ?? null,
    );
  return { cost, priced };
}

/**
 * 人工补充一笔前期花费（v0.21.9）。
 *
 * ★ 为什么要它：账本只能由 `recordCost()` 写，而用户前期（还没配价目的时候、
 *   甚至在用 PodChat 之前）花的钱没有任何入口补进来，总额永远是偏小的。
 *
 * ★ 存人民币（`cost` 是唯一真钱），同时留一份「录入原值 + 币种」：
 *   · 汇总永远按**当前汇率**换算（不要混合口径 —— 那样总额既不是当时美元也不是现在美元）；
 *   · 原值只出现在明细行的副标：`录入 $100 · 当前约 $102.86`。
 */
export function addManualCost(input: {
  amount: number;
  unit: CostUnit;
  note?: string;
  at?: number;
}): { ok: true; id: string; cost: number } | { ok: false; error: string } {
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: '金额要大于 0' };
  if (amount > 1e9) return { ok: false, error: '金额太大了（上限 10 亿），是不是少点了个小数点' };
  if (input.unit !== 'cny' && input.unit !== 'usd') return { ok: false, error: '单位只能是人民币或美元' };
  const rate = readFx().cnyPerUsd;
  const stored = toStored(amount, input.unit, rate);
  if (stored === null) return { ok: false, error: '还没设汇率 —— 先在成本页填「1 美元 = ? 元」，再录美元金额' };
  const at = input.at !== undefined ? Number(input.at) : Date.now();
  if (input.at !== undefined) {
    if (!Number.isFinite(at)) return { ok: false, error: '时间不对' };
    if (at > Date.now() + 86_400_000) return { ok: false, error: '时间不能在未来（补的是已经花掉的钱）' };
    if (at < 0) return { ok: false, error: '时间不对' };
  }
  /**
   * ★ `cost_ledger.id` 是 `INTEGER PRIMARY KEY AUTOINCREMENT` —— **不能塞字符串**，
   *   塞了直接 `datatype mismatch`（500）。所以这里不指定 id，用 lastInsertRowid，
   *   再转成字符串给前端（前端只把它当不透明句柄）。
   */
  const info = getDb()
    .prepare(
      `INSERT INTO cost_ledger (at,kind,chat_id,session_id,provider_id,model_id,tokens_in,tokens_out,cost,detail,tokens_cached,tokens_cache_write,
        price_in_snapshot,price_out_snapshot,price_cached_snapshot,price_cache_write_snapshot,price_stamped,entry_amount,entry_currency,trigger_source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      at,
      'manual',
      null,
      null,
      null,
      null,
      0,
      0,
      stored,
      input.note ? String(input.note).slice(0, 200) : null,
      0,
      0,
      null,
      null,
      null,
      null,
      0,
      amount,
      input.unit === 'usd' ? 'USD' : 'CNY',
    );
  return { ok: true, id: String(info.lastInsertRowid), cost: stored };
}

/** 删一笔人工补充。**只删 `kind='manual'`** —— 机器账不许从这里删。 */
export function deleteManualCost(id: string): boolean {
  const n = Number(id);
  if (!Number.isFinite(n)) return false;
  const r = getDb().prepare("DELETE FROM cost_ledger WHERE id = ? AND kind = 'manual'").run(n);
  return Number(r.changes) > 0;
}

/** 列出人工补充（明细行要显示原值，所以单独给一份） */
export function listManualCost(limit = 100): {
  id: string;
  at: number;
  cost: number;
  entryAmount: number | null;
  entryCurrency: string | null;
  note: string | null;
}[] {
  const rows = getDb()
    .prepare(
      `SELECT id,at,cost,entry_amount,entry_currency,detail FROM cost_ledger
       WHERE kind = 'manual' ORDER BY at DESC LIMIT ?`,
    )
    .all(limit) as unknown as { id: number; at: number; cost: number; entry_amount: number | null; entry_currency: string | null; detail: string | null }[];
  return rows.map((r) => ({
    id: String(r.id),
    at: r.at,
    cost: r.cost,
    entryAmount: r.entry_amount ?? null,
    entryCurrency: r.entry_currency ?? null,
    note: r.detail ?? null,
  }));
}

/**
 * 从 kind + detail 推「用途」（细分类，给面板按用途拆一层用）。
 *
 * ★ 这一层是千问评审建议的（`purpose` 字段）。我们**没有**再加一列，理由是：
 *   `kind` 已经把粗分类定死了（chat/gate/summary/reflect），
 *   而「自愈重试」这种细分类信息本来就在 `detail` 里（`summary（2 次）`）。
 *   为了一个展示用的维度加列，等于让写入方多记一遍同一件事——
 *   以后改了 detail 的写法，列就悄悄错了。从现有字段推，错也只错在展示层。
 */
function purposeOf(kind: string, detail: string | null): string {
  const d = String(detail ?? '');
  // ★ v0.21.9：人工补充单独一类 —— 判 `kind`，**不判 detail 前缀**（那是把结构化数据塞进自由文本）
  if (kind === 'manual') return 'manual';
  if (kind === 'chat') return d.includes('gate') ? 'gate' : 'chat';
  if (kind === 'summary') return d.includes('（2 次）') || d.includes('（3 次）') ? 'summary_heal' : 'summary';
  return kind;
}

export interface CostSummary {
  /** 总花费（元） */
  totalCost: number;
  totalTokensIn: number;
  totalTokensOut: number;
  calls: number;
  /** 有多少次调用没配价（面板要显式提示，别让人以为免费） */
  unpricedCalls: number;
  /**
   * 按**用途**拆一层（v0.6.1，千问评审建议）。
   *
   * 为什么这层比总额更有用：总额只有一个数字，看不出「钱是花在聊天上，还是花在
   * 用户根本没看见回复的地方（门控 pass / 摘要 / 反思）」。pooled + can_pass 默认开着时，
   * 后者的占比可能不低——而这一层正好是「要不要调参」的唯一依据。
   *
   * `kind` 是粗分类（chat/summary/reflect），`purpose` 是细分类：
   *   chat     —— 真正产出气泡的对话
   *   gate     —— 廉价门控（agent 决定不说，但钱花了）
   *   summary  —— 增量滚动摘要
   *   summary_heal —— 摘要日期自愈的**重试那一次**单独记（看清「自愈花了多少钱」）
   *   reflect  —— 反思
   */
  byPurpose: { purpose: string; cost: number; tin: number; tout: number; calls: number }[];
  byKind: { kind: string; cost: number; tin: number; tout: number; calls: number }[];
  byDay: { day: string; cost: number; tin: number; tout: number; calls: number }[];
  byModel: {
    providerId: string | null;
    modelId: string;
    cost: number;
    tin: number;
    tout: number;
    calls: number;
    /** 这个模型是不是「全部调用都配了价」；有历史未配价调用时是 false */
    priced: boolean;
    /** 这个模型下未配价的调用条数（面板要能说清「这 3 次没算钱」） */
    unpricedCalls: number;
    /**
     * ★ v0.9：这个模型下**有多少条历史账带单价快照**。
     *   带快照 = 能解释「为什么是这个数」；不带 = v0.9 之前的「早期记录」。
     *   面板上要显式标出来，不能让一堆没出处的数字看起来一样可信。
     */
    stampedCalls: number;
    /** 当前价目（现值，不是历史）；没配价是 null */
    currentPrice: { in: number; out: number; cached: number | null; cacheWrite: number | null } | null;
  }[];
  byChat: { chatId: string | null; cost: number; tin: number; tout: number; calls: number }[];
  /** v0.20：按触发方聚合（外部触发的那一轮是本站在出钱；NULL = 旧账） */
  byTrigger: { trigger: string; cost: number; tin: number; tout: number; calls: number }[];
  /**
   * ★★ v0.21.9：人工补充单独报。
   *   ★ 为什么不并进 `calls`：人工补充不是一次调用。并进去面板会出现
   *     「0 次调用，花了 120 元」这种自相矛盾的数字。
   *   ★ 也**不进** `byModel` / `byChat`：它没有模型也没有会话，混进去会多出一行「（未知）」。
   */
  manualCount: number;
  manualCost: number;
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 聚合。`days` 只影响 byDay / 总量口径（默认全量，`recent` 给「最近 N 天」用）。
 * ★ 全部走一条 SQL 拿明细再在内存里聚 —— 本地单机数据量就几万行，
 *   比写四五个 GROUP BY 好维护，也不会因为某个维度忘了排除而算不平。
 */
export function costSummary(opts: { days?: number; chatId?: string } = {}): CostSummary {
  const db = getDb();
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.days && opts.days > 0) {
    where.push('at >= ?');
    args.push(Date.now() - opts.days * 86400000);
  }
  if (opts.chatId) {
    where.push('chat_id = ?');
    args.push(opts.chatId);
  }
  const rows = db
    .prepare(
      `SELECT at,kind,chat_id,provider_id,model_id,tokens_in,tokens_out,cost,detail,price_stamped,trigger_source FROM cost_ledger
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY at ASC`,
    )
    .all(...(args as never[])) as unknown as {
    at: number;
    kind: string;
    chat_id: string | null;
    provider_id: string | null;
    model_id: string | null;
    tokens_in: number;
    tokens_out: number;
    cost: number;
    detail: string | null;
    trigger_source: string | null;
  }[];

  const out: CostSummary = {
    totalCost: 0,
    totalTokensIn: 0,
    totalTokensOut: 0,
    calls: 0,
    unpricedCalls: 0,
    byKind: [],
    byPurpose: [],
    byDay: [],
    byModel: [],
    byChat: [],
    byTrigger: [],
    manualCount: 0,
    manualCost: 0,
  };
  const kindMap = new Map<string, { cost: number; tin: number; tout: number; calls: number }>();
  const purposeMap = new Map<string, { cost: number; tin: number; tout: number; calls: number }>();
  const dayMap = new Map<string, { cost: number; tin: number; tout: number; calls: number }>();
  const modelMap = new Map<string, { providerId: string | null; modelId: string; cost: number; tin: number; tout: number; calls: number; unpriced: number; stamped: number }>();
  const chatMap = new Map<string | null, { cost: number; tin: number; tout: number; calls: number }>();
  const triggerMap = new Map<string, { cost: number; tin: number; tout: number; calls: number }>();

  const bump = <T extends { cost: number; tin: number; tout: number; calls: number }>(m: Map<string, T>, key: string, mk: () => T, r: (typeof rows)[number]) => {
    let v = m.get(key);
    if (!v) {
      v = mk();
      m.set(key, v);
    }
    v.cost += r.cost;
    v.tin += r.tokens_in;
    v.tout += r.tokens_out;
    v.calls += 1;
  };

  for (const r of rows) {
    const isManual = r.kind === 'manual';
    out.totalCost += r.cost;
    out.totalTokensIn += r.tokens_in;
    out.totalTokensOut += r.tokens_out;
    /**
     * ★★ v0.21.9：人工补充**不进 `calls`**（它不是一次调用），只进 manual* 和总额。
     *   不这么拆，面板会出现「0 次调用，花了 120 元」。
     */
    if (isManual) {
      out.manualCount += 1;
      out.manualCost += r.cost;
    } else {
      out.calls += 1;
      if (String(r.detail ?? '').includes('unpriced')) out.unpricedCalls += 1;
    }

    bump(kindMap, r.kind, () => ({ cost: 0, tin: 0, tout: 0, calls: 0 }), r);
    bump(purposeMap, purposeOf(r.kind, r.detail), () => ({ cost: 0, tin: 0, tout: 0, calls: 0 }), r);
    bump(dayMap, dayKey(r.at), () => ({ cost: 0, tin: 0, tout: 0, calls: 0 }), r);
    bump(triggerMap, r.trigger_source ?? '（未标记）', () => ({ cost: 0, tin: 0, tout: 0, calls: 0 }), r);
    /**
     * ★ 人工补充**不进 byModel / byChat**：它没有模型也没有会话，
     *   混进去只会多出一行「（未知）」—— 不是「账算漏了」，是「它们本来就不属于那个维度」。
     */
    if (isManual) continue;
    const mk = `${r.provider_id ?? ''}::${r.model_id ?? '（未知）'}`;
    let mv = modelMap.get(mk);
    if (!mv) {
      mv = { providerId: r.provider_id, modelId: r.model_id ?? '（未知）', cost: 0, tin: 0, tout: 0, calls: 0, unpriced: 0, stamped: 0 };
      modelMap.set(mk, mv);
    }
    mv.cost += r.cost;
    mv.tin += r.tokens_in;
    mv.tout += r.tokens_out;
    mv.calls += 1;
    if (String(r.detail ?? '').includes('unpriced')) mv.unpriced += 1;
    if (Number((r as { price_stamped?: number }).price_stamped ?? 0) === 1) mv.stamped += 1;

    const ck = r.chat_id ?? '';
    let cv = chatMap.get(ck);
    if (!cv) {
      cv = { cost: 0, tin: 0, tout: 0, calls: 0 };
      chatMap.set(ck, cv);
    }
    cv.cost += r.cost;
    cv.tin += r.tokens_in;
    cv.tout += r.tokens_out;
    cv.calls += 1;
  }

  out.byKind = [...kindMap.entries()].map(([kind, v]) => ({ kind, ...v })).sort((a, b) => b.cost - a.cost);
  out.byPurpose = [...purposeMap.entries()].map(([purpose, v]) => ({ purpose, ...v })).sort((a, b) => b.cost - a.cost);
  out.byDay = [...dayMap.entries()].map(([day, v]) => ({ day, ...v })).sort((a, b) => (a.day < b.day ? -1 : 1));
  out.byModel = [...modelMap.values()]
    .map((v) => ({
      providerId: v.providerId,
      modelId: v.modelId,
      cost: v.cost,
      tin: v.tin,
      tout: v.tout,
      calls: v.calls,
      priced: v.unpriced === 0,
      unpricedCalls: v.unpriced,
      stampedCalls: v.stamped,
      currentPrice: priceOf(v.providerId, v.modelId),
    }))
    .sort((a, b) => b.cost - a.cost);
  out.byChat = [...chatMap.entries()].map(([chatId, v]) => ({ chatId: chatId || null, ...v })).sort((a, b) => b.cost - a.cost);
  out.byTrigger = [...triggerMap.entries()].map(([trigger, v]) => ({ trigger, ...v })).sort((a, b) => b.cost - a.cost);
  return out;
}

/**
 * 清空账本（「重新开始记」/ 验收脚本收尾用）。
 *
 * ★★ v0.21.9（六月 2026-11-24 拍板）：**人工补充不跟重置一起清**。
 *   人工补充是**手填的历史事实**，不是机器流水。
 *   「重新开始记 API 账」和「抹掉我手写的历史账单」是两件事，
 *   混在一个按钮里，那个数字就是一次误触就没的东西。
 *
 *   后果：重置之后 `totalCost` **不会归零**（它含人工那部分），只是不再增长 API 那部分。
 *   界面必须让这件事看得见（总花费副标写「含人工 N 笔」）。
 */
export function clearLedger(): { removed: number; keptManual: number } {
  const db = getDb();
  const keptManual = Number((db.prepare("SELECT COUNT(*) AS n FROM cost_ledger WHERE kind = 'manual'").get() as { n: number }).n);
  const r = db.prepare("DELETE FROM cost_ledger WHERE kind <> 'manual'").run();
  return { removed: Number(r.changes), keptManual };
}
