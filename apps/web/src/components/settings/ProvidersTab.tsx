//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「供应商」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto, type ProxyPublicConfig } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
import styles from '../Settings.module.css';
import { BASE_URL_PRESETS, PROVIDER_KINDS, refreshStore, emptyProvider } from './shared.tsx';
import type { ProviderDraft } from './shared.tsx';
import { ProxyFields, proxyFormFromPublic, proxyInputFromForm } from './ProxyFields.tsx';
import type { ProxyFormState } from './ProxyFields.tsx';

export function ProvidersTab() {
  const providers = useStore((s) => s.providers);
  const locked = useStore((s) => s.locked);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [proxyDraft, setProxyDraft] = useState<ProxyFormState | null>(null);
  const [proxyConfigs, setProxyConfigs] = useState<Record<string, ProxyPublicConfig>>({});
  const [proxyMsg, setProxyMsg] = useState('');
  const [proxyBusy, setProxyBusy] = useState(false);
  const [testing, setTesting] = useState<Record<string, string>>({});
  const [models, setModels] = useState<Record<string, string[]>>({});
  const [ollama, setOllama] = useState<{ ok: boolean; detail: string; models?: string[] } | null>(null);
  const [msg, setMsg] = useState('');

  const loadProxyConfig = useCallback(async () => {
    try {
      const r = await api.getProxyConfig();
      setProxyConfigs(r.providers);
    } catch {
      /* 读不到代理配置时，卡片不显示覆盖标记；不阻塞供应商页 */
    }
  }, []);

  useEffect(() => {
    void loadProxyConfig();
  }, [loadProxyConfig]);

  function openEdit(p: Provider) {
    const ex = parseExtra(p.extra_json);
    setDraft({
      id: p.id,
      label: p.label,
      kind: p.kind,
      base_url: p.base_url,
      api_key: '',
      residueRecover: ex.residueRecover === true,
      extraBase: ex,
    });
    setProxyDraft(proxyFormFromPublic(proxyConfigs[p.id]));
    setProxyMsg('');
    setMsg('');
  }

  async function test(p: Provider) {
    setTesting((t) => ({ ...t, [p.id]: '测试中…' }));
    try {
      const r = await api.testProvider(p.id);
      setTesting((t) => ({ ...t, [p.id]: `${r.ok ? '✓' : '✗'} ${r.detail}` }));
      if (r.models) setModels((m) => ({ ...m, [p.id]: r.models! }));
    } catch (e) {
      setTesting((t) => ({ ...t, [p.id]: `✗ ${(e as Error).message}` }));
    }
  }

  const parseExtra = (raw: string | null | undefined): Record<string, unknown> => {
    if (!raw) return {};
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  async function save() {
    if (!draft) return;
    if (!draft.label.trim() || !draft.base_url.trim()) {
      setMsg('名称和 Base URL 必填');
      return;
    }
    if (draft.id && proxyDraft && !!proxyDraft.username !== !!proxyDraft.password) {
      setMsg('代理用户名和密码要同时填写');
      return;
    }
    setMsg('');
    const nextExtra: Record<string, unknown> = { ...(draft.extraBase ?? {}) };
    if (draft.residueRecover) nextExtra.residueRecover = true;
    else delete nextExtra.residueRecover;
    const hasExtraKeys = Object.keys(nextExtra).length > 0;
    try {
      if (draft.id) {
        await api.updateProvider(draft.id, {
          label: draft.label.trim(),
          kind: draft.kind,
          base_url: draft.base_url.trim(),
          extra: nextExtra,
          ...(draft.api_key.trim() ? { api_key: draft.api_key.trim() } : {}),
        });
        if (proxyDraft) {
          setProxyBusy(true);
          try {
            await api.putProviderProxy(draft.id, proxyInputFromForm(proxyDraft));
          } finally {
            setProxyBusy(false);
          }
        }
      } else {
        await api.createProvider({
          label: draft.label.trim(),
          kind: draft.kind,
          base_url: draft.base_url.trim(),
          ...(hasExtraKeys ? { extra: nextExtra } : {}),
          ...(draft.api_key.trim() ? { api_key: draft.api_key.trim() } : {}),
        });
      }
      await refreshStore();
      await loadProxyConfig();
      setDraft(null);
      setProxyDraft(null);
      setProxyMsg('');
      setMsg('');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function remove(p: Provider) {
    if (!window.confirm(`删除供应商「${p.label}」？\n用到它的 agent 会失去模型来源。`)) return;
    try {
      await api.deleteProvider(p.id);
      await refreshStore();
      await loadProxyConfig();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  const baseUrlPlaceholder =
    draft?.kind === 'anthropic'
      ? 'https://api.anthropic.com'
      : draft?.kind === 'gemini'
        ? 'https://generativelanguage.googleapis.com/v1beta'
        : draft?.kind === 'ollama'
          ? 'http://127.0.0.1:11434'
          : 'https://api.deepseek.com/v1';

  const apiKeyPlaceholder =
    draft?.kind === 'anthropic'
      ? 'sk-ant-...'
      : draft?.kind === 'gemini'
        ? 'AIza...'
        : draft?.kind === 'ollama'
          ? '可留空'
          : 'sk-...';

  const geminiOpenAiWarn =
    draft?.kind === 'gemini' &&
    (/\/openai(\/chat\/completions)?\/?$/i.test(draft.base_url.trim()) ||
      /\/endpoints\/openapi(\/chat\/completions)?\/?$/i.test(draft.base_url.trim()));

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>供应商</span>
        <button
          className={styles.primaryButton}
          onClick={() => {
            setDraft(emptyProvider());
            setProxyDraft(null);
            setProxyMsg('');
            setMsg('');
          }}
        >
          + 新增供应商
        </button>
      </div>

      {msg && <p className={styles.saveMsg}>{msg}</p>}

      {draft && (
        <div className={styles.formCard}>
          <div className={styles.formTitle}>{draft.id ? '编辑供应商' : '新增供应商'}</div>

          <div className={styles.row2}>
            <label className={styles.field}>
              <span className={styles.label}>名称</span>
              <input
                className={styles.input}
                value={draft.label}
                placeholder="比如：DeepSeek 官方"
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                autoFocus
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>类型</span>
              <select className={styles.input} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                {PROVIDER_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className={styles.field}>
            <span className={styles.label}>Base URL</span>
            <input
              className={styles.input}
              value={draft.base_url}
              placeholder={baseUrlPlaceholder}
              onChange={(e) => setDraft({ ...draft, base_url: e.target.value })}
            />
          </label>
          {geminiOpenAiWarn && (
            <div className={styles.note} style={{ color: '#e0a33e', marginTop: 6 }}>
              ⚠ 当前 Base URL 指向 OpenAI 兼容路径（<code>/openai</code>）。使用原生 Gemini 请改用{' '}
              <code>https://generativelanguage.googleapis.com/v1beta</code>，或将供应商类型切换为 <code>openai-compat</code>。
              <div style={{ marginTop: 6, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={styles.smallButton}
                  onClick={() => setDraft({ ...draft, base_url: 'https://generativelanguage.googleapis.com/v1beta' })}
                >
                  改为原生 v1beta 地址
                </button>
                <button
                  type="button"
                  className={styles.smallButton}
                  onClick={() => setDraft({ ...draft, kind: 'openai-compat' })}
                >
                  类型切换为 openai-compat
                </button>
              </div>
            </div>
          )}
          <div className={styles.quickFill}>
            <span className={styles.quickLabel}>快填：</span>
            {BASE_URL_PRESETS.map((b) => (
              <button
                key={b.label}
                className={styles.chip}
                onClick={() =>
                  setDraft({ ...draft, kind: b.kind ?? draft.kind, base_url: b.url, model_hint: b.model, label: draft.label || b.label })
                }
              >
                {b.label}
              </button>
            ))}
          </div>

          <label className={styles.field}>
            <span className={styles.label}>
              API Key
              {draft.id && <span className={styles.labelHint}>（留空 = 不改动现有 key）</span>}
            </span>
            <input
              className={styles.input}
              type="password"
              value={draft.api_key}
              placeholder={apiKeyPlaceholder}
              onChange={(e) => setDraft({ ...draft, api_key: e.target.value })}
            />
          </label>
          <p className={styles.hint}>key 会用 AES-256-GCM 加密后存库，界面上只显示打码，日志里不会出现明文。</p>

          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={draft.residueRecover}
              onChange={(e) => setDraft({ ...draft, residueRecover: e.target.checked })}
            />
            <span>尝试恢复工具调用残渣（仅只读工具，供不规范中转使用）</span>
          </label>
          <p className={styles.hint}>
            默认关闭。开启后，若中转未解析原生 tool_calls 而把 GLM 工具模板吐进正文，服务端仅自动恢复 L0 零费只读工具并走文本回灌。
          </p>

          {draft.id && proxyDraft ? (
            <div style={{ marginTop: 14 }}>
              <div className={styles.formTitle}>代理覆盖</div>
              <ProxyFields
                form={proxyDraft}
                onChange={setProxyDraft}
                locked={locked}
                modeLabels={{ inherit: '跟随全局', direct: '直连', proxy: '自定义代理' }}
              />
              {proxyMsg && <p className={styles.saveMsg}>{proxyMsg}</p>}
            </div>
          ) : (
            <p className={styles.hint}>代理覆盖：保存供应商后，在编辑表单里配置。</p>
          )}

          {draft.model_hint && (
            <p className={styles.hint}>
              常用模型：<code>{draft.model_hint}</code>（建 Agent 时填这个）
            </p>
          )}

          <div className={styles.row2}>
            <button className={styles.primaryButton} onClick={() => void save()} disabled={proxyBusy}>
              保存
            </button>
            <button className={styles.smallButton} onClick={() => setDraft(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      {providers.map((p) => (
        <div key={p.id} className={styles.providerCard}>
          <div className={styles.providerHead}>
            <span className={styles.providerName}>{p.label}</span>
            <span className={styles.badge}>{p.kind}</span>
            {proxyConfigs[p.id]?.mode === 'direct' && <span className={styles.badge}>代理：直连</span>}
            {proxyConfigs[p.id]?.mode === 'proxy' && <span className={styles.badge}>代理：自定义</span>}
            {parseExtra(p.extra_json).residueRecover === true && <span className={styles.badge}>残渣恢复</span>}
            {p.has_key ? <span className={styles.keyMask}>{p.api_key_masked ?? '已配置'}</span> : <span className={styles.noKey}>无 key</span>}
          </div>
          <div className={styles.providerUrl}>{p.base_url}</div>
          <div className={styles.providerActions}>
            <button className={styles.smallButton} onClick={() => void test(p)}>
              测试连通
            </button>
            <button
              className={styles.smallButton}
              onClick={() => void api.providerModels(p.id).then((r) => setModels((m) => ({ ...m, [p.id]: r.models }))).catch((e) => setTesting((t) => ({ ...t, [p.id]: `✗ ${(e as Error).message}` })))}
            >
              拉模型列表
            </button>
            <button
              className={styles.smallButton}
              onClick={() => openEdit(p)}
            >
              编辑
            </button>
            <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void remove(p)}>
              删除
            </button>
          </div>
          {testing[p.id] && <div className={styles.testResult}>{testing[p.id]}</div>}
          {models[p.id] && models[p.id]!.length > 0 && (
            <div className={styles.modelList}>
              {models[p.id]!.slice(0, 16).map((m) => (
                <span key={m} className={styles.modelChip} title="点一下复制">
                  {m}
                </span>
              ))}
              {models[p.id]!.length > 16 && <span className={styles.modelChip}>+{models[p.id]!.length - 16}</span>}
            </div>
          )}
        </div>
      ))}

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        Ollama（测试路径）
      </div>
      <button
        className={styles.smallButton}
        onClick={() => void api.ollamaStatus().then(setOllama).catch((e) => setOllama({ ok: false, detail: (e as Error).message }))}
      >
        探测本机 Ollama
      </button>
      {ollama && (
        <div className={ollama.ok ? styles.testResult : styles.testError}>
          {ollama.ok ? '✓ ' : '✗ '}
          {ollama.detail}
        </div>
      )}
      <p className={styles.note}>
        产品默认路径是「填一个 API key」；Ollama 只作冒烟测试。P0 验收靠 mock provider，本机没装 Ollama 也不会卡住。
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- Agent
