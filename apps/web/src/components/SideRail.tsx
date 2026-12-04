// 右侧栏外壳：级 0（成员 / 文件）↔ 级 1（记忆 / 预览）的唯一栈逻辑
//
// 起因（六月 2026-11-24）：记忆抽屉和文件预览都是「占满右半边」的模态浮层，
//   看记忆时没法接着聊天。现在改成**右栏原地展开**：
//     级 0 240px ── 点成员卡「记忆」/ 点文件 ──▶ 级 1 520px ── ‹ 返回 ──▶ 级 0
//
// ★ 为什么外壳只有一份（DESIGN §3.3）：
//   v0.21.8 的教训是同一个决定写两遍就会漂（`ChatEditPanel` 就是因此抽出来的）。
//   桌面 `RightRail` 和窄屏 `RailSheet` 只负责**外框与宽度**，
//   层级切换、‹ 返回、✕、Esc 一律在这里，抄两份必然漂。
//
// ★ 级 1 打开时**级 0 不卸载**（用 `railHidden` 这个 class 隐藏，不是 `hidden` 属性）：
//   - 用 class 的理由：`FilesPanel.module.css` 的 `.wrap` 是 `display: flex`，
//     而 `[hidden]` 的 UA 样式会被作者样式覆盖 —— 加 `hidden` 属性根本藏不住。
//   - 不卸载的理由：按返回时目录、滚动位置、已请求的 500 条都还在。
//
// ★★ 2026-11-26（六月）：「打开 / 收起」的入口补齐了。
//   以前桌面端（>1080）把侧栏关掉后**没有任何重开入口**，而 `railOpen` 又不写 localStorage
//   —— 关一下就只能刷新页面。现在：
//     · 级 1 头部那个「✕」在**桌面**换成「」→ 改用「收起」语义（一个向右的箭头），
//       在**窄屏 sheet** 里仍然是「关闭」（浮层语义，关就是关）；
//     · 聊天区顶栏加一个**常驻开关**（`ChatView` 的「侧栏 ›」），随时能叫回来；
//     · `railOpen` 写进 localStorage，刷新后保持用户选的状态。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useState } from 'react';
import { useStore } from '../lib/store.ts';
import { railTitle, RAIL_TABS } from '../lib/rail.ts';
import { MemberPanel } from './RightPanel.tsx';
import { ContextBody } from './DebugPanel.tsx';
import { CollapsibleSection, readSectionOpen, writeSectionOpen } from './CollapsibleSection.tsx';
import { FilesPanel } from './FilesPanel.tsx';
import { ReflectPanel } from './ReflectPanel.tsx';
import { MemoryBody } from './MemoryBody.tsx';
import { PreviewBody } from './PreviewBody.tsx';
import styles from './SideRail.module.css';

/**
 * @param inSheet 是不是窄屏 sheet 宿主。
 *   ★ 这一个布尔决定「收起 / 关闭」的语义：
 *     · 桌面常驻侧栏（false，默认）→「收起」，收起后顶栏按钮能展开；
 *     · 窄屏 sheet（true）→「关闭」，就是把这个浮层关掉。
 *   ★ 不传按桌面处理，老调用点不用改。
 */
/**
 * @param visible 这一份侧栏现在**是不是真的看得见**（桌面右栏开着 / 窄屏 sheet 打开）。
 *   ★ v0.23.2：≤1080 时 .right 只是 CSS display:none，组件仍挂在 DOM 里；
 *     上下文那块会轮询，不传这个就会「手机在后台偷偷拉」。折叠 + 不可见 = 不挂载。
 */
export function SideRail({ inSheet = false, visible = true }: { inSheet?: boolean; visible?: boolean }) {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId));
  const agents = useStore((s) => s.agents);
  const railTab = useStore((s) => s.railTab);
  const railContent = useStore((s) => s.railContent);
  const setRailTab = useStore((s) => s.setRailTab);
  const backToNav = useStore((s) => s.backToNav);
  const setRailOpen = useStore((s) => s.setRailOpen);

  /**
   * ★ 折叠状态：默认**都展开**；alse 才是收起（这样老用户升级上来看到的还是完整内容）。
   *   存 localStorage，按 section id 记 —— 以后新增小节不用动存储结构。
   */
  const [openMap, setOpenMap] = useState<Record<string, boolean>>(() => readSectionOpen());
  const isOpen = (id: string): boolean => openMap[id] !== false;
  const toggleSection = (id: string): void => {
    const next = { ...openMap, [id]: !isOpen(id) };
    setOpenMap(next);
    writeSectionOpen(next);
  };

  const agentName = railContent?.kind === 'memory' ? agents.find((a) => a.id === railContent.agentId)?.name : undefined;

  /**
   * Esc 优先级（DESIGN §2.6）：
   * 有内容 → 回级 0；已经在级 0 → 什么都不做。
   * ★ 常驻侧栏**不吃 Esc**：它是布局不是浮层，被 Esc 顺手收掉会让人以为点错了什么。
   *   收起只在窄屏 sheet 由它自己的宿主处理。
   */
  useEffect(() => {
    if (!railContent) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // 更上层的浮层在管这次 Esc 时不要再抢（它们都 stopPropagation 或先于我们挂）
      backToNav();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [railContent, backToNav]);

  if (!chat) return null;

  return (
    <div className={styles.rail}>
      {/* ---- 级 1 头部：‹ 返回 + 标题 + 收起/关闭 ---- */}
      {railContent && (
        <div className={styles.subHead}>
          <button className={styles.back} onClick={backToNav} title="返回（Esc）">
            ‹
          </button>
          <span className={styles.subTitle} title={railTitle(railContent, agentName)}>
            {railTitle(railContent, agentName)}
          </span>
          {/**
           * ★★ 2026-11-26 傍晚（六月）：**桌面那个「› 收起」去掉了**。
           *
           *   它和聊天区顶栏的「侧栏 ›」功能完全重复（同一个 `setRailOpen(false)`，两个入口），
           *   六月说「可以去掉，只保留会话窗口的」。这轮照办：桌面不渲染收起按钮。
           *
           *   ★ 窄屏 sheet 的「✕」**留着** —— 那是浮层「关闭」语义，不是重复。
           *   ★ 语义差异是这条要保护的东西（千问评审）：✕ 是「关」，顶栏那个是「切换」，
           *     不要被谁「统一成 toggle」。（`accept-rail` 有两条独立断言盯这件事。）
           *   ★ 桌面收起侧栏剩下的唯一入口 = 顶栏「侧栏 ›」。它有保险丝断言：
           *     「桌面 railOpen=true 时，全页面至少有一个能关掉它的元素」——
           *     万一两个 1080 阈值不同源（`App.tsx` 的 `width > 1080` 与 `inSheet`），
           *     会出现「临界宽度下桌面零入口、侧栏关不掉」。
           */}
          {inSheet && (
            <button className={styles.close} onClick={() => setRailOpen(false)} title="关闭">
              ✕
            </button>
          )}
        </div>
      )}

      {/*
       * ---- 级 0：成员 / 文件 / 反思 ----
       * ★ 级 1 打开时用 class 隐藏而不是卸载（见文件头注释）
       *
       * ★★ v0.21.12：第三个页签 `reflect`（反思状态面板，六月拍板）。
       *   · 不做「前两个有内容才显示第三个」—— 入口忽隐忽现比挤更糟（千问评审）
       *   · 全局开关**只在设置页**：开关是全局的、状态是按群的，放一起会割裂（小克评审）
       *   · 页签的文案与顺序统一走 `RAIL_TABS`（一处定义，组件只按它渲染）
       */}
      <div className={`${styles.nav} ${railContent ? styles.railHidden : ''}`}>
        <div className={styles.tabs}>
          {RAIL_TABS.map((t) => (
            <button key={t.key} className={`${styles.tab} ${railTab === t.key ? styles.tabActive : ''}`} onClick={() => setRailTab(t.key)} title={t.title}>
              {t.label}
            </button>
          ))}
        </div>
        {railTab === 'files' ? (
          <FilesPanel chat={chat} agents={agents} />
        ) : railTab === 'reflect' ? (
          <ReflectPanel chat={chat} />
        ) : (
          /**
           * ★★ v0.23.2（六月）：「上下文和成员合成一页，上面成员、下面上下文，整块叫综合」。
           *
           *   成因：手机上 .right 是 display:none，点「上下文」只改 state 什么都不显示；
           *   而成员列表只有几行、下面一大片空白。合并后两件事都解决，还省掉一条渲染分支。
           *   ★ 上下文段**在切到这一页时才挂载**（其它页签不渲染 ContextBody），
           *     所以不会每次打开右栏都去拉 /api/debug/context。
           */
          <div className={styles.combo}>
            {/**
             * ★★ v0.23.2（六月）：「每一项都做成可折叠的，成员和上下文都可折叠」。
             *   每节一个 CollapsibleSection：折叠即卸载，上下文就不会在后台轮询。
             *   以后加内容只要往这里再塞一节，不用改外壳。
             */}
            <CollapsibleSection
              id="members"
              title="成员"
              meta={`${chat.members.length} 人`}
              open={visible && isOpen('members')}
              onToggle={() => toggleSection('members')}
            >
              <div className={styles.comboMembers}>
                <MemberPanel chat={chat} agents={agents} />
              </div>
            </CollapsibleSection>
            <CollapsibleSection id="context" title="上下文" open={visible && isOpen('context')} onToggle={() => toggleSection('context')}>
              <ContextBody />
            </CollapsibleSection>
          </div>
        )}
      </div>

      {/* ---- 级 1：记忆 / 预览（互斥，railContent 是单一值） ---- */}
      {railContent && (
        <div className={styles.content}>
          {railContent.kind === 'memory' ? (
            <MemoryBody agentId={railContent.agentId} />
          ) : (
            <PreviewBody path={railContent.path} agent={railContent.agent} />
          )}
        </div>
      )}
    </div>
  );
}
