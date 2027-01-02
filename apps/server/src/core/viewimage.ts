// v0.21.14 `view_image`：按需重看一张历史图片
//
// 为什么单独一个模块：它要同时碰三样东西 —— 消息表（找图）、识图缓存/描述（看不了时）、
// 内容注入（能看时把原图塞回上下文）。塞进 `filetools.ts` 会把那个文件变成第二个 turn.ts。
//
// ★★ 三条硬约束（都来自方案 v3 的评审，别改）：
//   ① `index` 是**图片下标**，不是 `attachments` 全量下标（`read_attachment` 那个错位别照抄）；
//   ② 权限按 **chat** 拒、同 chat 不同 session 放行 —— 「新会话问旧图」正是要支持的核心场景；
//   ③ 短码歧义必须**报错**，不许静默挑一条（千问评审）。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { getDb } from '../db/index.js';
import { resolveBlob } from '../media/blobs.js';
import { getMessage } from './repo.js';
import {
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_PARTS,
  MAX_INLINE_TOTAL_BYTES,
  cacheGet,
  describeOne,
  readVisionConfig,
  resolveGifKeyframes,
  visionReady,
  type VerifiedGifKeyframe,
} from './vision.js';
import type { Attachment, Message } from './types.js';

/** 一次重看的花费口径（要记进审计和 `body.vision.reviewed[]`） */
export interface ViewImageResult {
  ok: boolean;
  mode: 'list' | 'attached' | 'described' | 'error';
  /** 给模型看的一行**
   *  · attached = 原图会作为下一条 user 消息给你
   *  · described = 这是识图描述
   */
  text?: string;
  name?: string;
  msgId?: string;
  imageIndex?: number;
  /** 真的花了钱（VLM 现跑一次）；命中缓存 / capable 重看都是 false */
  charged?: boolean;
  cached?: boolean;
  error?: string;
  code?: string;
  /** ★ v1.22.9：仅服务端内部透传给 tool-loop.ts，严禁二次重选 */
  _gifKeyframes?: {
    selected: VerifiedGifKeyframe[];
    totalVerified: number;
    totalGridFrames: number;
    durationSec?: number;
    name?: string;
  };
}

export interface ViewImageState {
  /** 本轮已经注入过的 `msgId#index`（同轮去重，防重复计费） */
  injected: Set<string>;
  /** 本轮已经注入的原图张数（要按 inlinePerTurn 收口） */
  injectedCount: number;
  /**
   * ★★ v0.21.15（猫猫补问）：本轮**已经注入的 base64 字节数**。
   *
   *   初值必须是「本轮自动带图已经占掉的那些」——
   *   否则 `view_image` 会把 12 MiB 的总量墙当成「还有全部额度」，
   *   和自动带图那份预算各算各的，两边加起来照样能超（那就是两套口径）。
   */
  injectedBytes: number;
  /** ★ v1.22.9：本轮已经注入的实际 image_url 部件总张数（与 MAX_INLINE_IMAGE_PARTS = 32 共享封顶） */
  injectedParts: number;
}

export function newViewImageState(existingBase64Bytes = 0, existingImageParts = 0): ViewImageState {
  return {
    injected: new Set(),
    injectedCount: 0,
    injectedBytes: Math.max(0, existingBase64Bytes),
    injectedParts: Math.max(0, existingImageParts),
  };
}

function imageAtts(m: Message): Attachment[] {
  return (m.body.attachments ?? []).filter((a) => (a.mime ?? '').startsWith('image/'));
}

/** 上下文里的引用形式，和 `context.imageRef()` 同一口径（后 8 位） */
export function shortRef(msgId: string): string {
  return String(msgId ?? '').slice(-8);
}

/**
 * 短码解析：命中多条时，报错里要给出**全部**候选 id（洞⑦，千问）。
 *
 * ★ 为什么不能只给前 3 条：模型手上只有短码，报错是它唯一的出口。
 *   只给 3 条 = 第 4 条起它永远拿不到（而且它不知道该再要）。
 */
function ambiguousError(code: string, ids: string[]): { ok: false; error: string; code: string } {
  const list = ids.map((id) => `\`${id}\``).join('、');
  return {
    ok: false,
    error: `短码 #${code} 在本会话里命中 ${ids.length} 条消息，不能替你猜是哪一条。候选全部 id：${list}。` +
      `把其中一个完整 id 传给 message_id 再来一次；不确定是哪张的话，先不带 message_id 调一次，会列出能看的图。`,
    code: 'ambiguous',
  };
}

/**
 * 把一个「可能是短码」的入参解析成消息 id。
 * ★ 只在**当前 chat** 里找；命中多条 → 报错（列出全部候选），不许猜。
 */
export function resolveMessageRef(chatId: string, raw: string): { ok: true; id: string } | { ok: false; error: string; code: string } {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, error: 'message_id 不能为空', code: 'bad_arguments' };
  // 完整 id（26 位 ULID）
  if (s.length >= 20) {
    const m = getMessage(s);
    if (m && m.chat_id === chatId) return { ok: true, id: m.id };
    return { ok: false, error: `没有这条消息：${s}`, code: 'not_found' };
  }
  // 短码：后 8 位（也接受 # 开头）
  const code = s.replace(/^#/, '').toLowerCase();
  if (!/^[0-9a-z]{4,}$/.test(code)) return { ok: false, error: `短码格式不对：${s}`, code: 'bad_arguments' };
  try {
    /**
     * ★★ v0.21.15（洞②，猫猫/小克）：以前是 `ORDER BY seq DESC LIMIT 2000` 再比后 8 位 ——
     *   长会话超过 2000 条之后，老图的短码**查不到**，正好落回「提示了却拿不到」。
     *   现在直接用 SQL 比后缀，**不受条数窗口限制**（必须带 chat_id：`messageId` 是全局的）。
     */
    const rows = getDb()
      .prepare(`SELECT id FROM messages WHERE chat_id = ? AND deleted = 0 AND lower(substr(id, -?)) = ? LIMIT 5`)
      .all(chatId, code.length, code) as { id: string }[];
    if (rows.length === 1) return { ok: true, id: rows[0]!.id };
    if (rows.length === 0) return { ok: false, error: `当前会话里没有短码为 #${code} 的消息`, code: 'not_found' };
    /**
     * ★ 千问那条：歧义必须说出来。
     *   「挑最近的那条」看着友好，实际是让模型在不知情的情况下看错图 —— 它不会报错，
     *   只会拿着别人的图往下答，这比报错难查得多。
     */
    return ambiguousError(code, rows.map((r) => r.id));
  } catch {
    return { ok: false, error: '查消息失败', code: 'db' };
  }
}

/** 列当前 session 里能看的图（无参调用） */
export function listViewableImages(chatId: string, sessionId: string, limit = 12): { msgId: string; imageIndex: number; name?: string; desc: string | null; seq: number }[] {
  try {
    const rows = getDb()
      .prepare(
        `SELECT id, seq, body_json FROM messages
         WHERE chat_id = ? AND session_id = ? AND deleted = 0
           AND body_json LIKE '%"image/%'
         ORDER BY seq DESC LIMIT 40`,
      )
      .all(chatId, sessionId) as { id: string; seq: number; body_json: string }[];
    const out: { msgId: string; imageIndex: number; name?: string; desc: string | null; seq: number }[] = [];
    for (const r of rows) {
      let body: { attachments?: { mime?: string; name?: string }[]; imageText?: string[] } = {};
      try {
        body = JSON.parse(r.body_json);
      } catch {
        continue;
      }
      const notes = Array.isArray(body.imageText) ? body.imageText : [];
      let imageIndex = 0;
      for (const a of body.attachments ?? []) {
        if (!(a.mime ?? '').startsWith('image/')) continue;
        out.push({ msgId: r.id, imageIndex, name: a.name, desc: (notes[imageIndex] ?? '').trim() || null, seq: r.seq });
        imageIndex += 1;
      }
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * 超限时的**退路**：跑一次识图描述（猫猫补问后定的）。
 *
 * ★ 为什么不一律报错：直接拒会让 4~5 MiB 的图变成**彻底盲区** ——
 *   用户传上来了，自动带图拒、重看也拒，谁都看不见。
 * ★ 两道锁（猫猫）：① 走 `vision_cache`（同一张只花一次钱，和看不了图的 agent 共用）；
 *   ② 计入 `maxPerTurn`（防模型反复调刷费）。
 * ★ 没配 VLM 通道就返回 null，让调用方回 `over_size` / `over_bytes` —— 不许静默。
 */
async function describeFallback(
  msgId: string,
  idx: number,
  name: string | undefined,
  existingDesc: string | null,
  why: string,
  signal?: AbortSignal,
): Promise<ViewImageResult | null> {
  if (existingDesc) {
    return { ok: true, mode: 'described', msgId, imageIndex: idx, name, text: `${why}；这是之前的识图描述：${existingDesc}`, charged: false, cached: true };
  }
  const cfg = readVisionConfig();
  if (!visionReady(cfg)) return null;
  const r = await describeOne(msgId, idx, { signal });
  if (!r.ok || !r.text) return null;
  return {
    ok: true,
    mode: 'described',
    msgId,
    imageIndex: idx,
    name,
    text: `${why}；这是识图描述（不是你亲眼看的）：${r.text}`,
    charged: !r.cached,
    cached: !!r.cached,
  };
}

/**
 * 重看一张图。
 *
 * @param opts.capable  这个 agent 能不能看原图（= `VisionDecision.capable`）
 * @param opts.inContext 本轮 L1 里**已经带了原图**的 `msgId#index`（重复要求直接拒，别再花一次）
 */
export async function viewImage(args: {
  chatId: string;
  sessionId: string;
  rawId: string;
  index: number;
  capable: boolean;
  inContext?: Set<string>;
  state: ViewImageState;
  maxPerTurn: number;
  signal?: AbortSignal;
}): Promise<ViewImageResult> {
  const { chatId, rawId, index, capable, state, signal } = args;
  const resolved = resolveMessageRef(chatId, rawId);
  if (!resolved.ok) return { ok: false, mode: 'error', error: resolved.error, code: resolved.code };
  const msg = getMessage(resolved.id);
  if (!msg) return { ok: false, mode: 'error', error: '消息不存在', code: 'not_found' };
  /**
   * ★ 权限按 **chat** 拒，同 chat 不同 session **放行**。
   *   「新会话问旧图」正是这次要修的核心场景；按 session 拒等于把功能关掉。
   *   而跨 chat 是真越权（messageId 是全局的），沿用 `read_attachment` 那条口径。
   */
  if (msg.chat_id !== chatId) return { ok: false, mode: 'error', error: '这条消息不在当前会话里，读不了', code: 'path_outside' };

  const imgs = imageAtts(msg);
  if (!imgs.length) return { ok: false, mode: 'error', error: '这条消息上没有图片', code: 'not_image' };
  /**
   * ★★ v0.21.21（评审 D 批）：**下标越界要报错，不许静默钳到末位**。
   *
   *   以前 `Math.min(max(0, i), n-1)` 把「要第 5 张、只有 2 张」悄悄改成第 2 张，模型以为拿到了
   *   自己点的那张，照着错的图回答 —— 这和同文件里「短码歧义必须报错、不许猜」的原则正好相反。
   *   现在索引不合法直接回 `bad_index`，并把可选范围告诉它。
   */
  const ask = Math.floor(Number(index) || 0);
  if (ask < 0 || ask >= imgs.length) {
    return {
      ok: false,
      mode: 'error',
      error: `这条消息只有 ${imgs.length} 张图（下标 0~${imgs.length - 1}），要的是第 ${ask} 张 —— 换一个下标再调`,
      code: 'bad_index',
    };
  }
  const idx = ask;
  const att = imgs[idx]!;
  const key = `${msg.id}#${idx}`;

  // L1 里已经带了原图 → 直接说，别再塞一遍（白花钱、还白占 token）
  if (args.inContext?.has(key)) {
    return { ok: true, mode: 'described', msgId: msg.id, imageIndex: idx, name: att.name, text: '这张图本轮已经带在上下文里了，直接看上面那条。', charged: false };
  }
  // 同轮重复调同一张
  if (state.injected.has(key)) {
    return { ok: true, mode: 'attached', msgId: msg.id, imageIndex: idx, name: att.name, text: '这张图本轮已经给你了（在前面那条消息里），不用再调。', charged: false };
  }
  if (state.injectedCount >= args.maxPerTurn) {
    return { ok: false, mode: 'error', error: `这一轮最多重看 ${args.maxPerTurn} 张，已经用完了`, code: 'over_count' };
  }

  const desc = (msg.body.imageText?.[idx] ?? '').trim() || null;
  /**
   * ★★ v0.21.15（洞⑧，猫猫补问后定稿）：**字节上限要在工具层当场判**。
   *
   *   上线时这里一处检查都没有 —— 只有张数收口。而上传上限 5 MiB、带图上限 4 MiB，
   *   于是 4~5 MiB 的图「自动带图拒、view_image 放行」；一轮 4 张 3.5 MiB 还能把
   *   12 MiB 的总量墙直接打穿（base64 后 18.67 MiB）。
   *
   *   ★ 为什么不能只在 `turn.ts` 的注入层判（猫猫原话）：
   *     工具先回 `ok:true`「原图待会给你」，到注入时才发现超了给截掉 —— 模型下一轮
   *     拿到空气，**工具返回值与实际注入打架**。那又是「两套口径」。
   *   → 这里当场判；`turn.ts` 那边只当并发兜底的安全阀。
   *
   *   ★ 超限**不标记 injected**：让模型还能去调下一张，别因为中间一张超限就整轮废掉。
   */
  const blobMeta = (() => {
    const f = resolveBlob(att.blob, 'full');
    if (!f) return null;
    try {
      return { mime: f.mime, bytes: Number(fs.statSync(f.path).size) };
    } catch {
      return null;
    }
  })();
  /** 和 `visioninline.base64BytesOf` 同一口径（向上取整到 4 的倍数） */
  const b64Of = (n: number) => Math.ceil(n / 3) * 4;

  if (capable) {
    if (att.mime === 'image/gif' && Array.isArray(att.keyframes) && att.keyframes.length > 0) {
      const remainingBytes = Math.max(0, MAX_INLINE_TOTAL_BYTES - state.injectedBytes);
      const remainingParts = Math.max(0, MAX_INLINE_IMAGE_PARTS - state.injectedParts);
      const resolvedGif = resolveGifKeyframes(att, remainingBytes, remainingParts);
      if (resolvedGif.totalVerified > 0) {
        if (remainingParts <= 0 || resolvedGif.selected.length === 0) {
          const fallback = await describeFallback(
            msg.id,
            idx,
            att.name,
            desc,
            '本轮原图总字节或张数已到上限，没带动态 GIF 拼图',
            signal,
          );
          if (fallback) return fallback;
          return {
            ok: false,
            mode: 'error',
            error: '本轮带原图的总字节或张数已经到上限了，这张动态 GIF 带不进来；也没配识图模型，所以看不到内容',
            code: 'over_bytes',
            msgId: msg.id,
            imageIndex: idx,
          };
        }
        const cfg = readVisionConfig();
        const cached = !desc && cfg.model_id ? cacheGet(resolvedGif.cacheKey, cfg.model_id) : null;
        const hint = desc ?? cached?.text ?? null;
        state.injected.add(key);
        state.injectedCount += 1;
        state.injectedBytes += resolvedGif.usedB64;
        state.injectedParts += resolvedGif.selected.length;
        const gifHint =
          resolvedGif.totalGridFrames === 1
            ? '已附上动态 GIF 的 1 张抽样静态预览帧，以画面为准'
            : `已按时间顺序附上动态 GIF 的 ${resolvedGif.selected.length} 张连续帧拼图（共 ${resolvedGif.totalGridFrames} 帧），以拼图画面为准`;
        return {
          ok: true,
          mode: 'attached',
          msgId: msg.id,
          imageIndex: idx,
          name: att.name,
          text: hint ? `（${gifHint}；之前识别过：${hint}）` : `（${gifHint}）`,
          charged: false,
          cached: !!cached,
          _gifKeyframes: {
            selected: resolvedGif.selected,
            totalVerified: resolvedGif.totalVerified,
            totalGridFrames: resolvedGif.totalGridFrames,
            durationSec: resolvedGif.durationSec,
            name: att.name,
          },
        };
      }
    }
    /**
     * 洞③：原图文件没了，**不许还回「给你了」**。
     *   以前这里直接 `mode:'attached'`，注入层 `resolveBlob` 失败就跳过 →
     *   模型收到「原图在下面」然后一条图都没有 → 它说「我没看到图」= 症状复发。
     *   ★ 措辞必须**限定到单张**（三人一致）：说「我看不了」会让模型泛化成全局失能。
     */
    if (!blobMeta) {
      return {
        ok: false,
        mode: 'error',
        error: `仅这张图（图 #${shortRef(msg.id)}）的本地原图文件找不到了（可能被清理过），不影响会话里其它图片${desc ? `。这张图只有历史描述：${desc}` : ''}。要看这张的话请用户重发一次`,
        code: 'blob_missing',
        msgId: msg.id,
        imageIndex: idx,
        name: att.name,
      };
    }
    // 洞⑧：单张 & 总量都当场判
    const b64Bytes = b64Of(blobMeta.bytes);
    if (blobMeta.bytes > MAX_INLINE_IMAGE_BYTES) {
      const fallback = await describeFallback(msg.id, idx, att.name, desc, '原图太大（超过单张上限），没带原图', signal);
      if (fallback) return fallback;
      return {
        ok: false,
        mode: 'error',
        error: `这张图 ${(blobMeta.bytes / 1024 / 1024).toFixed(1)} MiB，超过单张上限 ${(MAX_INLINE_IMAGE_BYTES / 1024 / 1024).toFixed(0)} MiB，带不了；也没配识图模型，所以看不到内容`,
        code: 'over_size',
        msgId: msg.id,
        imageIndex: idx,
      };
    }
    if (state.injectedBytes + b64Bytes > MAX_INLINE_TOTAL_BYTES || state.injectedParts + 1 > MAX_INLINE_IMAGE_PARTS) {
      const fallback = await describeFallback(msg.id, idx, att.name, desc, '本轮原图总字节或张数已到上限，没带原图', signal);
      if (fallback) return fallback;
      return {
        ok: false,
        mode: 'error',
        error: '本轮带原图的总字节或张数已经到上限了，这张带不进来；也没配识图模型，所以看不到内容',
        code: 'over_bytes',
        msgId: msg.id,
        imageIndex: idx,
      };
    }
    /**
     * ★ 能看的模型：**不跑 VLM、不写回**（三人一致 + 猫猫/千问各补一条）。
     *   描述有现成（`imageText` 或缓存）就顺带附一句，没有就只说「原图见下一条」——
     *   不许自己编一段描述出来。
     */
    const cfg = readVisionConfig();
    const cached = !desc && cfg.model_id ? cacheGet(att.blob, cfg.model_id) : null;
    const hint = desc ?? cached?.text ?? null;
    state.injected.add(key);
    state.injectedCount += 1;
    state.injectedBytes += b64Bytes;
    state.injectedParts += 1;
    return {
      ok: true,
      mode: 'attached',
      msgId: msg.id,
      imageIndex: idx,
      name: att.name,
      text: hint ? `（这张图之前识别过：${hint}）` : '（还没有这张图的文字描述，以原图为准）',
      charged: false,
      cached: !!cached,
    };
  }

  /**
   * 看不了的模型：现跑一次 `describeOne`（它自己会查缓存、只有真跑才记账）。
   * ★ 失败也要如实说，不许静默降级成「看到了」。
   */
  const cfg = readVisionConfig();
  if (!visionReady(cfg)) {
    return { ok: false, mode: 'error', error: '没有可用的识图模型，这张我看不了（可以让用户重新发一次，或者先配识图模型）', code: 'no_config' };
  }
  const r = await describeOne(msg.id, idx, { signal });
  if (!r.ok || !r.text) {
    return { ok: false, mode: 'error', error: `识图失败：${String(r.failure ?? 'unknown')}`, code: 'vlm_failed' };
  }
  state.injected.add(key);
  state.injectedCount += 1;
  return {
    ok: true,
    mode: 'described',
    msgId: msg.id,
    imageIndex: idx,
    name: att.name,
    text: r.text,
    charged: !r.cached,
    cached: !!r.cached,
  };
}

/**
 * 把一条「带原图」的重看结果取成可以直接拼进 content parts 的文件信息。
 *
 * ★ v0.21.15 起这个函数**已经没有调用方**了（`turn.ts` 直接按 msgId 读 blob，
 *   好在那里能一起算字节）。留着它是为了 `view_image` 的对外契约完整，
 *   但**别再用它做主路径** —— 它不做字节上限判断。
 * ★ 读不到就返回 null（不抛）—— 图被清理了不该把整轮炸掉。
 */
export function viewImageFile(res: ViewImageResult): { blob: string; mime: string; bytes: number } | null {
  if (res.mode !== 'attached' || !res.msgId) return null;
  const msg = getMessage(res.msgId);
  if (!msg) return null;
  const imgs = imageAtts(msg);
  const att = imgs[res.imageIndex ?? 0];
  if (!att) return null;
  const found = resolveBlob(att.blob, 'full');
  if (!found) return null;
  try {
    return { blob: att.blob, mime: found.mime, bytes: statSize(found.path) };
  } catch {
    return null;
  }
}

function statSize(p: string): number {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return Number(fs.statSync(p).size);
  } catch {
    return 0;
  }
}
