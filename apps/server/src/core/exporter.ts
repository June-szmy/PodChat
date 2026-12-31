// 导出：md / jsonl / html（字段清单见 DESIGN §12.4）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { APP_VERSION } from '../version.js';
import { ensureDirs } from '../config.js';
import { getAgent, getChat, getSession, visibleMessages } from './repo.js';
import { judgeAttachments, leftoverDescs, leftoverVideoDescs } from './attachments.js';
import { userName } from './user.js';
import type { Message } from './types.js';

const APP = `podchat/${APP_VERSION}`;

function iso(ts: number): string {
  return new Date(ts).toISOString();
}

function localTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function senderName(m: Message): string {
  if (m.sender_kind === 'user') return userName();
  if (m.sender_kind === 'system') return '系统';
  const a = m.sender_id ? getAgent(m.sender_id) : null;
  return a?.name ?? m.sender_id ?? '未知';
}

export function exportSession(sessionId: string, format: 'md' | 'jsonl' | 'html'): string {
  const session = getSession(sessionId);
  if (!session) throw new Error('session 不存在');
  const chat = getChat(session.chat_id);
  const msgs = visibleMessages(session.chat_id, { sessionId, limit: 100000 });
  // ★ 排除 pass（DESIGN §7.2 b：pass 不进任何消费路径；导出默认也不带）
  /**
   * ★ v0.13.2：`noop`（这一轮什么都没说）也不导出 —— 导出一条空的 `**知理**：` 没有意义。
   *   ★ 但它**留在库里**：`usage_json` / `body.why` / seq 连续性都挂在那一行上。
   * ★ v0.13.4：条件从布尔 `noop` 换成三态枚举。`empty_completion`（故障）同样不导出正文，
   *   但它的存在**要在库里**（排查要能查到「这轮它哑了」）。
   */
  const clean = msgs.filter(
    (m) => m.kind !== 'pass' && m.body.turn_outcome !== 'noop_with_trace' && m.body.turn_outcome !== 'empty_completion',
  );

  if (format === 'jsonl') return toJsonl(session, chat?.title ?? '', clean);
  if (format === 'html') return toHtml(session, chat?.title ?? '', clean);
  return toMd(session, chat?.title ?? '', clean);
}

/**
 * 导出正文：文本 + 附件占位 + 识图描述。
 *
 * ★★ v0.13.4（千问第八轮第 4 条「四条读路径」之一）：以前 md 导出**完全不画附件**，
 *   一张没识别的图在导出里等于不存在 —— 用户回看导出件时根本不知道当时发过图。
 *
 * ★ 判据和 `context.renderMessageText` 一样按**每个附件**算，
 *   索引口径也一样：`imageText` 只覆盖图片附件，用独立的 imageIdx 对齐。
 *   （两处各写一份是因为一个给模型读、一个给人读，措辞不同；
 *     验收里有一条断言同时盯住两边的「这个附件有没有被交代」。）
 */
export function exportBody(m: Message): string {
  const text = m.body.text || '';
  const atts = m.body.attachments ?? [];
  const descs = Array.isArray(m.body.imageText) ? m.body.imageText : [];
  const videoDescs = Array.isArray(m.body.videoText) ? m.body.videoText : [];
  if (!atts.length) return [text, ...descs, ...videoDescs].filter(Boolean).join('\n') || '（空）';
  const parts = judgeAttachments(atts, descs, videoDescs).map((s) => {
    if (s.kind === 'image') return s.desc ?? `[图片 ${s.name}：内容未识别]`;
    if (s.kind === 'video') {
      const a = atts[s.index];
      const meta: string[] = [];
      if (typeof a?.durationSec === 'number' && Number.isFinite(a.durationSec) && a.durationSec >= 0) {
        const total = Math.round(a.durationSec);
        meta.push(`${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`);
      }
      if (typeof a?.width === 'number' && a.width > 0 && typeof a?.height === 'number' && a.height > 0) {
        meta.push(`${a.width}×${a.height}`);
      }
      const tag = meta.length ? `（${meta.join(' · ')}）` : '';
      return s.desc ? `[视频 ${s.name}${tag}] ${s.desc}` : `[视频 ${s.name}${tag}：内容未识别]`;
    }
    return `[文件 ${s.name}：内容未解析]`;
  });
  return [text, ...parts, ...leftoverDescs(atts, descs), ...leftoverVideoDescs(atts, videoDescs)].filter(Boolean).join('\n') || '（空）';
}

/**
 * ★ v1.22.6（#9）：按展示顺序重排导出消息（与前端 messageOrder.ts 同口径）。
 *   同列表内带有 `body.parentMsgId` 且能找到对应父消息的子消息，
 *   按 `before_tools` → `after_tools` 紧跟父消息排列（各自按原 seq 升序）；
 *   找不到父消息的孤儿附件保留在原 seq 位置兜底，绝不丢失。
 */
export function orderMessagesForDisplay(msgs: Message[]): Message[] {
  const byId = new Map<string, Message>();
  for (const m of msgs) {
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

  const out: Message[] = [];
  for (const m of deduped) {
    if (attachedIds.has(m.id)) continue;
    out.push(m);
    const before = beforeMap.get(m.id);
    if (before) out.push(...before);
    const after = afterMap.get(m.id);
    if (after) out.push(...after);
  }
  return out;
}

function toMd(session: ReturnType<typeof getSession> & object, chatTitle: string, msgs: Message[]): string {
  const s = session as unknown as { title: string; started_at: number | null; summary: string | null };
  const ordered = orderMessagesForDisplay(msgs);
  const lines: string[] = [`# ${chatTitle || '会话'} · ${s.title}`, ''];
  if (s.summary) lines.push('> **摘要**：' + s.summary.replace(/\n/g, ' '), '');
  for (const m of ordered) {
    const name = senderName(m);
    const u = m.usage;
    const meta = u
      ? `> 模型 ${u.model ?? '-'} · ${((u.latency_ms ?? 0) / 1000).toFixed(1)}s · in ${u.tokens_in ?? 0} / out ${u.tokens_out ?? 0}${u.cost ? ` / ¥${u.cost.toFixed(4)}` : ''}`
      : '';
    lines.push(`## ${name} · ${localTime(m.created_at)}`);
    if (meta) lines.push(meta);
    lines.push('', exportBody(m), '');
    if (m.body.reasoning) {
      lines.push('<details><summary>思考过程</summary>', '', m.body.reasoning, '', '</details>', '');
    }
  }
  return lines.join('\n');
}

function toJsonl(session: ReturnType<typeof getSession>, chatTitle: string, msgs: Message[]): string {
  const s = session as unknown as { id: string; chat_id: string; title: string; summary: string | null; summary_until_seq: number | null };
  const out: string[] = [];
  out.push(
    JSON.stringify({
      type: 'meta',
      sessionId: s.id,
      chatId: s.chat_id,
      chatTitle,
      sessionTitle: s.title,
      exportedAt: iso(Date.now()),
      app: APP,
    }),
  );
  for (const m of msgs) {
    out.push(
      JSON.stringify({
        type: 'message',
        id: m.id,
        seq: m.seq,
        roundToken: m.round_token,
        sender: { kind: m.sender_kind, id: m.sender_id, name: senderName(m) },
        at: iso(m.created_at),
        text: m.body.text,
        replyTo: m.body.replyTo ?? null,
        mentions: m.body.mentions ?? [],
        attachments: m.body.attachments ?? [],
        /** ★ v0.13.4：识图描述也要在导出件里，否则「用户发图问了什么」在 jsonl 里查不到 */
        imageText: m.body.imageText ?? [],
        /** ★ v1.21.0：视频转述同步进导出件 */
        videoText: m.body.videoText ?? [],
        model: m.usage?.model ?? null,
        usage: m.usage
          ? {
              in: m.usage.tokens_in ?? 0,
              out: m.usage.tokens_out ?? 0,
              cached: m.usage.cached ?? 0,
              ms: m.usage.latency_ms ?? 0,
              cost: m.usage.cost ?? 0,
            }
          : null,
        reasoning: m.body.reasoning ?? null,
        memoryOps: [],
        status: m.status,
        kind: m.kind,
      }),
    );
  }
  if (s.summary) {
    out.push(JSON.stringify({ type: 'summary', sessionId: s.id, untilSeq: s.summary_until_seq ?? 0, text: s.summary, at: iso(Date.now()) }));
  }
  out.push(JSON.stringify({ type: 'end', sessionId: s.id, count: msgs.length }));
  return out.join('\n') + '\n';
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function toHtml(session: ReturnType<typeof getSession>, chatTitle: string, msgs: Message[]): string {
  const s = session as unknown as { title: string; summary: string | null };
  const ordered = orderMessagesForDisplay(msgs);
  /** ★ 2026-12-01：MD/JSONL 都有摘要，HTML 以前漏了；补在正文前面 */
  const summaryHtml = s.summary
    ? `<blockquote class="summary"><b>摘要：</b>${escapeHtml(s.summary).replace(/\n/g, '<br>')}</blockquote>`
    : '';
  const rows = ordered
    .map((m) => {
      const mine = m.sender_kind === 'user';
      const name = escapeHtml(senderName(m));
      const text = escapeHtml(exportBody(m)).replace(/\n/g, '<br>');
      const u = m.usage;
      const meta = u
        ? `${escapeHtml(u.model ?? '')} · ${((u.latency_ms ?? 0) / 1000).toFixed(1)}s · in ${u.tokens_in ?? 0} / out ${u.tokens_out ?? 0}${u.cost ? ` / ¥${u.cost.toFixed(4)}` : ''}`
        : '';
      const reasonHtml = m.body.reasoning
        ? `\n    <details class="reason"><summary>思考过程</summary><div class="reason-body">${escapeHtml(m.body.reasoning).replace(/\n/g, '<br>')}</div></details>`
        : '';
      return `<div class="row ${mine ? 'mine' : ''}">
  <div class="bubble">
    <div class="name">${name}<span class="meta">${meta}</span></div>
    <div class="text">${text || '（空）'}</div>${reasonHtml}
    <div class="time">${localTime(m.created_at)}</div>
  </div>
</div>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(chatTitle || '会话')} · ${escapeHtml(s.title)}</title>
<style>
:root{color-scheme:light dark}
body{font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;background:#F2F3F5;margin:0;padding:24px}
.wrap{max-width:760px;margin:0 auto}
h1{font-size:18px;margin:0 0 16px}
.row{display:flex;margin:10px 0}
.row.mine{justify-content:flex-end}
.bubble{max-width:72%;background:#fff;border:1px solid #E3E5E8;border-radius:12px;padding:8px 12px}
.row.mine .bubble{background:#E8F3FF;border-color:#CFE6FF}
.name{font-size:12px;color:#888;margin-bottom:4px}
.meta{font-size:10px;margin-left:6px;padding:1px 6px;border-radius:8px;background:#EEE;color:#666}
.text{font-size:14px;line-height:1.6;white-space:pre-wrap;word-break:break-word}
.time{font-size:11px;color:#AAA;margin-top:4px;text-align:right}
.summary{max-width:760px;margin:0 0 16px;padding:10px 12px;border-left:3px solid #4D6BFE;background:#fff;font-size:13px;line-height:1.6;color:#555;white-space:pre-wrap}
.reason{margin-top:6px;font-size:12px;color:#666}
.reason summary{cursor:pointer;user-select:none}
.reason-body{margin-top:4px;padding:6px 8px;background:#F7F8FA;border-radius:6px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
</style></head>
<body><div class="wrap"><h1>${escapeHtml(chatTitle || '会话')} · ${escapeHtml(s.title)}</h1>
${summaryHtml}
${rows}
</div></body></html>`;
}

/** 导出到文件（exports/），返回路径 */
export function exportToFile(sessionId: string, format: 'md' | 'jsonl' | 'html'): string {
  const dirs = ensureDirs();
  const body = exportSession(sessionId, format);
  const file = path.join(dirs.exports, `session-${sessionId}.${format}`);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}
