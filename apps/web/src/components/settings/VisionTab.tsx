//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「识图」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { invalidateVisionMode } from '../../lib/visionState.ts';
import styles from '../Settings.module.css';
import { money } from './shared.tsx';

export function VisionTab({ onSaved }: { onSaved?: () => void } = {}) {
  const providers = useStore((s) => s.providers);
  const [cfg, setCfg] = useState<Awaited<ReturnType<typeof api.vision>> | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(false);

  const load = async () => {
    try {
      setCfg(await api.vision());
    } catch (e) {
      setMsg(`读取失败：${(e as Error).message}`);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  // 选中 provider 后拉它的模型清单
  useEffect(() => {
    const pid = cfg?.config.provider_id;
    if (!pid) {
      setModels([]);
      return;
    }
    void api
      .providerModels(pid)
      .then((r) => setModels(r.models ?? []))
      .catch(() => setModels([]));
  }, [cfg?.config.provider_id]);

  async function save(patch: Record<string, unknown>) {
    setLoading(true);
    setMsg('');
    try {
      const r = await api.saveVision(patch);
      if (typeof r.config?.gifMaxFrames === 'number') {
        useStore.getState().setGifExtract({ maxFrames: r.config.gifMaxFrames });
      }
      await load();
      onSaved?.();
      setMsg(r.ready ? '已保存（识图已启用）' : '已保存（当前还不可用：要选 provider + model 并勾上启用）');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  const c = cfg?.config;

  const [precheck, setPrecheck] = useState<{ name: string; effective: string; fallback: string | null }[]>([]);
  const [precheckMsg, setPrecheckMsg] = useState('');

  async function pickMode(mode: 'off' | 'vlm' | 'self' | 'both') {
    setLoading(true);
    setMsg('');
    try {
      await api.saveVision({ mode });
      // ★ v0.21.3：气泡按当前档位决定要不要显示「识图中…」——档变了要立刻作废缓存
      invalidateVisionMode(mode);
      await load();
      onSaved?.();
      setMsg('已保存（下一轮生效）');
      if (mode === 'self' || mode === 'both') {
        try {
          const r = await api.visionPrecheck(mode);
          setPrecheck(r.agents);
          setPrecheckMsg(
            r.agents.length
              ? `注意：这 ${r.agents.length} 个 agent 会回退（模型不支持视觉 / 未知 / adapter 不发图），实际看的是描述或占位。`
              : '预检通过：本群所有 agent 都能自己看原图。',
          );
        } catch {
          setPrecheck([]);
          setPrecheckMsg('');
        }
      } else {
        setPrecheck([]);
        setPrecheckMsg('');
      }
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  const mode = c?.mode ?? 'off';
  const MODES: { value: 'off' | 'vlm' | 'self' | 'both'; label: string; hint: string }[] = [
    { value: 'off', label: '关闭', hint: '不跑 VLM、也不带原图，占位「识图已关闭」' },
    { value: 'vlm', label: 'VLM 描述', hint: '发图后先让识图模型看一眼，写回文本给所有 agent（现状）' },
    { value: 'self', label: 'agent 自己看', hint: '能看图的模型直接看原图；看不了的才懒跑 VLM 描述' },
    { value: 'both', label: '两者共用', hint: '描述 + 原图都给；冲突以原图为准' },
  ];

  return (
    <div>
      <div className={styles.sectionTitle}>识图（四档）</div>
      <p className={styles.note}>
        <b>全局一档</b>，影响所有 agent 的下一轮。图活在「发图那一轮 + 紧接着的一轮」，之后滚掉（不补识历史）。
        原图只会发给<b>发言 agent 的 provider</b>——开了 self / both 之后，每个 agent 的供应商都会看到图。
        <br />
        <b>self / both 依赖模型「能看图」</b>：模型要勾 supports_vision，且 adapter 会发 image part；否则会回退（见下）。
      </p>

      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8 }}>
        {MODES.map((m) => (
          <label key={m.value} className={styles.keyMask} title={m.hint}>
            <input type="radio" checked={mode === m.value} onChange={() => void pickMode(m.value)} /> {m.label}
          </label>
        ))}
        <span className={cfg?.ready ? styles.badge : styles.badge} style={{ color: cfg?.ready ? 'var(--accent)' : undefined }}>
          {cfg?.ready ? 'VLM 已就绪' : 'VLM 未就绪'}
        </span>
      </div>
      <p className={styles.note}>{MODES.find((m) => m.value === mode)?.hint}</p>
      {precheckMsg && (
        <p className={styles.note} style={{ color: 'var(--danger, #c33)' }}>
          {precheckMsg}
          {precheck.map((a) => `${a.name} → ${a.effective}${a.fallback ? `（${a.fallback}）` : ''}`).join('；')}
        </p>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        识图模型
      </div>
      <div className={styles.row2}>
        <select
          value={c?.provider_id ?? ''}
          onChange={(e) => void save({ provider_id: e.target.value || null, model_id: null })}
          className={styles.input}
        >
          <option value="">（选择供应商）</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}（{p.kind}）
            </option>
          ))}
        </select>
        <select value={c?.model_id ?? ''} onChange={(e) => void save({ model_id: e.target.value || null })} className={styles.input}>
          <option value="">（选择模型）</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          {/* 模型清单拉不到时，允许手填 */}
          {c?.model_id && !models.includes(c.model_id) && <option value={c.model_id}>{c.model_id}（手填）</option>}
        </select>
      </div>
      <p className={styles.note}>
        没有模型清单时（比如兼容端点不实现 <code>/v1/models</code>），可以直接在设置页填模型名，或者先用「连接与网络」页的「测试」按钮。
      </p>

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        行为
      </div>
      <div className={styles.row2}>
        <label className={styles.keyMask}>
          每轮最多识
          <input
            type="number"
            min={cfg?.limits.maxPerTurnMin ?? 1}
            max={cfg?.limits.maxPerTurnMax ?? 50}
            value={c?.maxPerTurn ?? 3}
            onChange={(e) => void save({ maxPerTurn: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          张
        </label>
        <label className={styles.keyMask}>
          每轮最多带
          <input
            type="number"
            min={cfg?.limits.inlinePerTurnMin ?? 1}
            max={cfg?.limits.inlinePerTurnMax ?? 50}
            value={c?.inlinePerTurn ?? 4}
            onChange={(e) => void save({ inlinePerTurn: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          张原图
        </label>
        <label className={styles.keyMask}>
          超时
          <input
            type="number"
            min={Math.round((cfg?.limits.timeoutMsMin ?? 3000) / 1000)}
            max={Math.round((cfg?.limits.timeoutMsMax ?? 300000) / 1000)}
            value={Math.round((c?.timeoutMs ?? 30000) / 1000)}
            onChange={(e) => void save({ timeoutMs: Number(e.target.value) * 1000 })}
            className={styles.input}
            style={{ width: 70 }}
          />
          秒
        </label>
      </div>
      {/**
       * ★ v0.21.14：图「活几轮」的窗口。
       *   以前这是写死的「当前轮 + 上一轮」，用户没法调；而长尾场景其实是
       *   「过了几轮才想起来追问」—— 那时只能靠 `view_image` 重看。
       *   ★ 只影响**选图窗口**，不影响摘要锚点（锚点永远由摘要自己定）。
       */}
      <div className={styles.row2} style={{ marginTop: 8 }}>
        <label className={styles.keyMask} title="图能活几个 user 轮。默认 1 = 当前轮 + 上一轮（和以前一样）">
          图活
          <select
            value={c?.windowTurns ?? 1}
            onChange={(e) => void save({ windowTurns: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 145 }}
          >
            <option value={0}>只看当前轮</option>
            <option value={1}>当前 + 上一轮</option>
            <option value={2}>当前 + 前 2 轮</option>
            <option value={3}>当前 + 前 3 轮</option>
            <option value={4}>当前 + 前 4 轮</option>
            <option value={5}>当前 + 前 5 轮</option>
          </select>
        </label>
        <label className={styles.keyMask} title="按画面变化自动省帧，单张 4×3 最多 12 帧，最多 5 张拼图">
          动态 GIF 最大抽帧数
          <select
            value={c?.gifMaxFrames ?? 36}
            onChange={(e) => void save({ gifMaxFrames: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 155 }}
          >
            {(cfg?.limits.gifMaxFramesAllowed ?? [12, 24, 36, 48, 60]).map((n) => (
              <option key={n} value={n}>
                {n} 帧（{Math.round(n / 12)} 页{n === 36 ? '，默认' : ''}）
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className={styles.note}>
        窗口只影响<b>带不带原图</b>：滑出窗口的图会在上下文里留一行占位（不再静默），要看就重新发一次。
        窗口调大每轮会多花 token —— 一张图按 1200 token 估。
      </p>
      <p className={styles.note}>
        「每轮最多识」是主动跑 VLM 的额度（默认 3，1~50）；「最多带原图」是 self/both 透传的额度（默认 4，1~50）。
        单张 &gt; 20 MiB、总字节 &gt; 64 MiB（base64 后）、或格式不支持（HEIC）的图不会带原图，会改用识图描述兜底。
        动态 GIF 按画面变化自动省帧并合成 4×3 拼图（单张最多 12 帧，默认 36 帧 / 3 页，硬顶 60 帧 / 5 页）；静图或旧浏览器静默退回单图识别。
      </p>

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        提示词
      </div>
      <textarea
        className={styles.textarea}
        rows={5}
        value={c?.prompt ?? ''}
        placeholder={cfg?.defaultPrompt ?? ''}
        onChange={(e) => setCfg((prev) => (prev ? { ...prev, config: { ...prev.config, prompt: e.target.value } } : prev))}
      />
      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void save({ prompt: c?.prompt ?? '' })} disabled={loading}>
          保存提示词
        </button>
        <span className={styles.note}>留空就用内置的（三条规则：看不清就说看不清 / 简短 / 有文字先抄原文）</span>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        缓存
      </div>
      <p className={styles.note}>
        同一张图（同一内容哈希）+ 同一个模型，只花一次钱。缓存键里带模型名，
        <b>换了识图模型会重新看一遍</b>（不然旧描述会永远卡在那儿）。识别失败的<b>不入缓存</b>，下次还会重试。
      </p>
      <div className={styles.row2}>
        <span className={styles.keyMask}>
          已缓存 {cfg?.cache.entries ?? 0} 张 · 命中 {cfg?.cache.hits ?? 0} 次 · 累计 {money(cfg?.cache.cost ?? 0)}
        </span>
        <button
          className={styles.smallButton}
          onClick={async () => {
            await api.clearVisionCache().catch(() => undefined);
            await load();
            setMsg('缓存已清空');
          }}
        >
          清空缓存
        </button>
      </div>
      <div className={styles.row2}>
        <label className={styles.keyMask}>
          最多保留
          <input
            type="number"
            min={1}
            max={5000}
            value={c?.cacheLimit ?? 500}
            onChange={(e) => void save({ cacheLimit: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 90 }}
          />
          张（满了删最旧）
        </label>
      </div>

      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </div>
  );
}

/**
 * 联网搜索设置（DESIGN §23，v0.8）。
 *
 * 只选「用哪条 provider 的 key 打 DeepSeek 的 tools API」——不新起凭据。
 * 关键点要在 UI 上说清：**搜索能力属于服务端，跟会话模型是哪家无关**，
 * 所以这里选的是「谁来搜」，不是「谁来看」。
 */
