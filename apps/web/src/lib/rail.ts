// 右侧栏：三档宽度 + 内容栈（纯函数，验收直接 import）
//
// 起因（六月 2026-11-24）：记忆抽屉和文件预览都是「占满右半边」的模态浮层，
//   看记忆的时候没法接着聊，看完还得关。要的是**右栏原地展开**：
//     级 0（成员 / 文件）240px ── 点进去 ──▶ 级 1（记忆 / 预览）520px ── ‹ 返回 ──▶ 级 0
//   只有一层 drill-down，两个内容页互斥（六月已确认）。
//
// 几条口径（写在这里是为了能断言）：
//   · **导航态和内容态是两个宽度**（240 / 520）。240 下成员名单刚好一行一个名字，
//     撑到 520 每行会多出半屏空白；520 的记忆正文压回 240 就变成每行 8 个汉字。
//     两种信息密度差 2 倍多，合并成一个值必然有一边难用。
//   · **宽度必须收视口和左栏**：820 的内容宽 + 268 左栏在 1100 屏上会把聊天压成一条缝。
//     宁可侧栏窄一点，也要给聊天留够 CHAT_MIN_W。
//   · 可用宽度可能是**负数**（视口比「左栏 + 聊天下限」还窄），要夹 0，
//     不然会算出负宽度，CSS 直接当无效值。
//
// Created by Zhili
// Executive Produced by June

/** 聊天区最小宽度：侧栏再怎么展开也不能把它压到比这个还窄 */
export const CHAT_MIN_W = 280;

/**
 * ★★ v0.21.11：**侧栏断点只在这一个常量里**。
 *
 *   以前这个 1080 出现在三处、各写各的：
 *     · `App.module.css` 的 `@media (max-width: 1080px)`（右栏 display:none）
 *     · `App.tsx` 的 `onOpenMembers={width <= 1080 ? …}`
 *     · `App.tsx` 的 `onToggleRail={width > 1080 ? …}`
 *   三者只要有一处漂了 1px，就会出现「某个宽度下桌面零入口、侧栏关不掉」——
 *   那正是去掉侧栏「›」之后唯一的致命风险（千问在评审里点出来的）。
 *   现在 TS 侧只认 `isNarrow()`，CSS 那段 `@media` 抄同一个数（验收里有断言比对两边）。
 */
export const RAIL_BREAKPOINT = 1080;

/** 视口是不是「窄屏」（右栏藏起来，成员走抽屉）。**= 1080 及以下**，和 CSS 的 max-width 同口径 */
export function isNarrow(viewportW: number): boolean {
  return viewportW <= RAIL_BREAKPOINT;
}

/** 桌面才有顶栏那个侧栏开关（和 `isNarrow` 严格互补，不留缝隙） */
export function hasRailToggle(viewportW: number): boolean {
  return !isNarrow(viewportW);
}
/** 导航态（级 0）默认宽度 —— 沿用现有的 `podchat.rightW` */
export const NAV_DEFAULT = 240;
export const NAV_MIN = 200;
export const NAV_MAX = 360;
/** 内容态（级 1）默认宽度 —— 新 key `podchat.rightCW` */
export const CONTENT_DEFAULT = 520;
export const CONTENT_MIN = 380;
export const CONTENT_MAX = 820;

/**
 * 侧栏里正在看什么；null = 停在级 0（导航）。
 *
 * ★ v1.17.4（5a）：四型冻结 —— `preview` 只表示虚拟路径原文件（失效直提示「原文件已删除」，**没有 fallback**）；
 *   `blob-preview` 是发送时 blob 快照，只看某条消息的某个附件下标（绑定产生它的消息）。
 */
export type RailContent =
  | { kind: 'memory'; agentId: string }
  | { kind: 'preview'; path: string; agent?: string }
  | { kind: 'blob-preview'; messageId: string; index: number; name?: string }
  | null;

/**
 * 侧栏的页签。
 *
 * ★★ v0.21.12：加了第三个 `'reflect'`（反思状态面板，六月拍板）。
 *   ★ 不做「前两个有内容才显示第三个」—— 入口忽隐忽现比挤更糟（千问评审）。
 *   ★ 全局开关**只在设置页**：开关是全局的、状态是按群的，放一起会割裂（小克评审）。
 */
export type RailTab = 'members' | 'files' | 'reflect';

/** 页签的显示顺序与文案（一处定义，组件只按这个渲染） */
export const RAIL_TABS: { key: RailTab; label: string; title: string }[] = [
  { key: 'members', label: '综合', title: '成员 + 上下文（上半成员，下半上下文）' },
  { key: 'files', label: '文件', title: '工作区与共享区' },
  { key: 'reflect', label: '反思', title: '反思状态（这个会话的长期记忆在长什么样）' },
];

/**
 * 页签取值域校验。
 *
 * ★ 为什么要有：`railTab` 来自 localStorage，老版本存的值可能已经不在取值域里了。
 *   不校验的话，一个坏值会让三个页签**全部不渲染**（每个都判 `=== 'reflect'` 之类），
 *   而界面上看不出原因。回落 `'members'`。
 */
export function normalizeRailTab(raw: unknown): RailTab {
  const v = String(raw ?? '').trim();
  return RAIL_TABS.some((t) => t.key === v) ? (v as RailTab) : 'members';
}

/** 这一档的「用户想要多宽」（还没考虑视口） */
export function targetWidth(c: RailContent, navW: number, contentW: number): number {
  return c ? contentW : navW;
}

/**
 * 侧栏当前实际该多宽。
 *
 * @param c         级 1 内容（null = 级 0）
 * @param navW      导航态宽度（localStorage 里的 rightW）
 * @param contentW  内容态宽度（localStorage 里的 rightCW）
 * @param open      侧栏开没开
 * @param viewportW 视口宽度
 * @param leftW     左栏（会话列表）宽度
 *
 * ★ `available = viewportW - leftW - CHAT_MIN_W`：
 *   这是「侧栏最多能占多少」，可能是负数（视口比 268 + 280 还窄），**必须夹 0**。
 *   不夹的话会算出负宽度，CSS 当无效值 → 侧栏塌成 0 或撑成 auto，两种都难看。
 */
export function railWidth(
  c: RailContent,
  navW: number,
  contentW: number,
  open: boolean,
  viewportW: number,
  leftW: number,
): number {
  if (!open) return 0;
  const target = targetWidth(c, navW, contentW);
  const available = Math.max(0, viewportW - leftW - CHAT_MIN_W);
  return Math.max(0, Math.min(target, available));
}

/** 夹进 [min, max]；坏值回落 default */
export function clampRailW(v: number, def: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * 侧栏当前在「级几」。
 * ★ 这是**唯一**的层级判据：级 0 是列表，级 1 是内容页。
 *   不要另外存一个 `level` 数字——两个来源迟早会漂。
 */
export function railLevel(c: RailContent): 0 | 1 {
  return c ? 1 : 0;
}

/** 点「‹ 返回」之后该是什么（清掉内容 = 回级 0） */
export function backToNav(): RailContent {
  return null;
}

/**
 * ★★ 2026-11-26：侧栏的**开关状态要记在 localStorage 里**。
 *
 *   以前 `railOpen` 只是 store 里的内存值（初始 `true`），关掉之后：
 *     · 刷新页面 → 又开回来了（跟用户的预期相反）；
 *     · 而关掉那一刻如果找不到重开的入口，就只能靠刷新 —— 两个毛病互相掩盖。
 *   六月 11-25 报的就是「关掉后再也打不开」，所以修的时候顺手把持久化一起做了。
 */
export const RAIL_OPEN_KEY = 'podchat.railOpen';

/**
 * 从存储值解析「侧栏开没开」。
 *
 * ★ 只有**明确写了 `'0'`** 才算关；没存过 / 空串 / 坏值一律当开。
 *   理由：默认状态是开着（老用户升级上来没这个 key），把「读不到」判成关
 *   会让所有人升完级发现侧栏没了 —— 那是比不持久化更坏的 bug。
 */
export function parseRailOpen(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined) return true;
  return String(raw).trim() !== '0';
}

/** 反向：开 → `'1'`，关 → `'0'`（存字符串，别存 boolean 的 `"false"`） */
export function serializeRailOpen(open: boolean): string {
  return open ? '1' : '0';
}

/**
 * 顶栏那个开关按钮该写什么。
 *
 * ★ 它写的是**「点了会发生什么」**（现在开着就显示「收起」），不是当前状态 ——
 *   这是按钮的通行规矩。`aria-pressed` 那边才用当前状态（`railOpen` 本身）。
 */
export function railToggleLabel(open: boolean): string {
  return open ? '收起侧栏' : '展开侧栏';
}

/** 顶栏按钮上的字（比 title 更短，只够一个小按钮） */
export function railToggleText(open: boolean): string {
  return open ? '侧栏 ›' : '‹ 侧栏';
}

/** 标题（级 1 顶部那行） */
export function railTitle(c: RailContent, agentName?: string): string {
  if (!c) return '';
  if (c.kind === 'memory') return `${agentName ?? 'Agent'} 的记忆`;
  if (c.kind === 'blob-preview') return c.name || '文件';
  return c.path.split('/').pop() ?? '文件';
}
