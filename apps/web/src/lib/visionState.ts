// 识图档位的只读缓存（v0.21.3）
//
// ★ 为什么要有这个：`VisionNotes` 以前靠「这条消息有没有 imageText」判断要不要显示
//   「识图中…」和「重试」。可是 self / off 档**本来就不会产描述** —— 于是用户自己发的图
//   永远停在「识图中…【重试】」，看着像卡住了，其实一切正常。
//   这里把当前档位取一份缓存下来（进程内一次，失败不阻塞），气泡按档决定显示什么。
//
// Created by Zhili
// Executive Produced by June
import { api } from './api.ts';

export type VisionMode = 'off' | 'vlm' | 'self' | 'both';

let cached: VisionMode | null = null;
let inflight: Promise<VisionMode | null> | null = null;

/** 当前档位（缓存；第一次调用会发一次请求，失败就返回 null = 不知道，按老行为处理） */
export async function currentVisionMode(): Promise<VisionMode | null> {
  if (cached) return cached;
  if (!inflight) {
    inflight = api
      .vision()
      .then((r) => {
        cached = (r.config?.mode ?? 'off') as VisionMode;
        return cached;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** 同步读（还没取到就是 null）。供渲染时做乐观判断用。 */
export function peekVisionMode(): VisionMode | null {
  return cached;
}

/** 档位变了（设置页保存后）要刷新 —— 否则气泡还按旧档显示 */
export function invalidateVisionMode(next?: VisionMode): void {
  if (next) cached = next;
  else cached = null;
}

/** 这个档位会不会「主动产描述」（决定气泡要不要显示「识图中…」/「重试」） */
export function modeProducesDescriptions(mode: VisionMode | null): boolean {
  // 不知道档位时按老行为（显示 pending），宁可多显示也不要吞掉真正的识别中
  if (!mode) return true;
  return mode === 'vlm' || mode === 'both';
}
