// 本机健康检查探测缓存（v1.17.5 #8）：失败时重置缓存以便下次自动重试，成功则保持缓存
//
// Created by Zhili
// Executive Produced by June
import { api } from './api.ts';

let localProbe: Promise<boolean> | null = null;

export function resetLocalProbeForTest(): void {
  localProbe = null;
}

export function probeIsLocal(fetcher: () => Promise<{ local?: boolean }> = () => api.healthLocal()): Promise<boolean> {
  if (!localProbe) {
    localProbe = fetcher()
      .then((h) => !!h.local)
      .catch(() => {
        localProbe = null;
        return false;
      });
  }
  return localProbe;
}
