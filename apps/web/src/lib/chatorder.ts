// 左栏会话列表的手动排序（纯函数，验收直接 import 跑断言）
//
// 起因（六月 2026-11-26）：「会话列表能拖动位置更换顺序」。
//
// ★★ 为什么逻辑要抽出来：拖动这种交互在无浏览器环境里没法端到端验，
//   但「把 A 挪到 B 前面之后，顺序数组变成什么」是纯计算 —— 那部分能验，
//   而且错的概率比 CSS 高得多（off-by-one、跨组、末尾）。
//
// ★★ 三条口径（四个模型评审后定的）：
//   ① **只在组内拖**，跨组不动（回弹）。分组的职责是「归类」，让私聊漂进群聊区
//      等于把分组废掉。拖拽范围由调用方 clamp 在当前组容器内，这里再兜一次。
//   ② **冻结**：手动排过一次之后，新消息不再把会话顶上去。
//      服务端那边由「顺序表存在就整表覆盖」保证；前端这里只负责算出新数组。
//   ③ 挪动是**整表覆盖**（服务端 PUT 收整张表），所以这里永远返回完整的 id 数组。
//
// Created by Zhili
// Executive Produced by June

/** 把 `from` 挪到 `to`（都是**组内**下标）。越界 / 同一个位置 → 原样返回新数组（不原地改）。 */
export function moveWithin<T>(list: T[], from: number, to: number): T[] {
  const out = [...list];
  if (!Number.isInteger(from) || !Number.isInteger(to)) return out;
  if (from < 0 || from >= out.length) return out;
  const target = Math.max(0, Math.min(out.length - 1, to));
  if (target === from) return out;
  const [item] = out.splice(from, 1);
  out.splice(target, 0, item!);
  return out;
}

/**
 * 把某个 id 挪到另一个 id 的位置（拖动时手上只有 id，没有下标）。
 * 两个 id 不在同一个列表里 → 原样返回（跨组回弹）。
 */
export function moveIdBefore<T extends { id: string }>(list: T[], dragId: string, overId: string): T[] {
  const from = list.findIndex((x) => x.id === dragId);
  const to = list.findIndex((x) => x.id === overId);
  if (from < 0 || to < 0 || from === to) return [...list];
  return moveWithin(list, from, to);
}

/**
 * 键盘/按钮的「上移 / 下移一格」。
 * ★ 键盘可达性不是可选项：拖拽手柄对键盘用户不存在，得另给一条路
 *   （评审里小克、猫猫都点了这条）。
 */
export function shiftBy<T extends { id: string }>(list: T[], id: string, delta: -1 | 1): T[] {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return [...list];
  return moveWithin(list, i, i + delta);
}

/**
 * 整列（含两组）按「组内新顺序」重排成一维 id 数组。
 *
 * 服务端只认一维数组，而界面上是「私聊 / 群聊」两组。所以拖动之后要把两组拼回去：
 * 组间顺序不变（`order` 决定哪组先渲染），组内用各自的新数组。
 *
 * @param groupKeys 组标题顺序（默认 `['dm','group']`，和 `groupChatItems` 一致）
 * @param groups    每组当前的 id 列表（**已经被用户改过的新顺序**）
 */
export function flattenGroups(groupKeys: string[], groups: Record<string, string[]>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const k of groupKeys) {
    for (const id of groups[k] ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
