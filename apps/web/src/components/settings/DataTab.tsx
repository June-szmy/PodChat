//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「数据」页（备份 / 缓存 / 审计）
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { DataTable } from '../DataTable.tsx';
import type { ColSpec } from '../../lib/colresize.ts';
import styles from '../Settings.module.css';
import { refreshStore, fmtBytes } from './shared.tsx';

export function DataTab() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId ?? ''));
  const [msg, setMsg] = useState('');
  const [sessions, setSessions] = useState<{ id: string; title: string; status: string; started_at: number; summary: string | null }[]>([]);
  /** ★ 2026-12-01：自动摘要全局开关 + 手动摘要 */
  const [summaryAuto, setSummaryAuto] = useState<boolean | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryMsg, setSummaryMsg] = useState('');

  useEffect(() => {
    if (!activeChatId) return;
    void api.sessions(activeChatId).then(setSessions).catch(() => setSessions([]));
  }, [activeChatId]);

  useEffect(() => {
    void api
      .summaryAuto()
      .then((r) => setSummaryAuto(r.enabled))
      .catch(() => setSummaryAuto(null));
  }, []);

  async function toggleSummaryAuto(v: boolean): Promise<void> {
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      const r = await api.setSummaryAuto(v);
      setSummaryAuto(r.enabled);
      setSummaryMsg(r.enabled ? '已开启自动摘要' : '已关闭自动摘要（已有摘要继续注入，手动摘要仍可用）');
    } catch (e) {
      setSummaryMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function setChatSummaryMode(mode: 'inherit' | 'on' | 'off'): Promise<void> {
    if (!chat) return;
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      await api.updateChat(chat.id, { rules: { ...chat.rules, summary_mode: mode } });
      await useStore.getState().refreshStore();
      setSummaryMsg(
        mode === 'inherit' ? '这个会话改为跟随全局' : mode === 'on' ? '这个会话强制开自动摘要' : '这个会话强制关自动摘要',
      );
    } catch (e) {
      setSummaryMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function summarizeNow(sessionId: string): Promise<void> {
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      const r = (await api.summarize(sessionId)) as { ok?: boolean; degraded?: boolean; attempts?: number; error?: string };
      const list = await api.sessions(activeChatId ?? '');
      setSessions(list);
      setSummaryMsg(
        r.ok
          ? `摘要完成${r.degraded ? '（降级成原文摘录）' : ''}${r.attempts ? ` · ${r.attempts} 次` : ''}`
          : `摘要失败：${r.error ?? '未知原因'}`,
      );
    } catch (e) {
      setSummaryMsg(`摘要失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function backup() {
    setMsg('备份中…');
    try {
      const r = await api.backup();
      setMsg(`已备份到：${r.file}（已剥离密钥，换机恢复后要重填 key）`);
    } catch (e) {
      setMsg(`备份失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>一键备份</div>
      <p className={styles.note}>
        用 SQLite 的 <code>VACUUM INTO</code> 出完整副本，然后剥掉所有 API key 与哨兵。换机恢复后需要重填
        key——这是有意的，免得备份被误传就连钥匙一起送出。
      </p>
      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void backup()}>
          立即备份
        </button>
      </div>
      {msg && <p className={styles.saveMsg}>{msg}</p>}

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        自动摘要
      </div>
      <div className={styles.formCard}>
        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={summaryAuto ?? true}
            disabled={summaryAuto === null || summaryBusy}
            onChange={(e) => void toggleSummaryAuto(e.target.checked)}
          />
          <span>自动摘要（全局默认）</span>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          锚点后 ≥20 条或约 3 万 token 时后台压一次。关掉后不再自动生成，**已有摘要继续注入**，手动「立即摘要」仍可用。
        </p>
        {chat && (
          <label className={styles.field} style={{ marginTop: 10 }}>
            <span className={styles.label}>这个会话</span>
            <select
              className={styles.input}
              value={chat.rules.summary_mode ?? 'inherit'}
              disabled={summaryBusy}
              onChange={(e) => void setChatSummaryMode(e.target.value as 'inherit' | 'on' | 'off')}
            >
              <option value="inherit">跟随全局</option>
              <option value="on">强制开</option>
              <option value="off">强制关</option>
            </select>
          </label>
        )}
        {summaryMsg && <p className={styles.saveMsg}>{summaryMsg}</p>}
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        导出当前会话 {chat ? `（${chat.kind === 'dm' ? '私聊' : chat.title ?? '群聊'}）` : ''}
      </div>
      {!chat && <p className={styles.note}>先选一个会话。</p>}
      {/*
        ★ v0.21.9（DESIGN §4.2）：每段一张卡的列表限高 360px，超了自己滚。
          不设 `overscroll-behavior: contain` —— 滚到底要能接力滚 `.body`。
      */}
      {chat && <div className={styles.cardScroll}>{
        sessions.map((s) => (
          <div key={s.id} className={styles.providerCard}>
            <div className={styles.providerHead}>
              <span className={styles.providerName}>{s.title}</span>
              <span className={styles.badge}>{s.status}</span>
              <span className={styles.keyMask}>{new Date(s.started_at).toLocaleString()}</span>
            </div>
            {s.summary && <div className={styles.providerUrl}>摘要：{s.summary.slice(0, 120)}…</div>}
            <div className={styles.providerActions}>
              {(['md', 'jsonl', 'html'] as const).map((f) => (
                <a key={f} className={styles.smallButton} href={api.exportSession(s.id, f)} download>
                  导出 {f}
                </a>
              ))}
              <button className={styles.smallButton} disabled={summaryBusy} onClick={() => void summarizeNow(s.id)}>
                立即摘要
              </button>
            </div>
          </div>
        ))
      }</div>}

      {/* ★ v0.17.2：pdf 抽取缓存 */}
      <PdfCacheSection />

      {/* ★ v0.17.0：文件审计（日志一直在写，这一版才补上看它的界面） */}
      <FileAuditSection />
    </div>
  );
}


export function PdfCacheSection() {
  const [info, setInfo] = useState<{ files: number; bytes: number; dir: string; maxBytes: number } | null>(null);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    void api
      .pdfCache()
      .then(setInfo)
      .catch((e) => setMsg(`读不到缓存信息：${(e as Error).message}`));
  }, []);
  useEffect(load, [load]);
  async function clear() {
    setMsg('清理中…');
    try {
      const r = await api.clearPdfCache();
      setMsg(`清掉了 ${r.deleted} 个文件（${fmtBytes(r.bytes)}）`);
      load();
    } catch (e) {
      setMsg(`清理失败：${(e as Error).message}`);
    }
  }
  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        pdf 抽取缓存
      </div>
      <p className={styles.note}>
        第一次读某个 pdf 时会把文本抽出来存一份，之后再读就走缓存。上限 {fmtBytes(info?.maxBytes ?? 0)}，
        超了按最久没用过的先删（不会碰原文件）。这里可以手动清空。
      </p>
      <div className={styles.row2}>
        <span className={styles.keyMask}>
          {info ? `${info.files} 个缓存 · ${fmtBytes(info.bytes)}` : '读取中…'}
        </span>
        <button className={styles.smallButton} onClick={() => void clear()}>
          清空缓存
        </button>
      </div>
      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </>
  );
}


export const AUDIT_OPS: { value: string; label: string }[] = [
  { value: '', label: '全部操作' },
  { value: 'read', label: 'read 读' },
  { value: 'list', label: 'list 列目录' },
  { value: 'search', label: 'search 全文搜索' },
  { value: 'grep', label: 'grep 正则搜索' },
  { value: 'write', label: 'write 写' },
  { value: 'append', label: 'append 追加' },
  { value: 'publish_write', label: 'publish_write 写发布区' },
  { value: 'delete', label: 'delete 删' },
  { value: 'publish_delete', label: 'publish_delete 真删发布区' },
  { value: 'empty_trash', label: 'empty_trash 清回收站' },
  { value: 'send', label: 'send 发文件' },
  { value: 'image_view', label: 'image_view 重看图片' },
  { value: 'pdf', label: 'pdf 抽取' },
  { value: 'shared_upload', label: 'shared_upload 用户上传' },
  { value: 'shared_delete', label: 'shared_delete 用户删除' },
];

/**
 * ★ v0.17.0：文件审计列表。
 *
 * 三条口径写进界面，别让用户以为这是「全部」：
 *   ① 只读**尾部 4MB**（和发布区归属一个窗口），筛更早的日期会提示「结果不全」；
 *   ② 只读，**不做回滚 / 撤销**；
 *   ③ 不自动清（10MB 轮转，归档文件留在 data/audit/）。
 */

export function FileAuditSection() {
  const agents = useStore((s) => s.agents);
  const [rows, setRows] = useState<AuditEntryDto[]>([]);
  const [meta, setMeta] = useState<{
    window: AuditQueryResult['window'];
    sinceOutOfRange: boolean;
    message?: string;
    total: number;
    page: number;
    pageCount: number;
    hasPrev: boolean;
    hasNext: boolean;
  } | null>(null);
  const [agent, setAgent] = useState('');
  const [op, setOp] = useState('');
  const [days, setDays] = useState('7');
  const [limit, setLimit] = useState(100);
  /**
   * ★ v0.21.9：真分页。
   *   旧写法是 `before=last.ts` 的**单向游标**，而且 `e.ts >= before` 严格排除边界 ——
   *   同一毫秒的多条在翻页边界上整段丢，还不报错。
   *   现在服务端发一个**字节锚点**（锁死这段切片），我们只管 `offset` 加减一页。
   */
  const [anchor, setAnchor] = useState<AuditAnchorDto | null>(null);
  const [offset, setOffset] = useState(0);
  const [msg, setMsg] = useState('');

  const load = useCallback(
    (nextOffset: number, nextAnchor: AuditAnchorDto | null, resetAnchor = false) => {
      const patch: {
        agent?: string;
        op?: string;
        limit: number;
        since?: number;
        offset?: number;
        anchor?: AuditAnchorDto | null;
      } = { limit, offset: nextOffset };
      if (agent) patch.agent = agent;
      if (op) patch.op = op;
      // 只有第 1 页才带 since：翻页时不重算时间窗，否则两次请求的筛选条件不一样
      const d = Number(days);
      if (nextOffset === 0 && Number.isFinite(d) && d > 0) patch.since = Date.now() - d * 86_400_000;
      if (!resetAnchor && nextAnchor) patch.anchor = nextAnchor;
      setMsg('查…');
      void api
        .audit(patch)
        .then((r) => {
          setRows(r.entries);
          setAnchor(r.anchor);
          setOffset(r.offset);
          setMeta({
            window: r.window,
            sinceOutOfRange: r.sinceOutOfRange,
            message: r.message,
            total: r.total,
            page: r.page,
            pageCount: r.pageCount,
            hasPrev: r.hasPrev,
            hasNext: r.hasNext,
          });
          setMsg('');
        })
        .catch((e) => setMsg(`查询失败：${(e as Error).message}`));
    },
    [agent, op, days, limit],
  );

  // 筛选条件变了就回第 1 页、扔掉旧锚点
  useEffect(() => {
    setOffset(0);
    load(0, null, true);
  }, [load]);

  /**
   * ★ 2026-11-23（六月反馈）：审计表里的「谁」原来直接打 `agentId`（一串 01M847… 的 ULID），
   *   人根本认不出是哪个 agent。现在翻成名字，**右下角保留短码**（后 6 位）——
   *   光给名字时，「同名两个被我删掉的 agent」这类情况会分不清；短码够区分又不至于抢眼。
   *   查不到（agent 已被删）就写「已删除的 agent」+ 短码，别把八字码当名字。
   */
  const whoLabel = (agentId: string): { name: string; short: string; deleted: boolean } => {
    if (agentId === 'user') return { name: '用户', short: '', deleted: false };
    const hit = agents.find((a) => a.id === agentId);
    const short = agentId.length > 6 ? agentId.slice(-6) : agentId;
    return hit ? { name: hit.name, short, deleted: false } : { name: '已删除的 agent', short, deleted: true };
  };

  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        文件审计
      </div>
      <p className={styles.note}>
        agent 动过哪些文件（读 / 写 / 追加 / 删 / 搜 / 抽 pdf）。<b>只读</b>，不能回滚；
        只查最近 4MB 的日志，筛更早的日期会明说「结果不全」。日志不自动清，10MB 切一份。
      </p>
      <div className={styles.row3}>
        <select className={styles.input} value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">所有 agent</option>
          <option value="user">用户（上传/删除）</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select className={styles.input} value={op} onChange={(e) => setOp(e.target.value)}>
          {AUDIT_OPS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <select className={styles.input} value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">最近 1 天</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
          <option value="0">不限时间</option>
        </select>
      </div>
      {/* ★ v0.21.8：按钮补 nowrap（以前被旁边 width:100% 的 select 压成两行），select 给固定宽度 */}
      <div className={styles.auditBar}>
        <button className={`${styles.smallButton} ${styles.noShrink}`} onClick={() => load(0, null, true)}>
          刷新
        </button>
        {/* ★ v0.21.9：真分页 —— 上一页 / 下一页 / 第 n 页，服务端算，前端只发 offset */}
        <button
          className={`${styles.smallButton} ${styles.noShrink}`}
          disabled={!meta?.hasPrev}
          onClick={() => load(Math.max(0, offset - limit), anchor)}
        >
          ‹ 上一页
        </button>
        <span className={`${styles.pageInfo} ${styles.noShrink}`}>
          {meta && meta.total > 0 ? `第 ${meta.page + 1} 页 / 共 ${meta.pageCount} 页` : '—'}
        </span>
        <button
          className={`${styles.smallButton} ${styles.noShrink}`}
          disabled={!meta?.hasNext}
          onClick={() => load(offset + limit, anchor)}
        >
          下一页 ›
        </button>
        <select className={`${styles.input} ${styles.auditLimit}`} value={String(limit)} onChange={(e) => setLimit(Number(e.target.value))}>
          {[50, 100, 200].map((n) => (
            <option key={n} value={n}>
              每次 {n} 条
            </option>
          ))}
        </select>
      </div>
      <p className={styles.hint}>
        共 {meta?.total ?? 0} 条 —— <b>只是「最近 4MB 日志里符合条件的条数」</b>，不是全部历史。
      </p>
      {meta?.message && <p className={styles.warn}>{meta.message}</p>}
      {meta?.window.truncated && (
        <p className={styles.hint}>
          可查范围：{meta.window.from ? new Date(meta.window.from).toLocaleString() : '—'} ~{' '}
          {meta.window.to ? new Date(meta.window.to).toLocaleString() : '—'}（共 {fmtBytes(meta.window.fileBytes)} 日志）
        </p>
      )}
      {msg && <p className={styles.saveMsg}>{msg}</p>}
      {rows.length === 0 && !msg && <p className={styles.note}>这段时间没有记录。</p>}
      {/**
       * ★★ v0.21.8：审计表换成**可拖列宽**的 DataTable。
       *
       *   六月原话：「操作是 grep 时后面显示内容时，操作列占满了列宽」+「最好每列可以拉伸」。
       *   根因是 `<table>` 没有 `table-layout: fixed` —— 浏览器自动布局给「内容最长的那列」更多宽度，
       *   于是 grep 的 pattern 一长，路径列就被挤成每行一个字。
       *
       *   两个修法一起上：
       *     ① pattern 截断到 40 字（全文进 `title`），它不再是「最长的那一列」
       *     ② 换成 grid 表，每列可拖，**只有路径列吃剩余宽度**
       */}
      <DataTable
        storageKey="audit"
        specs={AUDIT_COLS}
        maxRows={12}
        rows={rows.map((r, i) => {
          const who = whoLabel(r.agentId);
          const pat = r.op === 'grep' && r.pattern ? r.pattern : '';
          return {
            key: `${r.ts}-${i}`,
            title: pat ? `/${pat}/` : undefined,
            cells: [
              new Date(r.ts).toLocaleString(),
              <span title={r.agentId} style={who.deleted ? { opacity: 0.6 } : undefined}>
                {who.name}
                {who.short ? <span className={styles.auditTime}> · {who.short}</span> : null}
              </span>,
              <span>
                <span className={styles.badge}>{r.op}</span>
                {pat ? <span className={styles.auditTime} title={`/${pat}/`}> /{pat.length > 40 ? `${pat.slice(0, 40)}…` : pat}/</span> : null}
              </span>,
              <span className={styles.auditPath} title={r.path}>
                {r.path}
              </span>,
              r.result === 'ok' ? <span className={styles.testResult}>ok</span> : <span className={styles.testError}>{r.error ?? 'error'}</span>,
            ],
          };
        })}
        empty={msg ? undefined : '这段时间没有记录。'}
      />
    </>
  );
}

/**
 * ★ v0.21.9：成本页四个维度块共用的列。
 *   名称列弹性（吃剩余），四个数字列右对齐 + `tabular-nums`。
 */

export const AUDIT_COLS: ColSpec[] = [
  { key: 'time', label: '时间', width: 150, min: 96, max: 260 },
  { key: 'who', label: '谁', width: 130, min: 70, max: 260 },
  { key: 'op', label: '操作', width: 190, min: 80, max: 420 },
  { key: 'path', label: '路径', width: 300, flex: true },
  { key: 'result', label: '结果', width: 90, min: 50, max: 240 },
];

// ---------------------------------------------------------------- 安全

