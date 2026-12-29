//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「上限」与「工具预算」两张卡
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import {
  CORE_LIMIT_DEFAULTS,
  CORE_LIMIT_PERSONA_MIN,
  CORE_LIMIT_SINGLE_MAX,
  CORE_LIMIT_TOTAL_MAX,
  validateCoreLimits,
} from '../../lib/corelimits.ts';
import { useStore } from '../../lib/store.ts';
import styles from '../Settings.module.css';

export function GlobalLimitsCard() {
  const [sec, setSec] = useState('');
  const [defaultMs, setDefaultMs] = useState(60000);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  /** ★ v1.5：true = 后台三个调用**不带** temperature */
  const [bgOff, setBgOff] = useState(false);
  const [bgMsg, setBgMsg] = useState('');

  useEffect(() => {
    api
      .limits()
      .then((r) => {
        setDefaultMs(r.defaultTurnTimeoutMs);
        setSec(r.turnTimeoutMs > 0 ? String(Math.round(r.turnTimeoutMs / 1000)) : '');
        setBgOff(!r.backgroundTemperature);
      })
      .catch(() => setMsg('读不到当前设置'));
  }, []);

  async function saveBgTemp(send: boolean) {
    setBgMsg('');
    try {
      const r = await api.setBackgroundTemperature(send);
      setBgOff(!r.backgroundTemperature);
      setBgMsg(r.backgroundTemperature ? '已保存：后台调用带 temperature' : '已保存：后台调用不带 temperature（下一次调用生效）');
    } catch (e) {
      setBgMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      const trimmed = sec.trim();
      // ★ 留空 = 0；只接受非负整数秒
      const seconds = trimmed === '' ? 0 : Number(trimmed);
      if (!Number.isFinite(seconds) || seconds < 0) {
        setMsg('填 0 或留空 = 不设超时；否则填秒数（≥1）');
        return;
      }
      const r = await api.setTurnTimeout(seconds === 0 ? 0 : Math.round(seconds * 1000));
      setSec(r.turnTimeoutMs > 0 ? String(Math.round(r.turnTimeoutMs / 1000)) : '');
      setMsg(r.turnTimeoutMs > 0 ? `已保存：${Math.round(r.turnTimeoutMs / 1000)} 秒（下一轮生效）` : '已保存：不设超时（下一轮生效）');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.formCard} style={{ marginBottom: 12 }}>
      <div className={styles.formTitle}>全局：一次回复最多等多久</div>
      <div className={styles.hint} style={{ padding: '0 0 8px' }}>
        默认 {Math.round(defaultMs / 1000)} 秒。到点会<strong>中断这一轮</strong>（已经吐出来的字保留），这一轮后面还没说话的人跳过。
        <strong>留空或填 0 = 不设超时</strong>：一直等到模型说完。
        ★ 注意刹车只保证「不再开新轮」，卡在流里的那一条要用气泡上的「停止」掐。
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          className={styles.input}
          style={{ width: 110 }}
          placeholder={`${Math.round(defaultMs / 1000)}（秒）`}
          value={sec}
          onChange={(e) => setSec(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
        />
        <span className={styles.hint}>秒</span>
        <button className={styles.smallButton} onClick={() => void save()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>

      {/* ★ v1.5：门控 / 摘要 / 反思这三个后台调用也带 temperature；有些上游模型不收这个字段 */}
      <label className={styles.checkboxRow} style={{ marginTop: 12 }}>
        <input
          type="checkbox"
          checked={!bgOff}
          onChange={(e) => void saveBgTemp(!e.target.checked)}
        />
        <span>
          后台调用（门控 / 摘要 / 反思）<strong>发送</strong> temperature
        </span>
      </label>
      <div className={styles.hint} style={{ padding: '4px 0 0' }}>
        取消勾选 = 三处后台调用都不带这个字段。有些上游模型（例如只收 temperature=1 或完全不吃这个参数的）
        收到它会直接 400，而且这部分失败是<strong>悄悄退到兜底</strong>的 —— 门控退安全值、摘要退原文，
        页面上看不出来，只有账单和摘要质量能感觉到。
      </div>
      {bgMsg && <div className={styles.saveMsg} style={{ marginTop: 6 }}>{bgMsg}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- 会话

/**
 * 工具预算卡（v0.14.10）：单次读 / 每 turn 读 / 工具轮数。
 *
 * ★ 三个数是同一根旋钮：v0.14 的 8KB / 64KB / 2 轮读不完长文档 ——
 *   一份 447 行 / 29KB 的规格，8KB 要 4 次、64KB 只够两次、2 轮压根不给第三次。
 * ★ 默认按实用给足（64KB / 128KB / 4 轮）；「省钱模式」一键回到 v0.14 口径。
 * ★ 截断补偿：本轮结果被截断时服务端会多给「轮数的一半」（4 轮 → 多 2 轮，只加一次），
 *   2026-11-23 起**没有运行时硬上限**了；这里只展示不配置。
 */

export function ToolBudgetCard() {
  const [kb, setKb] = useState('');
  const [turnKb, setTurnKb] = useState('');
  const [rounds, setRounds] = useState('');
  const [bonus, setBonus] = useState(2);
  /** ★ v0.21.8：运行时天花板（真跑多少）—— 和「能填多少」分开显示 */
  const [ceiling, setCeiling] = useState(64);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const fill = (b: ToolBudget) => {
    setKb(String(Math.round(b.readBytes / 1024)));
    setTurnKb(String(Math.round(b.turnReadBytes / 1024)));
    setRounds(String(b.toolRounds));
  };

  useEffect(() => {
    api
      .limits()
      .then((r) => {
        fill(r.budget);
        setBonus(r.truncationBonus);
        setCeiling(r.toolRoundCeiling ?? 64);
      })
      .catch(() => setMsg('读不到当前设置'));
  }, []);

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.setBudget({
        readBytes: Number(kb.trim()) * 1024,
        turnReadBytes: Number(turnKb.trim()) * 1024,
        toolRounds: Number(rounds.trim()),
      });
      fill(r.budget);
      setMsg('已保存（下一轮生效）');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function preset(kind: 'frugal' | 'default') {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.applyBudgetPreset(kind);
      fill(r.budget);
      setMsg(kind === 'frugal' ? '已切到省钱模式（下一轮生效）' : '已恢复默认（下一轮生效）');
    } catch (e) {
      setMsg(`失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.formCard} style={{ marginBottom: 12 }}>
      <div className={styles.formTitle}>全局：工具预算（读多少 / 几轮工具）</div>
      <div className={styles.hint} style={{ padding: '0 0 8px' }}>
        涨这三个数，agent 能一次读完更长的文档，但每轮更贵；调小则省钱、长文档要分几轮读。
        <strong>默认按实用给足</strong>（单次 64KB / 每轮 128KB / 4 轮）；「省钱模式」= 8KB / 64KB / 2 轮。
        结果被截断时服务端会多给 {bonus} 轮（= 工具轮数的一半，只加一次）。
        <br />
        {/* ★ v0.21.8：这句话以前写的是「没有硬上限」，但设置范围卡在 2~8 —— 用户填 10 被拒，前后对不上 */}
        工具轮数可填 <strong>2~64</strong>；实际一轮最多跑 <strong>{ceiling} 轮</strong>（基础轮数 + 截断补偿，到 {ceiling} 封顶）。
        一轮工具 = 一次模型调用，填太大时账单会很难看 —— 想清楚再调。
        预算真的用完时会明确告诉模型「别再调工具、直接回答」，不会静默吃掉工具调用。
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <label className={styles.field} style={{ width: 130 }}>
          <span className={styles.label}>单次读（KB）</span>
          <input className={styles.input} value={kb} onChange={(e) => setKb(e.target.value)} placeholder="64" />
        </label>
        <label className={styles.field} style={{ width: 130 }}>
          <span className={styles.label}>每轮读（KB）</span>
          <input className={styles.input} value={turnKb} onChange={(e) => setTurnKb(e.target.value)} placeholder="128" />
        </label>
        <label className={styles.field} style={{ width: 110 }}>
          <span className={styles.label}>工具轮数</span>
          <input className={styles.input} value={rounds} onChange={(e) => setRounds(e.target.value)} placeholder="4" />
        </label>
        <button className={styles.smallButton} onClick={() => void save()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </button>
        <button className={styles.smallButton} onClick={() => void preset('frugal')} disabled={busy}>
          省钱模式
        </button>
        <button className={styles.smallButton} onClick={() => void preset('default')} disabled={busy}>
          恢复默认
        </button>
      </div>
      {msg && <div className={styles.saveMsg} style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

/**
 * 人设与 L3 核心记忆字数上限卡（v1.20.2）：
 *   三项共享 8,000 字总控硬顶，单项上限 4,000；人设下限 1，relation / rules 填 0 禁用（保留存量）。
 */
export function CoreLimitsCard() {
  const coreLimits = useStore((s) => s.coreLimits);
  const saveCoreLimits = useStore((s) => s.saveCoreLimits);
  const [persona, setPersona] = useState(String(coreLimits.persona));
  const [relation, setRelation] = useState(String(coreLimits.relation));
  const [rules, setRules] = useState(String(coreLimits.rules));
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPersona(String(coreLimits.persona));
    setRelation(String(coreLimits.relation));
    setRules(String(coreLimits.rules));
  }, [coreLimits.persona, coreLimits.relation, coreLimits.rules]);

  const parseNum = (v: string): number => {
    const t = v.trim();
    if (t === '') return Number.NaN;
    return Number(t);
  };

  const validation = useMemo(
    () =>
      validateCoreLimits({
        persona: parseNum(persona),
        relation: parseNum(relation),
        rules: parseNum(rules),
      }),
    [persona, relation, rules],
  );

  async function save() {
    if (!validation.ok) {
      setMsg(validation.error ?? '请检查输入值');
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      const r = await saveCoreLimits({
        persona: parseNum(persona),
        relation: parseNum(relation),
        rules: parseNum(rules),
      });
      setMsg(`已保存（人设 ${r.limits.persona} / 关系沉淀 ${r.limits.relation} / 纠偏守则 ${r.limits.rules}，下一轮生效）`);
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function resetDefaults() {
    setBusy(true);
    setMsg('');
    try {
      const r = await saveCoreLimits({ reset: true });
      setMsg(`已恢复默认（${r.limits.persona} / ${r.limits.relation} / ${r.limits.rules}，下一轮生效）`);
    } catch (e) {
      setMsg(`恢复默认失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.formCard} style={{ marginBottom: 12 }}>
      <div className={styles.formTitle}>全局：人设与 L3 核心记忆字数上限</div>
      <div className={styles.hint} style={{ padding: '0 0 8px' }}>
        默认 {CORE_LIMIT_DEFAULTS.persona} / {CORE_LIMIT_DEFAULTS.relation} / {CORE_LIMIT_DEFAULTS.rules} 字；
        单项上限 {CORE_LIMIT_SINGLE_MAX} 字，三项合计硬上限 <strong>{CORE_LIMIT_TOTAL_MAX} 字</strong>。
        关系沉淀（relation）或纠偏守则（rules）<strong>填 0 表示禁用</strong>（不注入上下文且不可写入，保留既有存量与历史，调回 &gt;0 立即恢复）；
        人设下限 {CORE_LIMIT_PERSONA_MIN} 字，不可为 0。
      </div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
        <label className={styles.field} style={{ width: 130 }}>
          <span className={styles.label}>人设（{CORE_LIMIT_PERSONA_MIN}~{CORE_LIMIT_SINGLE_MAX}）</span>
          <input
            className={styles.input}
            type="number"
            min={CORE_LIMIT_PERSONA_MIN}
            max={CORE_LIMIT_SINGLE_MAX}
            value={persona}
            onChange={(e) => setPersona(e.target.value)}
          />
        </label>
        <label className={styles.field} style={{ width: 145 }}>
          <span className={styles.label}>关系沉淀（0~{CORE_LIMIT_SINGLE_MAX}）</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={CORE_LIMIT_SINGLE_MAX}
            value={relation}
            onChange={(e) => setRelation(e.target.value)}
          />
        </label>
        <label className={styles.field} style={{ width: 145 }}>
          <span className={styles.label}>纠偏守则（0~{CORE_LIMIT_SINGLE_MAX}）</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={CORE_LIMIT_SINGLE_MAX}
            value={rules}
            onChange={(e) => setRules(e.target.value)}
          />
        </label>
        <button className={styles.smallButton} onClick={() => void save()} disabled={busy || !validation.ok}>
          {busy ? '保存中…' : '保存'}
        </button>
        <button className={styles.smallButton} onClick={() => void resetDefaults()} disabled={busy}>
          恢复默认
        </button>
      </div>
      <div
        className={validation.ok ? styles.hint : styles.warn}
        style={{ marginTop: 6 }}
      >
        当前合计 {validation.total} / {CORE_LIMIT_TOTAL_MAX} 字
        {!validation.ok && validation.error ? `（${validation.error}）` : ''}
      </div>
      {msg && <div className={styles.saveMsg} style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- 会话

