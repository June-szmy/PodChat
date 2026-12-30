// v1.21.0 批 3B：按需回看历史视频工具 `view_video`（独立 VIDEO_TOOLS，不污染基础 21 工具基线）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { getDb } from '../db/index.js';
import { resolveBlob } from '../media/blobs.js';
import { geminiSupportsFilesApi } from '../providers/gemini.js';
import { ensureGeminiFileUri } from '../providers/gemini-files.js';
import type { ContentPart, ProviderConfig, ToolSchema } from '../providers/types.js';
import { getMessage } from './repo.js';
import type { Attachment, Message, VideoKeyframe } from './types.js';
import { describeVideoOne, readVideoConfig, videoReady, type VideoConfig } from './video.js';
import {
  base64BytesOf,
  buildKeyframeHeaderNote,
  buildNativeVideoHeaderNote,
  isVideoAttachment,
  keyframeBase64Bytes,
  maxInlineVideoBase64Bytes,
  subsampleKeyframes,
  type InjectedInlineVideo,
  type InjectedVideoFileUri,
} from './videoinline.js';
import type { VideoDecision } from './videomode.js';
import { newViewImageState, resolveMessageRef, shortRef, type ViewImageState } from './viewimage.js';
import { MAX_INLINE_TOTAL_BYTES } from './vision.js';

export const VIDEO_TOOLS: ToolSchema[] = [
  {
    name: 'view_video',
    description:
      '按需回看当前会话中的历史视频（原视频直看、关键帧回看或获取文字描述）。不带 message_id 时列出当前会话最近最多 10 段视频的短码与信息；需要看具体视频时传 message_id（支持 #短码 或完整 id）。',
    parameters: {
      type: 'object',
      properties: {
        message_id: {
          type: 'string',
          description: '目标消息 ID 或 #短码；留空则列出当前会话最近可回看的视频清单',
        },
        video_index: {
          type: 'number',
          description: '同一条消息里的视频序列下标（从 0 开始，默认 0）',
        },
        action: {
          type: 'string',
          enum: ['inspect', 'describe'],
          description: 'inspect：优先直看原视频或关键帧（无法直看时自动走描述）；describe：返回或生成文字描述',
        },
      },
      required: [],
    },
  },
];

export function isVideoTool(name: string): boolean {
  return name === 'view_video';
}

export function videoToolsIfReady(chatId: string): ToolSchema[] {
  if (!chatId) return [];
  const cfg = readVideoConfig();
  if (cfg.mode === 'off') return [];
  try {
    const row = getDb()
      .prepare(
        `SELECT 1 AS hit FROM messages
         WHERE chat_id = ? AND deleted = 0 AND (kind = 'video' OR body_json LIKE '%"video":true%')
         LIMIT 1`,
      )
      .get(chatId) as { hit?: number } | undefined;
    return row ? VIDEO_TOOLS : [];
  } catch {
    return [];
  }
}

export interface ReviewedVideoEntry {
  msgId: string;
  videoIndex: number;
  mode: string;
  charged: boolean;
  cached: boolean;
  at: number;
}

export interface ViewVideoState {
  /** 同轮去重集合：`msgId#videoIndex` */
  injected: Set<string>;
  /** 本轮已注入的视频段数（受 inlineVideosPerTurn 约束） */
  injectedCount: number;
  /** 本轮原生内联视频已占 base64 字节（受 maxInlineVideoBase64Bytes 动态墙与 160 MiB 硬顶约束） */
  nativeInlineBytes: number;
  /** 与 view_image 共享的 12 MiB 关键帧/图片 base64 墙引用 */
  sharedImageState: ViewImageState;
  /** 本轮通过 view_video 注入的 Gemini file_uri 清单（供 403/404 自愈重传） */
  injectedFileUris: InjectedVideoFileUri[];
  /** 本轮通过 view_video 注入的原生内联视频清单（供 D3 413 降级退关键帧查询） */
  injectedInlineVideos: InjectedInlineVideo[];
  /** 写入 turnMetaBody.video.reviewed[] 的审计条目 */
  reviewed: ReviewedVideoEntry[];
}

export function newViewVideoState(opts?: {
  sharedImageState?: ViewImageState;
  existingVideoInlineB64?: number;
  existingImageB64?: number;
  existingVideoCount?: number;
}): ViewVideoState {
  return {
    injected: new Set<string>(),
    injectedCount: Math.max(0, Math.floor(opts?.existingVideoCount ?? 0)),
    nativeInlineBytes: Math.max(0, Math.floor(opts?.existingVideoInlineB64 ?? 0)),
    sharedImageState: opts?.sharedImageState ?? newViewImageState(opts?.existingImageB64 ?? 0),
    injectedFileUris: [],
    injectedInlineVideos: [],
    reviewed: [],
  };
}

export interface ViewVideoListItem {
  shortRef: string;
  msgId: string;
  video_index: number;
  name: string;
  durationSec?: number;
  resolution?: string;
  hasDesc: boolean;
  keyframeCount: number;
}

export interface ViewVideoResult {
  ok: boolean;
  mode: 'list' | 'native_inline' | 'native_file_uri' | 'keyframes' | 'described' | 'dedup' | 'error';
  text?: string;
  items?: ViewVideoListItem[];
  msgId?: string;
  videoIndex?: number;
  name?: string;
  charged?: boolean;
  cached?: boolean;
  error?: string;
  code?: string;
}

export interface ViewVideoContext {
  chatId: string;
  sessionId: string;
  decision: VideoDecision;
  cfg?: VideoConfig;
  providerCfg?: ProviderConfig | null;
  state: ViewVideoState;
  inContext?: Set<string>;
  signal?: AbortSignal;
}

export interface ViewVideoToolOutcome {
  name: 'view_video';
  ok: boolean;
  brief: string;
  result: ViewVideoResult;
  injectParts?: ContentPart[];
}

function videoAttsOf(m: Message): Attachment[] {
  return (m.body.attachments ?? []).filter(isVideoAttachment);
}

function listSessionVideos(chatId: string, sessionId: string, limit = 10): ViewVideoListItem[] {
  try {
    const rows = getDb()
      .prepare(
        `SELECT id, seq, body_json FROM messages
         WHERE chat_id = ? AND session_id = ? AND deleted = 0
           AND (kind = 'video' OR body_json LIKE '%"video":true%')
         ORDER BY seq DESC LIMIT 30`,
      )
      .all(chatId, sessionId) as { id: string; seq: number; body_json: string }[];

    const out: ViewVideoListItem[] = [];
    for (const r of rows) {
      let body: { attachments?: Attachment[]; videoText?: string[] } = {};
      try {
        body = JSON.parse(r.body_json);
      } catch {
        continue;
      }
      const notes = Array.isArray(body.videoText) ? body.videoText : [];
      let videoIdx = 0;
      for (const a of body.attachments ?? []) {
        if (!isVideoAttachment(a)) continue;
        const resolution =
          typeof a.width === 'number' && typeof a.height === 'number' && a.width > 0 && a.height > 0
            ? `${a.width}x${a.height}`
            : undefined;
        out.push({
          shortRef: `#${shortRef(r.id)}`,
          msgId: r.id,
          video_index: videoIdx,
          name: a.name || `video-${a.blob.slice(0, 8)}`,
          ...(typeof a.durationSec === 'number' && Number.isFinite(a.durationSec) ? { durationSec: a.durationSec } : {}),
          ...(resolution ? { resolution } : {}),
          hasDesc: (notes[videoIdx] ?? '').trim().length > 0,
          keyframeCount: Array.isArray(a.keyframes) ? a.keyframes.length : 0,
        });
        videoIdx += 1;
        if (out.length >= limit) break;
      }
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function runDescribePath(args: {
  msg: Message;
  att: Attachment;
  videoIndex: number;
  displayName: string;
  key: string;
  existingDesc: string | null;
  prefixHint?: string;
  state: ViewVideoState;
  signal?: AbortSignal;
}): Promise<ViewVideoToolOutcome> {
  const { msg, att, videoIndex, displayName, key, existingDesc, prefixHint, state, signal } = args;

  if (existingDesc) {
    state.injected.add(key);
    state.reviewed.push({
      msgId: msg.id,
      videoIndex,
      mode: 'described',
      charged: false,
      cached: true,
      at: Date.now(),
    });
    const text = prefixHint ? `${prefixHint}；已有视频描述：${existingDesc}` : existingDesc;
    return {
      name: 'view_video',
      ok: true,
      brief: `view_video(#${shortRef(msg.id)}[${videoIndex}]) → 已有描述`,
      result: {
        ok: true,
        mode: 'described',
        msgId: msg.id,
        videoIndex,
        name: displayName,
        text,
        charged: false,
        cached: true,
      },
    };
  }

  const r = await describeVideoOne({
    blobHash: att.blob,
    keyframes: att.keyframes,
    durationSec: att.durationSec,
    name: displayName,
    signal,
  });

  if (r.aborted) {
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(#${shortRef(msg.id)}[${videoIndex}]) 已中止`,
      result: { ok: false, mode: 'error', msgId: msg.id, videoIndex, name: displayName, error: '视频描述已中止', code: 'aborted' },
    };
  }

  if (!r.ok || !r.text) {
    const code = r.skippedReason ?? r.failure ?? 'vlm_failed';
    const errText =
      code === 'vault_locked'
        ? '密钥库已锁定，暂时无法调用视频理解模型'
        : code === 'budget_exceeded'
          ? '已达到今日预算上限，无法发起新的视频理解调用'
          : code === 'no_config'
            ? '未配置可用的视频理解模型'
            : `视频理解失败：${r.detail || code}`;
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(#${shortRef(msg.id)}[${videoIndex}]) 失败(${code})`,
      result: { ok: false, mode: 'error', msgId: msg.id, videoIndex, name: displayName, error: errText, code },
    };
  }

  const charged = !r.cached;
  const cached = Boolean(r.cached);
  state.injected.add(key);
  state.reviewed.push({
    msgId: msg.id,
    videoIndex,
    mode: 'described',
    charged,
    cached,
    at: Date.now(),
  });
  const text = prefixHint ? `${prefixHint}；视频描述：${r.text}` : r.text;
  return {
    name: 'view_video',
    ok: true,
    brief: `view_video(#${shortRef(msg.id)}[${videoIndex}]) → ${cached ? '命中缓存描述' : 'VLM 描述'}`,
    result: {
      ok: true,
      mode: 'described',
      msgId: msg.id,
      videoIndex,
      name: displayName,
      text,
      charged,
      cached,
    },
  };
}

function buildKeyframeInjectParts(
  keyframes: VideoKeyframe[],
  displayName: string,
  totalKeyframes: number,
  durationSec: number | undefined,
  sharedImageState: ViewImageState,
): { parts: ContentPart[]; usedFrames: number; addedB64: number } | null {
  const remaining = Math.max(0, MAX_INLINE_TOTAL_BYTES - sharedImageState.injectedBytes);
  const selected = subsampleKeyframes(keyframes, remaining);
  if (!selected.length) return null;

  const imgParts: ContentPart[] = [];
  let addedB64 = 0;
  const actualFrames: VideoKeyframe[] = [];
  for (const kf of selected) {
    const found = resolveBlob(kf.blob, 'full');
    if (!found) continue;
    try {
      const b64 = fs.readFileSync(found.path).toString('base64');
      if (sharedImageState.injectedBytes + addedB64 + b64.length > MAX_INLINE_TOTAL_BYTES) continue;
      addedB64 += b64.length;
      actualFrames.push(kf);
      imgParts.push({ type: 'image_url', image_url: { url: `data:${kf.mime || found.mime};base64,${b64}` } });
    } catch {
      /* 单帧读取失败跳过 */
    }
  }
  if (!imgParts.length) return null;

  sharedImageState.injectedBytes += addedB64;
  const header = buildKeyframeHeaderNote({
    name: displayName,
    used: actualFrames.length,
    total: totalKeyframes,
    durationSec,
    keyframes: actualFrames,
  });
  return {
    parts: [{ type: 'text', text: header }, ...imgParts],
    usedFrames: actualFrames.length,
    addedB64,
  };
}

export async function runVideoTool(
  args: Record<string, unknown>,
  ctx: ViewVideoContext,
): Promise<ViewVideoToolOutcome> {
  const cfg = ctx.cfg ?? readVideoConfig();
  const { state, decision } = ctx;
  const rawId = typeof args.message_id === 'string' ? args.message_id.trim() : '';

  // 1) 无参：列出当前 session 最近最多 10 条含视频消息
  if (!rawId) {
    const items = listSessionVideos(ctx.chatId, ctx.sessionId, 10);
    return {
      name: 'view_video',
      ok: true,
      brief: `view_video(list) → ${items.length} 段`,
      result: {
        ok: true,
        mode: 'list',
        items,
        text: items.length
          ? `当前会话最近有 ${items.length} 段视频，传入 message_id（如 "${items[0]!.shortRef}"）即可回看。`
          : '当前会话里还没有可回看的视频。',
      },
    };
  }

  // 2) 短码解析与权限校验（直接复用 viewimage.ts resolveMessageRef）
  const resolved = resolveMessageRef(ctx.chatId, rawId);
  if (!resolved.ok) {
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(${rawId}) × ${resolved.code}`,
      result: { ok: false, mode: 'error', error: resolved.error, code: resolved.code },
    };
  }

  const msg = getMessage(resolved.id);
  if (!msg || msg.chat_id !== ctx.chatId) {
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(${rawId}) × not_found`,
      result: { ok: false, mode: 'error', error: `没有这条消息：${rawId}`, code: 'not_found' },
    };
  }

  const videos = videoAttsOf(msg);
  if (!videos.length) {
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(#${shortRef(msg.id)}) × not_video`,
      result: { ok: false, mode: 'error', msgId: msg.id, error: '这条消息上没有视频附件', code: 'not_video' },
    };
  }

  const askIndex = args.video_index === undefined ? 0 : Math.floor(Number(args.video_index));
  if (!Number.isFinite(askIndex) || askIndex < 0 || askIndex >= videos.length) {
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(#${shortRef(msg.id)}) × bad_index`,
      result: {
        ok: false,
        mode: 'error',
        msgId: msg.id,
        error: `这条消息只有 ${videos.length} 段视频（video_index 范围 0~${videos.length - 1}），收到 ${String(args.video_index)}`,
        code: 'bad_index',
      },
    };
  }

  const att = videos[askIndex]!;
  const displayName = att.name || `video-${att.blob.slice(0, 8)}`;
  const key = `${msg.id}#${askIndex}`;
  const action: 'inspect' | 'describe' = args.action === 'describe' ? 'describe' : 'inspect';
  const existingDesc = (msg.body.videoText?.[askIndex] ?? '').trim() || null;

  // 3) 同轮去重：已回看过零重复注入、零计费
  if (state.injected.has(key)) {
    return {
      name: 'view_video',
      ok: true,
      brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) → 本轮已回看（去重）`,
      result: {
        ok: true,
        mode: 'dedup',
        msgId: msg.id,
        videoIndex: askIndex,
        name: displayName,
        text: '这段视频本轮已经回看过了，请直接参考前面注入的画面或描述，无需重复调用。',
        charged: false,
        cached: true,
      },
    };
  }

  // 本轮 L1 已经直带过且请求 inspect：直接提示无需重复注入
  if (action === 'inspect' && ctx.inContext?.has(key)) {
    state.injected.add(key);
    return {
      name: 'view_video',
      ok: true,
      brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) → 已在当前上下文`,
      result: {
        ok: true,
        mode: 'dedup',
        msgId: msg.id,
        videoIndex: askIndex,
        name: displayName,
        text: '这段视频本轮已经直接附带在上方上下文里了，请直接查看。',
        charged: false,
        cached: true,
      },
    };
  }

  // 4) action === 'describe'：走缓存 / describeVideoOne（含日预算与 Vault 锁定守卫）
  if (action === 'describe') {
    return runDescribePath({
      msg,
      att,
      videoIndex: askIndex,
      displayName,
      key,
      existingDesc,
      state,
      signal: ctx.signal,
    });
  }

  // 5) action === 'inspect'
  const canDirect = (decision.effective === 'self' || decision.effective === 'both') && decision.delivery !== 'none';
  const underCountLimit = state.injectedCount < cfg.inlineVideosPerTurn;

  // 5a) 原生直看（delivery === 'native'）
  let filesApiFallbackNote = '';
  if (canDirect && decision.delivery === 'native' && underCountLimit) {
    const found = resolveBlob(att.blob, 'full');
    if (found) {
      let size = att.size ?? 0;
      if (!size) {
        try {
          size = fs.statSync(found.path).size;
        } catch {
          size = 0;
        }
      }
      const mime = att.mime || found.mime || 'video/mp4';
      const b64Bytes = base64BytesOf(size);
      const inlineCap = maxInlineVideoBase64Bytes(cfg);

      if (size > 0 && size <= cfg.inlineMaxBytes && state.nativeInlineBytes + b64Bytes <= inlineCap) {
        try {
          const data = fs.readFileSync(found.path).toString('base64');
          if (state.nativeInlineBytes + data.length <= inlineCap) {
            state.nativeInlineBytes += data.length;
            state.injected.add(key);
            state.injectedCount += 1;
            const inlineKeyframes = Array.isArray(att.keyframes) ? att.keyframes : [];
            state.injectedInlineVideos.push({
              msgId: msg.id,
              videoIndex: askIndex,
              blob: att.blob,
              name: displayName,
              mime,
              durationSec: att.durationSec,
              keyframes: inlineKeyframes,
              totalKeyframes: inlineKeyframes.length,
              dataPrefix: data.slice(0, 64),
              dataLength: data.length,
            });
            state.reviewed.push({
              msgId: msg.id,
              videoIndex: askIndex,
              mode: 'native_inline',
              charged: false,
              cached: false,
              at: Date.now(),
            });
            return {
              name: 'view_video',
              ok: true,
              brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) → 原生内联直看`,
              result: {
                ok: true,
                mode: 'native_inline',
                msgId: msg.id,
                videoIndex: askIndex,
                name: displayName,
                text: existingDesc
                  ? `原视频将在下一条消息提供（已有文字转述供参考，冲突时以原视频为准）：${existingDesc}`
                  : '原视频将在下一条消息提供，请直接查看画面与声音。',
                charged: false,
                cached: false,
              },
              injectParts: [
                { type: 'text', text: buildNativeVideoHeaderNote(displayName) },
                { type: 'video_inline', mime, data },
              ],
            };
          }
        } catch {
          /* 读盘失败降级 */
        }
      } else if (size > 0 && size <= cfg.maxUploadBytes) {
        if (ctx.providerCfg?.kind === 'gemini') {
          if (!geminiSupportsFilesApi(ctx.providerCfg.baseUrl)) {
            const limitMiB = Math.round((cfg.inlineMaxBytes / (1024 * 1024)) * 10) / 10;
            filesApiFallbackNote = `Vertex AI 不支持 Files API，且原视频超过当前内联阈值（${limitMiB} MiB），已退回关键帧；需要原视频可调大内联阈值`;
          } else {
            try {
              const uploaded = await ensureGeminiFileUri({
                cfg: ctx.providerCfg,
                blobHash: att.blob,
                blobPath: found.path,
                mime,
                bytes: size,
                displayName,
                signal: ctx.signal,
                timeoutMs: cfg.timeoutMs,
              });
              state.injectedFileUris.push({
                blobHash: att.blob,
                blobPath: found.path,
                mime: uploaded.mime,
                bytes: uploaded.bytes,
                displayName,
                fileUri: uploaded.fileUri,
              });
              state.injected.add(key);
              state.injectedCount += 1;
              state.reviewed.push({
                msgId: msg.id,
                videoIndex: askIndex,
                mode: 'native_file_uri',
                charged: false,
                cached: uploaded.cached,
                at: Date.now(),
              });
              return {
                name: 'view_video',
                ok: true,
                brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) → 原生 Files API 直看`,
                result: {
                  ok: true,
                  mode: 'native_file_uri',
                  msgId: msg.id,
                  videoIndex: askIndex,
                  name: displayName,
                  text: existingDesc
                    ? `原视频已通过 Files API 附带在下一条消息（已有文字转述供参考，冲突时以原视频为准）：${existingDesc}`
                    : '原视频已通过 Files API 附带在下一条消息，请直接查看。',
                  charged: false,
                  cached: uploaded.cached,
                },
                injectParts: [
                  { type: 'text', text: buildNativeVideoHeaderNote(displayName) },
                  { type: 'video_file_uri', mime: uploaded.mime, fileUri: uploaded.fileUri },
                ],
              };
            } catch (e) {
              const err = e as { code?: string; name?: string };
              if (ctx.signal?.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError') {
                return {
                  name: 'view_video',
                  ok: false,
                  brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) 已中止`,
                  result: { ok: false, mode: 'error', msgId: msg.id, videoIndex: askIndex, name: displayName, error: '视频上传已中止', code: 'aborted' },
                };
              }
              /* 上传失败优雅降级到关键帧或描述 */
            }
          }
        } else if (ctx.providerCfg?.kind === 'mock') {
          const mockUri = `mock://files/${att.blob.slice(0, 16)}`;
          state.injected.add(key);
          state.injectedCount += 1;
          state.reviewed.push({
            msgId: msg.id,
            videoIndex: askIndex,
            mode: 'native_file_uri',
            charged: false,
            cached: false,
            at: Date.now(),
          });
          return {
            name: 'view_video',
            ok: true,
            brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) → 原生直看(mock)`,
            result: {
              ok: true,
              mode: 'native_file_uri',
              msgId: msg.id,
              videoIndex: askIndex,
              name: displayName,
              text: '原视频将在下一条消息提供。',
              charged: false,
              cached: false,
            },
            injectParts: [
              { type: 'text', text: buildNativeVideoHeaderNote(displayName) },
              { type: 'video_file_uri', mime, fileUri: mockUri },
            ],
          };
        }
      }
    }
  }

  // 5b) 关键帧直看（或原生超额/失败降级）：与 view_image 共享 12 MiB base64 墙
  const allKeyframes = Array.isArray(att.keyframes) ? att.keyframes : [];
  if (canDirect && underCountLimit && allKeyframes.length > 0 && (decision.delivery === 'keyframes' || decision.keyframeCapable)) {
    const built = buildKeyframeInjectParts(
      allKeyframes,
      displayName,
      allKeyframes.length,
      att.durationSec,
      state.sharedImageState,
    );
    if (built) {
      state.injected.add(key);
      state.injectedCount += 1;
      state.reviewed.push({
        msgId: msg.id,
        videoIndex: askIndex,
        mode: 'keyframes',
        charged: false,
        cached: false,
        at: Date.now(),
      });
      if (filesApiFallbackNote && built.parts[0]?.type === 'text') {
        built.parts[0] = { type: 'text', text: `（${filesApiFallbackNote}。）\n${built.parts[0].text}` };
      }
      const kfBaseText = existingDesc
        ? `已注入 ${built.usedFrames}/${allKeyframes.length} 张关键帧（已有文字转述供参考）：${existingDesc}`
        : `已注入 ${built.usedFrames}/${allKeyframes.length} 张关键帧到下一条消息，请查看。`;
      return {
        name: 'view_video',
        ok: true,
        brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) → 关键帧 ${built.usedFrames}/${allKeyframes.length}`,
        result: {
          ok: true,
          mode: 'keyframes',
          msgId: msg.id,
          videoIndex: askIndex,
          name: displayName,
          text: filesApiFallbackNote ? `${filesApiFallbackNote}。${kfBaseText}` : kfBaseText,
          charged: false,
          cached: false,
        },
        injectParts: built.parts,
      };
    }

    // 共享 12 MiB 墙装不下任何关键帧：若有描述/VLM 则优雅降级，否则拒收 over_bytes
    if (existingDesc || videoReady(cfg)) {
      return runDescribePath({
        msg,
        att,
        videoIndex: askIndex,
        displayName,
        key,
        existingDesc,
        prefixHint: '本轮图片与关键帧总字节已达 12 MiB 上限，无法再注入关键帧',
        state,
        signal: ctx.signal,
      });
    }
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) × over_bytes`,
      result: {
        ok: false,
        mode: 'error',
        msgId: msg.id,
        videoIndex: askIndex,
        name: displayName,
        error: '本轮图片与视频关键帧共享的 12 MiB 字节预算已用尽，装不下关键帧，且未配置视频理解模型。',
        code: 'over_bytes',
      },
    };
  }

  // 5c) 超单轮直看次数上限：若已有描述或 VLM 可用则降级描述，否则报 over_count
  if (canDirect && !underCountLimit) {
    if (existingDesc || videoReady(cfg)) {
      return runDescribePath({
        msg,
        att,
        videoIndex: askIndex,
        displayName,
        key,
        existingDesc,
        prefixHint: `本轮直看视频数量已达上限（${cfg.inlineVideosPerTurn} 段）`,
        state,
        signal: ctx.signal,
      });
    }
    return {
      name: 'view_video',
      ok: false,
      brief: `view_video(#${shortRef(msg.id)}[${askIndex}]) × over_count`,
      result: {
        ok: false,
        mode: 'error',
        msgId: msg.id,
        videoIndex: askIndex,
        name: displayName,
        error: `本轮最多直看 ${cfg.inlineVideosPerTurn} 段视频，已达上限且未配置视频理解模型。`,
        code: 'over_count',
      },
    };
  }

  // 5d) 无法直看（非视觉/纯文本模型或无关键帧）：自动走描述链路
  return runDescribePath({
    msg,
    att,
    videoIndex: askIndex,
    displayName,
    key,
    existingDesc,
    state,
    signal: ctx.signal,
  });
}

export function renderVideoToolOutcomeForModel(o: {
  name: string;
  ok: boolean;
  brief: string;
  result: unknown;
}): string {
  const r = o.result as ViewVideoResult | null;
  if (!o.ok || !r) {
    return `view_video 失败：${r?.error ?? '未知错误'}${r?.code ? `（code=${r.code}）` : ''}`;
  }
  if (r.mode === 'list') {
    const items = r.items ?? [];
    if (!items.length) return 'view_video：当前会话里没有可回看的视频。';
    const lines = [`当前会话最近可回看的视频（共 ${items.length} 段）：`];
    for (const it of items) {
      const meta = [
        it.durationSec !== undefined ? `${Number(it.durationSec.toFixed(1))}s` : null,
        it.resolution ?? null,
        `关键帧 ${it.keyframeCount}`,
        it.hasDesc ? '已有描述' : '无描述',
      ]
        .filter(Boolean)
        .join(' · ');
      lines.push(`- ${it.shortRef} video_index=${it.video_index} 「${it.name}」（${meta}）`);
    }
    lines.push('传 message_id="#短码" 与 video_index 可回看具体视频。');
    return lines.join('\n');
  }
  const ref = r.msgId ? `#${shortRef(r.msgId)}[${r.videoIndex ?? 0}]` : '';
  return `view_video(${ref}${r.name ? ` 「${r.name}」` : ''})：${r.text ?? '完成'}`;
}
