// 外部 agent 的管理动作审计（v1.1 批 1）
//
// ★ 为什么单独一个文件，而不塞进 `files.ts` 的 `AuditEntry`：
//   `files.ts` 那个 `op` 是「文件操作」的联合类型（read/write/grep/pdf…），
//   外部 agent 的开轮 / 读统计 / 写笔记**不是文件操作**，硬塞进去会让那个联合类型变成杂物袋，
//   而它的消费方（设置 → 数据 → 文件审计）会开始显示「read_file」以外的行，语义就乱了。
//   所以：**同一套队列模式，独立的条目类型、独立的文件**（`data/audit/ext-admin.jsonl`）。
//
// ★★ 为什么复用「队列 + 单刷写者」而不是每条 `appendFileSync`：
//   - 开轮是高频动作（每次外部触发都写），逐条同步写会在热路径上做 IO；
//   - 更重要的是**并发安全**：Node 单线程里 `appendFileSync` 本身不会交错，
//     但「读 status → 决定写什么 → 写」这段跨了 await 的话，两路请求可能都写「成功」。
//     队列 + 单一 flush 循环把「谁在写」收敛到一处，顺序就是入队顺序。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dataDir } from '../config.js';

/** 外部 agent 能做、且值得审计的动作 */
export type ExtAdminAction =
  /** 开一轮（`POST /round`） */
  | 'round'
  /** 带 trigger:'round' 的发言（`POST /messages`）—— ★ 这是一条与 /round 并列的开轮旁路 */
  | 'say_round'
  /** 纯发言（不触发轮） */
  | 'say'
  /** 读统计（v1.1 批 3） */
  | 'stats'
  /** 写笔记（v1.1 批 3） */
  | 'note'
  /**
   * ★ v1.5：外部 agent 建群（`POST /api/ext/chats`）。
   *   这是第一个**结构类**动作，所以除了 ok/reason 还记了建出来的形状
   *   （kind / membersCount / inviteUser / clientChatId）——「谁在什么时候建了个什么群」
   *   现在只有这一处能回答。
   */
  | 'chat_create'
  /** ★ v1.7：外部 agent 往群里加成员（`POST /api/ext/chats/:id/members`） */
  | 'chat_member_add'
  /** ★ v1.7：外部 agent 退自己（`DELETE /api/ext/chats/:id/members/:memberId`） */
  | 'chat_member_remove'
  /** ★ v1.7：外部 agent 改群规则（`PUT /api/ext/chats/:id/rules`） */
  | 'chat_rules'
  /** ★ v1.16.1（R4b）：外部 agent 上传图片 */
  | 'upload_image'
  /** ★ v1.16.1（R4b）：外部发图暂存超期清扫 */
  | 'upload_expired'
  /** ★ v1.16.1（R4b）：外部发图崩溃自愈 */
  | 'media_recovery';

export interface ExtAdminEntry {
  ts: number;
  /** 外部 agent 的 id */
  agentId: string;
  /** key 的前缀（`pk_ext_xxxxxx`），用来区分「哪个客户端」；**不记完整 key** */
  keyPrefix: string;
  chatId: string;
  action: ExtAdminAction;
  /**
   * 载荷指纹：只记 sha256 前 12 位。
   * ★ 不记正文 —— 笔记正文已经在消息表里，开轮也没有正文。
   *   留指纹是为了「同一次调用被记了两次吗」这种对账，不是给人读内容。
   */
  payloadHash?: string;
  ok: boolean;
  /**
   * 失败/未开成的短原因（`busy` / `safe_mode` / `trigger_cooldown` / `trigger_quota` /
   * `no_speakers` / `not_member` / `agent_gone` / `admin_off` / `rate_limited`…）。
   * ★ 成功时为空 —— 别写 `reason:'ok'`，那是噪音。
   */
  reason?: string;
  /** 这一次实际跑了几轮（`/round` 一次调用可能放大成 N 个子轮，小克第 1 轮指出的口径） */
  rounds?: number;
  /** ★ v1.5 `chat_create`：建的群是什么形状（**不记标题明文**） */
  kind?: 'group' | 'dm';
  /** ★ v1.5 `chat_create`：成员数（含创建者与自己、含 user 时也计入） */
  membersCount?: number;
  /** ★ v1.5 `chat_create`：有没有把 `user:june` 放进群 */
  inviteUser?: boolean;
  /**
   * ★ v1.5 `chat_create`：调用方给的幂等键。
   *   ★ 幂等就是靠「翻这里」实现的 —— 不动 schema 也能有持久幂等（进程内 Map 重启就没了）。
   */
  clientChatId?: string;
  /** ★ v1.7 `chat_member_add`：这次真加进来几个 */
  added?: number;
  /** ★ v1.7 `chat_member_add`：本来就在群里、被跳过几个（幂等回执） */
  skipped?: number;
  /** ★ v1.7 `chat_member_remove`：退出去之后群里还剩几个 agent 成员 */
  leftAfter?: number;
  /** ★ v1.7 `chat_rules`：这次动了几个键（不记键名与值，留给指纹） */
  keys?: number;
  /** ★ v1.16.1（R4b）：外部图片上传/过期的暂存 ID（不含图片字节或本机路径） */
  uploadId?: string;
  /** ★ v1.16.1（R4b）：嗅探到的图片 MIME */
  mime?: string;
  /** ★ v1.16.1（R4b）：图片字节数 */
  size?: number;
  /** ★ v1.16.1（R4b）：自愈或审计简短说明（绝不含本机绝对路径） */
  detail?: string;
}

const MAX_BYTES = 10 * 1024 * 1024;
const FILE = 'ext-admin.jsonl';

let queue: string[] = [];
let flushing = false;

/** 载荷指纹：对象按键排序后序列化再 hash，同一个逻辑载荷永远同一个指纹 */
export function payloadFingerprint(payload: unknown): string {
  let text: string;
  try {
    text = stableStringify(payload);
  } catch {
    text = String(payload);
  }
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/** 稳定序列化：键排序，免得 `{a,b}` 和 `{b,a}` 算出两个指纹 */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * 记一条外部管理审计。
 *
 * ★ **绝不抛**：审计失败不能拖垮业务（同 `logFileOp` 的约定）。
 *   这条尤其重要 —— 「审计写不进去」不该导致「外部 agent 不能说话」。
 */
export function logExtAdmin(entry: ExtAdminEntry): void {
  try {
    const line: ExtAdminEntry = { ...entry, ts: entry.ts || Date.now() };
    queue.push(JSON.stringify(line));
    if (!flushing) void flushExtAdmin();
  } catch {
    /* 审计失败不能拖垮业务 */
  }
}

async function flushExtAdmin(): Promise<void> {
  flushing = true;
  try {
    while (queue.length) {
      const batch = queue.splice(0, queue.length);
      const dir = path.join(dataDir(), 'audit');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, FILE);
      // 轮转：同 files.jsonl 的 10MB 口径
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) {
          fs.renameSync(file, path.join(dir, `ext-admin-${new Date().toISOString().slice(0, 10)}-${Date.now()}.jsonl`));
        }
      } catch {
        /* 轮转失败继续往原文件写，总比丢掉强 */
      }
      fs.appendFileSync(file, batch.join('\n') + '\n', 'utf8');
    }
  } catch {
    /* ignore */
  } finally {
    flushing = false;
  }
}

/**
 * 读最近 N 条审计（给验收和「设置 → 外部」看）。
 * ★ 只读尾部 1MB：审计是 append-only，最近的都在尾部；整份读会在 10MB 时变慢。
 */
export function readExtAdminAudit(limit = 100): ExtAdminEntry[] {
  const file = path.join(dataDir(), 'audit', FILE);
  let raw = '';
  try {
    const st = fs.statSync(file);
    const tailBytes = Math.min(st.size, 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(tailBytes);
      fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
      raw = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const lines = raw.split('\n').filter(Boolean);
  // 从尾部取（第一条可能是被截断的半行，解析失败就跳过）
  const out: ExtAdminEntry[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    try {
      out.push(JSON.parse(lines[i]!) as ExtAdminEntry);
    } catch {
      /* 尾部第一条可能半截，跳过 */
    }
  }
  return out;
}

/** 验收用：等队列刷完（最多等 ms） */
export async function drainExtAdminAudit(ms = 500): Promise<void> {
  const deadline = Date.now() + ms;
  while ((queue.length > 0 || flushing) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * ★ v1.5：按 `agentId + clientChatId` 找最近一次**成功**的建群（幂等用）。
 *
 * ★ 只认 `ok:true`：失败行不能把同一个 id 卡死（猫猫第 2 轮 B2）。
 * ★ 只看最近 `scan` 条（默认 500）——审计是 append-only，最近的都在尾部；
 *   24 小时内建不出 500 个群，超出窗口就等于「没命中」，代价是可能重复建一个群（方向安全）。
 */
export function findRecentChatCreate(
  agentId: string,
  clientChatId: string,
  withinMs = 24 * 3600_000,
  scan = 500,
): ExtAdminEntry | null {
  const now = Date.now();
  for (const e of readExtAdminAudit(scan)) {
    if (e.action !== 'chat_create' || !e.ok) continue;
    if (e.agentId !== agentId || e.clientChatId !== clientChatId) continue;
    if (now - e.ts > withinMs) return null;
    return e;
  }
  return null;
}
