//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「群规则」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../../lib/types.ts';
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

  useEffect(() => {
    setChatRulesState(chat?.rules ?? null);
    setMsg('');
    setScope('chat');
  }, [chat?.id]);

  useEffect(() => {
    void api
      .globalRules()
      .then((r) => setGlobalRules(r.rules))
      .catch(() => setGlobalRules(null));
  }, []);

  const editingGlobal = scope === 'global';
  const rules = editingGlobal ? globalRules : chatRulesState;
  if (!chat) return <p className={styles.note}>还没有群聊。群规则只对群聊生效，先去「会话」页建一个群。</p>;
  if (!rules) return <p className={styles.note}>全局规则加载中…</p>;

  const isInherit = !editingGlobal && (chatRulesState?.rules_mode ?? 'custom') === 'inherit';

  function set<K extends keyof ChatRules>(k: K, v: ChatRules[K]) {
    if (editingGlobal) setGlobalRules((g) => (g ? { ...g, [k]: v } : g));
    else setChatRulesState((r) => (r ? { ...r, [k]: v } : r));
  }

  /**
   * ★★ v1.1：「连聊 N 轮」—— **不新增字段**，一个框直接写现有三项。
   *
   *   | N | auto_continue | maxAutoTurns | poolBudget |
   *   | 1 | false | 保持 | 保持 |
   *   | 2~8 | true | N | N-1 |
   *
   *   ★ 为什么不做「新增 discussion_rounds 再推导」：第 1 轮评审三人一致否决 ——
   *     推导会覆盖用户手设的 `maxAutoTurns`，配置面板直接和用户打架。
   *
   *   ★★ `dirty` 标记（第 3 轮小克）：
   *     设置页是**整表保存**（`save()` 一发就 `updateChat({rules})`）。
   *     老池化群是 `{auto_continue:true, maxAutoTurns:6, poolBudget:3}` ——
   *     如果用户只是改了群名/别的东西而**没碰这个框**，把三项一起写会
   *     悄悄把 `poolBudget` 从 3 改成 5。所以只有**真动过这个框**才写三项。
   */
  const [discussionDirty, setDiscussionDirty] = useState(false);

  /** 读回：关=1；开着就按 maxAutoTurns（夹到 1~8） */
  function readDiscussionRounds(r: ChatRules): number {
    if (!r.auto_continue) return 1;
    return Math.min(8, Math.max(1, Number(r.maxAutoTurns) || 1));
  }

  /** 「自定义组合」：开着但三项不构成一套一致的值（老群就是这种） */
  function isCustomCombo(r: ChatRules): boolean {
    if (!r.auto_continue) return false;
    const n = readDiscussionRounds(r);
    return Number(r.maxAutoTurns) !== n || Number(r.poolBudget) !== n - 1;
  }

  function writeDiscussionRounds(n: number) {
    const v = Math.min(8, Math.max(1, Math.floor(n) || 1));
    setDiscussionDirty(true);
    if (editingGlobal) {
      setGlobalRules((g) =>
        g
          ? v <= 1
            ? { ...g, auto_continue: false }
            : { ...g, auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 }
          : g,
      );
    } else {
      setChatRulesState((r) =>
        r
          ? v <= 1
            ? { ...r, auto_continue: false }
            : { ...r, auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 }
          : r,
      );
    }
  }

  async function save() {
    try {
      /**
       * ★★ v1.1：**只有 N 框被真动过**，才把三项一起写。
       *   没动过 → 原样透传（老群的 poolBudget=3 一个字都不改）。
       *   这条是第 3 轮小克指出的「整表保存会偷改配置」，见 `discussionDirty` 的注释。
       */
      const payload = { ...rules! };
      if (!discussionDirty) {
        // 没动过连聊框：把三项还原成「进入表单时的原值」
        const base = editingGlobal ? null : chat?.rules;
        if (base) {
          payload.auto_continue = base.auto_continue;
          payload.maxAutoTurns = base.maxAutoTurns;
          payload.poolBudget = base.poolBudget;
        }
      }
      if (editingGlobal) {
        const r = await api.saveGlobalRules(payload);
        setGlobalRules(r.rules);
        setMsg('全局默认已保存（跟随全局的群立即生效）');
      } else {
        await api.updateChat(chat.id, { rules: payload });
        setMsg('已保存');
      }
      setDiscussionDirty(false);
      await refreshStore();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  /** 跟随全局 ↔ 独立配置：切换时把当前生效值写进去，避免「一保存就清空」 */
  async function switchMode(next: 'inherit' | 'custom') {
    try {
      await api.updateChat(chat.id, { rules: { ...rules!, rules_mode: next } });
      setChatRulesState({ ...rules!, rules_mode: next });
      setMsg(next === 'inherit' ? '已改为跟随全局' : '已改为独立配置（当前值已复制过来）');
      await refreshStore();
    } catch (e) {
      setMsg(`切换失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>群规则</span>
        <div className={styles.row2} style={{ gap: 6, flex: 'none' }}>
          <button
            className={scope === 'chat' ? styles.primaryButton : styles.smallButton}
            onClick={() => {
              setScope('chat');
              setMsg('');
            }}
          >
            这个群
          </button>
          <button
            className={scope === 'global' ? styles.primaryButton : styles.smallButton}
            onClick={() => {
              setScope('global');
              setMsg('');
            }}
          >
            全局默认
          </button>
        </div>
        {!editingGlobal && (
          <select className={styles.input} style={{ width: 220, flex: 'none' }} value={chat.id} onChange={(e) => setPick(e.target.value)}>
            {groups.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title ?? '群聊'}
              </option>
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
          <div className={styles.row2}>
            <button className={styles.smallButton} onClick={() => void switchMode('custom')}>
              改为独立配置（复制当前值）
            </button>
            <button className={styles.smallButton} onClick={() => setScope('global')}>
              去编辑全局默认
            </button>
          </div>
          {msg && <p className={styles.saveMsg}>{msg}</p>}
        </div>
      )}

      {/*
        ★ v0.12 刹车总开关的设置入口。
          聊天区头部那个红按钮只管「立刻停/立刻恢复」；
          这里管的是「停多久」—— 事故现场没空选时长，所以那边默认不过期。
      */}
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
              开 = 这个会话里所有 agent 立刻闭嘴（不抽人、不接龙、@ 也不回）。你的消息照常存下来，
              解除后还能看到。聊天区头部那个红按钮是这个的快捷方式。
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
                .setSafeMode(chat.id, {
                  on: on === '1',
                  minutes: Number(minutes || 0),
                  reason: on === '1' ? '设置页手动开启' : '',
                })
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
            {rules.safe_mode_until
              ? `会在 ${new Date(Number(rules.safe_mode_until)).toLocaleString('zh-CN')} 自动恢复。`
              : '只有手动解除才会恢复（服务重启后依然有效）。'}
            {rules.safe_mode_reason ? ` 理由：${rules.safe_mode_reason}` : ''}
          </p>
        )}
      </div>
      )}

      {isInherit ? null : (
        <>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>
            发言策略 <span className={styles.hint}>没人 @ 的时候，谁来说话</span>
          </span>
          <select className={styles.input} value={rules.speak_policy} onChange={(e) => set('speak_policy', e.target.value as never)}>
            <option value="mention">mention —— 只在你 @ 了才说话（最省钱）</option>
            <option value="pooled">pooled —— 从「最近没说过话的」里抽几个来说</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            有 @ 时还抽不抽 <span className={styles.hint}>决定 @ 的威力有多大</span>
          </span>
          <select className={styles.input} value={rules.mention_mode} onChange={(e) => set('mention_mode', e.target.value as never)}>
            <option value="exclusive">exclusive —— 只让被 @ 的人说</option>
            <option value="plus">plus —— 被 @ 的必回，另外再抽 N 个</option>
          </select>
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>
            pool_window <span className={styles.hint}>往前看几条消息，判断谁刚说过话</span>
          </span>
          <input className={styles.input} type="number" value={rules.pool_window} onChange={(e) => set('pool_window', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            pool_size <span className={styles.hint}>一轮抽几个人（抽多了就是一群人在抢话）</span>
          </span>
          <input className={styles.input} type="number" value={rules.pool_size} onChange={(e) => set('pool_size', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            max_speakers_per_round <span className={styles.hint}>本轮最多几人开口（人）· 硬上限，@all 也超不过</span>
          </span>
          <input
            className={styles.input}
            type="number"
            value={rules.max_speakers_per_round}
            onChange={(e) => set('max_speakers_per_round', Number(e.target.value))}
          />
        </label>
        {/**
         * ★★ 2026-11-26 新增：每人每轮最多说几次。
         *
         *   和上面那个字段**长得很像但管的是两件事**（千问评审专门点了撞名风险）：
         *     max_speakers_per_round —— 本轮最多**几个人**开口（数人头）
         *     max_speaks_per_agent   —— 每人最多说**几句**（数同一个人的次数）
         *   所以两个字段的单位括注必须写清楚：一个「人」，一个「次/人」。
         *
         *   ★ 默认 1 = 和以前完全一样（每人一轮只说一句），不会改变任何现有群的行为。
         *     想要「小群能连聊几轮」的，自己拨到 2。
         */}
        <label className={styles.field}>
          <span className={styles.label}>
            每人最多说几句（次/人）
            <span className={styles.hint}>
              {rules.max_speaks_per_agent <= 1
                ? '1 = 一人一句（现状，默认）'
                : `本轮同一个人最多被抽回 ${rules.max_speaks_per_agent} 次 · 被点名的人不受此限`}
            </span>
          </span>
          <input
            className={styles.input}
            type="number"
            min={1}
            max={5}
            value={rules.max_speaks_per_agent}
            onChange={(e) => set('max_speaks_per_agent', Number(e.target.value))}
          />
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>
            agent_can_pass <span className={styles.hint}>允许它回一个 [pass] 表示「我不想接」</span>
          </span>
          <select className={styles.input} value={String(rules.agent_can_pass)} onChange={(e) => set('agent_can_pass', e.target.value === 'true')}>
            <option value="true">开（默认）—— 抽中可以沉默</option>
            <option value="false">关 —— 抽中就必须说点什么</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            gate_mode <span className={styles.hint}>花不花一次小调用去判断「该不该接话」</span>
          </span>
          <select className={styles.input} value={rules.gate_mode} onChange={(e) => set('gate_mode', e.target.value as never)}>
            <option value="llm">llm —— 用 8-token 的小调用判（默认，准）</option>
            <option value="local">local —— 纯本地打分，0 调用（省钱但不准）</option>
            <option value="off">off —— 不判断，抽中就说话（最贵最准）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            min_speakers <span className={styles.hint}>全员都说 [pass] 时，至少逼几个人说话</span>
          </span>
          <input className={styles.input} type="number" value={rules.min_speakers} onChange={(e) => set('min_speakers', Number(e.target.value))} />
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>
            max_agent_chain <span className={styles.hint}>agent 之间互相 @ 最多接几棒（防两个 AI 对喷）</span>
          </span>
          <input className={styles.input} type="number" value={rules.max_agent_chain} onChange={(e) => set('max_agent_chain', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            maxAutoTurns <span className={styles.hint}>你不说话时最多自动接力几轮</span>
          </span>
          <input className={styles.input} type="number" value={rules.maxAutoTurns} onChange={(e) => set('maxAutoTurns', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            poolBudget <span className={styles.hint}>同一条消息最多触发几轮抽取</span>
          </span>
          <input className={styles.input} type="number" value={rules.poolBudget} onChange={(e) => set('poolBudget', Number(e.target.value))} />
        </label>
      </div>

      {/**
        * ★★ v1.1（六月第 3 条）：「一条消息让 agent 连聊几轮」。
        *
        *   ★ 这个框**不是新字段** —— 它直接读写上面那三项。所以不会出现
        *     「用户设了 maxAutoTurns=6，被推导层打回 1」那种打架（第 1 轮评审三人一致否掉了推导层）。
        *   ★ `speak_policy=mention` 时置灰：那个策略下 `shouldContinueRound` 第二道闸会直接拦，
        *     不置灰的话用户改了也看不到效果。（第 2 轮小克 / 猫猫都强调：**不自动替他切成 pooled**。）
        */}
      <div className={styles.field} style={{ marginTop: 4 }}>
        <span className={styles.label}>
          连聊几轮 <span className={styles.hint}>你发一条消息，群里最多自己接着聊几轮（1 = 说完就停，和以前一样）</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <input
            className={styles.input}
            style={{ width: 90, flex: 'none' }}
            type="number"
            min={1}
            max={8}
            value={readDiscussionRounds(rules)}
            disabled={rules.speak_policy !== 'pooled'}
            onChange={(e) => writeDiscussionRounds(Number(e.target.value))}
          />
          {rules.speak_policy !== 'pooled' ? (
            <>
              <span className={styles.hint}>发言策略是 mention，连聊不生效</span>
              <button className={styles.smallButton} onClick={() => set('speak_policy', 'pooled' as never)}>
                改成 pooled
              </button>
            </>
          ) : (
            <span className={styles.hint}>
              对应 auto_continue={String(rules.auto_continue)} / maxAutoTurns={rules.maxAutoTurns} / poolBudget={rules.poolBudget}
            </span>
          )}
        </div>
        {isCustomCombo(rules) && (
          <span className={styles.hint} style={{ display: 'block', marginTop: 4 }}>
            ★ 当前是自定义组合（maxAutoTurns={rules.maxAutoTurns} / poolBudget={rules.poolBudget}）。
            动这个框会把它重写成一套一致的值；只是改别的项再保存**不会**动这三项。
          </span>
        )}
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>auto_continue（自动接力，关掉就一轮即停）</span>
          <select className={styles.input} value={String(rules.auto_continue)} onChange={(e) => set('auto_continue', e.target.value === 'true')}>
            <option value="true">开（跑完继续抽，受三道闸限制）</option>
            <option value="false">关（一轮跑完就等用户）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>pool_mode（池空怎么办）</span>
          <select className={styles.input} value={rules.pool_mode} onChange={(e) => set('pool_mode', e.target.value as never)}>
            <option value="once">once（池空即本轮结束，默认）</option>
            <option value="merge">merge（已发言者降权 0.3 回池）</option>
          </select>
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>cooldown_seconds（冷却窗口秒）</span>
          <input className={styles.input} type="number" value={rules.cooldown_seconds} onChange={(e) => set('cooldown_seconds', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>cooldown_max（窗口内最多几条）</span>
          <input className={styles.input} type="number" value={rules.cooldown_max} onChange={(e) => set('cooldown_max', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>cooldown_scope（冷却作用范围）</span>
          <select className={styles.input} value={rules.cooldown_scope} onChange={(e) => set('cooldown_scope', e.target.value as never)}>
            <option value="continue">continue（默认，只拦自动接力）</option>
            <option value="all">all（连用户这轮也拦，最严格）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>budget_max_tokens（预算闸，0=关）</span>
          <input className={styles.input} type="number" value={rules.budget_max_tokens} onChange={(e) => set('budget_max_tokens', Number(e.target.value))} />
        </label>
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
          <button className={styles.primaryButton} onClick={() => void save()}>
            {editingGlobal ? '保存全局默认' : '保存'}
          </button>
          {!editingGlobal && (
            <button className={styles.smallButton} onClick={() => void switchMode('inherit')}>
              改回跟随全局
            </button>
          )}
          {msg && <span className={styles.saveMsg}>{msg}</span>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 数据

// ---------------------------------------------------------------- 成本

