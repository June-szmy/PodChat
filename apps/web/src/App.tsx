// 应用外壳：三栏布局 + 移动端单栏 + 解锁遮罩
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ChatList } from './components/ChatList.tsx';
import { ChatView } from './components/ChatView.tsx';
import { RightPanel } from './components/RightPanel.tsx';
import { Settings } from './components/Settings.tsx';
import { SideRail } from './components/SideRail.tsx';
import { ErrorBar } from './components/ErrorBar.tsx';
import { PasswordField } from './components/PasswordField.tsx';
import { useStore } from './lib/store.ts';
import { api, setLanToken } from './lib/api.ts';
import { exchangeToken, storedToken } from './lib/lan.ts';
import { watchTheme } from './lib/theme.ts';
import { railWidth, hasRailToggle, isNarrow, NAV_DEFAULT, NAV_MIN, NAV_MAX, CONTENT_DEFAULT, CONTENT_MIN, CONTENT_MAX } from './lib/rail.ts';
import { toDocVisibility } from './lib/unread.ts';
import styles from './App.module.css';

// ---------------------------------------------------------------- 列宽拖拽
//
// ★ 为什么要自己写：项目零依赖（DESIGN §2.5），而拖列宽就是 30 行 mouse 事件。
//   现成的写法在 Composer 的输入框高度上已经用过一遍（localStorage + 双击复位 + 钳位）。

const SIDE_DEFAULT = 268;
const SIDE_MIN = 200;
const SIDE_MAX = 360;
/** 导航态（级 0）宽度，沿用现有 key */
const RIGHT_KEY = 'podchat.rightW';
/** ★ v0.21.9：内容态（级 1）是**另一个**宽度，另一个 key —— 240 塞不下记忆正文 */
const CONTENT_KEY = 'podchat.rightCW';
const SIDE_KEY = 'podchat.sideW';

function loadWidth(key: string, def: number, min: number, max: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    if (Number.isFinite(v) && v >= min && v <= max) return Math.round(v);
  } catch {
    /* 隐私模式禁用 localStorage 时用默认值 */
  }
  return def;
}

/** 视口宽度：720~1080 这段右栏是隐藏的，群成员得有个入口（v0.14.2 补的洞） */
function useViewportWidth(): number {
  const [w, setW] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth));
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}

/**
 * 窄屏的右侧栏（<1080，DESIGN §3.7）。
 * ★ 以前这里是 `MobileMembersDrawer`（只有成员/文件两个页签）。
 *   现在记忆和预览也进了侧栏，窄屏必须能到级 1，所以直接复用 `SideRail` ——
 *   **一份层级逻辑，两个外壳**。
 */
function MobileMembersDrawer({ onClose }: { onClose: () => void }) {
  return (
    <div className={styles.drawerOverlay} onClick={onClose}>
      <aside className={styles.drawer} onClick={(e) => e.stopPropagation()}>
        <div className={styles.drawerTabs}>
          <span className={styles.drawerTitle}>面板</span>
          <button className={styles.drawerClose} onClick={onClose} title="关闭">
            ✕
          </button>
        </div>
        <SideRail inSheet />
      </aside>
    </div>
  );
}

/**
 * 局域网令牌输入卡（DESIGN §11.3 / §25）。
 *
 * ★ 它和「口令解锁」是**两件事**，别混：
 *   口令解锁 = 解开 provider 密钥的信封（数据层）；
 *   访问令牌  = 这台机器的服务让不让你进来（传输层）。
 *   所以两张卡分开、文案也分开写。
 */
function LanAuthOverlay() {
  const [tok, setTok] = useState(storedToken());
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const required = useStore((s) => s.lanAuthRequired);
  const boot = useStore((s) => s.boot);

  if (!required) return null;

  async function submit() {
    const t = tok.trim();
    if (!t) return;
    setBusy(true);
    setErr('');
    try {
      const ok = await exchangeToken(t);
      if (!ok) {
        setErr('令牌不对（家里那台电脑的「设置 → 连接与网络」里能抄到）');
        return;
      }
      setLanToken(t);
      useStore.setState({ lanAuthRequired: false });
      await boot();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.overlay}>
      <div className={styles.lockCard}>
        <div className={styles.logo}>PodChat</div>
        <p className={styles.lockHint}>这台服务开了局域网访问，先贴一下访问令牌</p>
        <input
          type="text"
          value={tok}
          onChange={(e) => setTok(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void submit()}
          placeholder="访问令牌"
          className={styles.lockInput}
          autoFocus
        />
        {err && <div className={styles.lockError}>{err}</div>}
        <button className={styles.lockButton} onClick={() => void submit()} disabled={busy || !tok.trim()}>
          {busy ? '验证中…' : '进入'}
        </button>
        <p className={styles.lockNote}>
          令牌在跑服务那台机器的设置页「连接与网络」页签里；也可以直接用家里发给你的带 <code>#token=</code> 的地址打开。
        </p>
      </div>
    </div>
  );
}

function UnlockOverlay() {
  const [pass, setPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useStore((s) => s.locked);
  const needsSetup = useStore((s) => s.needsSetup);
  const setLocked = useStore((s) => s.setLocked);
  const boot = useStore((s) => s.boot);

  if (!locked) return null;

  async function doUnlock() {
    const trimmed = pass.trim();
    if (!trimmed) return;
    if (needsSetup) {
      if (trimmed.length < 4) {
        setErr('主口令至少需要 4 位字符');
        return;
      }
      if (trimmed !== confirmPass.trim()) {
        setErr('两次输入的口令不一致');
        return;
      }
    }
    setBusy(true);
    setErr('');
    try {
      await api.unlock(trimmed);
      setLocked(false);
      await boot();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.overlay}>
      <form
        className={styles.lockCard}
        /**
         * ★ v0.21.12：改成 `<form>` —— 这样密码管理器才认得出「这是登录表单」，
         *   才会给自动填充；纯 `<div>` + 一个按钮，它会当成「随便一个输入框」不管。
         *   同时把回车提交交给浏览器原生行为（submit），不再自己 onKeyDown 判 Enter。
         */
        onSubmit={(e) => {
          e.preventDefault();
          void doUnlock();
        }}
      >
        <div className={styles.logo}>PodChat</div>
        {needsSetup ? (
          <>
            <p className={styles.lockHint}>首次设置主口令（用于信封加密保存 provider 密钥）</p>
            <PasswordField
              value={pass}
              onChange={setPass}
              placeholder="设置主口令（至少 4 位）"
              className={styles.lockInput}
              label="设置主口令"
              autoFocus
            />
            <div style={{ marginTop: 8 }}>
              <PasswordField
                value={confirmPass}
                onChange={setConfirmPass}
                placeholder="再次输入确认口令"
                className={styles.lockInput}
                label="确认主口令"
                onEnter={() => void doUnlock()}
              />
            </div>
            {err && <div className={styles.lockError}>{err}</div>}
            <button
              type="submit"
              className={styles.lockButton}
              disabled={busy || pass.trim().length < 4 || !confirmPass.trim()}
            >
              {busy ? '初始化中…' : '完成设置并进入'}
            </button>
            <p className={styles.lockNote}>
              数据默认保存在便携包 <code>data/</code> 目录（可用 <code>portable.json</code> 或 <code>DATA_DIR</code> 自定义）。忘口令将无法解密已有密钥，请妥善保存。
            </p>
          </>
        ) : (
          <>
            <p className={styles.lockHint}>输入口令解锁（provider 密钥用信封加密保存）</p>
            <PasswordField
              value={pass}
              onChange={setPass}
              placeholder="口令"
              className={styles.lockInput}
              label="解锁口令"
              autoFocus
              onEnter={() => void doUnlock()}
            />
            {err && <div className={styles.lockError}>{err}</div>}
            <button type="submit" className={styles.lockButton} disabled={busy || !pass.trim()}>
              {busy ? '解锁中…' : '解锁'}
            </button>
            <p className={styles.lockNote}>首次使用输入任意口令（≥4 位）即完成初始化。忘口令 = 密钥打不开，README 已警示。</p>
          </>
        )}
      </form>
    </div>
  );
}

export default function App() {
  const boot = useStore((s) => s.boot);
  const ready = useStore((s) => s.ready);
  /** ★ v0.21.6：错误条挪进 `<ErrorBar />`（自己管计时与关闭），外壳只负责挂上去 */
  /**
   * 手机是否在「会话详情」那一屏。
   *
   * ★ v0.11.2 加了两件事，都是为了「退得回去」：
   *   ① 头部左上一个「‹」按钮（ChatView 的 onBack，只在手机上给）
   *   ② **浏览器/系统返回键也能退**（popstate）—— 安卓的返回手势是肌肉记忆，
   *      只给按钮不给手势，用户按了返回会直接退出整个页面。
   */
  const [mobileChat, setMobileChat] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<'rules' | undefined>(undefined);
  /** 手机端的群成员抽屉（桌面右栏窄屏时是隐藏的，成员得有个入口） */
  const [membersOpen, setMembersOpen] = useState(false);
  const activeChatId = useStore((s) => s.activeChatId);
  const prefs = useStore((s) => s.prefs);
  const width = useViewportWidth();

  // 「跟随系统」时系统切浅/深要实时跟
  useEffect(() => watchTheme(prefs.theme), [prefs.theme]);

  const appRef = useRef<HTMLDivElement>(null);
  const [sideW, setSideW] = useState(() => loadWidth(SIDE_KEY, SIDE_DEFAULT, SIDE_MIN, SIDE_MAX));
  /** 导航态宽度（级 0） */
  const [navW, setNavW] = useState(() => loadWidth(RIGHT_KEY, NAV_DEFAULT, NAV_MIN, NAV_MAX));
  /** 内容态宽度（级 1） */
  const [contentW, setContentW] = useState(() => loadWidth(CONTENT_KEY, CONTENT_DEFAULT, CONTENT_MIN, CONTENT_MAX));
  const railOpen = useStore((s) => s.railOpen);
  const railContent = useStore((s) => s.railContent);
  /** ★ 2026-11-26：顶栏开关要从 App 传下去（`ChatView` 只负责显示） */
  const setRailOpen = useStore((s) => s.setRailOpen);
  const setRailTab = useStore((s) => s.setRailTab);
  const railTab = useStore((s) => s.railTab);
  const selectChat = useStore((s) => s.selectChat);
  const setMobileInChat = useStore((s) => s.setMobileInChat);
  const onVisibilityChange = useStore((s) => s.onVisibilityChange);
  const dragRef = useRef<{ which: 'side' | 'right'; startX: number; startW: number; cur: number } | null>(null);

  /**
   * ★ v0.21.9：右栏实际宽度由 `railWidth()` 算 —— 它要同时考虑
   *   视口宽度和左栏，保证聊天区不被压破 280px（DESIGN §3.9）。
   */
  const railW = railWidth(railContent, navW, contentW, railOpen, width, sideW);

  /**
   * 拖列宽。
   * ★ 拖动过程中只改 CSS 变量、不 setState —— 每帧重渲染整个 App（含消息流）会卡；
   *   松手才落到 state + localStorage。
   * ★ v0.21.9：右栏现在是「级 0 拖 navW / 级 1 拖 contentW」，两个宽度各自独立。
   */
  function startDrag(which: 'side' | 'right', e: React.MouseEvent) {
    e.preventDefault();
    const atLevel1 = which === 'right' && !!railContent;
    const startW = which === 'side' ? sideW : atLevel1 ? contentW : navW;
    dragRef.current = { which, startX: e.clientX, startW, cur: startW };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const min = which === 'side' ? SIDE_MIN : atLevel1 ? CONTENT_MIN : NAV_MIN;
    const max = which === 'side' ? SIDE_MAX : atLevel1 ? CONTENT_MAX : NAV_MAX;

    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const raw = d.which === 'side' ? d.startW + (ev.clientX - d.startX) : d.startW - (ev.clientX - d.startX);
      const val = Math.round(Math.min(Math.max(raw, min), max));
      d.cur = val;
      appRef.current?.style.setProperty(d.which === 'side' ? '--side-w' : '--right-w', `${val}px`);
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      const d = dragRef.current;
      dragRef.current = null;
      if (!d) return;
      if (d.which === 'side') {
        setSideW(d.cur);
        try {
          localStorage.setItem(SIDE_KEY, String(d.cur));
        } catch {
          /* 忽略 */
        }
      } else if (atLevel1) {
        setContentW(d.cur);
        try {
          localStorage.setItem(CONTENT_KEY, String(d.cur));
        } catch {
          /* 忽略 */
        }
      } else {
        setNavW(d.cur);
        try {
          localStorage.setItem(RIGHT_KEY, String(d.cur));
        } catch {
          /* 忽略 */
        }
      }
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  /** 双击分隔条 = 恢复默认宽度 */
  function resetWidth(which: 'side' | 'right') {
    const atLevel1 = which === 'right' && !!railContent;
    const def = which === 'side' ? SIDE_DEFAULT : atLevel1 ? CONTENT_DEFAULT : NAV_DEFAULT;
    appRef.current?.style.setProperty(which === 'side' ? '--side-w' : '--right-w', `${def}px`);
    if (which === 'side') {
      setSideW(def);
      try {
        localStorage.removeItem(SIDE_KEY);
      } catch {
        /* 忽略 */
      }
    } else if (atLevel1) {
      setContentW(def);
      try {
        localStorage.removeItem(CONTENT_KEY);
      } catch {
        /* 忽略 */
      }
    } else {
      setNavW(def);
      try {
        localStorage.removeItem(RIGHT_KEY);
      } catch {
        /* 忽略 */
      }
    }
  }

  useEffect(() => {
    void boot();
  }, [boot]);

  // 同步桌面/移动端会话详情屏可见态（跨 720 断点与进入/退出详情屏保持一致）
  useEffect(() => {
    setMobileInChat(width >= 720 ? true : mobileChat);
  }, [width, mobileChat, setMobileInChat]);

  // 顶层监听页面前后台切换：hidden 取消挂起标读，visible 补拉未读并按已呈现水位自动标读
  useEffect(() => {
    const handleVisibility = () => {
      onVisibilityChange(toDocVisibility(document.visibilityState));
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [onVisibilityChange]);

  // 进了会话（且是手机）就切到详情屏，并往历史里压一条 —— 这样系统返回键能退回来
  useEffect(() => {
    if (activeChatId && window.innerWidth < 720 && !mobileChat) {
      setMobileChat(true);
      window.history.pushState({ podchat: 'chat' }, '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId]);

  // 系统返回键：还在详情屏就退回列表（并消费掉这次历史条目）
  useEffect(() => {
    function onPop() {
      setMobileChat(false);
      setMembersOpen(false);
    }
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  if (!ready) {
    return <div className={styles.splash}>PodChat 正在启动…</div>;
  }

  /**
   * ★★ v0.23.2：打开「综合」页（成员 + 上下文）。
   *   窄屏走抽屉（右栏在 ≤1080 是 display:none，必须开 sheet），桌面把右栏打开。
   */
  function openCombo() {
    /**
     * ★ 三态（评审小克/小嘎）：没开 → 开并切到综合；开着但在别的页 → 切页；**已经在综合 → 收起**。
     *   只切页的话，按钮点着没反馈，像坏了。
     * ★ 断点用 isNarrow()（1080）而不是 720：720~1080（平板/横屏）右栏也是藏的，必须开抽屉。
     */
    if (isNarrow(width)) {
      setRailTab('members');
      setMembersOpen(true);
      return;
    }
    if (!railOpen) {
      setRailTab('members');
      setRailOpen(true);
      return;
    }
    if (railTab !== 'members') setRailTab('members');
    else setRailOpen(false);
  }

  /**
   * ★★ v0.23.2（六月报的 bug）：手机从详情屏退回列表后，**点同一个会话进不去**。
   *
   *   根因：下钻是 `useEffect(..., [activeChatId])` 触发的，而退回列表时 `activeChatId` 没清；
   *   再点同一个会话，`selectChat` 设的还是同一个 id → state 没变化 → effect 不重跑 → mobileChat 仍是 false。
   *
   *   修法：进详情屏这件事不再只挂在「activeChatId 变了」上 —— 列表点击单独走这个函数，
   *   它**总是**把详情屏打开（并保证历史里只有一条），跟 id 有没有变无关。
   */
  function openChatFromList(id: string) {
    if (width < 720) {
      setMobileChat(true);
      setMobileInChat(true);
      if (window.history.state?.podchat !== 'chat') window.history.pushState({ podchat: 'chat' }, '');
    } else {
      setMobileInChat(true);
    }
    void selectChat(id);
  }

  /** 从详情屏退回列表（按钮走这里；走的时候把压进去的那条历史条目也退掉） */
  function backToList() {
    setMembersOpen(false);
    setMobileChat(false);
    setMobileInChat(false);
    // pushState 压过一条的话，这里退一条，免得用户再按返回要按两次
    if (window.history.state?.podchat === 'chat') window.history.back();
  }

  return (
    <div
      ref={appRef}
      className={styles.app}
      /**
       * ★ v0.21.9：`--right-w` 写的是**算好的实际宽度**（`railWidth()` 的结果），
       *   不是 navW —— 因为级 1 时它要变成 contentW，而且还得被视口夹过。
       *   拖动中途 JS 会临时抢写这个变量（每帧不 setState），松手后再交回这里。
       */
      style={{ '--side-w': `${sideW}px`, '--right-w': `${railW}px` } as CSSProperties}
    >
      <div className={`${styles.side} ${mobileChat ? styles.hideMobile : ''}`}>
        <ChatList
          onOpenSettings={() => {
            setSettingsInitialTab(undefined);
            setSettingsOpen(true);
          }}
          onOpenChat={openChatFromList}
        />
      </div>
      <div
        className={`${styles.hResizer} ${styles.sideResizer} ${mobileChat ? styles.hideMobile : ''}`}
        onMouseDown={(e) => startDrag('side', e)}
        onDoubleClick={() => resetWidth('side')}
        title="拖动调整会话列表宽度（双击复位）"
        role="separator"
        aria-orientation="vertical"
      />
      <div className={`${styles.center} ${mobileChat ? '' : styles.hideMobile}`}>
        <ChatView
          onOpenSettings={(tab) => {
            setSettingsInitialTab(tab);
            setSettingsOpen(true);
          }}
          onOpenContext={openCombo}
          compact={width < 720}
          // 只在手机上给「返回」（桌面上没有可返回的地方）
          onBack={mobileChat ? backToList : undefined}
          // ★ 右栏在 <1080 时是隐藏的（App.module.css 的媒体查询）——
          //   以前这里只在 <720 的手机模式给成员入口，中间那段就彻底没入口了。
          // ★ v0.21.11：断点收进 `lib/rail.ts` 的 `isNarrow()`，别在这里再写一个 1080
          onOpenMembers={isNarrow(width) ? () => setMembersOpen(true) : undefined}
          /**
           * ★★ 2026-11-26（六月报的问题）：桌面侧栏的开关入口。
           *
           *   以前**桌面（>1080）把右侧栏收起来之后就没有任何按钮能打开它** ——
           *   `onOpenMembers` 只在窄屏传，而 `railOpen` 当时也不写 localStorage，
           *   于是「关掉侧栏」= 只能刷新页面。
           *
           *   现在：常驻顶栏 + 状态写进 localStorage（见 store.setRailOpen）。
           *   ★ 只在桌面传 —— 窄屏右栏本来就不显示，那个位置走 `onOpenMembers`。
           *   ★★ v0.21.11：侧栏里那个重复的「› 收起」已删（六月），**这个按钮现在是
           *     桌面收起侧栏的唯一入口**，所以它的渲染条件必须和 `inSheet` 严格互补。
           *     用 `hasRailToggle()` 就是为这件事：两处都从 `RAIL_BREAKPOINT` 算。
           */
          onToggleRail={hasRailToggle(width) ? () => setRailOpen(!railOpen) : undefined}
        />
      </div>
      <div
        className={`${styles.hResizer} ${styles.rightResizer} ${mobileChat ? styles.hideMobile : ''} ${
          railOpen ? '' : styles.rightResizerGone
        }`}
        onMouseDown={(e) => startDrag('right', e)}
        onDoubleClick={() => resetWidth('right')}
        title="拖动调整右栏宽度（双击复位）"
        role="separator"
        aria-orientation="vertical"
      />
      <div className={`${styles.right} ${mobileChat ? styles.hideMobile : ''} ${railOpen ? '' : styles.rightGone}`}>
        {/** ★ v0.23.2：上下文并进「综合」页了，右栏不再有两种内容 */}
        <RightPanel visible={!isNarrow(width) && railOpen} />
      </div>
      {membersOpen && <MobileMembersDrawer onClose={() => setMembersOpen(false)} />}
      {/* ★ v0.21.6：错误条自己会消失、也能关（以前只写在 App.module.css 里，永远挂着） */}
      <ErrorBar />
      {settingsOpen && (
        <Settings
          initialTab={settingsInitialTab}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsInitialTab(undefined);
          }}
        />
      )}
      {/* ★ v0.21.9：预览不再是独立浮层 —— 它成了右栏/窄屏 sheet 的级 1 内容（DESIGN §3） */}
      <UnlockOverlay />
      <LanAuthOverlay />
    </div>
  );
}
