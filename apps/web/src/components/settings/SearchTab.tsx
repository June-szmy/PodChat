//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「搜索」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import styles from '../Settings.module.css';

export function SearchTab({ onSaved }: { onSaved?: () => void } = {}) {
  const providers = useStore((s) => s.providers);
  const [data, setData] = useState<Awaited<ReturnType<typeof api.search>> | null>(null);
  const [msg, setMsg] = useState('');
  const [q, setQ] = useState('DeepSeek V4.1 发布');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<null | { ok: boolean; ms?: number; cost?: number; n?: number; error?: string; top?: { title?: string; url?: string; date?: string | null; authority?: number }[] }>(null);

  const load = async () => {
    try {
      setData(await api.search());
    } catch (e) {
      setMsg(`读取失败：${(e as Error).message}`);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  async function save(patch: Record<string, unknown>) {
    try {
      await api.saveSearch(patch);
      await load();
      onSaved?.();
      setMsg('已保存');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function runTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.testSearch(q.trim());
      setTestResult({ ok: true, ms: r.ms, cost: r.cost, n: r.results.length, top: r.results.slice(0, 3) });
    } catch (e) {
      const err = e as Error & { body?: { error?: string } };
      setTestResult({ ok: false, error: err.body?.error ?? err.message });
    } finally {
      setTesting(false);
    }
  }

  const c = data?.config;

  return (
    <div>
      <div className={styles.sectionTitle}>联网搜索</div>
      <p className={styles.note}>
        给 agent 加一个 <code>web_search</code> 工具，它不确定的事会自己去查，回答时带 URL。
        <br />
        <b>搜索能力在服务端执行，跟会话模型是哪家无关</b> —— qwen、kimi、本地 ollama 都能用，只要它会 tool calling。
        这里选的是「谁来搜」，不是「谁来看」。
      </p>

      <div className={styles.row2}>
        <label className={styles.keyMask}>
          <input type="checkbox" checked={!!c?.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /> 启用联网搜索
        </label>
        <span className={styles.badge} style={{ color: data?.searchReady ? 'var(--accent)' : undefined }}>
          {data?.searchReady ? '已就绪' : '未就绪'}
        </span>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        用哪条 key 去搜
      </div>
      <select
        value={c?.provider_id ?? ''}
        onChange={(e) => void save({ provider_id: e.target.value || null })}
        className={styles.input}
      >
        <option value="">（选择供应商）</option>
        {providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}（{p.kind}）
          </option>
        ))}
      </select>
      {c?.provider_id && data && !data.isDeepSeek && (
        <p className={styles.note} style={{ color: '#e0a33e' }}>
          ⚠ 这条 provider 不是 DeepSeek 的端点。目前只有 DeepSeek 提供 <code>/v1/tools/search</code>，
          换成别家的话搜索会失败——搜索执行方和会话模型是两件独立的事，这里必须是 DeepSeek。
        </p>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        行为
      </div>
      <div className={styles.row2}>
        <label className={styles.keyMask}>
          单次返回
          <input
            type="number"
            min={1}
            max={50}
            value={c?.maxResults ?? 5}
            onChange={(e) => void save({ maxResults: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          条
        </label>
        <label className={styles.keyMask}>
          每轮最多搜
          <input
            type="number"
            min={1}
            max={10}
            value={c?.maxCallsPerTurn ?? 3}
            onChange={(e) => void save({ maxCallsPerTurn: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          次
        </label>
        <label className={styles.keyMask}>
          单次超时
          <input
            type="number"
            min={3}
            max={120}
            value={Math.round((c?.timeoutMs ?? 20000) / 1000)}
            onChange={(e) => void save({ timeoutMs: Math.min(120, Math.max(3, Math.round(Number(e.target.value) || 20))) * 1000 })}
            className={styles.input}
            style={{ width: 70 }}
          />
          秒
        </label>
      </div>
      <label className={styles.keyMask} style={{ marginTop: 8 }}>
        <input type="checkbox" checked={!!c?.needContent} onChange={(e) => void save({ needContent: e.target.checked })} />
        同时取网页正文（更准，但更烧 token —— 搜索本身的钱不变）
      </label>
      <p className={styles.note}>
        按成功请求次数计费：<b>每 1000 次 ¥5</b>（失败和空结果不计费）。一轮最多搜几次是防跑飞的闸，
        超出的调用会返回错误给模型，让它基于已有信息回答。
      </p>

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        网页抓取方式
      </div>
      <p className={styles.note}>
        模型抓一个链接读正文时（<code>web_fetch</code>）走哪条路：
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
        <label className={styles.keyMask}>
          <input
            type="radio"
            name="fetchMode"
            checked={(c?.fetchMode ?? 'api') === 'api'}
            onChange={() => void save({ fetchMode: 'api' })}
          />{' '}
          走搜索 Provider 的 <code>/tools/fetch</code>（按次计费）
        </label>
        <label className={styles.keyMask}>
          <input
            type="radio"
            name="fetchMode"
            checked={c?.fetchMode === 'local'}
            onChange={() => void save({ fetchMode: 'local' })}
          />{' '}
          本地直连（0 元，记 cost_ledger）
        </label>
      </div>
      {c?.fetchMode === 'local' && (
        <div style={{ marginTop: 8 }}>
          <div className={styles.row2}>
            <span className={styles.badge} style={{ color: data?.fetchReady ? 'var(--accent)' : undefined }}>
              抓取{data?.fetchReady ? '已就绪' : '未就绪'}
            </span>
            <span className={styles.note} style={{ marginTop: 0 }}>
              {data?.fetchReady
                ? '本地模式不需要搜索 Provider。'
                : '本地模式不需要搜索 Provider：先勾选上面的「启用联网搜索」即可。'}
            </span>
          </div>
          {data?.fetchViaProxy && (
            <p className={styles.note} style={{ color: '#e0a33e' }}>
              ⚠ 经代理抓取时，域名防内网依赖代理侧出站规则，本机仍硬拒显式私网 IP。
            </p>
          )}
          <label className={styles.keyMask} style={{ display: 'block', marginTop: 8 }}>
            <input
              type="checkbox"
              checked={!!c?.localFetchForceDirect}
              onChange={(e) => void save({ localFetchForceDirect: e.target.checked })}
            />{' '}
            本地抓取强制直连
          </label>
          <p className={styles.note}>
            勾上后每一跳都由本机做公网 DNS 校验（不吃全局代理）；不勾则可能经代理抓取，域名解析的防内网要靠代理侧的出站规则。
          </p>
        </div>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        试搜一次
      </div>
      <div className={styles.row2}>
        <input value={q} onChange={(e) => setQ(e.target.value)} className={styles.input} placeholder="搜什么？" />
        <button className={styles.primaryButton} onClick={() => void runTest()} disabled={testing || !q.trim()}>
          {testing ? '搜…' : '测试'}
        </button>
      </div>
      {testResult && (
        <div className={styles.note} style={{ marginTop: 8 }}>
          {testResult.ok ? (
            <>
              <div>
                ✓ {testResult.n} 条 / {testResult.ms}ms / ¥{(testResult.cost ?? 0).toFixed(4)}
              </div>
              {testResult.top?.map((r, i) => (
                <div key={i} style={{ marginTop: 6 }}>
                  {i + 1}. {r.title}
                  <br />
                  <span style={{ color: 'var(--text-dim)' }}>{r.url}</span>
                  <br />
                  <span style={{ color: 'var(--text-dim)' }}>
                    {r.date ? String(r.date).slice(0, 10) : '时间未知'} · 权威分 {r.authority ?? '?'}
                  </span>
                </div>
              ))}
            </>
          ) : (
            <span style={{ color: '#e0a33e' }}>✗ {testResult.error}</span>
          )}
        </div>
      )}

      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </div>
  );
}
