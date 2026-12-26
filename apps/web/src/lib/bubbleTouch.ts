// 气泡触控与选区策略（v1.17.5 #3）：纯函数模块，无 React / DOM 依赖
//
// Created by Zhili
// Executive Produced by June

export interface BubbleContextInput {
  shiftKey?: boolean;
  pointerType?: string | null;
  msSinceTouch?: number | null;
}

/**
 * 气泡 onContextMenu 是否应拦截并弹出自定义菜单。
 * 优先级：
 *   1. shiftKey === true → false（透传原生右键菜单）
 *   2. pointerType === 'mouse' || pointerType === 'pen' → true（明确非触摸，绝不走触摸兜底）
 *   3. pointerType === 'touch' → false（放行系统原生选字与水滴）
 *   4. pointerType 缺失：msSinceTouch 在 [0, 800) 内 → false，否则 → true
 */
export function shouldInterceptBubbleContextMenu(input: BubbleContextInput): boolean {
  if (input.shiftKey === true) return false;
  if (input.pointerType === 'mouse' || input.pointerType === 'pen') return true;
  if (input.pointerType === 'touch') return false;
  if (typeof input.msSinceTouch === 'number' && input.msSinceTouch >= 0 && input.msSinceTouch < 800) {
    return false;
  }
  return true;
}

export interface BubbleSelectionSnapshot {
  text: string;
  clearedAt: number | null;
}

export interface BubbleSelectionChangeInput {
  /** 当前选区是否完整落在本气泡内且非空 */
  inBubble: boolean;
  /** 本气泡内的选中文本 */
  selectedText: string;
  /** 是否存在落在其他气泡/外部节点的非空选区 */
  hasOtherSelection: boolean;
  now: number;
}

/**
 * 同气泡选区快照状态转换：
 *   - 选区完整落在本气泡且非空 → { text, clearedAt: null }（保持期间永不过期）
 *   - 选区落到其他节点（不在本气泡内且非空）→ 清空为 null
 *   - 选区变空/折叠 → 若原快照 clearedAt === null，记 clearedAt = now（起算宽限期）
 */
export function nextBubbleSelectionSnapshot(
  prev: BubbleSelectionSnapshot | null,
  input: BubbleSelectionChangeInput,
): BubbleSelectionSnapshot | null {
  if (input.inBubble && input.selectedText.trim()) {
    return { text: input.selectedText, clearedAt: null };
  }
  if (input.hasOtherSelection) {
    return null;
  }
  if (prev && prev.text.trim()) {
    return prev.clearedAt === null ? { text: prev.text, clearedAt: input.now } : prev;
  }
  return null;
}

/**
 * 点击触屏「⋯」时解析选区文本：
 *   - 优先使用实时选区 liveText
 *   - 否则若快照有效且（未收起 或 收起距今 <= graceMs）→ 使用快照文本
 *   - 否则返回 ''
 */
export function resolveBubbleSelection(
  liveText: string,
  snapshot: BubbleSelectionSnapshot | null,
  now: number,
  graceMs = 1500,
): string {
  if (liveText.trim()) return liveText;
  if (snapshot && snapshot.text.trim()) {
    if (snapshot.clearedAt === null) return snapshot.text;
    const elapsed = now - snapshot.clearedAt;
    if (elapsed >= 0 && elapsed <= graceMs) return snapshot.text;
  }
  return '';
}

/**
 * 触屏底部抽屉头部已选文本摘要（v1.17.7）：
 *   - 折叠首尾及内部连续空白为单个空格，空则返回 ''
 *   - 按 Unicode 码点截断，避免劈开 emoji 代理对，超长时末尾补 '…'
 */
export function formatSelectionPreview(text: string, maxChars = 48): string {
  const collapsed = text.trim().replace(/\s+/g, ' ');
  if (!collapsed) return '';
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, maxChars).join('')}…`;
}
