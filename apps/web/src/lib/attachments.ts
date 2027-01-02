// 附件判据（前端版，v0.13.4）
//
// ★ 这份逻辑和 `apps/server/src/core/attachments.ts` 的 `judgeAttachments` **必须一致**。
//   为什么不共享一份：web 走 vite 打包、server 走 tsc，跨 apps 的共享模块会让
//   两边的 tsconfig 互相污染（这个项目刻意没做 monorepo workspace）。
//   ★ 所以这里复制一份，并在 `accept-attachments.mjs` 里加一条**防漂断言**：
//     同一批 fixture 喂给两处，输出必须逐字段相同。
//     复制 + 一致性断言，比制造跨 app 依赖便宜 —— 这和 db/index.ts 里那份
//     `normalizeKeyForMigration` 是同一个取舍。
//
// Created by Zhili
// Executive Produced by June

export interface AttachmentLike {
  blob: string;
  name?: string;
  mime?: string;
  size?: number;
  image?: boolean;
  video?: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  posterBlob?: string;
  keyframes?: Array<{
    blob: string;
    tsSec: number;
    tsEndSec?: number;
    gridRows?: number;
    gridCols?: number;
    gridFrames?: number;
    mime?: string;
    size?: number;
    bytes?: number;
  }>;
}

export interface AttachmentSlot {
  index: number;
  imageIdx: number;
  videoIdx: number;
  kind: 'image' | 'video' | 'file';
  name: string;
  desc: string | null;
}

/** 逐个附件判断（口径见 server 版文件头） */
export function judgeAttachments(
  atts: AttachmentLike[] | undefined,
  descs: unknown = [],
  videoDescs: unknown = [],
): AttachmentSlot[] {
  const list = Array.isArray(atts) ? atts : [];
  const notes = Array.isArray(descs) ? descs.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
  const vNotes = Array.isArray(videoDescs) ? videoDescs.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
  let imageIdx = 0;
  let videoIdx = 0;
  return list.map((a, index) => {
    const isImage = String(a.mime ?? '').startsWith('image/');
    const isVideo = !isImage && a.video === true;
    const slot: AttachmentSlot = {
      index,
      imageIdx: -1,
      videoIdx: -1,
      kind: isImage ? 'image' : isVideo ? 'video' : 'file',
      name: a.name ?? String(a.blob ?? '').slice(0, 8),
      desc: null,
    };
    if (isImage) {
      slot.imageIdx = imageIdx;
      slot.desc = notes[imageIdx] ?? null;
      imageIdx += 1;
    } else if (isVideo) {
      slot.videoIdx = videoIdx;
      slot.desc = vNotes[videoIdx] ?? null;
      videoIdx += 1;
    }
    return slot;
  });
}

/** 没用上的图片描述 */
export function leftoverDescs(atts: AttachmentLike[] | undefined, descs: unknown): string[] {
  const list = Array.isArray(atts) ? atts : [];
  const notes = Array.isArray(descs) ? descs.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
  const imageCount = list.filter((a) => String(a.mime ?? '').startsWith('image/')).length;
  return notes.slice(imageCount);
}

/** 没用上的视频描述 */
export function leftoverVideoDescs(atts: AttachmentLike[] | undefined, videoDescs: unknown): string[] {
  const list = Array.isArray(atts) ? atts : [];
  const notes = Array.isArray(videoDescs) ? videoDescs.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
  const videoCount = list.filter((a) => !String(a.mime ?? '').startsWith('image/') && a.video === true).length;
  return notes.slice(videoCount);
}

/**
 * 图片附件在气泡上的提示文案（title / alt）。
 *
 * ★ 为什么要有：「这张图没识别」这件事以前在界面上完全看不出来 ——
 *   用户以为 agent 看见了，agent 实际上只拿到一句「读不到」。
 */
export function imageHint(slot: AttachmentSlot): string {
  if (slot.kind !== 'image') return slot.name;
  return slot.desc ? slot.desc : `${slot.name}（这张还没识别，agent 读不到内容）`;
}
