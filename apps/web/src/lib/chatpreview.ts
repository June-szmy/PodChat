// 左栏预览：把一条消息折成「最近消息」那一行。
//
// ★ 2026-12-01（六月报的「不是活跃窗口看不到最近消息」）：
//   服务端已经在 Chat DTO 里下发 `last_message`；WS 推来别的 chat 的消息时，
//   用这个纯函数更新本地 `chats`，不用为了一个预览去重拉 bootstrap。
//   判据必须和服务端 `repo.previewOfRow()` 同一口径：pass/noop/empty 不预览、
//   空正文按附件兜底、queued/streaming 不预览。
import type { LastMessagePreview, Message } from './types.ts';
import { displayedAt } from './messageTime.ts';

export const PREVIEW_MAX_CHARS = 120;

export function previewOfMessage(m: Message | null | undefined): LastMessagePreview | null {
  if (!m) return null;
  if (m.kind !== 'text' && m.kind !== 'image' && m.kind !== 'file' && m.kind !== 'sticker') return null;
  if (m.status === 'queued' || m.status === 'streaming') return null;
  if (m.body.turn_outcome) return null;
  let text = String(m.body.text ?? '').trim();
  if (!text) {
    const atts = m.body.attachments ?? [];
    const img = atts.find((a) => (a.mime ?? '').startsWith('image/'));
    if (img) text = '[图片]';
    else if (atts.length) text = `[文件] ${atts[0]?.name ?? ''}`.trim();
  }
  if (!text) return null;
  return {
    id: m.id,
    seq: m.seq,
    sender_kind: m.senderKind,
    sender_id: m.senderId,
    kind: m.kind,
    text: text.slice(0, PREVIEW_MAX_CHARS),
    at: displayedAt(m),
  };
}
