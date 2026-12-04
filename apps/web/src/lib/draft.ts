// ★ v0.21.6：输入框草稿（纯函数 + 存储，验收直接 import）
//
// 起因（六月实测）：「每次切会话，原本已经输入的内容就会被清空，能不能学 QQ 那样保存草稿？」
// 翻代码 —— `Composer.tsx` 里明写着：
//
//     // 切会话时清空输入
//     useEffect(() => { setText(''); setAttachments([]); ... }, [activeChatId]);
//
// 是**故意**清空的，但没人说得出为什么。QQ 的规矩是「每个会话各存各的草稿」，照它。
//
// 口径（写在这里是为了让验收能断言，不是「实现细节」）：
//   · 文字：`localStorage['podchat.draft.<chatId>']`，刷新 / 换标签页 / 关掉浏览器都还在
//   · 引用：同一个 key 里的 `replyTo`（草稿回来了但引用丢了 = 一半的草稿）
//   · 附件：**不存** localStorage —— blob 已经在服务端，但重建预览要多一轮请求，
//     而且列表会越攒越大。v1 只存文字 + 引用；切回来附件事先明说会丢。
//
// Created by Zhili
// Executive Produced by June

export const DRAFT_PREFIX = 'podchat.draft.';

/** 一份草稿。`text` 空且没有引用 = 不算草稿（写完又删干净就别占着 key） */
export interface Draft {
  text: string;
  /** 正在引用的消息 id */
  replyTo: string | null;
}

export function draftKey(chatId: string): string {
  return `${DRAFT_PREFIX}${chatId}`;
}

/** 空草稿也算是「草稿」，但不是「值得存」——统一判定，免得两处写法漂 */
export function isEmptyDraft(d: Draft | null | undefined): boolean {
  return !d || (!d.text && !d.replyTo);
}

/** 序列化：只留这两个字段，别把 UI 状态也存进去 */
export function serializeDraft(d: Draft): string {
  return JSON.stringify({ text: d.text ?? '', replyTo: d.replyTo ?? null });
}

/**
 * 反序列化：**坏数据一律当没有草稿**，不抛。
 *   ★ localStorage 会被用户手改、会被旧版本写脏（比如以前存的是纯字符串）。
 *     这里宁可就当没草稿（用户少看到几个字），也不能让整个输入框炸掉。
 */
export function parseDraft(raw: string | null): Draft | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (typeof v === 'string') return { text: v, replyTo: null }; // 兼容「只存一段文字」的写法
    if (!v || typeof v !== 'object') return null;
    const o = v as { text?: unknown; replyTo?: unknown };
    const text = typeof o.text === 'string' ? o.text : '';
    const replyTo = typeof o.replyTo === 'string' && o.replyTo ? o.replyTo : null;
    if (isEmptyDraft({ text, replyTo })) return null;
    return { text, replyTo };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 读写（要 try：隐私模式下 localStorage 会抛）

export function loadDraft(chatId: string | null): Draft | null {
  if (!chatId) return null;
  try {
    return parseDraft(localStorage.getItem(draftKey(chatId)));
  } catch {
    return null;
  }
}

export function saveDraft(chatId: string | null, d: Draft): void {
  if (!chatId) return;
  try {
    if (isEmptyDraft(d)) localStorage.removeItem(draftKey(chatId));
    else localStorage.setItem(draftKey(chatId), serializeDraft(d));
  } catch {
    /* 写不进去（配额满 / 隐私模式）就当没存，不能影响打字 */
  }
}

export function clearDraft(chatId: string | null): void {
  if (!chatId) return;
  try {
    localStorage.removeItem(draftKey(chatId));
  } catch {
    /* ignore */
  }
}

/**
 * 列出所有还存着草稿的会话（设置页「草稿清理」用；也可以在验收里断言「切走真的存了」）。
 * ★ 只读 key，不解析内容 —— 解析失败的那条也算「有草稿」，让用户能看见并清掉。
 */
export function listDraftChatIds(): string[] {
  const out: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(DRAFT_PREFIX)) out.push(k.slice(DRAFT_PREFIX.length));
    }
  } catch {
    /* ignore */
  }
  return out;
}
