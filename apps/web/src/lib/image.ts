// 图片工具：客户端预缩（DESIGN §16 第 9 条「一次解码喂三个尺寸」，服务端不装图像库）
//
// 三条纪律：
//   ① 原图只解码一次，画到 canvas 上按目标边长缩（长边优先，保持比例）
//   ② 输出 webp（q=0.86）；浏览器不支持 webp 时退回 jpeg —— 用 canvas.toBlob 的 type 兜底
//   ③ 动图（gif）不缩：缩一次就只剩静态首帧，宁可原样上传（≤5MB 白名单里本来就有 gif）
//
// Created by Zhili
// Executive Produced by June

export interface Shrunk {
  blob: Blob;
  w: number;
  h: number;
}

/** 把图片文件缩到「长边 ≤ maxEdge」，返回 webp（或 jpeg 兜底） */
export async function shrinkImage(file: File | Blob, maxEdge = 200, quality = 0.86): Promise<Shrunk | null> {
  const isGif = file.type === 'image/gif';
  const bmp = await loadBitmap(file);
  if (!bmp) return null;
  const { width, height } = bmp;
  if (isGif) {
    // ★ 动图不缩：canvas 只会画出第一帧
    closeBitmap(bmp);
    return { blob: file, w: width, h: height };
  }
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    closeBitmap(bmp);
    return null;
  }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp as CanvasImageSource, 0, 0, w, h);
  closeBitmap(bmp);
  const blob = await canvasToBlob(canvas, 'image/webp', quality);
  return { blob: blob ?? file, w, h };
}

/** 只读尺寸（不回传图，列表里用） */
export async function imageSize(file: File | Blob): Promise<{ w: number; h: number } | null> {
  const bmp = await loadBitmap(file);
  if (!bmp) return null;
  const out = { w: bmp.width, h: bmp.height };
  closeBitmap(bmp);
  return out;
}

type AnyBitmap = ImageBitmap | HTMLImageElement;

async function loadBitmap(file: Blob): Promise<AnyBitmap | null> {
  // createImageBitmap 最快，但对某些 svg/gif 会失败 → 退回 Image()
  if (typeof createImageBitmap === 'function' && !file.type.includes('svg')) {
    try {
      return await createImageBitmap(file);
    } catch {
      /* fallthrough */
    }
  }
  return await new Promise<AnyBitmap | null>((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function closeBitmap(b: AnyBitmap): void {
  if ('close' in b && typeof b.close === 'function') b.close();
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, q: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (b) => {
        // 浏览器不支持这个 type 时会回一张 png（type 变成 image/png）；不该silently 用 png，重试 jpeg
        if (b && b.type === type) resolve(b);
        else canvas.toBlob((b2) => resolve(b2), 'image/jpeg', q);
      },
      type,
      q,
    );
  });
}

/** 从剪贴板事件里把文件捞出来（粘贴图片用） */
export function filesFromClipboard(e: ClipboardEvent): File[] {
  const out: File[] = [];
  const items = e.clipboardData?.items;
  if (!items) return out;
  for (const it of items) {
    if (it.kind !== 'file') continue;
    const f = it.getAsFile();
    if (f) out.push(f);
  }
  return out;
}
