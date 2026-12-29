//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「成本」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { formatMoney, formatAmount, rateReady } from '../../lib/money.ts';
import { DataTable } from '../DataTable.tsx';
import type { ColSpec } from '../../lib/colresize.ts';
import styles from '../Settings.module.css';
import { DailyBudgetCard } from './DailyBudgetCard.tsx';
import { money, tokens } from './shared.tsx';

export type CostData = Awaited<ReturnType<typeof api.cost>>;


export const KIND_LABEL: Record<string, string> = {
  chat: '对话（含门控 pass）',
  summary: '摘要（后台）',
  reflect: '反思（后台）',
  other: '其它',
};

/**
 * 用途细分类（v0.6.1，千问建议）。
 * 这层比总额有用：总额看不出「钱花在用户根本没看见回复的地方」有多少。
 */

export const PURPOSE_LABEL: Record<string, string> = {
  chat: '真·对话（产出了气泡）',
  gate: '门控（agent 决定不说，但钱花了）',
  summary: '摘要（一次过）',
  summary_heal: '摘要自愈重试（多花的那次）',
  reflect: '反思',
  vision: '识图（VLM 描述）',
  image_gen: '生图',
  other: '其它',
};

/** 金额：小于 1 元给 4 位小数（不然全是 ¥0.00，看不出花了钱） */

export function CostTab() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<CostData | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const providers = useStore((s) => s.providers);
  const chats = useStore((s) => s.chats);
  const agents = useStore((s) => s.agents);
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const prefs = useStore((s) => s.prefs);
  const savePrefs = useStore((s) => s.savePrefs);

  /**
   * ★★ v0.21.9：显示单位与汇率。
   *   · 单位存服务端偏好（全站跟随：成本页 / 气泡 / 识图缓存）；
   *   · 汇率单独存 `settings['cost.fx']`，由 `/api/cost` 带回来；
   *   · **没设汇率时美元选项不可选** —— 不假装能换算。
   */
  const rate = data?.fx?.cnyPerUsd ?? 0;
  const unit = prefs.costUnit ?? 'cny';
  const moneyCtx = { unit, rate };
  const money = (v: number) => formatMoney(v, moneyCtx);
  const canUsd = rateReady(rate);

  const [fxDraft, setFxDraft] = useState('');
  const [fxMsg, setFxMsg] = useState('');
  async function saveFx() {
    setFxMsg('');
    try {
      const r = await api.setFx(Number(fxDraft));
      void r;
      setFxDraft('');
      setFxMsg(`已保存：1 美元 = ${Number(fxDraft)} 元。只影响之后的录入和显示，**不改历史账**。`);
      load(days);
    } catch (e) {
      setFxMsg(`保存失败：${(e as Error).message}`);
    }
  }

  // 人工补充：金额 + 单位 + 备注
  const [manAmount, setManAmount] = useState('');
  const [manUnit, setManUnit] = useState<'cny' | 'usd'>('cny');
  const [manNote, setManNote] = useState('');
  const [manMsg, setManMsg] = useState('');
  async function addManual() {
    setManMsg('');
    try {
      const r = await api.addManualCost({ amount: Number(manAmount), unit: manUnit, note: manNote.trim() || undefined });
      setManAmount('');
      setManNote('');
      setManMsg(`已补一笔 ${formatMoney(r.cost, moneyCtx)}（人工补充不计入「调用次数」）`);
      load(days);
    } catch (e) {
      setManMsg(`补不了：${(e as Error).message}`);
    }
  }
  async function removeManual(id: string) {
    setManMsg('');
    try {
      await api.deleteManualCost(id);
      setManMsg('已删掉这笔人工补充');
      load(days);
    } catch (e) {
      setManMsg(`删不掉：${(e as Error).message}`);
    }
  }

  /**
   * ★ 清空成本账本。
   *   二次确认写成「点两下」而不是 window.confirm —— 这里清的是历史账，
   *   误触一次就没有了；两下比一个弹窗更难误点，也不用打断用户。
   */
  const [resetArmed, setResetArmed] = useState(false);

  async function resetCost() {
    if (!resetArmed) {
      setResetArmed(true);
      setMsg('再点一次「确认清空」就清零（只清账本，不动消息上的用量）');
      return;
    }
    setResetBusy(true);
    setMsg('');
    try {
      const r = await api.resetCost();
      setResetArmed(false);
      /**
       * ★★ v0.21.9：回执必须说清「人工补充还在」。
       *   只报「已清空 N 条」的话，用户看到总额不是 0 会以为没清干净。
       */
      setMsg(
        r.keptManual > 0
          ? `已清空 ${r.removed} 条 API 账目；另有 ${r.keptManual} 笔人工补充**保留**（要删得在下面逐笔删），所以总额不会归零`
          : `已清空 ${r.removed} 条账目（面板从现在起重新累计）`,
      );
      load(days);
    } catch (e) {
      setMsg(`清空失败：${(e as Error).message}`);
    } finally {
      setResetBusy(false);
    }
  }

  const load = useCallback(
    (d: number) => {
      setErr('');
      api
        .cost(d)
        .then(setData)
        .catch((e) => setErr((e as Error).message));
    },
    [],
  );

  useEffect(() => {
    load(days);
  }, [days, load]);

  // 价目录入：provider/model + 元/百万 token（含缓存价，v0.6.1）
  const [draft, setDraft] = useState({ provider_id: '', model_id: '', price_in: '', price_out: '', price_cached: '', price_cache_write: '' });

  /**
   * ★ v1.6：分档价草稿。`tiersModel` 记「这几档属于哪个 model」——
   *   用户把模型名删了改填另一个，旧档不能跟着带过去（那会写错模型）。
   *   保存时只有 `tiersModel === 当前 model_id` 才发 `tiers`；否则不发（= 不动）。
   */
  type TierDraft = { min: string; priceIn: string; priceOut: string; priceCached: string; priceCacheWrite: string };
  const [tiers, setTiers] = useState<TierDraft[]>([]);
  const [tiersModel, setTiersModel] = useState('');

  const toTierDrafts = (row?: { tiers?: { minTokensIn: number; priceIn: number; priceOut: number | null; priceCached: number | null; priceCacheWrite: number | null }[] }): TierDraft[] =>
    (row?.tiers ?? []).map((t) => ({
      min: String(t.minTokensIn),
      priceIn: String(t.priceIn),
      priceOut: t.priceOut == null ? '' : String(t.priceOut),
      priceCached: t.priceCached == null ? '' : String(t.priceCached),
      priceCacheWrite: t.priceCacheWrite == null ? '' : String(t.priceCacheWrite),
    }));

  /**
   * ★★ 2026-11-26：**模型名做成下拉**（以前是裸 input，得手打 `gpt-6-luna` 这种串，
   *   打错一个字就静默存了一条永远匹配不上的价目 —— 面板一直提示「未配价」，
   *   但你在价目表里明明看得见它）。
   *
   * 候选来源三层，全部来自服务端已经存着的东西，不额外打上游：
   *   ① **这个供应商已经拉到过的模型**（`/api/providers/:id/models` 读缓存，cache miss 才联网）
   *   ② **价目表里已有的模型**（`data.prices`）—— 改价时不用重新拉
   *   ③ 手输（`datalist` 本来就是「可选可输」，候选为空也不影响手填）
   *
   * ★ 用 `<input list=...>` + `<datalist>` 而不是 `<select>`：
   *   必须保留「供应商没有模型列表（ollama / 自建端点）」时的手填能力。
   */
  const [priceModelOptions, setPriceModelOptions] = useState<string[]>([]);
  const [priceModelHint, setPriceModelHint] = useState('');

  useEffect(() => {
    const pid = draft.provider_id;
    if (!pid) {
      setPriceModelOptions([]);
      setPriceModelHint('先选供应商');
      return;
    }
    let alive = true;
    setPriceModelHint('拉模型中…');
    api
      .providerModels(pid)
      .then((r) => {
        if (!alive) return;
        const fromProvider = r.models ?? [];
        // 把价目表里这个供应商已有的模型并进去（供应商列表拉不到时至少这些可选）
        const fromPrices = (data?.prices ?? []).filter((p) => p.providerId === pid).map((p) => p.modelId);
        const merged = [...new Set([...fromProvider, ...fromPrices])].sort((a, b) => a.localeCompare(b));
        setPriceModelOptions(merged);
        if (r.note) setPriceModelHint(r.note);
        else if (r.unbounded) setPriceModelHint('这个供应商不提供模型列表，直接手输');
        else if (r.cached) setPriceModelHint(`缓存里 ${merged.length} 个（也可以手输）`);
        else setPriceModelHint(`刚从供应商拉到 ${fromProvider.length} 个（也可以手输）`);
      })
      .catch((e) => {
        if (!alive) return;
        const fromPrices = (data?.prices ?? []).filter((p) => p.providerId === pid).map((p) => p.modelId);
        setPriceModelOptions([...new Set(fromPrices)].sort((a, b) => a.localeCompare(b)));
        setPriceModelHint(`拉不到模型列表：${(e as Error).message.slice(0, 40)}（可以直接手输）`);
      });
    return () => {
      alive = false;
    };
    // ★ 只跟着「选了哪个供应商」重拉；`data` 变了不重拉（否则存一次价就重打一遍接口）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.provider_id]);

  /** 选中一个已有价目的模型时，把它的现价填进表单 —— 「改价」不用重新回忆数字 */
  function pickExistingPrice(modelId: string) {
    const row = (data?.prices ?? []).find((p) => p.providerId === draft.provider_id && p.modelId === modelId);
    setDraft({
      ...draft,
      model_id: modelId,
      price_in: row?.priceIn == null ? '' : String(row.priceIn),
      price_out: row?.priceOut == null ? '' : String(row.priceOut),
      price_cached: row?.priceCached == null ? '' : String(row.priceCached),
      price_cache_write: row?.priceCacheWrite == null ? '' : String(row.priceCacheWrite),
    });
    // ★ v1.6：档位跟着模型走
    setTiers(toTierDrafts(row));
    setTiersModel(modelId);
    setMsg(
      row
        ? `已载入 ${modelId} 的现价（元/百万 token ${row.priceCurrency === 'USD' ? '· 按美元录入' : ''}，${toTierDrafts(row).length} 档），改完点保存`
        : `已填入 ${modelId}（这个模型还没有价目，填数字后保存）`,
    );
  }

  async function savePrice() {
    if (!draft.provider_id || !draft.model_id.trim()) {
      setMsg('供应商和模型名必填');
      return;
    }
    const modelId = draft.model_id.trim();
    /**
     * ★ v1.6：档位只在「这几档确实属于这个 model」时才发。
     *   传数组 = 整组替换；传 `[]` = 清空；**不传 = 不动**。
     *   这里刻意把「留空的列」写成 null（= 回落基础价），不是 0。
     */
    const tierPayload =
      tiersModel === modelId
        ? tiers.map((t) => ({
            minTokensIn: Number(t.min),
            priceIn: t.priceIn === '' ? NaN : Number(t.priceIn),
            priceOut: t.priceOut === '' ? null : Number(t.priceOut),
            priceCached: t.priceCached === '' ? null : Number(t.priceCached),
            priceCacheWrite: t.priceCacheWrite === '' ? null : Number(t.priceCacheWrite),
          }))
        : undefined;
    try {
      await api.setPrice({
        provider_id: draft.provider_id,
        model_id: modelId,
        price_in: draft.price_in === '' ? null : Number(draft.price_in),
        price_out: draft.price_out === '' ? null : Number(draft.price_out),
        // 留空 = 该模型没有单独的缓存价（按普通输入价算），不是「清空成 0」
        price_cached: draft.price_cached === '' ? null : Number(draft.price_cached),
        price_cache_write: draft.price_cache_write === '' ? null : Number(draft.price_cache_write),
        ...(tierPayload === undefined ? {} : { tiers: tierPayload }),
      });
      setMsg(`已保存：${modelId}（之后的新调用才按新价算，历史账本不改）`);
      setDraft({ ...draft, model_id: '', price_in: '', price_out: '', price_cached: '', price_cache_write: '' });
      setTiers([]);
      setTiersModel('');
      load(days);
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  const chatName = (id: string | null) => {
    if (!id) return '（不属于任何会话）';
    const c = chats.find((x) => x.id === id);
    if (!c) return id.slice(0, 8);
    return c.kind === 'dm' ? `私聊 ${c.title ?? ''}`.trim() : c.title ?? '群聊';
  };

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>成本面板</span>
        <div className={styles.row2} style={{ gap: 6 }}>
          {[1, 7, 30, 0].map((d) => (
            <button key={d} className={styles.chip} onClick={() => setDays(d)} style={days === d ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}>
              {d === 0 ? '全部' : `近 ${d} 天`}
            </button>
          ))}
          <button
            className={styles.chip}
            onClick={() => void resetCost()}
            disabled={resetBusy}
            title="清空成本账本（cost_ledger）。消息上的用量角标、会话累计、价目表、识图缓存都不受影响。"
            style={resetArmed ? { borderColor: 'var(--danger, #c33)', color: 'var(--danger, #c33)' } : undefined}
          >
            {resetBusy ? '清空中…' : resetArmed ? '确认清空' : '重置'}
          </button>
          {resetArmed && (
            <button className={styles.chip} onClick={() => { setResetArmed(false); setMsg(''); }} disabled={resetBusy}>
              取消
            </button>
          )}
        </div>
      </div>

      {err && <p className={styles.saveMsg}>读不到成本数据：{err}</p>}
      {!data && !err && <p className={styles.note}>读取中…</p>}
      {msg && <p className={styles.saveMsg}>{msg}</p>}

      {data && (
        <>
          {/* ★ v0.21.9：单位切换 + 汇率（一处改，全站跟随） */}
          <div className={styles.fxBar}>
            <span className={styles.fxLabel}>显示单位</span>
            <button
              className={styles.chip}
              style={unit === 'cny' ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
              onClick={() => void savePrefs({ costUnit: 'cny' })}
            >
              人民币 ¥
            </button>
            <button
              className={styles.chip}
              style={unit === 'usd' ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
              disabled={!canUsd}
              title={canUsd ? '按当前汇率换算显示（历史人民币金额不变）' : '还没设汇率 —— 先填右上角「1 美元 = ? 元」'}
              onClick={() => void savePrefs({ costUnit: 'usd' })}
            >
              美元 $
            </button>
            <span className={styles.fxLabel}>汇率</span>
            <span className={styles.hint}>{canUsd ? `1 美元 = ${rate} 元` : '未设（美元视图不可用）'}</span>
            <input
              className={`${styles.input} ${styles.fxInput}`}
              value={fxDraft}
              onChange={(e) => setFxDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && fxDraft.trim() !== '' && void saveFx()}
              placeholder="1 美元 = ? 元"
              inputMode="decimal"
            />
            <button className={styles.chip} disabled={fxDraft.trim() === ''} onClick={() => void saveFx()}>
              保存汇率
            </button>
          </div>
          {fxMsg && <p className={styles.saveMsg}>{fxMsg}</p>}
          {/* ★ 未设汇率时**只在面板顶部说一句**，不往每个单元格里拼后缀（会把数字列撑换行） */}
          {unit === 'usd' && !canUsd && <p className={styles.warn}>汇率还没设，暂时按人民币显示。</p>}

          <div className={styles.costCards}>
            <div className={styles.costCard}>
              <span className={styles.costCardLabel}>总花费</span>
              <b className={styles.costCardValue}>{money(data.totalCost)}</b>
              <span className={styles.costCardSub}>
                {data.calls} 次调用
                {data.manualCount > 0 ? ` · 含人工 ${data.manualCount} 笔 ${money(data.manualCost)}` : ''}
              </span>
            </div>
            <div className={styles.costCard}>
              <span className={styles.costCardLabel}>输入 / 输出</span>
              <b className={styles.costCardValue}>
                {tokens(data.totalTokensIn)} / {tokens(data.totalTokensOut)}
              </b>
              <span className={styles.costCardSub}>token</span>
            </div>
            <div className={styles.costCard}>
              <span className={styles.costCardLabel}>已配价模型</span>
              <b className={styles.costCardValue}>{data.pricedModels}</b>
              <span className={styles.costCardSub}>{data.unpricedCalls > 0 ? `${data.unpricedCalls} 次调用未配价` : '全部已配价'}</span>
            </div>
          </div>

          {data.unpricedCalls > 0 && (
            <p className={styles.warn} style={{ marginTop: 12 }}>
              ⚠ 有 {data.unpricedCalls} 次调用<b>没有对应的价目</b>，它们的金额被记成 0 —— 这不是免费，是算不出来。
              在下面「价目表」里填上「元 / 百万 token」就会开始计价（只影响之后的调用）。
            </p>
          )}

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按天
          </div>
          {data.byDay.length === 0 && <p className={styles.note}>这段时间还没有账目。</p>}
          {data.byDay.length > 0 && <DayBars rows={data.byDay} />}

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按用途
          </div>
          <p className={styles.note} style={{ marginTop: 0 }}>
            这层比总额有用：<b>用户没看见回复但花了钱</b>的部分，全在这里。
          </p>
          {/*
            ★ v0.21.9（DESIGN §6.1）：四个维度块从 `.kv` 换成 `DataTable`。
              原来标签列是 90px 硬宽，长一点就被压成两行；现在每列可拖、数字右对齐。
              `maxRows={12}` 顺带把限高一起解决。
          */}
          <DataTable
            storageKey="cost-purpose"
            specs={DIM_COLS}
            maxRows={12}
            rows={(data.byPurpose ?? []).map((k) => ({
              key: k.purpose,
              cells: [
                <span title={k.purpose}>{PURPOSE_LABEL[k.purpose] ?? k.purpose}</span>,
                <span className={styles.num}>{money(k.cost)}</span>,
                <span className={styles.num}>{k.calls}</span>,
                <span className={styles.num}>{tokens(k.tin)}</span>,
                <span className={styles.num}>{tokens(k.tout)}</span>,
              ],
            }))}
            empty="这段时间没有账目。"
          />

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按种类
          </div>
          <DataTable
            storageKey="cost-kind"
            specs={DIM_COLS}
            maxRows={12}
            rows={data.byKind.map((k) => ({
              key: k.kind,
              cells: [
                <span title={k.kind}>{KIND_LABEL[k.kind] ?? k.kind}</span>,
                <span className={styles.num}>{money(k.cost)}</span>,
                <span className={styles.num}>{k.calls}</span>,
                <span className={styles.num}>{tokens(k.tin)}</span>,
                <span className={styles.num}>{tokens(k.tout)}</span>,
              ],
            }))}
            empty="这段时间没有账目。"
          />

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按模型
          </div>
          <DataTable
            storageKey="cost-model"
            specs={DIM_COLS}
            maxRows={12}
            rows={data.byModel.map((m) => ({
              key: `${m.providerId ?? ''}::${m.modelId}`,
              // ★ 模型名会被省略号截断，全文进 title（六月已确认可接受）
              title: m.modelId,
              cells: [
                <span className={styles.costName} title={m.modelId}>
                  {m.modelId}
                  {!m.priced && (
                    <em className={styles.costWarn}>
                      {m.unpricedCalls} 次未配价{m.unpricedCalls < m.calls ? '（其余已计价）' : ''}
                    </em>
                  )}
                  {typeof m.stampedCalls === 'number' && m.stampedCalls < m.calls && (
                    <em className={styles.costWarn}>{m.calls - m.stampedCalls} 条早期记录无单价快照</em>
                  )}
                  {m.currentPrice && (
                    <em className={styles.costPrice}>
                      现价 in {m.currentPrice.in}/out {m.currentPrice.out} 元每百万
                    </em>
                  )}
                </span>,
                <span className={styles.num}>{money(m.cost)}</span>,
                <span className={styles.num}>{m.calls}</span>,
                <span className={styles.num}>{tokens(m.tin)}</span>,
                <span className={styles.num}>{tokens(m.tout)}</span>,
              ],
            }))}
            empty="还没有模型账目。"
          />

          {/* ★ v0.20：外部触发的那一轮是本站出钱，单独一列；旧账 trigger_source 为 NULL → 「（未标记）」 */}
          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按触发方
          </div>
          <DataTable
            storageKey="cost-trigger"
            specs={DIM_COLS}
            maxRows={8}
            rows={(data.byTrigger ?? []).map((t) => ({
              key: t.trigger,
              cells: [
                <span title={t.trigger}>{t.trigger.startsWith('external:') ? `外部 · ${agentName(t.trigger.slice('external:'.length))}` : t.trigger === 'user' ? '用户 / 自动轮' : t.trigger}</span>,
                <span className={styles.num}>{money(t.cost)}</span>,
                <span className={styles.num}>{t.calls}</span>,
                <span className={styles.num}>{tokens(t.tin)}</span>,
                <span className={styles.num}>{tokens(t.tout)}</span>,
              ],
            }))}
            empty="还没有按触发方的账目。"
          />

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按会话
          </div>
          <DataTable
            storageKey="cost-chat"
            specs={DIM_COLS}
            maxRows={12}
            rows={data.byChat.slice(0, 20).map((c) => ({
              key: c.chatId ?? 'none',
              cells: [
                <span title={c.chatId ?? ''}>{chatName(c.chatId)}</span>,
                <span className={styles.num}>{money(c.cost)}</span>,
                <span className={styles.num}>{c.calls}</span>,
                <span className={styles.num}>{tokens(c.tin)}</span>,
                <span className={styles.num}>{tokens(c.tout)}</span>,
              ],
            }))}
            empty="还没有会话账目。"
          />
          {data.byChat.length > 20 && <p className={styles.note}>…还有 {data.byChat.length - 20} 个会话，只列前 20 个</p>}

          {/*
            ★ v0.21.9：人工补充（补前期没配价、甚至用 PodChat 之前就花掉的钱）。
              · 明细行显示「录入原值 · 当前约 …」—— 原值只在这里出现，汇总一律按当前汇率；
              · **不跟「重置」一起清**（六月 2026-11-24 拍板）：重置是「重新开始记 API 账」，
                不是「抹掉我手写的历史账单」。
          */}
          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            人工补充（前期花费）
          </div>
          <p className={styles.note} style={{ marginTop: 0 }}>
            补进来的钱进总额、进按天/按用途，但<b>不算「调用次数」</b>、也不进「按模型/按会话」——
            它不是一次调用。<b>「重置」不会清掉它</b>，要删得在这里逐笔删。
          </p>
          <div className={styles.row3}>
            <input
              className={styles.input}
              value={manAmount}
              onChange={(e) => setManAmount(e.target.value)}
              placeholder="金额"
              inputMode="decimal"
            />
            <select className={styles.input} value={manUnit} onChange={(e) => setManUnit(e.target.value as 'cny' | 'usd')}>
              <option value="cny">人民币 ¥</option>
              <option value="usd">美元 $</option>
            </select>
            <input className={styles.input} value={manNote} onChange={(e) => setManNote(e.target.value)} placeholder="备注（可空，最多 200 字）" />
          </div>
          <div className={styles.auditBar}>
            <button className={styles.primaryButton} disabled={manAmount.trim() === ''} onClick={() => void addManual()}>
              补一笔
            </button>
            {manUnit === 'usd' && !canUsd && <span className={styles.hint}>美元需要先设汇率</span>}
          </div>
          {manMsg && <p className={styles.saveMsg}>{manMsg}</p>}
          {(data.manual ?? []).length === 0 && <p className={styles.note}>还没有人工补充。</p>}
          {(data.manual ?? []).map((m) => (
            <div key={m.id} className={styles.kv}>
              <span className={styles.label}>{new Date(m.at).toLocaleDateString()}</span>
              <span>
                {money(m.cost)}
                {/* ★ 原值只在这行副标里 —— 汇总不按它锁死 */}
                {m.entryCurrency && m.entryAmount != null
                  ? ` （录入 ${m.entryCurrency === 'USD' ? '$$' : '¥'}${formatAmount(m.entryAmount)} · 当前约 ${money(m.cost)}）`
                  : ''}
                {m.note ? ` · ${m.note}` : ''}
              </span>
              <button className={styles.tiny} onClick={() => void removeManual(m.id)}>
                删
              </button>
            </div>
          ))}

          <div className={styles.sectionTitle} style={{ marginTop: 22 }}>
            价目表（元 / 百万 token）
          </div>
          <p className={styles.note} style={{ marginTop: 0 }}>
            跟各家官网的计价口径一致（元 / 百万 token）。<b>没填价的模型不报错，只记 token</b> —— 面板会一直提示「未配价」。
            <br />
            缓存命中价 / 写缓存价留空 = 这个模型没有单独的缓存价，按输入价算（保守口径，不假装便宜）。
            3S 装配就是吃 cache 的，<b>不填这两列会把钱算高</b>。
          </p>
          <div className={styles.row3}>
            <label className={styles.field}>
              <span className={styles.label}>供应商</span>
              <select className={styles.input} value={draft.provider_id} onChange={(e) => setDraft({ ...draft, provider_id: e.target.value })}>
                <option value="">选择…</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>
                模型名
                {priceModelHint && <span className={styles.hint}> {priceModelHint}</span>}
              </span>
              {/**
               * ★★ 2026-11-26：`input + datalist`（可选可输）。
               *   不用 `<select>` 是因为 ollama / 自建端点常常拉不到模型列表，
               *   那时候必须还能手打。候选来自「该供应商已缓存模型 ∪ 价目表已有模型」。
               */}
              <input
                className={styles.input}
                value={draft.model_id}
                placeholder="deepseek-chat"
                list="podchat-price-models"
                onChange={(e) => setDraft({ ...draft, model_id: e.target.value })}
                onBlur={(e) => {
                  // 失焦时如果输入的正好是已有价目的模型，自动带出现价（省得手抄）
                  const v = e.target.value.trim();
                  if (v && v !== draft.model_id) return;
                  if (v && (data?.prices ?? []).some((p) => p.providerId === draft.provider_id && p.modelId === v) && !draft.price_in) {
                    pickExistingPrice(v);
                  }
                }}
              />
              <datalist id="podchat-price-models">
                {priceModelOptions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              {priceModelOptions.length > 0 && (
                <span className={styles.hint}>
                  <button
                    type="button"
                    className={styles.tiny}
                    onClick={() => {
                      // 循环到下一个候选：不想打字时点两下就能选
                      const idx = priceModelOptions.indexOf(draft.model_id);
                      const next = priceModelOptions[(idx + 1) % priceModelOptions.length] ?? '';
                      pickExistingPrice(next);
                    }}
                  >
                    ↓ 换一个（{priceModelOptions.length} 个候选）
                  </button>
                </span>
              )}
            </label>
            <label className={styles.field}>
              <span className={styles.label}>输入价</span>
              <input
                className={styles.input}
                value={draft.price_in}
                placeholder="1.0"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_in: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>输出价</span>
              <input
                className={styles.input}
                value={draft.price_out}
                placeholder="2.0"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_out: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>缓存命中价</span>
              <input
                className={styles.input}
                value={draft.price_cached}
                placeholder="留空=按输入价"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_cached: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>写缓存价</span>
              <input
                className={styles.input}
                value={draft.price_cache_write}
                placeholder="留空=按输入价"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_cache_write: e.target.value })}
              />
            </label>
          </div>
          {/* ★ v1.6：分档价（长上下文溢价） */}
          <div style={{ marginTop: 8 }}>
            <div className={styles.hint}>
              分档：输入达到阈值就按这一档的价<b>整单</b>算（不是只算超出部分）。留空的列回落上面的基础价。
              {tiersModel && tiersModel !== draft.model_id.trim() ? ' · 模型名改过了，这些档属于另一个模型，保存时不会带上' : ''}
            </div>
            {tiers.map((t, i) => (
              <div key={i} className={styles.row2} style={{ gap: 6, marginTop: 4 }}>
                {(
                  [
                    ['输入 ≥', 'min', '32000', 'numeric'],
                    ['档输入价', 'priceIn', '10', 'decimal'],
                    ['档输出价', 'priceOut', '留空=基础价', 'decimal'],
                    ['档缓存价', 'priceCached', '留空=基础价', 'decimal'],
                    ['档写缓存', 'priceCacheWrite', '留空=基础价', 'decimal'],
                  ] as const
                ).map(([label, key, ph, mode]) => (
                  <label key={key} className={styles.field}>
                    <span className={styles.label}>{label}</span>
                    <input
                      className={styles.input}
                      value={t[key]}
                      placeholder={ph}
                      inputMode={mode}
                      onChange={(e) => {
                        const next = [...tiers];
                        next[i] = { ...t, [key]: e.target.value };
                        setTiers(next);
                        setTiersModel(draft.model_id.trim());
                      }}
                    />
                  </label>
                ))}
                <button
                  className={styles.tiny}
                  title="删掉这一档"
                  onClick={() => {
                    setTiers(tiers.filter((_, j) => j !== i));
                    setTiersModel(draft.model_id.trim());
                  }}
                >
                  删这档
                </button>
              </div>
            ))}
            <button
              className={styles.tiny}
              onClick={() => {
                setTiers([...tiers, { min: '', priceIn: '', priceOut: '', priceCached: '', priceCacheWrite: '' }]);
                setTiersModel(draft.model_id.trim());
              }}
            >
              + 加一档
            </button>
          </div>
          <div className={styles.row2}>
            <button className={styles.primaryButton} onClick={() => void savePrice()}>
              保存价目
            </button>
            {msg && <span className={styles.saveMsg}>{msg}</span>}
          </div>

          {data.prices.length > 0 && (
            <div style={{ marginTop: 10 }}>
              {/*
                ★ 2026-11-26：价目行可点 —— 点了就把那一行载入上面的表单（改价不用重打模型名）。
                  以前只能看不能点，改价要自己把模型名再抄一遍。
              */}
              {data.prices.map((p) => (
                <div
                  key={`${p.providerId}::${p.modelId}`}
                  className={styles.kv}
                  style={{ cursor: 'pointer' }}
                  title="点一下把这一行载入上面的表单"
                  onClick={() => {
                    setDraft({
                      provider_id: p.providerId ?? '',
                      model_id: p.modelId,
                      price_in: p.priceIn == null ? '' : String(p.priceIn),
                      price_out: p.priceOut == null ? '' : String(p.priceOut),
                      price_cached: p.priceCached == null ? '' : String(p.priceCached),
                      price_cache_write: p.priceCacheWrite == null ? '' : String(p.priceCacheWrite),
                    });
                    // ★ v1.6：档位一起载入（改价不必重配档）
                    setTiers(toTierDrafts(p));
                    setTiersModel(p.modelId);
                    setMsg(`已载入 ${p.modelId} 的现价，改完点保存`);
                  }}
                >
                  <span className={styles.label}>{p.modelId}</span>
                  <span>
                    in {p.priceIn ?? '—'} / out {p.priceOut ?? '—'}
                    {p.priceCached != null || p.priceCacheWrite != null ? ` / 缓存 ${p.priceCached ?? '—'}·${p.priceCacheWrite ?? '—'}` : ''} 元/百万
                    {/* ★ v1.6：有分档就标出来 —— 不然「现价」显示基础价会让人以为一直是这个价 */}
                    {p.tiers && p.tiers.length > 0 ? <span className={styles.hint}> · {p.tiers.length} 档</span> : null}
                    {p.priceIn == null && p.priceOut == null ? '（未配）' : ''}
                    {/*
                      ★ v0.21.9：只写「按美元录入」说明**这个人民币价当时是怎么来的**。
                        不显示原始美元数、也不显示汇率 —— 那会让人以为能按新汇率重算，
                        而实际上这些人民币是快照，改了也不会变。
                    */}
                    {p.priceCurrency === 'USD' ? <span className={styles.hint}> · 按美元录入</span> : null}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <DailyBudgetCard />
    </div>
  );
}

/** 按天的小柱状图：纯 div，不引图表库 */

export function DayBars({ rows }: { rows: { day: string; cost: number; tin: number; tout: number; calls: number }[] }) {
  const max = Math.max(...rows.map((r) => r.cost), 0.0000001);
  return (
    <div className={styles.dayBars}>
      {rows.map((r) => (
        <div key={r.day} className={styles.dayBarRow}>
          <span className={styles.dayBarLabel}>{r.day.slice(5)}</span>
          <div className={styles.dayBarTrack}>
            <div className={styles.dayBarFill} style={{ width: `${Math.max(1, (r.cost / max) * 100)}%` }} />
          </div>
          <span className={styles.dayBarValue}>
            {money(r.cost)} · {r.calls} 次
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * 识图设置（DESIGN §22.3，v0.7）。
 *
 * 这里只选「用哪个 provider 的哪个 model 看图」——**不新起一套凭据**，
 * key 的加密 / 打码 / 解锁全部复用「供应商」那一页现成的东西。
 */

export const DIM_COLS: ColSpec[] = [
  { key: 'name', label: '名称', width: 260, flex: true },
  { key: 'cost', label: '花费', width: 110, min: 80, max: 220, align: 'right' },
  { key: 'calls', label: '次数', width: 80, min: 56, max: 160, align: 'right' },
  { key: 'tin', label: '输入', width: 90, min: 56, max: 180, align: 'right' },
  { key: 'tout', label: '输出', width: 90, min: 56, max: 180, align: 'right' },
];

/**
 * ★ v0.21.8：审计表的列定义。
 *   ★ **只有 path 是弹性列**（吃剩余宽度）—— 列全固定的话窗口变宽时右边会留一条空白。
 *   ★ min 值给的是「标签还能读」的下限：时间列要放得下 `2026/11/24 10:31:31`（约 130px）。
 */
