// 聊天区：头部 + 消息流 + 输入区
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { MessageList } from './MessageList.tsx';
import { Composer } from './Composer.tsx';
import { Avatar } from './Avatar.tsx';
import { SessionBar } from './SessionBar.tsx';
import { SafeModeBanner, SafeModeButton } from './SafeModeButton.tsx';
import { ModelTierButton } from './ModelTierButton.tsx';
import { ChatEditPanel } from './Settings.tsx';
import { createPortal } from 'react-dom';
import { useStore } from '../lib/store.ts';
import { api } from '../lib/api.ts';
import { railToggleLabel, railToggleText } from '../lib/rail.ts';
import { chatDisplayName, dmPartner } from '../lib/chatname.ts';
import { resolveExportTarget } from '../lib/timeline.ts';
import {
  DISCUSSION_ROUNDS_MIN,
  DISCUSSION_ROUNDS_STEPPER_MAX,
  buildDiscussionRoundsPatch,
  buildSwitchToPooledPatch,
  isChainZeroBlocked,
  isCustomDiscussionCombo,
  readDiscussionRounds,
  rhythmQueue,
  type RhythmIntent,
} from '../lib/groupRules.ts';
import styles from './ChatView.module.css';

export function ChatView({
  onOpenSettings,
  onOpenContext,
  compact,
  onBack,
  onOpenMembers,
  onToggleRail,
}: {
  onOpenSettings: (tab?: 'rules') => void;
  /** ★ v0.23.2：打开「综合」页（成员 + 上下文）—— 手机开抽屉，桌面开右栏 */
  onOpenContext: () => void;
  /**
   * ★★ v0.23.3（六月）：「电脑端的综合和侧栏不是相同功能了吗？电脑端保留侧栏就行」。
   *   所以「综合」这个入口**只在手机上存在**（手机没有常驻侧栏）；
   *   桌面上头部那一排该有的还在，只是不再多给一个和侧栏重复的按钮。
   */
  compact: boolean;
  /**
   * ★ v0.11.2 手机下钻：从列表点进会话后，头部左边给一个「‹」，点了回列表。
   *   桌面端不传（`undefined`），按钮就不渲染 —— 桌面一直是三栏并排，没有「返回」这回事。
   */
  onBack?: () => void;
  /** 群成员抽屉（手机端右栏是隐藏的，成员得有个入口） */
  onOpenMembers?: () => void;
  /**
   * ★★ 2026-11-26（六月报的问题）：**桌面侧栏的开关入口**。
   *
   *   以前桌面端（>1080）一旦把右侧栏收起来，就**没有任何按钮能再打开它** ——
   *   `onOpenMembers` 只在 `width <= 1080` 时传，而 `railOpen` 当时也不写 localStorage，
   *   于是「关掉侧栏」等于「只能刷新页面才能找回来」。
   *
   *   现在这个按钮**常驻顶栏**（桌面才给，窄屏走 sheet 有它自己的入口），
   *   文案跟着状态走：「侧栏 ›」= 现在收着，点了展开；「› 侧栏」= 现在开着，点了收起。
   */
  onToggleRail?: () => void;
}) {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  const agents = useStore((s) => s.agents);
  const newSession = useStore((s) => s.newSession);
  /** ★ 2026-12-01：本会话的「已隐藏提示」恢复入口 */
  const messages = useStore((s) => s.messages);
  /** ★ 2026-12-02：手机端「会话段」抽屉。手机头部放不下 SessionBar，折进「···」菜单。 */
  const sessions = useStore((s) => s.sessions);
  const sessionFilter = useStore((s) => s.sessionFilter);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const hiddenNotices = useStore((s) => s.hiddenNotices);
  const restoreNotices = useStore((s) => s.restoreNotices);
  const prefs = useStore((s) => s.prefs);
  const savePrefs = useStore((s) => s.savePrefs);
  /** ★ 2026-11-26：顶栏那个侧栏开关要知道当前状态（文案和 aria-pressed 都靠它） */
  const railOpen = useStore((s) => s.railOpen);
  const [busy, setBusy] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleMsg, setTitleMsg] = useState('');
  /** ★ v0.21.8：「···」菜单开没开 */
  const [moreOpen, setMoreOpen] = useState(false);
  /** ★ 2026-12-02：手机端会话段抽屉 */
  const [sessionsOpen, setSessionsOpen] = useState(false);
  /** ★ v0.21.8：会话编辑面板（复用设置页那份） */
  const [editingChat, setEditingChat] = useState(false);
  /** ★ v1.22.7（#5 + D4）：快捷讨论轮数队列订阅与双载体非报错轻提示 */
  const [, setRhythmTick] = useState(0);
  const [rhythmNotice, setRhythmNotice] = useState('');
  const rhythmTimerRef = useRef<number | null>(null);
  const activeChatIdRef = useRef<string | null>(activeChatId);
  const wasInheritMapRef = useRef<Map<string, boolean>>(new Map());

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
    if (rhythmTimerRef.current !== null) {
      window.clearTimeout(rhythmTimerRef.current);
      rhythmTimerRef.current = null;
    }
    // 切群仅清当前视图轻提示，绝不取消旧群待发包
    setRhythmNotice('');
  }, [activeChatId]);

  useEffect(() => {
    const showRhythmNotice = (text: string) => {
      setRhythmNotice(text);
      if (rhythmTimerRef.current !== null) {
        window.clearTimeout(rhythmTimerRef.current);
      }
      rhythmTimerRef.current = window.setTimeout(() => {
        setRhythmNotice('');
        rhythmTimerRef.current = null;
      }, 3500);
    };

    rhythmQueue.configure({
      async submit(chatId: string, intent: RhythmIntent) {
        const latestChat = useStore.getState().chatOf(chatId);
        if (latestChat?.rules.rules_mode === 'inherit') {
          wasInheritMapRef.current.set(chatId, true);
        }
        const sentPatch =
          intent.kind === 'switch_to_pooled'
            ? buildSwitchToPooledPatch({
                pool_size: latestChat?.rules.pool_size ?? 2,
                max_speakers_per_round: latestChat?.rules.max_speakers_per_round ?? 5,
              })
            : buildDiscussionRoundsPatch(intent.targetRounds ?? DISCUSSION_ROUNDS_MIN);
        const res = await api.updateChat(chatId, { rules: sentPatch });
        return { res, sentPatch };
      },
      onSuccess(chatId, res, _intent, sentPatch) {
        useStore.getState().applyChatRulesUpdate(chatId, res, sentPatch);
        if (wasInheritMapRef.current.get(chatId)) {
          wasInheritMapRef.current.delete(chatId);
          if (activeChatIdRef.current === chatId) {
            showRhythmNotice('已转为本群独立规则');
          }
        }
      },
      onError(chatId, err) {
        wasInheritMapRef.current.delete(chatId);
        useStore.getState().setError(`保存讨论轮数失败：${err.message}`);
      },
    });

    const unsub = rhythmQueue.subscribe((cid) => {
      if (cid === activeChatIdRef.current) {
        setRhythmTick((n) => n + 1);
      }
    });
    return () => {
      unsub();
      if (rhythmTimerRef.current !== null) {
        window.clearTimeout(rhythmTimerRef.current);
        rhythmTimerRef.current = null;
      }
    };
  }, []);

  /**
   * ★★ v0.23.1：**会话动作的唯一真源**。
   *
   *   桌面：这一排渲染成按钮（包在 `.desktopOnly` 里）。
   *   手机（≤720px）：`.desktopOnly` 整块隐藏，同样这几个动作在「···」菜单里再渲染一遍。
   *   ★ 两处都从这份数组来，不再各写一份 —— 以前那种写法必然漂移。
   *   ★ 侧栏开关只在桌面有意义（≤1080 右栏本来就隐藏），所以它也进菜单，手机上不会白占位。
   */
  const plainActions: {
    id: string;
    label: string;
    title: string;
    icon?: ReactNode;
    disabled?: boolean;
    active?: boolean;
    /** 只在手机上给（桌面上有常驻侧栏，不需要这个入口） */
    mobileOnly?: boolean;
    /** 只在桌面上给（窄屏右栏本来就隐藏，按钮点了没反应） */
    desktopOnly?: boolean;
    onSelect: () => void;
  }[] = [
    {
      id: 'newSession',
      label: busy ? '…' : '新会话',
      title: '开一个新会话（旧会话归档）',
      icon: busy ? (
        '…'
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ pointerEvents: 'none' }}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      ),
      disabled: busy,
      onSelect: () => void onNewSession(),
    },
    { id: 'combo', label: '综合', title: '成员 + 上下文（本轮塞了什么）', mobileOnly: true, onSelect: onOpenContext },
    {
      id: 'settings',
      label: '设置',
      title: '设置',
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ pointerEvents: 'none' }}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      ),
      onSelect: () => onOpenSettings(),
    },
  ];
  if (onToggleRail) {
    plainActions.push({
      id: 'rail',
      desktopOnly: true,
      label: railToggleText(railOpen),
      title: railToggleLabel(railOpen),
      icon: (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ pointerEvents: 'none' }}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <line x1="15" y1="4" x2="15" y2="20" />
        </svg>
      ),
      active: railOpen,
      onSelect: onToggleRail,
    });
  }
  /**
   * ★ 2026-12-02（六月）：手机端「同一个聊天里怎么切会话段」。
   *   桌面靠头部 SessionBar；手机 ≤720px 把 SessionBar 整块隐藏了，历史段没有入口。
   *   这里只在有多段时给一个「会话段…」，点开底部抽屉（复用 SessionBar inline）。
   */
  if (sessions.length > 1) {
    plainActions.push({
      id: 'sessions',
      label: '会话段…',
      title: '切换 / 查看这个会话的历史段',
      mobileOnly: true,
      onSelect: () => setSessionsOpen(true),
    });
  }

  if (!chat) {
    return (
      <main className={styles.main}>
        <div className={styles.empty}>选一个会话开始聊天</div>
      </main>
    );
  }

  const other = dmPartner(chat, agents);
  const title = chatDisplayName(chat, agents);
  const exportTarget = resolveExportTarget(sessionFilter, sessions, activeSessionId());
  const effectiveRules = chat.rules;
  const isMention = effectiveRules.speak_policy === 'mention';
  const chainBlocked = isChainZeroBlocked(effectiveRules);
  const optimisticRounds = chat.kind === 'group' ? rhythmQueue.getOptimisticRounds(chat.id) : null;
  const displayRounds = isMention ? DISCUSSION_ROUNDS_MIN : (optimisticRounds ?? readDiscussionRounds(effectiveRules));
  const customCombo =
    chat.kind === 'group' && !isMention && !chainBlocked && optimisticRounds === null && isCustomDiscussionCombo(effectiveRules);
  const decDisabled = isMention || chainBlocked || displayRounds <= DISCUSSION_ROUNDS_MIN;
  const incDisabled = isMention || chainBlocked || displayRounds >= DISCUSSION_ROUNDS_STEPPER_MAX;

  async function handleToolCardsMode(mode: 'all' | 'errors') {
    if (prefs.toolCards === mode) return;
    try {
      await savePrefs({ toolCards: mode });
    } catch (e) {
      useStore.getState().setError(`切换工具卡显示失败：${(e as Error).message}`);
    }
  }

  /**
   * 改标题（v0.14.11）。
   *
   * ★ 私聊的 `chat.title` 是**备注**，显示规则是「agent名 - 备注」（`chatname.ts`），
   *   所以这里对 DM 的输入框给的是备注提示，不是「改名」 —— 改不动 agent 自己的名字。
   * ★ 群聊就是群名；清空 → `title: null`，群聊显示回「群聊」。
   */
  async function saveTitle() {
    // ★ v0.15.1：原来这里直接 chat.id —— 会话还没加载完就点保存会抛 TypeError（tsc 一直在报 TS18048）
    if (!chat) return;
    const next = titleDraft.trim();
    setTitleMsg('');
    try {
      await api.updateChat(chat.id, { title: next || null });
      const list = await api.chats();
      useStore.setState({ chats: list });
      setEditingTitle(false);
    } catch (e) {
      setTitleMsg(`保存失败：${(e as Error).message}`);
    }
  }

  /**
   * 开新会话。
   *
   * ★ v0.6.3 修：以前这里直接 `api.newSession()` + `loadMessages()`，
   *   而 loadMessages 不带 session 参数 —— 库里多了一段、屏幕上一条没少，
   *   用户看到的就是「我点了新会话，但并没有打开新会话」。
   *   现在走 store 的 newSession()：建段 → 重拉消息和 sessions → 焦点滚到新段。
   */
  async function onNewSession() {
    if (!window.confirm('开一个新会话？\n当前会话会被归档（消息不会删，往上滚还能看到），之后的对话从空的上下文开始。')) return;
    setBusy(true);
    try {
      const r = await newSession();
      if (!r.ok) window.alert(`新建会话失败：${r.error ?? '未知错误'}`);
    } finally {
      setBusy(false);
    }
  }

  /**
   * ★ v0.21.8：从聊天页直接归档这个会话（以前只有 设置 → 会话 里能点）。
   *   归档 = `chats.archived = 1`，消息一条不删，能从左栏「归档文件夹」恢复。
   */
  async function archiveChat() {
    if (!chat) return;
    if (!window.confirm(`归档「${title}」？\n消息不会删，能从左栏「归档文件夹」恢复。`)) return;
    try {
      await api.updateChat(chat.id, { archived: 1 });
      await useStore.getState().refreshStore();
    } catch (e) {
      window.alert(`归档失败：${(e as Error).message}`);
    }
  }

  return (
    <main className={styles.main}>
      <header className={styles.header}>
        {onBack && (
          <button className={styles.backButton} onClick={onBack} title="返回会话列表" aria-label="返回">
            ‹
          </button>
        )}
        <Avatar agent={other} chat={chat} size={32} />
        <div className={styles.titleBox}>
          {editingTitle ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <input
                autoFocus
                className={styles.title}
                style={{ border: '1px solid currentColor', borderRadius: 6, background: 'transparent', padding: '2px 6px', fontSize: 'inherit', minWidth: 180 }}
                value={titleDraft}
                placeholder={chat.kind === 'dm' ? '备注（显示成「agent名 - 备注」）' : '群名称'}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveTitle();
                  if (e.key === 'Escape') {
                    setEditingTitle(false);
                    setTitleMsg('');
                  }
                }}
              />
              <button className={styles.actionButton} onClick={() => void saveTitle()}>
                保存
              </button>
              <button
                className={styles.actionButton}
                onClick={() => {
                  setEditingTitle(false);
                  setTitleMsg('');
                }}
              >
                取消
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <h1 className={styles.title}>{title}</h1>
              <button
                style={{ border: 0, background: 'transparent', cursor: 'pointer', opacity: 0.55, fontSize: 14, lineHeight: 1, padding: 2 }}
                title={chat.kind === 'dm' ? '给这个私聊加个备注（显示成「agent名 - 备注」）' : '改群名'}
                aria-label="编辑标题"
                onClick={() => {
                  setTitleDraft(chat.title ?? '');
                  setEditingTitle(true);
                  setTitleMsg('');
                }}
              >
                ✎
              </button>
            </div>
          )}
          {titleMsg ? <span style={{ fontSize: 12, opacity: 0.8 }}>{titleMsg}</span> : null}
          <span className={styles.sub}>
            {chat.kind === 'group' ? (
              onOpenMembers ? (
                <button className={styles.memberLink} onClick={onOpenMembers}>
                  {chat.members.length} 位成员 ›
                </button>
              ) : (
                `${chat.members.length} 位成员`
              )
            ) : onOpenMembers ? (
              /**
               * ★★ v0.23.2（六月）：「私聊没有右侧抽屉入口」。
               *   以前私聊这行是死文本「私聊」，而群聊那行是能点的「N 位成员 ›」。
               *   现在私聊也做成入口 —— 打开的是同一个「综合」页（上半是对方、下半是上下文）。
               */
              <button className={styles.memberLink} onClick={onOpenMembers}>
                综合 ›
              </button>
            ) : (
              '私聊'
            )}
            {/* ★ v1.14.1（E1 · by 知鱼）+ v1.22.7（D2）：群聊 inherit 模式轻徽章直达群规则页 */}
            {chat.kind === 'group' && chat.rules?.rules_mode === 'inherit' ? (
              <button
                type="button"
                className={styles.memberLink}
                title="点击打开群规则设置"
                style={{ marginLeft: 6, padding: '0 5px', border: '1px solid', borderRadius: 9, fontSize: 11 }}
                onClick={() => onOpenSettings('rules')}
              >
                跟随全局
              </button>
            ) : null}
            {/* ★ v1.7：外部 agent 建的群，标出是谁建的（NULL = 内部建的，不显示） */}
            {chat.created_by ? <span className={styles.hint}> · 由 {chat.created_by_name ?? '已删除的外部 agent'} 建</span> : null}
          </span>
        </div>
        <div className={styles.actions}>
          {/* ★ v0.12：刹车放在最左边第一个 —— 事故现场第一个要摸到的就是它 */}
          <SafeModeButton />
          {/* ★ v0.19：模型档位紧跟刹车 —— 「这个群用贵的还是便宜的」和「停不停」同级 */}
          <ModelTierButton />
          {/**
           * ★★ v0.23.1：会话动作**只留一份数组**（`plainActions`），桌面渲染成按钮、
           *   手机收进「···」菜单 —— 以前是两处各写一遍，必然漂移。
           *
           *   为什么手机只留「返回 + 刹车 + 模型 + ···」：390px 宽下可用约 358px，
           *   这一排 8 个控件估算 600px（光 SessionBar 上限就 260），必然溢出到屏幕外。
           *   「新会话」也有确认框兜底（`onNewSession`），藏进菜单的代价可控（评审分歧点，判藏）。
           */}
          <span className={styles.desktopOnly}>
            <SessionBar />
            {/* ★ v0.23.3：桌面上不再给「综合」按钮 —— 右边就是常驻侧栏，同一个功能不该有两个入口 */}
            {plainActions.filter((a) => !a.mobileOnly).map((a) => (
              <button
                key={a.id}
                type="button"
                className={`${styles.actionButton} ${a.icon ? styles.iconButton : ''} ${a.active ? styles.actionActive : ''}`}
                title={a.title ?? a.label}
                aria-label={a.title ?? a.label}
                disabled={a.disabled}
                onClick={a.onSelect}
              >
                {a.icon ?? a.label}
              </button>
            ))}
          </span>
          {/* 「···」在手机上必须常驻：桌面那排按钮的重量全在这儿 */}
          <div style={{ position: 'relative' }}>
            <button
              className={`${styles.actionButton} ${moreOpen ? styles.actionActive : ''}`}
              title="更多：会话、上下文、设置"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              ···
            </button>
            {moreOpen && (
              <>
                {/* 点外面关掉（透明遮罩，不抢布局） */}
                <div style={{ position: 'fixed', inset: 0, zIndex: 40 }} onClick={() => setMoreOpen(false)} />
                <div className={styles.moreMenu} role="menu">
                  {/**
                   * ★★ v0.23.3：**只有手机**才把这些会话动作折进菜单。
                   *   桌面那排按钮就在旁边，再折一遍就是同一功能的两个入口
                   *   （六月：「电脑端的综合和侧栏不是相同功能了吗」—— 一个道理）。
                   */}
                  {(compact ? plainActions.filter((a) => !a.desktopOnly) : []).map((a) => (
                    <button
                      key={a.id}
                      className={styles.moreItem}
                      role="menuitem"
                      disabled={a.disabled}
                      onClick={() => {
                        setMoreOpen(false);
                        a.onSelect();
                      }}
                    >
                      {a.label}
                    </button>
                  ))}
                  {compact && <div className={styles.menuSep} />}
                  {/* ★ v1.22.7（#5）：群聊快捷讨论轮数步进器（不关菜单、按群单飞串行队列） */}
                  {chat.kind === 'group' && (
                    <>
                      <div className={styles.rhythmRow} onClick={(e) => e.stopPropagation()}>
                        <div className={styles.rhythmHead}>
                          <span className={styles.rhythmLabel}>自主讨论轮数</span>
                          <div className={styles.rhythmStepper}>
                            <button
                              type="button"
                              className={styles.rhythmBtn}
                              disabled={decDisabled}
                              aria-label="减少自主讨论轮数"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (decDisabled) return;
                                rhythmQueue.enqueue(chat.id, { kind: 'rounds', targetRounds: displayRounds - 1 });
                              }}
                            >
                              −
                            </button>
                            <span className={`${styles.rhythmVal} ${isMention || chainBlocked ? styles.rhythmValDim : ''}`}>
                              {displayRounds} 轮
                            </span>
                            <button
                              type="button"
                              className={styles.rhythmBtn}
                              disabled={incDisabled}
                              aria-label="增加自主讨论轮数"
                              title={
                                !isMention && !chainBlocked && displayRounds >= DISCUSSION_ROUNDS_STEPPER_MAX
                                  ? '快捷上限 8 轮，更高请到高级微调'
                                  : undefined
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (incDisabled) return;
                                rhythmQueue.enqueue(chat.id, { kind: 'rounds', targetRounds: displayRounds + 1 });
                              }}
                            >
                              +
                            </button>
                          </div>
                        </div>
                        {isMention ? (
                          <div className={styles.rhythmSub}>
                            <span>点名模式不自动接力</span>
                            <button
                              type="button"
                              className={styles.rhythmSwitchBtn}
                              onClick={(e) => {
                                e.stopPropagation();
                                rhythmQueue.enqueue(chat.id, { kind: 'switch_to_pooled' });
                              }}
                            >
                              切为自动抽人
                            </button>
                          </div>
                        ) : chainBlocked ? (
                          <div className={styles.rhythmSub}>
                            max_agent_chain=0 禁止自动接力，请先在群规则高级微调修改
                          </div>
                        ) : customCombo ? (
                          <div className={styles.rhythmSub}>
                            自定义组合（{effectiveRules.maxAutoTurns}/{effectiveRules.poolBudget}），调节后自动对齐
                          </div>
                        ) : null}
                        {rhythmNotice && (
                          <div className={styles.rhythmNotice} role="status" aria-live="polite">
                            {rhythmNotice}
                          </div>
                        )}
                      </div>
                      <div className={styles.menuSep} />
                    </>
                  )}
                  {/* ★ v1.22.7（D5）：全站工具卡显示方式快捷切换（群聊与私聊均渲染） */}
                  <div className={styles.toolCardRow} onClick={(e) => e.stopPropagation()}>
                    <span className={styles.rhythmLabel}>
                      工具卡 <span className={styles.toolCardScope}>全站</span>
                    </span>
                    <div className={styles.toolCardSeg}>
                      <button
                        type="button"
                        className={`${styles.toolCardBtn} ${prefs.toolCards === 'all' ? styles.toolCardBtnActive : ''}`}
                        aria-pressed={prefs.toolCards === 'all'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToolCardsMode('all');
                        }}
                      >
                        全部
                      </button>
                      <button
                        type="button"
                        className={`${styles.toolCardBtn} ${prefs.toolCards === 'errors' ? styles.toolCardBtnActive : ''}`}
                        aria-pressed={prefs.toolCards === 'errors'}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToolCardsMode('errors');
                        }}
                      >
                        仅失败
                      </button>
                    </div>
                  </div>
                  <div className={styles.menuSep} />
                  <button
                    className={styles.moreItem}
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      setEditingChat(true);
                    }}
                  >
                    改名字 / 头像 / 成员
                  </button>
                  {exportTarget ? (
                    <div className={styles.exportRow}>
                      <a
                        className={`${styles.moreItem} ${styles.exportMain}`}
                        role="menuitem"
                        href={api.exportSession(exportTarget.id, 'md')}
                        download
                        title={`${exportTarget.isAggregate ? '导出当前段' : '导出会话'}（${exportTarget.label}）· Markdown`}
                        onClick={() => setMoreOpen(false)}
                      >
                        {exportTarget.isAggregate ? `导出当前段（${exportTarget.label}）` : `导出会话（${exportTarget.label}）`}
                      </a>
                      <span className={styles.exportFormats}>
                        <a
                          className={styles.exportFmt}
                          role="menuitem"
                          href={api.exportSession(exportTarget.id, 'html')}
                          download
                          title="导出为 HTML"
                          onClick={() => setMoreOpen(false)}
                        >
                          HTML
                        </a>
                        <a
                          className={styles.exportFmt}
                          role="menuitem"
                          href={api.exportSession(exportTarget.id, 'jsonl')}
                          download
                          title="导出为 JSONL"
                          onClick={() => setMoreOpen(false)}
                        >
                          JSONL
                        </a>
                      </span>
                    </div>
                  ) : (
                    <button className={styles.moreItem} role="menuitem" disabled title="暂无可导出的会话段">
                      导出当前会话
                    </button>
                  )}
                  <button
                    className={styles.moreItem}
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      void archiveChat();
                    }}
                  >
                    归档这个会话
                  </button>
                  {messages.some((m) => hiddenNotices[m.id]) && (
                    <button
                      className={styles.moreItem}
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        restoreNotices(messages.map((m) => m.id));
                      }}
                    >
                      恢复本会话已隐藏的提示
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {/* ★ 2026-12-02（六月手机端）：会话段抽屉 —— 复用 SessionBar 的同一份列表。
          ★ 用 portal 挂到 body：放在 .main 里会被手机端的 flex/overflow/层叠裁掉（实测只露一条）。 */}
      {sessionsOpen &&
        createPortal(
          <div className={styles.sessionSheetOverlay} onClick={() => setSessionsOpen(false)}>
            <div className={styles.sessionSheet} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
              <div className={styles.sessionSheetHead}>
                <span>
                  会话段 <span className={styles.sessionSheetCount}>{sessions.length} 段</span>
                </span>
                <button className={styles.sessionSheetClose} onClick={() => setSessionsOpen(false)} aria-label="关闭会话段">
                  ✕
                </button>
              </div>
              <div className={styles.sessionSheetBody}>
                <SessionBar inline onPick={() => setSessionsOpen(false)} />
              </div>
            </div>
          </div>,
          document.body,
        )}

      {rhythmNotice && (
        <div className={styles.rhythmBanner} role="status" aria-live="polite">
          {rhythmNotice}
        </div>
      )}
      <SafeModeBanner />
      <MessageList />
      <Composer />
      {/**
       * ★ v0.21.8：会话编辑浮层（复用设置页的 ChatEditPanel）。
       *   以前「改群名 / 换群头像 / 拉人进群」只有 设置 → 会话 能做；
       *   而「···」那个按钮就在会话头上，点它才是人的第一反应。
       */}
      {editingChat && (
        <div className={styles.editOverlay} onClick={() => setEditingChat(false)}>
          <div className={styles.editPanel} onClick={(e) => e.stopPropagation()} role="dialog" aria-label="会话设置">
            <div className={styles.editHead}>
              <span>{chat.kind === 'group' ? '群设置' : '私聊设置'}</span>
              <button className={styles.editClose} onClick={() => setEditingChat(false)} title="关闭">
                ✕
              </button>
            </div>
            <div className={styles.editBody}>
              <ChatEditPanel
                chat={chat}
                agents={agents}
                other={other}
                onDone={() => {
                  /* 保存成功：面板留着，让用户接着改别的项（关是用户自己的事） */
                }}
              />
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
