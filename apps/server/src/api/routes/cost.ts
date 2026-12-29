//
// Created by Zhili
// Executive Produced by June
//
// 成本面：账本、价目、按 chat 归属
// ★ 2026-12-11 v1.9.2：从 api/routes.ts 按域拆出（只搬未改）。

import type { FastifyInstance } from 'fastify';
import type { ServerDeps } from './shared.js';

export function registerCostRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.post<{ Body: { confirm?: boolean } }>('/api/cost/reset', async (req, reply) => {
    const { clearLedger } = await import('../../core/cost.js');
    if (!req.body?.confirm) {
      reply.code(400);
      return { error: '要清空成本账本，请传 {"confirm":true}' };
    }
    /**
     * ★★ v0.21.9：**只清 API 流水，人工补充保留**（六月 2026-11-24 拍板）。
     *   回执要明说「还有 N 笔人工保留」，否则用户以为全清了。
     */
    const r = clearLedger();
    return { ok: true, removed: r.removed, keptManual: r.keptManual };
  });


  app.get<{ Querystring: { days?: string; chat?: string } }>('/api/cost', async (req) => {
    const { costSummary, listPrices, readFx, listManualCost } = await import('../../core/cost.js');
    const days = req.query.days === undefined ? 30 : Math.max(0, Number(req.query.days) || 0);
    const summary = costSummary({ days, chatId: req.query.chat });
    const prices = listPrices();
    return {
      ...summary,
      days,
      // ★ v0.21.9：汇率 + 人工补充明细（面板要显示原值，所以单独给一份）
      fx: readFx(),
      manual: listManualCost(),
      // 价目表覆盖率：面板要能显式说「这几个模型没配价，所以钱是 0」
      prices: prices.map((p) => ({
        providerId: p.provider_id,
        modelId: p.model_id,
        priceIn: p.price_in,
        priceOut: p.price_out,
        priceCached: p.price_cached ?? null,
        priceCacheWrite: p.price_cache_write ?? null,
        /** ★ v0.21.9：这个单价录入时用的币种（NULL = 老数据，按元） */
        priceCurrency: p.price_currency ?? null,
      })),
      pricedModels: prices.filter((p) => p.price_in != null || p.price_out != null).length,
    };
  });

  /**
   * ★★ v0.21.9：汇率（1 美元 = ? 元）。
   *   · 人工填，不联网自动取 —— 本地单人应用，猜出来的汇率比没有更糟；
   *   · 只在**录入**和**显示**时用，**绝不重算历史**（改汇率不改历史人民币）。
   */

  app.put<{ Body: { cnyPerUsd?: number } }>('/api/cost/fx', async (req, reply) => {
    const { writeFx, readFx } = await import('../../core/cost.js');
    const r = writeFx(Number(req.body?.cnyPerUsd));
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, fx: readFx() };
  });

  /**
   * 人工补充一笔前期花费。
   * ★ `unit='usd'` 且汇率未设 → **400**（不是静默按 0 存、也不是当人民币）：
   *   静默存 0 会让总额偏小且没人知道为什么；当人民币存则是算错钱。
   */

  app.post<{ Body: { amount?: number; unit?: 'cny' | 'usd'; note?: string; at?: number } }>('/api/cost/manual', async (req, reply) => {
    const { addManualCost } = await import('../../core/cost.js');
    const r = addManualCost({
      amount: Number(req.body?.amount),
      unit: (req.body?.unit ?? 'cny') as 'cny' | 'usd',
      note: req.body?.note,
      at: req.body?.at,
    });
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, id: r.id, cost: r.cost };
  });


  /** 删一笔人工补充。**只删 `kind='manual'`** —— 机器账不许从这里删。 */
  app.delete<{ Params: { id: string } }>('/api/cost/manual/:id', async (req, reply) => {
    const { deleteManualCost } = await import('../../core/cost.js');
    const removed = deleteManualCost(req.params.id);
    if (!removed) {
      reply.code(404);
      return { error: '没找到这笔人工补充（机器记的账不能从这里删）' };
    }
    return { ok: true };
  });

  /**
   * 价目 CRUD（元 / 百万 token）。设置页的「模型价格」就是打这个。
   * PUT 是 upsert：同一个 (provider, model) 再传一次就更新。
   */

  app.get<{ Querystring: { provider?: string; model?: string } }>('/api/prices', async (req) => {
    const { listPrices } = await import('../../core/cost.js');
    return { prices: listPrices({ providerId: req.query.provider, modelId: req.query.model }) };
  });


  app.put<{
    Body: {
      provider_id?: string;
      model_id?: string;
      price_in?: number | null;
      price_out?: number | null;
      price_cached?: number | null;
      price_cache_write?: number | null;
      display_name?: string;
      context_window?: number;
      /**
       * ★ v0.21：模型能力三态（true / false / null=未知）。
       *   以前 `upsertPrice()` 支持这几列、但路由没转发 —— 于是「配了也没用」，
       *   识图的 self 档永远判 unknown → 全员回退 vlm。
       *   ★ 用 undefined 区分「没传」和「显式设成 null（未知）」：只改价的调用不能把已勾的视觉清掉。
       */
      supports_vision?: boolean | null;
      supports_video?: boolean | null;
      supports_tools?: boolean | null;
      max_output?: number | null;
      /** ★ v0.21.9：这个单价录入时用的币种（`CNY`/`USD`）；不传 = 不改 */
      price_currency?: string | null;
      /**
       * ★ v1.6：分档价。`undefined` = 不动（老客户端只改基础价时不能把档清掉）；
       *   `[]` = 清空；数组 = 整组替换。值域校验见 `validateTiers()`，不合法整单 400。
       */
      tiers?: { minTokensIn: number; priceIn: number; priceOut?: number | null; priceCached?: number | null; priceCacheWrite?: number | null }[];
    };
  }>('/api/prices', async (req, reply) => {
    const b = req.body ?? {};
    if (!b.provider_id || !b.model_id) {
      reply.code(400);
      return { error: 'provider_id 与 model_id 必填' };
    }
    const { upsertPrice, validateTiers } = await import('../../core/cost.js');
    /**
     * ★ v1.6：先校验后写。不合法就整单 400 并指出第几档哪个字段 ——
     *   不静默纠正：把「3.0 填成 0.3」悄悄改回去，用户永远不知道自己配错了。
     */
    if (b.tiers !== undefined) {
      if (!Array.isArray(b.tiers)) {
        reply.code(400);
        return { error: 'tiers 必须是数组（[] = 清空）' };
      }
      const errs = validateTiers(b.tiers);
      if (errs.length > 0) {
        reply.code(400);
        return { error: 'TIERS_INVALID', message: '分档配置不合法', details: errs };
      }
    }
    // ★ 缓存价用 undefined 区分「没传」和「显式清空」：
    //   老前端只传 price_in/price_out 时，不能把已填的缓存价悄悄清掉
    const num = (v: number | null | undefined): number | null | undefined => (v === undefined ? undefined : v === null ? null : Number(v));
    const flag = (v: boolean | null | undefined): boolean | null | undefined => (v === undefined ? undefined : v === null ? null : !!v);
    const row = upsertPrice({
      provider_id: String(b.provider_id),
      model_id: String(b.model_id),
      display_name: b.display_name ?? null,
      context_window: typeof b.context_window === 'number' ? b.context_window : null,
      price_in: b.price_in === null || b.price_in === undefined ? null : Number(b.price_in),
      price_out: b.price_out === null || b.price_out === undefined ? null : Number(b.price_out),
      ...(num(b.price_cached) === undefined ? {} : { price_cached: num(b.price_cached) }),
      ...(num(b.price_cache_write) === undefined ? {} : { price_cache_write: num(b.price_cache_write) }),
      ...(flag(b.supports_vision) === undefined ? {} : { supports_vision: flag(b.supports_vision) }),
      ...(flag(b.supports_video) === undefined ? {} : { supports_video: flag(b.supports_video) }),
      ...(flag(b.supports_tools) === undefined ? {} : { supports_tools: flag(b.supports_tools) }),
      ...(num(b.max_output) === undefined ? {} : { max_output: num(b.max_output) }),
      /**
       * ★★ v0.21.9：录入币种。
       *   `price_in/out` 永远是**人民币**（服务端在 core 层折过），这一列只记
       *   「这个人民币价当时是按什么币录的」，好让面板写「· 按美元录入」。
       *   ★ 用 undefined 区分「没传」和「显式清空」——只改价的调用不能把来源抹掉。
       */
      ...(b.price_currency === undefined ? {} : { price_currency: b.price_currency === null ? null : String(b.price_currency).toUpperCase() }),
      // ★ v1.6：undefined = 不动；[] = 清空；数组 = 整组替换（校验已在上方做过）
      ...(b.tiers === undefined ? {} : { tiers: b.tiers }),
    });
    return { ok: true, price: row };
  });


  app.delete<{ Params: { provider: string; model: string } }>('/api/prices/:provider/:model', async (req) => {
    const { deletePrice } = await import('../../core/cost.js');
    return { ok: deletePrice(req.params.provider, decodeURIComponent(req.params.model)) };
  });

  // ------------------------------------------------------------ 按日预算硬闸（v1.20.0 批 1）

  app.get('/api/cost/budget', async () => {
    const { readDailyBudgetConfig } = await import('../../core/daily-budget.js');
    const { readFx } = await import('../../core/cost.js');
    return { config: readDailyBudgetConfig(), fx: readFx() };
  });

  app.put<{ Body: Record<string, unknown> }>('/api/cost/budget', async (req, reply) => {
    const { saveDailyBudgetConfig } = await import('../../core/daily-budget.js');
    const { readFx } = await import('../../core/cost.js');
    const r = saveDailyBudgetConfig(req.body ?? {});
    if (!r.ok) {
      reply.code(400);
      return { error: r.error };
    }
    return { ok: true, config: r.config, fx: readFx() };
  });

  app.get('/api/cost/daily', async () => {
    const { getDailyBudgetSnapshot } = await import('../../core/daily-budget.js');
    const { readImageGenConfig, imageGenStatus } = await import('../../core/imagegen.js');
    const imgCfg = readImageGenConfig();
    const imgStatus = imageGenStatus(imgCfg);
    return getDailyBudgetSnapshot({ maxPerDay: imgCfg.maxPerDay, hasUnpriced: imgStatus.hasUnpriced });
  });
}
