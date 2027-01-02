// zustand store：会话 / 消息 / 流式状态 / 队列
//
// Created by Zhili
// Executive Produced by June
import { create } from 'zustand';
import { api, connectWs } from './api.ts';
import { CORE_LIMIT_DEFAULTS, type CoreLimits } from './corelimits.ts';
import { activeSessionIdOf, assembleView, filterSessionId, resolveAutoFilter } from './timeline.ts';
import type { SessionFilter, SessionMeta } from './timeline.ts';
import {
  anchorTailHint,
  blockedSendReasonText,
  reconcileSessionFilter,
  resolveSendSessionId,
  shouldWarnAnchorTail,
} from './sendtarget.ts';
import type { Agent, Attachment, Chat, ChatRules, GifExtractConfig, Message, Prefs, Provider, VideoExtractConfig } from './types.ts';
import { applyIncomingChatRules, createBootstrapGuard, mergeBootstrapChats } from './groupRules.ts';
import { previewOfMessage } from './chatpreview.ts';
import { applyTheme } from './theme.ts';
import { refreshStickers } from './stickers.ts';
import { RAIL_OPEN_KEY, parseRailOpen, serializeRailOpen, type RailContent, type RailTab } from './rail.ts';
import {
  createUnreadController,
  isChatActivelyViewed,
  isViewingLatestSegment,
  maxDeliveredSeq,
  resolveLoadReadTargetSeq,
  toDocVisibility,
  type ActiveViewCtx,
  type DocVisibility,
  type UnreadController,
} from './unread.ts';

/**
 * ★ 2026-12-01（六月）：消息级提示的「本地隐藏」。
 *
 *   只管 `empty_completion` / `bad_args` / `truncated` 三类（工具失败卡不做 X）。
 *   按 message id 存 localStorage：不删库、不改 schema、刷新/换端都还在；
 *   换台设备不跟（观感问题，不值得为它加字段）。
 */
const HIDDEN_NOTICES_KEY = 'podchat.hiddenNotices';
const HIDDEN_NOTICES_MAX = 500;
const DEFAULT_VIDEO_EXTRACT: VideoExtractConfig = {
  maxUploadBytes: 52_428_800,
  keyframeCount: 6,
  keyframeMaxBytes: 262_144,
};
const DEFAULT_GIF_EXTRACT: GifExtractConfig = {
  maxFrames: 36,
};

function loadHiddenNotices(): Record<string, true> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const arr = JSON.parse(localStorage.getItem(HIDDEN_NOTICES_KEY) ?? '[]') as unknown;
    if (!Array.isArray(arr)) return {};
    const out: Record<string, true> = {};
    for (const id of arr.slice(-HIDDEN_NOTICES_MAX)) if (typeof id === 'string' && id) out[id] = true;
    return out;
  } catch {
    return {};
  }
}

function saveHiddenNotices(map: Record<string, true>): void {
  try {
    localStorage.setItem(HIDDEN_NOTICES_KEY, JSON.stringify(Object.keys(map).slice(-HIDDEN_NOTICES_MAX)));
  } catch {
    /* 隐私模式 / 配额满：记不住就记不住，不影响隐藏本身 */
  }
}

interface State {
  ready: boolean;
  me: { id: string; name: string; avatar?: string | null; bio?: string };
  agents: Agent[];
  chats: Chat[];
  providers: Provider[];
  prefs: Prefs;
  /**
   * ★ v0.21.9：汇率（1 美元 = ? 元），bootstrap 带下来。
   *   `0` = 未设 → 所有金额回落人民币显示（不假装能换算）。
   *   气泡用量角标、识图缓存这些地方靠它跟随显示单位。
   */
  fxRate: number;
  /** ★ v1.20.2：全局人设与 L3 核心记忆字数上限 + 乐观并发版本号 */
  coreLimits: CoreLimits;
  coreLimitsVersion: number;
  /** ★ v1.22.3：视频离线抽帧与上传阈值（随 bootstrap 下发，保存视频配置后同步更新） */
  videoExtract: VideoExtractConfig;
  setVideoExtract: (cfg: VideoExtractConfig) => void;
  /** ★ v1.22.9：动态 GIF 分片雪碧图最大抽帧数（随 bootstrap 下发，保存识图配置后同步更新） */
  gifExtract: GifExtractConfig;
  setGifExtract: (cfg: GifExtractConfig) => void;
  activeChatId: string | null;
  messages: Message[];
  messagesHasMore: boolean;
  loadingMore: boolean;
  /** 当前 chat 的所有 session（按 started_at 升序，后端来什么就存什么） */
  sessions: SessionMeta[];
  /**
   * 时间线过滤（三态，v0.21.11）：`'auto'` 还没决定 / `'all'` 用户要看全部 / 只看某一段。
   * ★ 以前是 `string | null`，`null` 同时表示「还没选」（该自动填最新段）和
   *   「用户点了全部」（不能再改）—— 两个相反的意思压在一个值里，自动填必然把用户的选择弹回去。
   *   详见 `lib/timeline.ts` 的 `SessionFilter`。
   */
  sessionFilter: SessionFilter;
  /** 点完「新会话」/「分叉」后要滚过去的那一段 */
  focusSessionId: string | null;
  /** 用户主动发送消息后递增，通知消息流回到底部并恢复贴底 */
  scrollToBottomSeq: number;
  /** 已经提醒过「这段已摘要」的段 id（进程内，每段只提醒一次） */
  anchorWarned: Set<string>;
  /** 当前挂着的「这段已摘要」提示文案（发完一条就清） */
  anchorHint: string;
  streaming: Record<string, string>;
  reasoning: Record<string, string>;
  queue: { msgId: string; agentId: string; state: string }[];
  typing: Record<string, boolean>;
  loading: boolean;
  error: string | null;
  /**
   * ★★ v0.21.6：错误条要能自己消失、也能被关掉。
   *
   *   以前 `error` 就是一个字符串，全仓只有「出错时写入」和「boot 成功时置 null」两个动作 ——
   *   于是任何一句报错都会**一直挂在屏幕顶上**，直到重启页面。
   *   六月实测截到的就是撤回超 2 分钟那条红条，关不掉也等不掉。
   *
   *   `errorAt` 是**每次报错都变的整数序号**：同时出现两次同一句话也要重置计时
   *   （否则第二次报错会「继承」第一次的计时，刚出现就消失）。
   */
  errorAt: number;
  setError: (msg: string) => void;
  clearError: () => void;
  /** ★ 2026-12-01：本地隐藏的消息级提示（empty_completion / bad_args / truncated） */
  hiddenNotices: Record<string, true>;
  hideNotice: (id: string) => void;
  /** 恢复给定消息 id 的提示（会话菜单「恢复本会话已隐藏的提示」用） */
  restoreNotices: (ids: string[]) => void;
  locked: boolean;
  needsSetup: boolean;
  /** 局域网模式要令牌但还没给（或给错了）——App 据此弹「输入访问令牌」 */
  lanAuthRequired: boolean;
  /** 正在引用哪条消息（composer 里显示灰条，发出去带 replyTo） */
  replyTo: string | null;
  /** 未读红点：chatId → 条数（数据层恒存服务端权威计数） */
  unread: Record<string, number>;
  /** 移动端是否位于会话详情屏（桌面宽屏默认 true） */
  mobileInChat: boolean;
  /** 消息列表是否贴底（由 MessageList.tsx stickToBottom 同步） */
  isAtBottom: boolean;
  setMobileInChat: (v: boolean) => void;
  setIsAtBottom: (v: boolean) => void;
  onVisibilityChange: (visibility: DocVisibility) => void;
  ws: { send: (m: unknown) => void; close: () => void; isOpen: () => boolean } | null;

  /**
   * ★ v0.21.9：右侧栏。
   *
   *   `preview` / `filesOpen` 保留成**派生的便利字段**（老代码还在读），
   *   真源是 `railContent` / `railTab`：`preview` 就是 `railContent.kind === 'preview'`。
   *   两个都存会让「关掉预览但 preview 没清」这类不同步出现，所以只留一份。
   */
  railOpen: boolean;
  railTab: RailTab;
  railContent: RailContent;
  setRailTab: (t: RailTab) => void;
  setRailOpen: (v: boolean) => void;
  /** 进级 1（记忆 / 预览都走它，顺带展开侧栏） */
  openRail: (c: NonNullable<RailContent>) => void;
  /** ‹ 返回：回级 0，**不关**侧栏 */
  backToNav: () => void;

  /** 兼容旧字段：= railContent.kind === 'preview' */
  preview: { path: string; agent?: string } | null;
  openPreview: (path: string, agent?: string) => void;
  /** ★ v1.17.4（5a）：附件 blob 快照预览（绑定消息 + 下标）；与 openPreview 同一套 rail 状态 */
  openBlobPreview: (messageId: string, index: number, name?: string) => void;
  closePreview: () => void;
  /** 右栏「文件」抽屉开关 */
  filesOpen: boolean;
  setFilesOpen: (v: boolean) => void;
  /** 抽屉里要定位到的路径（目录 chip 点开用） */
  filesFocus: { root: 'self' | 'shared' | 'extra'; dir: string; agent?: string } | null;
  focusFiles: (v: { root: 'self' | 'shared' | 'extra'; dir: string; agent?: string } | null) => void;
  /** 往输入框塞一段文字（抽屉里的「插入输入框」） */
  composerInject: { text: string; n: number } | null;
  injectComposer: (text: string) => void;

  boot: () => Promise<void>;
  /**
   * ★★ v0.21.18：**只重拉数据，不碰 ws、不动写目标/过滤/引用**。
   *
   *   以前这个活是 `boot()` 干的，于是「开关刹车 / 保存设置 / 归档恢复 / 存记忆」这些
   *   只想刷新配置的动作，每次都重走一遍 `boot()`：新建一条 WebSocket（旧的不关，
   *   每个事件被喂两遍、流式期间气泡文字翻倍）+ 无条件 `selectChat()`（把
   *   `sessionFilter`、`replyTo` 全清掉，下一条消息悄悄落回最新段）。
   *
   *   ★ 这里**绝不能碰 `ws`**：`store.ts` 的 WS 事件（`safe_mode`）也会调它，
   *     在 socket 自己的回调里重建 socket 会得到一个半死连接（评审小克点出来的）。
   */
  refreshStore: () => Promise<void>;
  selectChat: (id: string) => Promise<void>;
  loadMessages: (chatId: string) => Promise<void>;
  loadMoreMessages: () => Promise<void>;
  /** 顶部切换器：选 null = 全部 */
  setSessionFilter: (sessionId: string | null) => void;
  /** 刷新 sessions 并统一做视图对账（带 sessionsReqSeq 防乱序，供 HTTP 降级与 WS session_changed 共用） */
  refreshSessionsAndReconcile: (chatId: string, opts?: { action?: string }) => Promise<void>;
  /** 关掉「这段已摘要」那条提示（用户点 × 或发送成功后） */
  clearAnchorHint: () => void;
  /**
   * ★★ v0.21.12：左栏布局两模式（六月拍板：分类二选一）。
   *   `grouped`（默认）= 私聊组 / 群聊组，组内置顶在前；
   *   `flat` = 置顶块 ── 其余（分隔线隔开）。
   *   ★ 存 `settings['ui.chat_layout']`（服务端），不是 localStorage —— 换设备要跟着人走。
   */
  chatLayout: 'flat' | 'grouped';
  setChatLayout: (mode: 'flat' | 'grouped') => Promise<void>;
  /**
   * ★★ v0.21.12：拖动排序已下线（六月拍板 → 改成「置顶 + 按活跃排」）。
   *   原来这里的 `chatOrderRev` / `reorderChats` / `resetChatOrder` 三个成员一起删了：
   *   服务端 `PUT|DELETE /api/chats/order` 已恒返 410，留着它们只会让后来的人以为还能用。
   *   `lib/chatorder.ts` 的纯函数保留（12 条验收守着），只是零调用。
   */
  /** 开新会话（归档该 chat 下所有 active），完事把视图焦点挪到新段 */
  newSession: () => Promise<{ ok: boolean; title?: string; error?: string }>;
  send: (text: string, opts?: { replyTo?: string; attachments?: Attachment[] }) => Promise<void>;
  stop: (msgId: string) => Promise<void>;
  retry: (msgId: string) => Promise<void>;
  /** ★ v0.21.5：续写（接在断点上往下写）；回执里的估费由调用方决定要不要提示 */
  continueMessage: (msgId: string) => Promise<void>;
  recall: (msgId: string) => Promise<void>;
  fork: (msgId: string) => Promise<{ ok: boolean; title?: string; error?: string }>;
  setReplyTo: (id: string | null) => void;
  loadUnread: () => Promise<void>;
  setLocked: (v: boolean) => void;
  setLanAuthRequired: (v: boolean) => void;
  /** 改一个界面偏好：写服务端 + 本地立即生效 */
  savePrefs: (patch: Partial<Prefs>) => Promise<void>;
  /** ★ v1.20.2：保存人设与 L3 核心记忆字数上限（一律以服务端回包覆盖本地；409 刷新本地并抛错） */
  saveCoreLimits: (patch: { persona?: number; relation?: number; rules?: number; reset?: boolean }) => Promise<{ ok: boolean; limits: CoreLimits; version: number }>;
  /** ★ v1.22.7：仅合并单群规则域字段（按 (rulesEpoch, rulesRev) 全序防乱序，绝不覆写 title/avatar/members） */
  applyChatRulesUpdate: (chatId: string, incomingChat: Chat, sentPatch?: Partial<ChatRules>) => void;
  agentOf: (id: string | null) => Agent | undefined;
  chatOf: (id: string | null) => Chat | undefined;
  /** 时间线（按 session 分段后的视图模型） */
  timeline: () => ReturnType<typeof assembleView>;
  activeSessionId: () => string | null;
}

function sortMessages(list: Message[]): Message[] {
  return [...list].sort((a, b) => a.seq - b.seq);
}

function isCountableMessage(msg: Message): boolean {
  return msg.kind !== 'pass' && msg.kind !== 'tool_result' && (msg.deleted === 0 || msg.kind === 'text' || msg.kind === 'sticker');
}

function matchesSessionFilter(msg: Message, filter: SessionFilter): boolean {
  const sid = filterSessionId(filter);
  return !sid || msg.sessionId === sid;
}

function mergeMessagesById(base: Message[], extra: Iterable<Message>): Message[] {
  const map = new Map<string, Message>();
  for (const m of base) map.set(m.id, m);
  for (const m of extra) map.set(m.id, m);
  return sortMessages([...map.values()]);
}

/**
 * ★★ v0.21.18：`boot()` 的重入闸（评审 P1-4）。
 *   React `<StrictMode>` 下挂载即双 boot，加上 7 处手动调用，
 *   没有这道闸就会在 socket 连上之前又造出第二条。
 */
export interface ReconcileActiveChatResult {
  shouldLoadMessages: boolean;
  activeChatId?: null;
  messages?: Message[];
  sessions?: SessionMeta[];
  activeSessionId?: null;
  sessionFilter?: SessionFilter;
  replyTo?: null;
  streaming?: Record<string, string>;
  queue?: State['queue'];
}

/**
 * ★ v1.14.0：bootstrap 刷新后核对当前选中会话是否仍在活跃列表中。
 *   若当前 activeChatId 已不在 nextChats 中（例如被删除或归档），返回清空状态且 shouldLoadMessages=false，
 *   避免 refreshStore() 继续对已删会话调 loadMessages 触发 404 或残留脏状态。
 */
export function reconcileActiveChatOnBootstrap(
  state: { activeChatId: string | null },
  nextChats: readonly { id: string }[],
): ReconcileActiveChatResult {
  const activeId = state.activeChatId;
  if (!activeId) return { shouldLoadMessages: false };
  if (nextChats.some((c) => c.id === activeId)) {
    return { shouldLoadMessages: true };
  }
  return {
    activeChatId: null,
    messages: [],
    sessions: [],
    activeSessionId: null,
    sessionFilter: 'auto',
    replyTo: null,
    streaming: {},
    queue: [],
    shouldLoadMessages: false,
  };
}

function currentDocVisibility(): DocVisibility {
  if (typeof document === 'undefined') return 'visible';
  return toDocVisibility(document.visibilityState);
}

function buildViewCtx(
  s: Pick<State, 'activeChatId' | 'mobileInChat' | 'sessionFilter' | 'sessions' | 'isAtBottom'>,
  chatId: string,
  docVisibility: DocVisibility = currentDocVisibility(),
): ActiveViewCtx {
  return {
    activeChatId: s.activeChatId,
    chatId,
    mobileInChat: s.mobileInChat,
    docVisibility,
    viewingLatestSegment: isViewingLatestSegment(s.sessionFilter, s.sessions),
    isAtBottom: s.isAtBottom,
  };
}

let booting = false;
let messagesReqId = 0;
let bootstrapReqSeq = 0;
const bootstrapGuard = createBootstrapGuard();
const sessionsReqSeq = new Map<string, number>();
let inFlightWsMsgs = new Map<string, Message>();
const countedWsMsgIds = new Set<string>();

function acceptBootstrap(b: { rulesEpoch?: number }, reqSeq: number): boolean {
  return bootstrapGuard.accept(b, reqSeq);
}

export const useStore = create<State>((set, get) => {
  const unreadCtrl = createUnreadController({
    sendMarkRead: (chatId, seq) => api.markRead(chatId, { seq }),
    getViewCtx: (chatId) => buildViewCtx(get(), chatId),
    onUnreadChange: (nextUnread) => set({ unread: nextUnread }),
  });

  async function fetchMessagesForView(
    chatId: string,
    targetFilter: SessionFilter,
    opts?: { refreshSessions?: boolean },
  ): Promise<{ messages: Message[]; readSnapshotSeq?: number } | null> {
    const reqId = ++messagesReqId;
    inFlightWsMsgs.clear();
    set({ loading: true });
    try {
      let sessions = get().sessions;
      if (targetFilter === 'auto' || opts?.refreshSessions) {
        const sessSeq = (sessionsReqSeq.get(chatId) ?? 0) + 1;
        sessionsReqSeq.set(chatId, sessSeq);
        const fetched = await api.sessions(chatId).catch(() => null);
        if (fetched && sessionsReqSeq.get(chatId) === sessSeq) {
          sessions = fetched;
          countedWsMsgIds.clear();
        }
      }
      const resolvedFilter: SessionFilter = targetFilter === 'auto' ? resolveAutoFilter(sessions) : targetFilter;
      const targetSid = filterSessionId(resolvedFilter);
      const meta = targetSid ? sessions.find((x) => x.id === targetSid) : null;
      const isArchivedView = Boolean(meta && meta.status !== 'active');
      const r = await api.messages(chatId, {
        limit: 200,
        ...(targetSid ? { session: targetSid } : {}),
        ...(isArchivedView ? { read: 0 } : {}),
      });
      let appliedMessages: Message[] | null = null;
      set((s) => {
        if (s.activeChatId !== chatId) return {};
        if (reqId !== messagesReqId) return {};
        const nextFilter: SessionFilter = s.sessionFilter === 'auto' ? resolveAutoFilter(sessions) : resolvedFilter;
        const extras: Message[] = [];
        for (const m of inFlightWsMsgs.values()) {
          if (m.chatId === chatId && matchesSessionFilter(m, nextFilter)) extras.push(m);
        }
        inFlightWsMsgs.clear();
        appliedMessages = mergeMessagesById(r.messages, extras);
        return {
          messages: appliedMessages,
          messagesHasMore: Boolean(r.hasMore),
          sessions,
          sessionFilter: nextFilter,
          loading: false,
          loadingMore: false,
        };
      });
      if (!appliedMessages) return null;
      return { messages: appliedMessages, readSnapshotSeq: r.readSnapshotSeq };
    } catch (e) {
      if (get().activeChatId !== chatId || reqId !== messagesReqId) return null;
      if ((e as Error & { lanAuth?: boolean }).lanAuth) {
        set({ lanAuthRequired: true, loading: false, loadingMore: false });
        return null;
      }
      get().setError((e as Error).message);
      set({ loading: false, loadingMore: false });
      return null;
    }
  }

  return {
  ready: false,
  me: { id: 'user:june', name: '用户' },
  agents: [],
  chats: [],
  providers: [],
  prefs: { dmAutoCard: false, theme: 'light', costUnit: 'cny', toolCards: 'all' },
  /** ★ v0.21.9：汇率（1 美元 = ? 元）；0 = 未设 → 全站回落人民币显示 */
  fxRate: 0,
  coreLimits: { ...CORE_LIMIT_DEFAULTS },
  coreLimitsVersion: 0,
  videoExtract: { ...DEFAULT_VIDEO_EXTRACT },
  gifExtract: { ...DEFAULT_GIF_EXTRACT },
  activeChatId: null,
  messages: [],
  messagesHasMore: false,
  loadingMore: false,
  sessions: [],
  sessionFilter: 'auto',
  chatLayout: 'grouped',
  focusSessionId: null,
  scrollToBottomSeq: 0,
  anchorWarned: new Set<string>(),
  anchorHint: '',
  streaming: {},
  reasoning: {},
  queue: [],
  typing: {},
  loading: false,
  error: null,
  errorAt: 0,
  hiddenNotices: loadHiddenNotices(),
  locked: false,
  needsSetup: false,
  lanAuthRequired: false,
  replyTo: null,
  unread: {},
  mobileInChat: true,
  isAtBottom: true,
  ws: null,
  preview: null,
  filesOpen: false,
  filesFocus: null,
  /**
   * ★★ 2026-11-26：初始值从 localStorage 读 —— 以前写死 `true`，
   *   于是「关掉侧栏 → 刷新页面」又开回来了，跟用户预期相反。
   *   读不到 / 坏值一律当开（见 `parseRailOpen` 的注释）。
   */
  railOpen: ((): boolean => {
    try {
      return parseRailOpen(localStorage.getItem(RAIL_OPEN_KEY));
    } catch {
      return true; // 隐私模式下 localStorage 会抛，按默认开处理
    }
  })(),
  railTab: 'members',
  railContent: null,
  composerInject: null,

  async boot() {
    // ★ v0.21.18：重入闸（StrictMode 双挂载 + 多处手动调用）
    if (booting) return;
    booting = true;
    try {
      const reqSeq = ++bootstrapReqSeq;
      const b = await api.bootstrap();
      if (!acceptBootstrap(b, reqSeq)) return;
      set((s) => ({
        ready: true,
        me: b.me,
        agents: b.agents,
        chats: mergeBootstrapChats(s.chats, b.chats),
        providers: b.providers,
        prefs: b.prefs ?? { dmAutoCard: false, theme: 'light', costUnit: 'cny', toolCards: 'all' },
        fxRate: b.fx?.cnyPerUsd ?? 0,
        coreLimits: b.coreLimits ?? { ...CORE_LIMIT_DEFAULTS },
        coreLimitsVersion: b.coreLimitsVersion ?? 0,
        videoExtract: b.videoExtract ?? { ...DEFAULT_VIDEO_EXTRACT },
        gifExtract: b.gifExtract ?? { ...DEFAULT_GIF_EXTRACT },
        chatLayout: b.chatLayout ?? 'grouped',
        locked: b.lock.locked,
        needsSetup: Boolean(b.lock.needsSetup),
      }));
      // 服务端偏好是真源；首屏那个缓存值到这里被纠正
      applyTheme(b.prefs?.theme ?? 'light');

      /**
       * ★★ v0.21.18：**已有 socket 就复用**（评审 P1-4）。
       *
       *   以前 `boot()` 每次都 `connectWs()` 新建一条、旧的那条永不关闭
       *   （`closedByUs` 一直是 false → 无限重连），而 `boot()` 至少被 7 处反复调用
       *   （开关刹车 / 存设置 / 存记忆 / 切模型档 / 归档恢复 / safe_mode 事件）。
       *   两条 socket 同时收广播 = 每个事件被 `handleWs` 处理两遍，
       *   而 `case 'stream'` 是**累加**语义 → 流式期间气泡文字翻倍，直到 `stream_end` 才纠正。
       *
       *   ★ 判活要把 `CONNECTING` 也算上（只判 `OPEN` 的话，StrictMode 下挂载即双 boot、
       *     第二条还是会在第一条连上之前造出来 —— 评审猫猫+小克都点了这条）。
       */
      const cur = get().ws;
      if (!cur || !cur.isOpen()) {
        const ws = connectWs((ev) => handleWs(ev, set, get, unreadCtrl), {
          /**
           * ★ v0.10.1：断线重连成功后**把漏掉的补回来**。
           *
           *   重连只恢复了「之后」的推送；断线那几分钟里别人发了什么、自己发的那条
           *   有没有回完，全都不在。所以重连时重拉一次 bootstrap + 当前会话的消息。
           *   （这就是千问说的「SSE 断线续传」在 WS 上的等价物：我们不做事件号，
           *     直接整段重拉 —— 消息量小，简单可靠。）
           */
          onReconnect: () => {
            void (async () => {
              try {
                const reconnectSeq = ++bootstrapReqSeq;
                const b = await api.bootstrap();
                if (!acceptBootstrap(b, reconnectSeq)) return;
                set((s) => ({
                  me: b.me,
                  agents: b.agents,
                  chats: mergeBootstrapChats(s.chats, b.chats),
                  providers: b.providers,
                  coreLimits: b.coreLimits ?? { ...CORE_LIMIT_DEFAULTS },
                  coreLimitsVersion: b.coreLimitsVersion ?? 0,
                  videoExtract: b.videoExtract ?? { ...DEFAULT_VIDEO_EXTRACT },
                  gifExtract: b.gifExtract ?? { ...DEFAULT_GIF_EXTRACT },
                  chatLayout: b.chatLayout ?? 'grouped',
                  locked: b.lock.locked,
                  needsSetup: Boolean(b.lock.needsSetup),
                }));
                const chatId = get().activeChatId;
                if (chatId) await get().loadMessages(chatId);
                void get().loadUnread();
              } catch {
                /* 重连后的补拉失败不影响 WS 本身，下次重连再来 */
              }
            })();
          },
        });
        set({ ws });
        await ws.ready;
      }

      /**
       * ★★ v0.21.18：**只在还没进过会话时才 `selectChat`**（评审 P1-5）。
       *
       *   `selectChat()` 是「换会话」的语义：清消息、清写目标、清引用、重置过滤。
       *   重跑 `boot()` 只是想刷配置，不该替用户换会话 —— 否则用户设了「将发到 X 段」，
       *   随手开一下刹车就被抹掉，下一条消息悄悄落回最新段。
       */
      const active = get().activeChatId;
      const first = active ?? b.chats[0]?.id ?? null;
      if (!active && first) await get().selectChat(first);
      else if (first) await get().loadMessages(first);
      void get().loadUnread();
    } catch (e) {
      // ★ 局域网模式下 bootstrap 会被 401 挡掉。这时**不能**只报个红条了事 ——
      //   用户看到的是一个空壳界面 + 一行「HTTP 401」，根本不知道该填什么。
      //   标记出来，让 App 弹「输入访问令牌」的卡片。
      if ((e as Error & { lanAuth?: boolean }).lanAuth) {
        set({ lanAuthRequired: true, ready: true, error: null, errorAt: 0 });
        return;
      }
      get().setError((e as Error).message); set({ ready: true });
    } finally {
      booting = false;
    }
  },

  /**
   * ★★ v0.21.18：把「刷配置」从 `boot()` 里拆出来（评审 P1-4 / P1-5 的同一条修法）。
   *   7 个调用点（开关刹车、存设置、存记忆、切档、归档恢复、safe_mode 事件、ChatView 顶栏）
   *   要的都只是「服务端数据变了，重拉一份」，没有一个需要重建 socket 或换会话。
   */
  async refreshStore() {
    try {
      const reqSeq = ++bootstrapReqSeq;
      const b = await api.bootstrap();
      if (!acceptBootstrap(b, reqSeq)) return;
      const reconciled = reconcileActiveChatOnBootstrap(get(), b.chats);
      const basePatch = {
        me: b.me,
        agents: b.agents,
        providers: b.providers,
        prefs: b.prefs ?? { dmAutoCard: false, theme: 'light', costUnit: 'cny', toolCards: 'all' },
        fxRate: b.fx?.cnyPerUsd ?? 0,
        coreLimits: b.coreLimits ?? { ...CORE_LIMIT_DEFAULTS },
        coreLimitsVersion: b.coreLimitsVersion ?? 0,
        videoExtract: b.videoExtract ?? { ...DEFAULT_VIDEO_EXTRACT },
        gifExtract: b.gifExtract ?? { ...DEFAULT_GIF_EXTRACT },
        chatLayout: b.chatLayout ?? 'grouped',
        locked: b.lock.locked,
        needsSetup: Boolean(b.lock.needsSetup),
      };
      if (!reconciled.shouldLoadMessages && reconciled.activeChatId === null) {
        countedWsMsgIds.clear();
        set((s) => ({
          ...basePatch,
          chats: mergeBootstrapChats(s.chats, b.chats),
          activeChatId: null,
          messages: reconciled.messages ?? [],
          messagesHasMore: false,
          loadingMore: false,
          sessions: reconciled.sessions ?? [],
          sessionFilter: reconciled.sessionFilter ?? 'auto',
          focusSessionId: null,
          anchorHint: '',
          replyTo: reconciled.replyTo ?? null,
          streaming: reconciled.streaming ?? {},
          reasoning: {},
          queue: reconciled.queue ?? [],
          typing: {},
        }));
      } else {
        set((s) => ({
          ...basePatch,
          chats: mergeBootstrapChats(s.chats, b.chats),
        }));
      }
      applyTheme(b.prefs?.theme ?? 'light');
      const chatId = get().activeChatId;
      if (reconciled.shouldLoadMessages && chatId) await get().loadMessages(chatId);
      void get().loadUnread();
    } catch (e) {
      if ((e as Error & { lanAuth?: boolean }).lanAuth) {
        set({ lanAuthRequired: true });
        return;
      }
      get().setError((e as Error).message);
    }
  },

  applyChatRulesUpdate(chatId, incomingChat, sentPatch) {
    set((s) => ({
      chats: s.chats.map((c) => (c.id === chatId ? applyIncomingChatRules(c, incomingChat, sentPatch) : c)),
    }));
  },

  async selectChat(id) {
    // 切走前一律 cancel 挂起中的防抖标读，绝不补发
    unreadCtrl.cancelPendingMarkRead();
    countedWsMsgIds.clear();
    set({
      activeChatId: id,
      isAtBottom: true,
      messages: [],
      messagesHasMore: false,
      loadingMore: false,
      sessions: [],
      /**
       * ★★ v0.21.11：进入会话时置 `'auto'`，等 `loadMessages` 拉回 sessions 再解成最新 active 段。
       *   **不能在这里算**——此刻 `sessions` 还是空的（上一段已经清掉了），
       *   「在 selectChat 里算一次」那个方案拿不到数据（小克/千问都点了这条）。
       */
      sessionFilter: 'auto',
      focusSessionId: null,
      anchorHint: '',
      streaming: {},
      reasoning: {},
      queue: [],
      typing: {},
      replyTo: null,
    });
    await get().loadMessages(id);
  },

  async loadMessages(chatId) {
    const loaded = await fetchMessagesForView(chatId, get().sessionFilter, { refreshSessions: true });
    if (!loaded) return;
    const targetSeq = resolveLoadReadTargetSeq(loaded.messages, loaded.readSnapshotSeq);
    if (targetSeq > 0) {
      void unreadCtrl.scheduleAutoMarkRead(chatId, targetSeq, 0);
    }
  },

  async loadMoreMessages() {
    const { loadingMore, loading, messagesHasMore, activeChatId, messages, sessionFilter } = get();
    if (loadingMore || loading || !messagesHasMore || !activeChatId || messages.length === 0) return;
    const before = Math.min(...messages.map((m) => m.seq));
    const filterSid = filterSessionId(sessionFilter);
    const reqId = messagesReqId;
    set({ loadingMore: true });
    try {
      const r = await api.messages(activeChatId, {
        limit: 200,
        before,
        ...(filterSid ? { session: filterSid } : {}),
        read: 0,
      });
      set((s) => {
        if (s.activeChatId !== activeChatId || reqId !== messagesReqId) return {};
        return {
          messages: mergeMessagesById(r.messages, s.messages),
          messagesHasMore: Boolean(r.hasMore),
          loadingMore: false,
        };
      });
    } catch (e) {
      if (get().activeChatId !== activeChatId || reqId !== messagesReqId) return;
      if ((e as Error & { lanAuth?: boolean }).lanAuth) {
        set({ lanAuthRequired: true, loadingMore: false });
        return;
      }
      get().setError((e as Error).message);
      set({ loadingMore: false });
    }
  },

  setSessionFilter(sessionId) {
    // ★ 三态：`'all'` = 用户明确要看全部（之后不会被自动填回去）；`null` 也当「全部」
    unreadCtrl.cancelPendingMarkRead();
    const chatId = get().activeChatId;
    const { sessions, anchorWarned } = get();
    const meta = sessionId ? sessions.find((s) => s.id === sessionId) : null;
    const needWarn = Boolean(
      sessionId && meta && meta.status === 'active' && shouldWarnAnchorTail(meta) && !anchorWarned.has(sessionId),
    );
    const nextWarned = needWarn && sessionId ? new Set(anchorWarned).add(sessionId) : anchorWarned;
    const nextFilter: SessionFilter = sessionId ? { sessionId } : 'all';
    set((s) => ({
      sessionFilter: sessionId ? { sessionId } : 'all',
      focusSessionId: sessionId ?? null,
      messagesHasMore: false,
      loading: Boolean(chatId),
      anchorWarned: nextWarned,
      anchorHint: needWarn && meta ? anchorTailHint(meta) : sessionId ? s.anchorHint : '',
    }));
    if (chatId) {
      void fetchMessagesForView(chatId, nextFilter).then((loaded) => {
        if (!loaded) return;
        const targetSeq = resolveLoadReadTargetSeq(loaded.messages, loaded.readSnapshotSeq);
        if (targetSeq > 0) void unreadCtrl.scheduleAutoMarkRead(chatId, targetSeq, 0);
      });
    }
  },

  async refreshSessionsAndReconcile(chatId, opts) {
    if (!chatId) return;
    const seq = (sessionsReqSeq.get(chatId) ?? 0) + 1;
    sessionsReqSeq.set(chatId, seq);
    const list = await api.sessions(chatId).catch(() => null);
    if (!list) return;
    // 丢弃过期乱序响应或已切换会话的响应
    if (get().activeChatId !== chatId || sessionsReqSeq.get(chatId) !== seq) return;
    countedWsMsgIds.clear();
    const rec = reconcileSessionFilter(get().sessionFilter, list);
    set((s) => {
      if (s.activeChatId !== chatId || sessionsReqSeq.get(chatId) !== seq) return {};
      return {
        sessions: list,
        ...(rec.changed ? { sessionFilter: rec.nextFilter, messagesHasMore: false } : {}),
        ...(rec.clearAnchorHint ? { anchorHint: '' } : {}),
      };
    });
    if (rec.changed) {
      await fetchMessagesForView(chatId, rec.nextFilter);
    } else if (opts?.action === 'deleted' && get().sessionFilter === 'all') {
      await fetchMessagesForView(chatId, 'all');
    }
  },

  clearAnchorHint() {
    set({ anchorHint: '' });
  },

  /**
   * ★★ v0.21.12：`reorderChats` / `resetChatOrder` 已整段删除 —— 拖动排序下线。
   *   左栏改成「置顶 + 按活跃排」，顺序只由 `updated_at` / `pinned` 决定，不再有本地顺序表。
   */

  /**
   * ★★ v0.21.12：切换左栏布局（两模式二选一）。
   *
   *   ★ 先改本地（点击要立刻响应），再发服务端；失败回滚并报错 ——
   *     「界面变了库里没变」是这一轮最不想再踩的坑。
   *   ★ 服务端存 `settings['ui.chat_layout']`，跟着人走（换设备打开也是同一个模式）。
   */
  async setChatLayout(mode) {
    const before = get().chatLayout;
    if (before === mode) return;
    set({ chatLayout: mode });
    try {
      await api.setChatLayout(mode);
    } catch (e) {
      set({ chatLayout: before });
      get().setError(`切换左栏布局失败：${(e as Error).message}`);
    }
  },

  /**
   * 开新会话。
   *
   * ★ 这里以前根本没有这个 action：ChatView 直接 `api.newSession()` + `loadMessages()`，
   *   而 loadMessages 不带 session 参数，所以「建了新会话」和「视图没变」同时发生。
   *   现在三件事一起做：建段 → 重拉消息和 sessions → 把焦点挪到新段（滚过去）。
   */
  async newSession() {
    const chatId = get().activeChatId;
    if (!chatId) return { ok: false, error: '没选会话' };
    try {
      const r = await api.newSession(chatId);
      set({
        sessionFilter: { sessionId: r.session.id },
        focusSessionId: r.session.id,
        anchorHint: '',
        messagesHasMore: false,
      });
      await fetchMessagesForView(chatId, { sessionId: r.session.id }, { refreshSessions: true });
      return { ok: true, title: r.session.title };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async send(text, opts) {
    const chatId = get().activeChatId;
    if (!chatId) return;
    // ★ 引用回复：调用方没显式给就取 store 里选中的那条，发完清掉
    const replyTo = opts?.replyTo ?? get().replyTo ?? undefined;
    const res = resolveSendSessionId(get().sessionFilter, get().sessions);
    if (res.kind === 'blocked') {
      get().setError(blockedSendReasonText(res.reason));
      set({ anchorHint: '' });
      void get().refreshSessionsAndReconcile(chatId);
      return;
    }
    const sessionId = res.kind === 'explicit' ? res.sessionId : null;
    try {
      const r = await api.send(chatId, text, { replyTo, attachments: opts?.attachments, ...(sessionId ? { sessionId } : {}) });
      const landed = (r as { sessionId?: string }).sessionId;
      let needFetchLanded = false;
      let needRefreshSessions = false;
      set((s) => {
        const curFilterId = filterSessionId(s.sessionFilter);
        const landedHere = Boolean(sessionId && landed && landed === sessionId);
        const isNewLanded = Boolean(landed && !s.sessions.some((x) => x.id === landed));
        if (isNewLanded) needRefreshSessions = true;
        const switchToLanded = Boolean(!sessionId && landed && (curFilterId ? landed !== curFilterId : isNewLanded));
        if (switchToLanded && landed) {
          needFetchLanded = true;
          return {
            messages: [r.userMessage],
            messagesHasMore: false,
            replyTo: null,
            anchorHint: '',
            sessionFilter: { sessionId: landed },
            focusSessionId: landed,
            scrollToBottomSeq: s.scrollToBottomSeq + 1,
          };
        }
        const exists = s.messages.some((m) => m.id === r.userMessage.id);
        return {
          ...(exists ? s : { messages: sortMessages([...s.messages, r.userMessage]) }),
          replyTo: null,
          anchorHint: '',
          ...(landedHere && landed ? { sessionFilter: { sessionId: landed }, focusSessionId: landed } : {}),
          scrollToBottomSeq: s.scrollToBottomSeq + 1,
        };
      });
      if (needFetchLanded && landed) {
        void fetchMessagesForView(chatId, { sessionId: landed }, { refreshSessions: needRefreshSessions });
        inFlightWsMsgs.set(r.userMessage.id, r.userMessage);
      } else if (needRefreshSessions) {
        void get().refreshSessionsAndReconcile(chatId);
      }
    } catch (e) {
      const err = e as Error & { body?: { code?: string } };
      const code = err.body?.code;
      if (code === 'session_archived') {
        get().setError(blockedSendReasonText('archived'));
        set({ anchorHint: '' });
        void get().refreshSessionsAndReconcile(chatId);
      } else if (code === 'session_not_found') {
        get().setError(blockedSendReasonText('missing'));
        set({ anchorHint: '' });
        void get().refreshSessionsAndReconcile(chatId);
      } else {
        get().setError(err.message);
      }
    }
  },

  async stop(msgId) {
    await api.stop(msgId).catch(() => undefined);
  },

  async retry(msgId) {
    await api.retry(msgId).catch((e) => get().setError((e as Error).message));
  },

  /**
   * ★ v0.21.5：续写。
   *   ★ 别 `.catch()` 吞掉 —— 400「这条没有断点」/ 429「次数用完」都是要让人看见的原因，
   *     和 v0.21.4 撤回那次踩的坑同一个形状（点了没反应 = 最贵的体验 bug）。
   */
  async continueMessage(msgId) {
    await api.continueMessage(msgId).catch((e) => get().setError((e as Error).message));
  },

  /**
   * 撤回一条消息。
   *
   * ★★ v0.21.4：以前这里只有 `await api.recall(...)`，**返回值连看都没看**，
   *   本地 messages 一个字段都没动 —— 界面当然「点了没反应」。
   *   现在按回执就地改：`deleted=1` + 正文清空（和 DTO 同一口径，别在本地留后门）。
   *   WS 那边也会收到同一个事件，两条路都是幂等的。
   */
  async recall(msgId) {
    try {
      const r = await api.recall(msgId);
      if (r?.ok === false) return;
      set((s) => ({
        messages: s.messages.map((m) => (m.id === msgId ? { ...m, deleted: 1, body: { text: '' }, usage: null } : m)),
      }));
    } catch (e) {
      // ★ 别吞错：撤回失败要让人看见原因（超窗口 / 已经撤回过）
      get().setError((e as Error).message);
    }
  },

  /**
   * 从这条消息分叉（DESIGN §5.2）。
   * ★ 语义：新 session 起来、源 session 不归档；**两条时间线并存**。
   *
   *   以前这里的注释写「分叉后消息列表会变短」，但代码只是 `loadMessages(chatId)` ——
   *   不带 session 过滤，列表根本没变短，注释和实现是两回事（`why` 里 L1 确实隔离了，
   *   可屏幕上看起来什么都没发生）。现在：切到分叉出来的那一段 + 焦点滚过去，
   *   分隔线上能看见「↘ 从 …岔出来」。
   */
  async fork(msgId) {
    const chatId = get().activeChatId;
    const target = get().messages.find((m) => m.id === msgId);
    if (!chatId || !target) return { ok: false, error: '找不到这条消息' };
    try {
      const r = await api.fork(chatId, target.seq);
      // ★ v0.21.11：同 newSession —— 分叉完直接看新岔出来的那一段
      //   ★ v0.21.16：分叉产出的本来就是最新 active 段，写目标直接清（硬指它只会让提示条莫名常驻）
      set({
        sessionFilter: { sessionId: r.session.id },
        focusSessionId: r.session.id,
        anchorHint: '',
        messagesHasMore: false,
      });
      await fetchMessagesForView(chatId, { sessionId: r.session.id }, { refreshSessions: true });
      return { ok: true, title: r.session.title };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  setReplyTo(id) {
    set({ replyTo: id });
  },

  /**
   * ★★ v0.21.6：报一条错（会自己消失，见 `App.tsx` 的 ErrorBar）。
   *   ★ `errorAt` 用 `Date.now()` 而不是自增计数：跨标签页/刷新也单调，
   *     而且「同一句错连报两次」也能拿到两个不同的值 —— 那种情况必须重新计时。
   */
  setError(msg) {
    set({ error: msg, errorAt: Date.now() });
  },

  clearError() {
    set({ error: null, errorAt: 0 });
  },

  setVideoExtract(cfg) {
    set({ videoExtract: cfg });
  },

  setGifExtract(cfg) {
    set({ gifExtract: cfg });
  },

  hideNotice(id) {
    set((s) => {
      if (!id || s.hiddenNotices[id]) return {};
      const next: Record<string, true> = { ...s.hiddenNotices, [id]: true };
      const keys = Object.keys(next);
      if (keys.length > HIDDEN_NOTICES_MAX) {
        for (const k of keys.slice(0, keys.length - HIDDEN_NOTICES_MAX)) delete next[k];
      }
      saveHiddenNotices(next);
      return { hiddenNotices: next };
    });
  },

  restoreNotices(ids) {
    set((s) => {
      let changed = false;
      const next = { ...s.hiddenNotices };
      for (const id of ids) {
        if (next[id]) {
          delete next[id];
          changed = true;
        }
      }
      if (!changed) return {};
      saveHiddenNotices(next);
      return { hiddenNotices: next };
    });
  },
  // ★ v0.21.9：右侧栏（真源是 railContent / railTab，preview / filesOpen 是派生便利字段）
  setRailTab(t) {
    set({ railTab: t, railOpen: true, railContent: null, preview: null });
  },
  setRailOpen(v) {
    /**
     * ★★ 2026-11-26：收起 / 展开都要**写进 localStorage**（`podchat.railOpen`）。
     *
     *   以前只改内存，于是「关掉之后刷新页面又回来了」。
     *   关掉时仍然清 `railContent`（下次展开看到级 0，不是上次那篇预览）。
     *   `try` 住是因为隐私模式 / 配额满时 `setItem` 会抛 —— 存不进去只是下次回到默认，
     *   不该把点击本身搞挂。
     */
    try {
      localStorage.setItem(RAIL_OPEN_KEY, serializeRailOpen(v));
    } catch {
      /* 存不进去就算了，不影响这次开关 */
    }
    set(v ? { railOpen: true } : { railOpen: false, railContent: null, preview: null });
  },
  openRail(c) {
    /**
     * ★ 进级 1 要**同时**做三件事（吉米奈定稿轮抓到的断链就在这里）：
     *   ① 记住内容 ② 展开侧栏 ③ 如果是从文件树进的，把页签切到「文件」。
     *   少 ② 的话窄屏（sheet 关着）点完只剩一张关掉的卡片 —— 用户看到的是「什么都没发生」。
     */
    set((s) => ({
      railContent: c,
      railOpen: true,
      railTab: c.kind === 'preview' || c.kind === 'blob-preview' ? 'files' : s.railTab,
      // preview 兼容字段是 railContent 的派生态：只指 path 预览，不把 blob 冒充 path
      preview: c.kind === 'preview' ? { path: c.path, agent: c.agent } : null,
    }));
  },
  backToNav() {
    set({ railContent: null, preview: null });
  },

  // ★ v0.18：文件预览 / 抽屉 / 插入输入框
  openPreview(path, agent) {
    // 预览 = 级 1 内容；不再开独立浮层
    set((s) => ({
      railContent: { kind: 'preview', path, agent },
      railOpen: true,
      railTab: s.railTab === 'files' ? s.railTab : 'files',
      preview: { path, agent },
    }));
  },
  openBlobPreview(messageId, index, name) {
    // ★ v1.17.4（5a）：附件 blob 快照 → 右栏级 1（同一个 railContent/railOpen/railTab 机制，不开新浮层）
    set((s) => ({
      railContent: { kind: 'blob-preview', messageId, index, ...(name ? { name } : {}) },
      railOpen: true,
      railTab: s.railTab === 'files' ? s.railTab : 'files',
      preview: null, // preview 兼容字段只表示 path 预览或为空
    }));
  },
  closePreview() {
    set({ railContent: null, preview: null });
  },
  setFilesOpen(v) {
    set(v ? { railTab: 'files', railOpen: true } : { railTab: 'members', railContent: null, preview: null });
  },
  focusFiles(v) {
    set({ railTab: 'files', railOpen: true, railContent: null, preview: null, filesFocus: v });
  },
  injectComposer(text) {
    set({ composerInject: { text, n: (get().composerInject?.n ?? 0) + 1 } });
  },

  setMobileInChat(v) {
    const prev = get().mobileInChat;
    if (prev === v) return;
    set({ mobileInChat: v });
    if (!v) {
      unreadCtrl.cancelPendingMarkRead();
      return;
    }
    const active = get().activeChatId;
    if (!active) return;
    if (isChatActivelyViewed(buildViewCtx(get(), active))) {
      const seq = maxDeliveredSeq(get().messages);
      if (seq > 0) void unreadCtrl.scheduleAutoMarkRead(active, seq);
    }
  },

  setIsAtBottom(v) {
    const prev = get().isAtBottom;
    if (prev === v) return;
    set({ isAtBottom: v });
    if (!v) {
      unreadCtrl.cancelPendingMarkRead();
      return;
    }
    const active = get().activeChatId;
    if (!active) return;
    if (isChatActivelyViewed(buildViewCtx(get(), active))) {
      const seq = maxDeliveredSeq(get().messages);
      if (seq > 0) void unreadCtrl.scheduleAutoMarkRead(active, seq);
    }
  },

  onVisibilityChange(visibility) {
    if (visibility !== 'visible') {
      unreadCtrl.cancelPendingMarkRead();
      return;
    }
    void get().loadUnread();
    const active = get().activeChatId;
    if (!active) return;
    if (isChatActivelyViewed(buildViewCtx(get(), active, 'visible'))) {
      const seq = maxDeliveredSeq(get().messages);
      if (seq > 0) void unreadCtrl.scheduleAutoMarkRead(active, seq);
    }
  },

  async loadUnread() {
    const token = unreadCtrl.beginLoadUnread();
    try {
      const r = await api.unread();
      unreadCtrl.applyLoadUnreadSnapshot(token, r.chats ?? []);
    } catch {
      /* 未读拉不到不影响主干 */
    }
  },

  setLocked(v) {
    set((s) => ({ locked: v, needsSetup: v ? s.needsSetup : false }));
  },

  setLanAuthRequired(v) {
    set({ lanAuthRequired: v });
  },

  /**
   * 改偏好：先把本地改了（开关立刻响应），再写服务端。
   * ★ 写失败要把本地回滚 —— 否则界面显示「开了」、库里还是关的，下次刷新打脸。
   */
  async savePrefs(patch) {
    const before = get().prefs;
    const next = { ...before, ...patch };
    set({ prefs: next });
    // 外观先本地生效（不等网络）；保存失败再回滚
    applyTheme(next.theme);
    try {
      const r = await api.savePrefs(patch);
      if (r?.prefs) {
        set({ prefs: r.prefs });
        applyTheme(r.prefs.theme);
      }
    } catch {
      set({ prefs: before });
      applyTheme(before.theme);
      throw new Error('偏好保存失败');
    }
  },

  async saveCoreLimits(patch) {
    try {
      const r = await api.setCoreLimits({ ...patch, expectedVersion: get().coreLimitsVersion });
      set({ coreLimits: r.limits, coreLimitsVersion: r.version });
      return r;
    } catch (e) {
      const err = e as Error & {
        status?: number;
        body?: { code?: string; currentVersion?: number; limits?: CoreLimits; error?: string };
      };
      if (err.status === 409 && err.body?.code === 'VERSION_CONFLICT') {
        if (err.body.limits && typeof err.body.currentVersion === 'number') {
          set({ coreLimits: err.body.limits, coreLimitsVersion: err.body.currentVersion });
        }
        throw new Error(err.body.error ?? '配置已被其他窗口修改，已刷新为最新值，请确认后重试');
      }
      throw e;
    }
  },

  agentOf(id) {
    if (!id) return undefined;
    return get().agents.find((a) => a.id === id);
  },

  chatOf(id) {
    if (!id) return undefined;
    return get().chats.find((c) => c.id === id);
  },

  /** 时间线视图模型（按 session 分段；filter 非空时只留那一段） */
  timeline() {
    return assembleView({
      messages: get().messages,
      sessions: get().sessions,
      filter: get().sessionFilter,
      activeSessionId: activeSessionIdOf(get().sessions),
    });
  },

  activeSessionId() {
    return activeSessionIdOf(get().sessions);
  },
  };
});

function handleWs(
  ev: Record<string, unknown>,
  set: (partial: Partial<State> | ((s: State) => Partial<State>)) => void,
  get: () => State,
  unreadCtrl: UnreadController,
): void {
  const t = ev.t as string;
  const chatId = ev.chatId as string | undefined;
  const active = get().activeChatId;
  const sameChat = !chatId || chatId === active;

  switch (t) {
    case 'message': {
      const msg = ev.msg as Message;
      if (!msg) return;
      /**
       * ★ 2026-12-01（六月报的「左栏非当前会话看不到最近消息」）：
       *   以前这里对非当前 chat 直接 return，左栏预览永远停在 bootstrap 那一份。
       *   现在先把可见消息折成 `last_message` 更新 `chats`（排序走 `sortChats()`），
       *   再决定要不要更新当前会话的消息流。
       *   ★ queued 占位 / tool_result / pass 折不出 preview，不顶掉旧预览。
       */
      const preview = previewOfMessage(msg);
      if (preview) {
        set((s) => ({
          chats: s.chats.map((c) =>
            c.id === msg.chatId ? { ...c, last_message: preview, updated_at: preview.at } : c,
          ),
        }));
      }
      if (msg.chatId !== active) return;
      set((s) => {
        const curFilterId = filterSessionId(s.sessionFilter);
        const matchesView = !curFilterId || msg.sessionId === curFilterId;
        const countable = isCountableMessage(msg);
        const streaming = { ...s.streaming };
        delete streaming[msg.id];
        const reasoning = { ...s.reasoning };
        delete reasoning[msg.id];

        const bumpSessionCount = (sessions: SessionMeta[]): SessionMeta[] => {
          if (!countable || countedWsMsgIds.has(msg.id)) return sessions;
          countedWsMsgIds.add(msg.id);
          return sessions.map((x) =>
            x.id === msg.sessionId ? { ...x, message_count: (x.message_count ?? 0) + 1 } : x,
          );
        };

        if (!matchesView) {
          return {
            streaming,
            reasoning,
            sessions: bumpSessionCount(s.sessions),
          };
        }

        const idx = s.messages.findIndex((m) => m.id === msg.id);
        const next = idx >= 0 ? s.messages.map((m, i) => (i === idx ? msg : m)) : [...s.messages, msg];
        if (s.loading) inFlightWsMsgs.set(msg.id, msg);
        return {
          messages: sortMessages(next),
          streaming,
          reasoning,
          sessions: idx >= 0 ? s.sessions : bumpSessionCount(s.sessions),
        };
      });
      if (active && isChatActivelyViewed(buildViewCtx(get(), active))) {
        const seq = maxDeliveredSeq(get().messages);
        if (seq > 0) void unreadCtrl.scheduleAutoMarkRead(active, seq, 300);
      }
      break;
    }
    case 'message_status': {
      if (!sameChat) return;
      const msgId = ev.msgId as string;
      const status = ev.status as Message['status'];
      /**
       * ★ v0.21.4：撤回是**事件**，不是状态变更。
       *   以前这条广播里 status 还是 `done`，前端只认 status，于是「撤回」在别的窗口里
       *   完全看不出来（要刷新一次才会整条消失）。
       */
      if (ev.deleted) {
        set((s) => ({
          messages: s.messages.map((m) => (m.id === msgId ? { ...m, deleted: 1, body: { text: '' }, usage: null } : m)),
        }));
        return;
      }
      set((s) => ({
        messages: s.messages.map((m) => (m.id === msgId ? { ...m, status } : m)),
      }));
      if (active && isChatActivelyViewed(buildViewCtx(get(), active))) {
        const seq = maxDeliveredSeq(get().messages);
        if (seq > 0) void unreadCtrl.scheduleAutoMarkRead(active, seq, 300);
      }
      break;
    }
    case 'stream': {
      if (!sameChat) return;
      const msgId = ev.msgId as string;
      const delta = ev.delta as string;
      const channel = (ev.channel as string) || 'text';
      if (channel === 'reasoning') {
        set((s) => ({ reasoning: { ...s.reasoning, [msgId]: (s.reasoning[msgId] || '') + delta } }));
      } else {
        set((s) => ({
          streaming: { ...s.streaming, [msgId]: (s.streaming[msgId] || '') + delta },
          messages: s.messages.map((m) => (m.id === msgId ? { ...m, status: 'streaming' } : m)),
        }));
      }
      break;
    }
    case 'stream_end': {
      if (!sameChat) return;
      const msgId = ev.msgId as string;
      const usage = ev.usage as Message['usage'];
      set((s) => {
        const streaming = { ...s.streaming };
        const reasoning = { ...s.reasoning };
        const text = streaming[msgId];
        const reas = reasoning[msgId];
        delete streaming[msgId];
        delete reasoning[msgId];
        return {
          streaming,
          reasoning,
          messages: s.messages.map((m) =>
            m.id === msgId
              ? { ...m, usage: usage ?? m.usage, body: { ...m.body, text: text !== undefined ? text : m.body.text, reasoning: reas ?? m.body.reasoning } }
              : m,
          ),
        };
      });
      if (active && isChatActivelyViewed(buildViewCtx(get(), active))) {
        const seq = maxDeliveredSeq(get().messages);
        if (seq > 0) void unreadCtrl.scheduleAutoMarkRead(active, seq, 300);
      }
      break;
    }
    case 'queue': {
      if (!sameChat) return;
      set({ queue: (ev.items as State['queue']) || [] });
      break;
    }
    case 'typing': {
      if (!sameChat) return;
      const agentId = ev.agentId as string;
      const on = !!ev.on;
      set((s) => ({ typing: { ...s.typing, [agentId]: on } }));
      break;
    }
    case 'ext_presence': {
      const agentId = ev.agentId as string;
      if (!agentId) break;
      const online = !!ev.online;
      const lastSeenAt = typeof ev.lastSeenAt === 'number' ? ev.lastSeenAt : null;
      set((s) => ({
        agents: s.agents.map((a) => (a.id === agentId ? { ...a, online, last_seen_at: lastSeenAt } : a)),
      }));
      break;
    }
    case 'message_updated': {
      // 识图描述回来了（DESIGN §22）：只替换这一条，不动别的
      const msg = ev.msg as Message;
      if (!msg || msg.chatId !== active) break;
      set((s) => ({ messages: s.messages.map((m) => (m.id === msg.id ? msg : m)) }));
      break;
    }
    case 'chats_changed': {
      /**
       * ★★ v0.21.20：三件一起修（评审 §3.5）。
       *   ① `ev.chatId` 以前完全被忽略 —— 别人改的是别的会话也要重拉当前这条（白拉 200 条）；
       *   ② `chats` 列表没跟着刷（跨标签改名 / 置顶 / 归档不传播）；
       *   ③ `active` 为 null 时以前调 `loadMessages('')` → `/api/chats//messages`，
       *      服务端这版起会回 404（v0.21.20 补的入口校验），于是界面弹红条。
       *      **没有活动会话时就该什么都不做**，而不是拿空字符串去问。
       */
      void get().refreshStore();
      break;
    }
    case 'stickers_changed': {
      /**
       * ★ v0.22：表情库变了（任何一个标签页 / 第二个窗口改的都算）。
       *   正文里的 `[标签]` 是前端按映射表渲染的，不重拉就一直是旧表。
       *   ★ 这里**只重拉表情表**，不碰 store / ws —— 跟 `refreshStore` 同一条纪律。
       */
      void refreshStickers();
      break;
    }
    case 'safe_mode': {
      /**
       * ★ v0.12 刹车总开关：**重拉 bootstrap 拿最新 rules**。
       *
       *   为什么不就地改 store 里那份 chat.rules：`safe_mode_until` 是服务端算的时间戳，
       *   本地拼一个会和「自动过期」的口径漂。重拉是最省心的 —— 这条事件很少发生，
       *   一次 bootstrap 的代价可以忽略。
       */
      // ★★ v0.21.18：这里**必须用 refreshStore()**，不能 boot() ——
      //   这是在 WS 事件回调里，boot() 会在 socket 自己的回调里再建一条 socket，
      //   旧的不关 → 每个后续事件被处理两遍（评审小克点出来的）。
      void get().refreshStore();
      break;
    }
    case 'session_changed': {
      // 后端开了新会话/分叉/归档/删除：经 sessionsReqSeq + reconcileSessionFilter 统一刷新对账
      if (!sameChat) break;
      const targetChatId = chatId ?? active ?? '';
      if (!targetChatId) break;
      const action = typeof ev.action === 'string' ? ev.action : undefined;
      void get().refreshSessionsAndReconcile(targetChatId, { action });
      break;
    }
    case 'unread': {
      const cid = ev.chatId as string;
      const count = Number(ev.count ?? 0);
      if (cid) unreadCtrl.onWsUnread(cid, count);
      break;
    }
    case 'turn_continue': {
      // 自动接力：本子轮又抽到人了，刷新一下队列视图就行
      break;
    }
    case 'lock': {
      set({ locked: !!ev.locked });
      break;
    }
    default:
      break;
  }
}
