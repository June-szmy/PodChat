// 同段展示重排：将带 parentMsgId 的附件/生图/长回复兜底气泡归位到父回复下方
// by 知鱼
import type { Message } from './types.ts';

export interface OrderedMessageEntry {
  /** 顶层消息（父回复、普通消息或找不到父消息的孤儿附件） */
  parent: Message;
  /** 紧贴父正文之后、ToolCallCard 之前展示的子消息（如长回复兜底文件） */
  beforeTools: Message[];
  /** 紧跟 ToolCallCard 之后展示的子消息（如 send_file / generate_image） */
  afterTools: Message[];
}

export interface DayMessageGroup {
  day: string;
  label: string;
  entries: OrderedMessageEntry[];
}

/**
 * 对同一 session 段内的可见消息按展示规则重排：
 *   1. 过滤 tool_result，按 m.id 去重（保留最新对象避免流式抖动），再按 seq 升序稳定排列。
 *   2. 带 body.parentMsgId 且同段存在非自引用的顶层父消息（不论父消息处于 queued/streaming/done/aborted/error）时，
 *      从顶层摘出并归入父消息的 beforeTools（parentAttachSlot === 'before_tools'）或 afterTools（缺省/其他），
 *      各自保持原 seq 升序。
 *   3. 找不到同段父消息（父消息被删除或分页截断）时，作为普通顶层消息留在原 seq 位置兜底，绝不丢失。
 */
export function orderSegmentForDisplay(messages: Message[]): OrderedMessageEntry[] {
  const byId = new Map<string, Message>();
  for (const m of messages) {
    if (m.kind === 'tool_result') continue;
    byId.set(m.id, m);
  }
  const deduped = [...byId.values()].sort((a, b) => a.seq - b.seq);

  const isTopLevelParent = (id: string): boolean => {
    const p = byId.get(id);
    if (!p) return false;
    const gp = p.body?.parentMsgId;
    return !(gp && gp !== p.id && byId.has(gp));
  };

  const beforeMap = new Map<string, Message[]>();
  const afterMap = new Map<string, Message[]>();
  const attachedIds = new Set<string>();

  for (const m of deduped) {
    const pid = m.body?.parentMsgId;
    if (!pid || pid === m.id || !isTopLevelParent(pid)) continue;
    attachedIds.add(m.id);
    const targetMap = m.body.parentAttachSlot === 'before_tools' ? beforeMap : afterMap;
    let list = targetMap.get(pid);
    if (!list) {
      list = [];
      targetMap.set(pid, list);
    }
    list.push(m);
  }

  const out: OrderedMessageEntry[] = [];
  for (const m of deduped) {
    if (attachedIds.has(m.id)) continue;
    out.push({
      parent: m,
      beforeTools: beforeMap.get(m.id) ?? [],
      afterTools: afterMap.get(m.id) ?? [],
    });
  }
  return out;
}

/** 将重排后的段内消息展开为线性展示顺序：[父消息, ...beforeTools, ...afterTools] */
export function flattenOrderedMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const entry of orderSegmentForDisplay(messages)) {
    out.push(entry.parent, ...entry.beforeTools, ...entry.afterTools);
  }
  return out;
}

/**
 * 段内按「天」分组：以父消息的 createdAt 决定整个条目的日期桶（不改子附件自身 createdAt），
 * 避免跨午夜发文件被日期分隔线拆散；孤儿附件作为顶层条目按自身 createdAt 分日。
 */
export function groupOrderedEntriesByDay(
  entries: OrderedMessageEntry[],
  getDayKey: (ts: number) => string,
  getDayLabel: (ts: number) => string,
): DayMessageGroup[] {
  const out: DayMessageGroup[] = [];
  for (const entry of entries) {
    const ts = entry.parent.createdAt;
    const k = getDayKey(ts);
    let g = out[out.length - 1];
    if (!g || g.day !== k) {
      g = { day: k, label: getDayLabel(ts), entries: [] };
      out.push(g);
    }
    g.entries.push(entry);
  }
  return out;
}
