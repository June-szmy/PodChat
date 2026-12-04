// 跨 agent 交接：发布即 note（v0.18.2）
//
// 问题：v0.15.0 让 A 能写 `shared/agents/A/`、B 能读，但 **B 不知道有东西** ——
//   没人说，B 永远不会去看。这一版在 A 的 turn 结束时落一条 `system_note`。
//
// ★ 两轮评审定死的五条：
//   ① note **完全由服务端生成**，A 只能贡献路径字符串（连一句话都不让它写，否则就是靠自觉）；
//   ② `新建` 和 `覆盖写` 都通知，**追加（append）不发**；同路径 10 分钟只发一次；
//   ③ 同一 turn 内多个文件合并成一条，最多列 5 个；
//   ④ note 不触发新轮次（不是 user turn、不加 chain）、不写 L2/L3（反思那边有残渣过滤）；
//   ⑤ 跨群不通知（否则就是绕过群边界的信息通道）。
//
// 还有一层上下文保护：`context.ts` 里只保留最近 4 条 handoff note，防止连续发布把原文窗挤满。
//
// Created by Zhili
// Executive Produced by June
import { appendMessage, getAgent, getChat, listMembers } from './repo.js';
import { isFileError, type FileError } from './files.js';

/** 同路径重复通知的最小间隔（新建不受此限） */
export const HANDOFF_THROTTLE_MS = 10 * 60 * 1000;
/** 一条 note 里最多列几个路径 */
export const HANDOFF_MAX_PATHS = 5;
/** 单个路径在 note 里的最大长度（防文件名里塞长文本） */
export const HANDOFF_PATH_MAX = 80;

/** chatId|path → 上次通知时间（进程内；单实例够用） */
const lastNotify = new Map<string, number>();

/** 给测试用：清空节流表 */
export function resetHandoffThrottle(): void {
  lastNotify.clear();
}

/**
 * 路径净化：note 是**系统消息**，不能让 A 通过文件名往里面塞指令。
 * ★ 模板固定，这里只做「去掉控制字符 / 反引号 / 尖括号 / 换行 + 截断」。
 */
export function sanitizeHandoffPath(p: string): string {
  const s = String(p ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > HANDOFF_PATH_MAX ? `${s.slice(0, HANDOFF_PATH_MAX)}…` : s;
}

export interface HandoffSink {
  add(path: string, created: boolean): void;
  flush(): { written: boolean; count: number; messageId?: string };
}

/**
 * 建一个 turn 级的收集器。
 * ★ 只在**发布区**上生效：调用方（filetools）已经判断过 `shared/agents/<自己>/`。
 */
export function createHandoff(agentId: string, chatId: string, sessionId: string): HandoffSink {
  const items = new Map<string, boolean>();
  return {
    add(path: string, created: boolean) {
      const key = String(path ?? '');
      if (!key) return;
      // 同一 turn 里先建后改：按「新建」算（对 B 更有用）
      items.set(key, created || items.get(key) === true);
    },
    flush() {
      if (items.size === 0) return { written: false, count: 0 };
      const chat = getChat(chatId);
      if (!chat) return { written: false, count: 0 };
      // 群里得有别的 agent 才值得发（DM 里只有用户和它自己）
      const others = listMembers(chat.id).filter((id) => id !== agentId && !!getAgent(id));
      if (others.length === 0) return { written: false, count: 0 };

      const now = Date.now();
      const picked: { path: string; created: boolean }[] = [];
      for (const [p, created] of items) {
        const key = `${chatId}|${p.toLowerCase()}`;
        const last = lastNotify.get(key) ?? 0;
        if (!created && now - last < HANDOFF_THROTTLE_MS) continue;
        picked.push({ path: p, created });
      }
      if (picked.length === 0) return { written: false, count: 0 };

      const shown = picked.slice(0, HANDOFF_MAX_PATHS);
      const rest = picked.length - shown.length;
      const list = shown.map((x) => `${sanitizeHandoffPath(x.path)}（${x.created ? '新建' : '更新'}）`).join('、');
      const name = getAgent(agentId)?.name ?? agentId;
      const text = [
        `📦 ${name} 发布了 ${picked.length} 个文件：${list}${rest > 0 ? ` 等 ${picked.length} 个` : ''}`,
        "（要用就 read_file；更早的发布可以 list_dir('shared/agents') 查）",
      ].join('\n');
      let messageId: string | undefined;
      try {
        const msg = appendMessage({
          chatId,
          sessionId,
          senderKind: 'system',
          senderId: null,
          kind: 'system_note',
          status: 'done',
          roundToken: null,
          body: { text, handoff: true } as never,
        });
        messageId = msg?.id;
      } catch {
        return { written: false, count: 0 };
      }
      for (const x of picked) lastNotify.set(`${chatId}|${x.path.toLowerCase()}`, now);
      return { written: true, count: picked.length, messageId };
    },
  };
}

/** 给验收用：把一条 note 解析回路径列表（不改实现，只读文本） */
export function parseHandoffPaths(text: string): string[] {
  const m = /发布了 \d+ 个文件：(.+?)(?: 等 \d+ 个)?\n/.exec(String(text ?? ''));
  if (!m) return [];
  return m[1]!
    .split('、')
    .map((s) => s.replace(/（(新建|更新)）$/, '').trim())
    .filter(Boolean);
}

/** 类型对齐：让调用方不用 import files 的类型 */
export type HandoffError = FileError;
export function isHandoffError(v: unknown): v is FileError {
  return isFileError(v);
}
