// 附件判据（v0.13.4）：一条消息里**每个附件各自**判「有没有内容可读」
//
// ★★ 为什么要有这个文件（千问第八轮第 4 条）：
//
//   v0.13.3 之前，所有消费方都是**整条消息级**判断：
//     「这条消息有 imageText 吗？有就全用，没有就整条给一句『读不到』」
//
//   一条消息里同时有表情和一张没识别的照片时，那张照片的存在会被完全抹掉。
//   现在的数据模型造不出那个场景（`sendUserMessage` 里 stickerId 会**替换**
//   attachments，所以一条表情消息恒只有一个附件），但判据按消息级写，
//   将来加 kind 时一定会再踩 —— 所以把判据下沉到附件级。
//
// ★ 四种消费方共用这一份判断，各自只负责措辞：
//   ① L1 / prompt（`context.renderMessageText`）
//   ② 导出 md（`exporter.exportBody`）
//   ③ 摘要输入（`summarize.renderLine`）
//   ④ 前端气泡（`apps/web/src/lib/attachments.ts` 同名同形，验收里有防漂断言）
//
// ★ 索引口径（最容易写错的一处）：
//   `body.imageText` 只覆盖**图片类附件**（`vision.ts` 里
//   `atts = attachments.filter(mime 是 image/*)`），不是全部附件。
//   所以图片用一个独立的 `imageIdx` 编号，别拿附件下标去套。
//
// Created by Zhili
// Executive Produced by June

export interface AttachmentLike {
  blob: string;
  name?: string;
  mime?: string;
  size?: number;
}

/** 一个附件的判断结果 */
export interface AttachmentSlot {
  /** 在 attachments 里的下标 */
  index: number;
  /** 在**图片序列**里的下标（非图片 = -1）。`body.imageText[imageIdx]` 就是它的描述 */
  imageIdx: number;
  kind: 'image' | 'file';
  /** 展示用名字（没有 name 就用 blob 前 8 位） */
  name: string;
  /** 识图描述；没有就是 null（消费方自己决定「读不到」怎么说） */
  desc: string | null;
}

/**
 * 逐个附件判断。**纯函数**：不读库、不看时间，验收可以直接喂 fixture。
 *
 * ★ descs 比图片多时（附件被删过）用不上的那些不会丢 —— 调用方拿 `leftovers` 自己决定。
 */
export function judgeAttachments(atts: AttachmentLike[] | undefined, descs: unknown = []): AttachmentSlot[] {
  const list = Array.isArray(atts) ? atts : [];
  const notes = Array.isArray(descs) ? descs.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
  let imageIdx = 0;
  return list.map((a, index) => {
    const isImage = String(a.mime ?? '').startsWith('image/');
    const slot: AttachmentSlot = {
      index,
      imageIdx: -1,
      kind: isImage ? 'image' : 'file',
      name: a.name ?? String(a.blob ?? '').slice(0, 8),
      desc: null,
    };
    if (isImage) {
      slot.imageIdx = imageIdx;
      slot.desc = notes[imageIdx] ?? null;
      imageIdx += 1;
    }
    return slot;
  });
}

/** 没用上的描述（附件数量比描述少，或描述错位）—— 调用方要决定是忽略还是附在末尾 */
export function leftoverDescs(atts: AttachmentLike[] | undefined, descs: unknown): string[] {
  const list = Array.isArray(atts) ? atts : [];
  const notes = Array.isArray(descs) ? descs.map((d) => String(d ?? '').trim()).filter(Boolean) : [];
  const imageCount = list.filter((a) => String(a.mime ?? '').startsWith('image/')).length;
  return notes.slice(imageCount);
}
