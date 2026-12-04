// 工具调用折叠卡片（v0.11）
//
// DSH 那边一条回复下面会挂「已调用工具 ⌄」，点开能看见调了什么、回了什么。
// podchat 这边原来是一条 tool_result 独立气泡，长得跟 agent 说的话一样 —— 分不清
// 「它说的」和「它查到的」。这个组件就是把它变成那种折叠项。
//
// Created by Zhili
// Executive Produced by June
import { useState } from 'react';
import { useStore } from '../lib/store.ts';
import type { ToolCallGroup } from '../lib/toolcards.ts';
import { splitPathSegments } from '../lib/filepaths.ts';
import { FileChip } from './FileChip.tsx';
import styles from './ToolCallCard.module.css';

export function ToolCallCard({ group, agentId }: { group: ToolCallGroup; agentId?: string }) {
  const [open, setOpen] = useState(false);
  /**
   * ★ 2026-12-01（六月）：工具卡「全部显示 / 仅显示失败」。
   *   ★ 必须按**调用项**过滤，不能按卡：一张卡是多张 tool_result 合成的。
   *     `errors` 时只画失败项；全成功 → 整卡不渲染；有失败 → 失败项 + 重算的 summary。
   *   ★ 这是纯视图；`tool_result` 照常落库、照常进导出/统计。
   */
  const mode = useStore((s) => s.prefs.toolCards);
  const items = mode === 'errors' ? group.items.filter((i) => !i.ok) : group.items;
  if (items.length === 0) return null;
  const failed = items.some((i) => !i.ok);
  const summary =
    mode === 'errors'
      ? `调用了 ${items.length} 次工具 · ${items.map((i) => i.name).join('、')}${failed ? '（含失败）' : ''}`
      : group.summary;

  return (
    <div className={`${styles.card} ${failed ? styles.cardFailed : ''}`}>
      <button className={styles.head} onClick={() => setOpen((v) => !v)} title={open ? '收起' : '展开看调了什么'}>
        <span className={styles.icon}>{failed ? '⚠' : '🔧'}</span>
        <span className={styles.summary}>{summary}</span>
        <span className={`${styles.chev} ${open ? styles.chevOpen : ''}`}>⌄</span>
      </button>

      {open && (
        <div className={styles.body}>
          {items.map((it) => (
            <div key={it.id} className={styles.item}>
              <div className={styles.itemHead}>
                <span className={`${styles.badge} ${it.ok ? '' : styles.badgeFailed}`}>{it.ok ? 'OK' : '失败'}</span>
                <span className={styles.itemName}>{it.name}</span>
                <span className={styles.itemAt}>
                  {new Date(it.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </span>
              </div>
              {/**
               * 人话摘要：后端 `renderToolBrief` 写的，一行里能看出「查了什么、查到几条」。
               *
               * ★ v0.21.13：这里**只换路径 chip，不解析 Markdown**（`chipsOnly`）。
               *   直接把 brief 丢给 `<Markdown>` 会：吃掉换行/缩进（`<pre>` 的语义没了）、
               *   把 `**`/`_`/`|` 当格式解析、还能让工具返回里的外链变成可点链接（钓鱼面）。
               *   所以按 `splitPathSegments()` 切段：文字原样、路径渲染成 chip。
               */}
              <pre className={styles.brief}>
                {splitPathSegments(it.brief).map((seg, idx) =>
                  seg.t === 'text' ? (
                    <span key={idx}>{seg.v}</span>
                  ) : (
                    <FileChip key={idx} path={seg.path} label={seg.label} agent={seg.path.split('/')[0] === 'self' ? agentId : undefined} />
                  ),
                )}
              </pre>
              {/* 原始返回：默认折叠，排查时才看 */}
              <RawPayload value={it.result} full={it.toolResultFull} messageId={it.id} chatId={it.chatId} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 原始 JSON：再套一层折叠，免得展开一次就刷屏。
 *
 * ★★★ v1.3.0（小克第 2 轮，比原来那个阻塞项更危险的一条）：
 *
 *   列表 DTO 从 v1.3.0 起把 `toolResult` 压成 `[{name, ok}]`（省 82% 体积）。
 *   但**卡片这里如果直接渲染 `it.result`，展开层会显示一份缺了 `result` 字段的假 JSON**
 *   —— 不是空白，更难发现：空白至少一眼看出坏了，假数据会让人以为那就是全部返回。
 *
 *   所以这里必须**先看 `toolResultFull`**：
 *     · `false`（或缺失且看起来被裁过）→ 不渲染，显示「展开加载」按钮，按需拉全文
 *     · `true` / 未压缩 → 直接渲染
 *
 * ★ 拉取失败要能看到重试态（猫猫），不能一直转圈（小嘎）。
 * ★ 请求必须带 `chatId` —— 服务端 `/api/messages/:id` 强制校验归属（不给 400、给错 403）。
 */
function RawPayload({
  value,
  full,
  messageId,
  chatId,
}: {
  value: unknown;
  full?: boolean;
  messageId: string;
  chatId: string;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<unknown>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * 是不是「被压缩过的假数据」。
   * ★ 判据只认服务端给的 `toolResultFull === false` —— **不靠猜形状**：
   *   有些工具本来就只返回 `{name, ok}`，靠猜会把正常结果误判成「需要拉取」。
   */
  const compressed = full === false;

  if (value === null || value === undefined) {
    return compressed ? <LazyNotice onLoad={() => void load()} loading={loading} error={error} /> : null;
  }
  if (compressed && loaded === undefined) {
    return <LazyNotice onLoad={() => void load()} loading={loading} error={error} />;
  }

  const effective = compressed ? loaded : value;
  let pretty = '';
  try {
    pretty = JSON.stringify(effective, null, 2);
  } catch {
    pretty = String(effective);
  }
  // 太长的截断，别把整个网页正文塞进 DOM
  const cut = pretty.length > 8000;
  const shown = cut ? `${pretty.slice(0, 8000)}\n…（还有 ${pretty.length - 8000} 字符，已截断）` : pretty;
  return (
    <div className={styles.raw}>
      <button className={styles.rawToggle} onClick={() => setOpen((v) => !v)}>
        {open ? '收起原始返回' : '原始返回'}
      </button>
      {open && <pre className={styles.rawBody}>{shown}</pre>}
    </div>
  );

  async function load(): Promise<void> {
    if (loading || loaded !== undefined) return;
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(`/api/messages/${encodeURIComponent(messageId)}?full=1&chatId=${encodeURIComponent(chatId)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { message?: { body?: { toolResult?: unknown } } };
      setLoaded(j?.message?.body?.toolResult ?? null);
    } catch (e) {
      setError((e as Error).message || '拉取失败');
    } finally {
      setLoading(false);
    }
  }
}

/** 「这条是压缩过的，点开才拉全文」——三态：可点 / 加载中 / 失败可重试 */
function LazyNotice({ onLoad, loading, error }: { onLoad: () => void; loading: boolean; error: string | null }) {
  return (
    <div className={styles.raw}>
      <button className={styles.rawToggle} onClick={onLoad} disabled={loading}>
        {loading ? '正在拉取原始返回…' : error ? `拉取失败（${error}）· 点这里重试` : '原始返回（点开加载）'}
      </button>
    </div>
  );
}
