//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「群规则」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。
// ★ 2026-12-31 v1.22.7（#7）：场景预设 + 基础区人话控件 + CollapsibleSection 高级微调 + 按 dirtyKeys 增量提交。

import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import type { ChatRules } from '../../lib/types.ts';
import {
  DISCUSSION_ROUNDS_MIN, DISCUSSION_ROUNDS_STEPPER_MAX, RULE_PRESETS,
  applyRulePreset, buildDiscussionRoundsPatch, buildSwitchToPooledPatch, detectRulePreset,
  isChainZeroBlocked, isCustomDiscussionCombo, readDiscussionRounds, reconcileDirtyKeysWithGuard,
  type RulePresetId,
} from '../../lib/groupRules.ts';
import { CollapsibleSection } from '../CollapsibleSection.tsx';
import styles from '../Settings.module.css';
import { refreshStore } from './shared.tsx';

export function RulesTab() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chats = useStore((s) => s.chats);
  /**
   * ★ 2026-12-01（六月）：群规则只列群聊。
   *   以前下拉里把私聊也列出来（标题写「私聊（dm）」），但 DM 没有「群规则」这回事，
   *   选中它只会让人以为在改群规则。DM 的说话策略走全局默认 / 内置默认，不在这里配。
   */
  const groups = useMemo(() => chats.filter((c) => c.kind === 'group'), [chats]);
  const [pick, setPick] = useState<string | null>(activeChatId);
  const chat = groups.find((c) => c.id === pick) ?? groups[0] ?? null;
  /** ★ 2026-12-01：本群独立配置 / 全局默认，共用下面同一份表单 */
  const [chatRulesState, setChatRulesState] = useState<ChatRules | null>(chat?.rules ?? null);
  const [globalRules, setGlobalRules] = useState<ChatRules | null>(null);
  const [scope, setScope] = useState<'chat' | 'global'>('chat');
  const [msg, setMsg] = useState('');
  /** ★ v1.22.7（#7）：折叠高级微调，默认收起（不写 SideRail 的 localStorage 键） */
  const [advancedOpen, setAdvancedOpen] = useState(false);
  /** ★ v1.22.7（#7）：按字段标脏增量提交 + 跨目标/在途代次守卫 */
  const [dirtyKeys, setDirtyKeys] = useState<Set<keyof ChatRules>>(() => new Set());
  const draftGenRef = useRef(0);
  const draftTargetRef = useRef<string>(chat?.id ?? '');
  const latestRulesRef = useRef<ChatRules | null>(chat?.rules ?? null);

  const editingGlobal = scope === 'global';
  const rules = editingGlobal ? globalRules : chatRulesState;
  const targetKey = editingGlobal ? 'global' : (chat?.id ?? pick ?? '');
  latestRulesRef.current = rules;

  useEffect(() => {
    draftGenRef.current += 1;
    draftTargetRef.current = chat?.id ?? '';
    setDirtyKeys(new Set());
    setChatRulesState(chat?.rules ?? null);
    latestRulesRef.current = chat?.rules ?? null;
    setMsg('');
    setScope('chat');
  }, [chat?.id]);

  // 同步同群实时刹车与模式字段，不覆写用户正在编辑的脏草稿字段
  useEffect(() => {
    if (!chat?.rules) return;
    setChatRulesState((prev) => {
      if (!prev || dirtyKeys.size === 0) return chat.rules;
      const { rules_mode, safe_mode, safe_mode_until, safe_mode_reason, safe_mode_at } = chat.rules;
      return { ...prev, rules_mode, safe_mode, safe_mode_until, safe_mode_reason, safe_mode_at };
    });
  }, [chat?.rules]);

  useEffect(() => {
    void api.globalRules().then((r) => setGlobalRules(r.rules)).catch(() => setGlobalRules(null));
  }, []);

  if (!chat) return <p className={styles.note}>还没有群聊。群规则只对群聊生效，先去「会话与表情」页建一个群。</p>;
  if (!rules) return <p className={styles.note}>全局规则加载中…</p>;

  const isInherit = !editingGlobal && (chatRulesState?.rules_mode ?? 'custom') === 'inherit';

  function switchScope(nextScope: 'chat' | 'global') {
    if (nextScope === scope) return;
    draftGenRef.current += 1;
    draftTargetRef.current = nextScope === 'global' ? 'global' : (chat?.id ?? '');
    setDirtyKeys(new Set());
    setScope(nextScope);
    setMsg('');
    if (nextScope === 'chat' && chat) {
      setChatRulesState(chat.rules);
      latestRulesRef.current = chat.rules;
    } else if (nextScope === 'global' && globalRules) {
      latestRulesRef.current = globalRules;
    }
  }

  function applyDraftPatch(patch: Partial<ChatRules>, keys?: (keyof ChatRules)[]) {
    const changed = keys ?? (Object.keys(patch) as (keyof ChatRules)[]);
    const updater = (prev: ChatRules | null) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      latestRulesRef.current = next;
      return next;
    };
    if (editingGlobal) setGlobalRules(updater);
    else setChatRulesState(updater);
    setDirtyKeys((prev) => {
      const next = new Set(prev);
      for (const k of changed) next.add(k);
      return next;
    });
  }

  function set<K extends keyof ChatRules>(k: K, v: ChatRules[K]) {
    applyDraftPatch({ [k]: v } as Partial<ChatRules>, [k]);
  }

  function writeDiscussionRounds(n: number) {
    const raw = buildDiscussionRoundsPatch(n);
    if (raw.auto_continue === false) applyDraftPatch({ auto_continue: false }, ['auto_continue']);
    else applyDraftPatch({ auto_continue: true, maxAutoTurns: raw.maxAutoTurns, poolBudget: raw.poolBudget }, ['auto_continue', 'maxAutoTurns', 'poolBudget']);
  }

  function handleSwitchToPooled() {
    if (!rules) return;
    const raw = buildSwitchToPooledPatch(rules);
    const patch: Partial<ChatRules> = { speak_policy: 'pooled' };
    const keys: (keyof ChatRules)[] = ['speak_policy'];
    if (raw.pool_size !== undefined) { patch.pool_size = raw.pool_size; keys.push('pool_size'); }
    if (raw.max_speakers_per_round !== undefined) { patch.max_speakers_per_round = raw.max_speakers_per_round; keys.push('max_speakers_per_round'); }
    applyDraftPatch(patch, keys);
  }

  function handleSelectPreset(presetId: Exclude<RulePresetId, 'custom'>) {
    if (!rules) return;
    const { next, changedKeys } = applyRulePreset(rules, presetId);
    if (editingGlobal) setGlobalRules(next);
    else setChatRulesState(next);
    latestRulesRef.current = next;
    setDirtyKeys((prev) => {
      const nextDirty = new Set(prev);
      for (const k of changedKeys) nextDirty.add(k);
      return nextDirty;
    });
  }

  async function save() {
    if (!rules || !chat) return;
    const forbidden = new Set<keyof ChatRules>(['safe_mode', 'safe_mode_until', 'safe_mode_reason', 'safe_mode_at']);
    const submittedSnapshot: Partial<ChatRules> = {};
    for (const k of dirtyKeys) {
      if (!forbidden.has(k)) (submittedSnapshot as Record<string, unknown>)[k] = rules[k];
    }
    if (Object.keys(submittedSnapshot).length === 0) {
      setMsg('没有需要保存的改动');
      return;
    }

    const reqGen = draftGenRef.current;
    const reqTargetKey = targetKey;
    const reconcileSaved = (fallbackRules: ChatRules, setter: typeof setGlobalRules) => {
      setDirtyKeys((prevDirty) => {
        const rec = reconcileDirtyKeysWithGuard(
          { targetKey: draftTargetRef.current, draftGen: draftGenRef.current },
          { targetKey: reqTargetKey, draftGen: reqGen },
          prevDirty,
          submittedSnapshot,
          latestRulesRef.current ?? fallbackRules,
        );
        if (rec.applied) {
          setter((cur) => (cur ? { ...cur, ...rec.confirmedPatch } : fallbackRules));
          return rec.nextDirtyKeys;
        }
        return prevDirty;
      });
    };

    try {
      if (editingGlobal) {
        const res = await api.saveGlobalRules(submittedSnapshot);
        reconcileSaved(res.rules, setGlobalRules);
        setMsg('全局默认已保存（跟随全局的群立即生效）');
      } else {
        const updatedChat = await api.updateChat(chat.id, { rules: submittedSnapshot });
        useStore.getState().applyChatRulesUpdate(chat.id, updatedChat, submittedSnapshot);
        reconcileSaved(updatedChat.rules, setChatRulesState);
        setMsg('已保存');
      }
      await refreshStore();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  /** 跟随全局 ↔ 独立配置：仅发 { rules_mode }，由后端原子切独立并快照当前生效全局值 */
  async function switchMode(next: 'inherit' | 'custom') {
    if (!chat) return;
    try {
      const patch: Partial<ChatRules> = { rules_mode: next };
      const updatedChat = await api.updateChat(chat.id, { rules: patch });
      useStore.getState().applyChatRulesUpdate(chat.id, updatedChat, patch);
      draftGenRef.current += 1;
      draftTargetRef.current = chat.id;
      setDirtyKeys(new Set());
      setChatRulesState(updatedChat.rules);
      latestRulesRef.current = updatedChat.rules;
      setMsg(next === 'inherit' ? '已改为跟随全局' : '已改为独立配置（当前值已复制过来）');
      await refreshStore();
    } catch (e) {
      setMsg(`切换失败：${(e as Error).message}`);
    }
  }

  const mirrorRules = globalRules ?? rules;
  const mirrorPresetLabel = RULE_PRESETS.find((p) => p.id === detectRulePreset(mirrorRules))?.label ?? '自定义';
  const activePreset = detectRulePreset(rules);
  const activePresetDesc = RULE_PRESETS.find((p) => p.id === activePreset)?.description ?? '';
  const isMention = rules.speak_policy === 'mention';
  const chainBlocked = isChainZeroBlocked(rules);
  const displayRounds = readDiscussionRounds(rules);
  const customCombo = isCustomDiscussionCombo(rules);
  const decDisabled = isMention || chainBlocked || displayRounds <= DISCUSSION_ROUNDS_MIN;
  const incDisabled = isMention || chainBlocked || displayRounds >= DISCUSSION_ROUNDS_STEPPER_MAX;

  function advNum<K extends keyof ChatRules>(label: string, key: K, opts?: { min?: number; max?: number }) {
    return (
      <label className={styles.field}>
        <span className={styles.label}>{label} <code className={styles.keyHint}>{String(key)}</code></span>
        <input className={styles.input} type="number" min={opts?.min} max={opts?.max} value={Number(rules![key] ?? 0)} onChange={(e) => set(key, Number(e.target.value) as ChatRules[K])} />
      </label>
    );
  }

  function advSel<K extends keyof ChatRules>(label: string, key: K, options: [string, string][], parse?: (v: string) => ChatRules[K]) {
    return (
      <label className={styles.field}>
        <span className={styles.label}>{label} <code className={styles.keyHint}>{String(key)}</code></span>
        <select className={styles.input} value={String(rules![key])} onChange={(e) => set(key, parse ? parse(e.target.value) : (e.target.value as ChatRules[K]))}>
          {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
        </select>
      </label>
    );
  }

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>群规则</span>
        <div className={styles.row2} style={{ gap: 6, flex: 'none' }}>
          <button className={scope === 'chat' ? styles.primaryButton : styles.smallButton} onClick={() => switchScope('chat')}>
            这个群
          </button>
          <button className={scope === 'global' ? styles.primaryButton : styles.smallButton} onClick={() => switchScope('global')}>
            全局默认
          </button>
        </div>
        {!editingGlobal && (
          <select className={styles.input} style={{ width: 220, flex: 'none' }} value={chat.id} onChange={(e) => setPick(e.target.value)}>
            {groups.map((c) => (
              <option key={c.id} value={c.id}>{c.title ?? '群聊'}</option>
            ))}
          </select>
        )}
      </div>

      {editingGlobal && (
        <p className={styles.note}>
          这里只存**策略字段**；刹车、模型档、摘要开关永远只属单个群，不跟全局。改完对所有「跟随全局」的群立即生效。
        </p>
      )}
      {isInherit && (
        <div className={styles.formCard} style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>🌐 这个群当前跟随全局</div>
          <p className={styles.note} style={{ margin: '4px 0 8px' }}>
            策略字段取「全局默认」；刹车、模型档、摘要开关仍只属本群。要单独改，点「改为独立配置」。
          </p>
          <div className={styles.inheritMirror}>
            <span className={styles.inheritChip}>场景：{mirrorPresetLabel}</span>
            <span className={styles.inheritChip}>发言方式：{mirrorRules.speak_policy === 'pooled' ? '自动抽人轮流聊' : '只响应 @ 点名'}</span>
            {mirrorRules.speak_policy === 'pooled' && <span className={styles.inheritChip}>每次抽几人：{mirrorRules.pool_size} 人</span>}
            <span className={styles.inheritChip}>自主讨论轮数：{readDiscussionRounds(mirrorRules)} 轮</span>
            <span className={styles.inheritChip}>允许没话时跳过：{mirrorRules.agent_can_pass ? '开' : '关'}</span>
          </div>
          <div className={styles.row2}>
            <button className={styles.smallButton} onClick={() => void switchMode('custom')}>改为独立配置（复制当前值）</button>
            <button className={styles.smallButton} onClick={() => switchScope('global')}>去编辑全局默认</button>
          </div>
          {msg && <p className={styles.saveMsg}>{msg}</p>}
        </div>
      )}

      {!editingGlobal && (
        <div
          className={styles.formCard}
          style={{
            marginBottom: 14,
            borderColor: rules.safe_mode ? 'color-mix(in srgb, var(--danger) 40%, var(--line))' : undefined,
            background: rules.safe_mode ? 'color-mix(in srgb, var(--danger) 6%, transparent)' : undefined,
          }}
        >
          <div className={styles.row2} style={{ alignItems: 'center' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: rules.safe_mode ? 'var(--danger)' : 'var(--text)' }}>
                🛑 刹车总开关 {rules.safe_mode ? '· 已启用' : '· 未启用'}
              </div>
              <p className={styles.note} style={{ margin: '4px 0 0' }}>
                开 = 这个会话里所有 agent 立刻闭嘴（不抽人、不接龙、@ 也不回）。你的消息照常存下来，解除后还能看到。聊天区头部那个红按钮是这个的快捷方式。
              </p>
            </div>
            <select
              className={styles.input}
              style={{ width: 150, flex: 'none' }}
              value=""
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return;
                const [on, minutes] = v.split(':');
                void api
                  .setSafeMode(chat.id, { on: on === '1', minutes: Number(minutes || 0), reason: on === '1' ? '设置页手动开启' : '' })
                  .then(() => refreshStore())
                  .then(() => setMsg(on === '1' ? '刹车已开启' : '刹车已解除'))
                  .catch((er) => setMsg(`操作失败：${(er as Error).message}`));
                e.target.value = '';
              }}
            >
              <option value="">{rules.safe_mode ? '解除 / 改时长…' : '开启刹车…'}</option>
              <option value="1:0">开启 · 不自动恢复</option>
              <option value="1:10">开启 · 10 分钟后自动恢复</option>
              <option value="1:30">开启 · 30 分钟</option>
              <option value="1:60">开启 · 1 小时</option>
              <option value="0:0">解除刹车</option>
            </select>
          </div>
          {rules.safe_mode && (
            <p className={styles.note} style={{ margin: '8px 0 0', color: 'var(--danger)' }}>
              {rules.safe_mode_until ? `会在 ${new Date(Number(rules.safe_mode_until)).toLocaleString('zh-CN')} 自动恢复。` : '只有手动解除才会恢复（服务重启后依然有效）。'}
              {rules.safe_mode_reason ? ` 理由：${rules.safe_mode_reason}` : ''}
            </p>
          )}
        </div>
      )}

      {isInherit ? null : (
        <>
          <div className={styles.presetBox}>
            <div className={styles.presetRow}>
              {RULE_PRESETS.map((p) => {
                const isActive = activePreset === p.id;
                if (p.id === 'custom') {
                  return (
                    <span
                      key={p.id}
                      role="status"
                      aria-disabled="true"
                      title="已自定义基础参数"
                      className={`${styles.presetChip} ${styles.presetChipReadonly} ${isActive ? styles.presetChipActive : ''}`}
                    >
                      {p.label}
                    </span>
                  );
                }
                const clickableId = p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`${styles.presetChip} ${isActive ? styles.presetChipActive : ''}`}
                    aria-pressed={isActive}
                    onClick={() => handleSelectPreset(clickableId)}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>
            <p className={styles.presetDesc}>{activePresetDesc}</p>
          </div>

          <div className={styles.row2}>
            <label className={styles.field}>
              <span className={styles.label}>发言方式 <span className={styles.hint}>没人 @ 的时候，谁来说话</span></span>
              <select className={styles.input} value={rules.speak_policy} onChange={(e) => set('speak_policy', e.target.value as ChatRules['speak_policy'])}>
                <option value="mention">只响应 @ 点名（最省钱）</option>
                <option value="pooled">自动抽人轮流聊</option>
              </select>
            </label>
            {rules.speak_policy === 'pooled' && (
              <label className={styles.field}>
                <span className={styles.label}>每次抽几人 <span className={styles.hint}>一轮最多抽几人接话（1–8）</span></span>
                <input className={styles.input} type="number" min={1} max={8} value={rules.pool_size} onChange={(e) => set('pool_size', Number(e.target.value))} />
              </label>
            )}
          </div>

          <div className={styles.row2}>
            <div className={styles.field}>
              <span className={styles.label}>自主讨论轮数 <span className={styles.hint}>你发一条消息，群里最多自己接着聊几轮（1 = 说完就停）</span></span>
              <div className={styles.roundsRow}>
                <div className={styles.roundsStepper}>
                  <button type="button" className={styles.roundsBtn} disabled={decDisabled} aria-label="减少自主讨论轮数" onClick={() => { if (!decDisabled) writeDiscussionRounds(displayRounds - 1); }}>−</button>
                  <span className={styles.roundsVal}>{displayRounds} 轮</span>
                  <button
                    type="button"
                    className={styles.roundsBtn}
                    disabled={incDisabled}
                    aria-label="增加自主讨论轮数"
                    title={!isMention && !chainBlocked && displayRounds >= DISCUSSION_ROUNDS_STEPPER_MAX ? '快捷上限 8 轮，更高请到高级微调' : undefined}
                    onClick={() => { if (!incDisabled) writeDiscussionRounds(displayRounds + 1); }}
                  >
                    +
                  </button>
                </div>
                {isMention ? (
                  <>
                    <span className={styles.hint} style={{ margin: 0 }}>发言策略是点名模式，自主讨论不生效</span>
                    <button type="button" className={styles.smallButton} onClick={handleSwitchToPooled}>切为自动抽人</button>
                  </>
                ) : chainBlocked ? (
                  <span className={styles.hint} style={{ margin: 0 }}>max_agent_chain=0 禁止自动接力，请先在群规则高级微调修改</span>
                ) : (
                  <span className={styles.hint} style={{ margin: 0 }}>
                    对应 auto_continue={String(rules.auto_continue)} / maxAutoTurns={rules.maxAutoTurns} / poolBudget={rules.poolBudget}
                  </span>
                )}
              </div>
              {customCombo && (
                <span className={styles.hint} style={{ display: 'block', marginTop: 4 }}>
                  自定义组合（maxAutoTurns={rules.maxAutoTurns} / poolBudget={rules.poolBudget}），调节后自动对齐；改别的项保存不会动这三项。
                </span>
              )}
            </div>

            <label className={styles.field}>
              <span className={styles.label}>允许没话时跳过 <span className={styles.hint}>没话可接时允许沉默跳过</span></span>
              <select className={styles.input} value={String(rules.agent_can_pass)} onChange={(e) => set('agent_can_pass', e.target.value === 'true')}>
                <option value="true">开（没话时可跳过）</option>
                <option value="false">关（抽中或被 @ 必须开口）</option>
              </select>
            </label>
          </div>

          <div className={styles.advancedWrap}>
            <CollapsibleSection id="rules-advanced" title="高级微调" meta="发言池 · 门控 · 防跑飞与冷却" open={advancedOpen} onToggle={() => setAdvancedOpen((v) => !v)}>
              <div className={styles.advancedGroupTitle}>发言池与 @ 规则</div>
              <div className={styles.row3}>
                {advSel('有 @ 时是否额外抽人', 'mention_mode', [['exclusive', 'exclusive —— 只让被 @ 的人说'], ['plus', 'plus —— 被 @ 的必回，另外再抽 N 个']])}
                {advNum('回顾最近消息数', 'pool_window')}
                {advNum('每轮最多几人开口（人）', 'max_speakers_per_round')}
              </div>
              <div className={styles.row2}>
                {advNum('每人最多说几句（次/人）', 'max_speaks_per_agent', { min: 1, max: 5 })}
                {advSel('池空后处理方式', 'pool_mode', [['once', 'once（池空即本轮结束，默认）'], ['merge', 'merge（已发言者降权 0.3 回池）']])}
              </div>

              <div className={styles.advancedGroupTitle}>门控与兜底发言</div>
              <div className={styles.row2}>
                {advSel('跳过判定方式', 'gate_mode', [['llm', 'llm —— 用 8-token 的小调用判（默认，准）'], ['local', 'local —— 纯本地打分，0 调用（省钱但不准）'], ['off', 'off —— 不判断，抽中就说话（最贵最准）']])}
                {advNum('全员跳过时至少逼几人开口', 'min_speakers')}
              </div>

              <div className={styles.advancedGroupTitle}>自动接力底层闸、冷却与预算</div>
              <div className={styles.row3}>
                {advSel('开启自动接力', 'auto_continue', [['true', '开（跑完继续抽，受三道闸限制）'], ['false', '关（一轮跑完就等用户）']], (v) => v === 'true')}
                {advNum('最多自动接力子轮', 'maxAutoTurns')}
                {advNum('额外抽人次数上限', 'poolBudget')}
              </div>
              <div className={styles.row3}>
                {advNum('互 @ 连续接力上限', 'max_agent_chain')}
                {advNum('冷却时间窗口（秒）', 'cooldown_seconds')}
                {advNum('冷却窗口内最多发言', 'cooldown_max')}
              </div>
              <div className={styles.row2}>
                {advSel('冷却生效范围', 'cooldown_scope', [['continue', 'continue（默认，只拦自动接力）'], ['all', 'all（连用户这轮也拦，最严格）']])}
                {advNum('单段 Token 预算闸（0 = 关）', 'budget_max_tokens')}
              </div>
            </CollapsibleSection>
          </div>

          <p className={styles.note}>
            刹车说明：<code>maxAutoTurns</code> 管子轮总数、<code>max_agent_chain</code> 管 agent 互相 @ 的连续跳数、
            <code>poolBudget</code> 管 pooled 抽几轮，三道闸任何一道到顶就停。冷却只拦「自动抽人」，你手动 @ 谁不受限。
            预算闸按本 session 累计 token 算，超了本轮自动降级成「只回被 @ 的人」并在会话里留一条系统提示。
          </p>
        </>
      )}

      {!isInherit && (
        <div className={styles.row2}>
          <button className={styles.primaryButton} onClick={() => void save()}>{editingGlobal ? '保存全局默认' : '保存'}</button>
          {!editingGlobal && <button className={styles.smallButton} onClick={() => void switchMode('inherit')}>改回跟随全局</button>}
          {msg && <span className={styles.saveMsg}>{msg}</span>}
        </div>
      )}
    </div>
  );
}


