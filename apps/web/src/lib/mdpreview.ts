// 文件预览里的 markdown 判定与相对地址改写（v0.24.0）——纯函数，验收直接 import
//
// ★ 不放在 PreviewBody.tsx 里：那个文件 import 了 CSS module，验收在 node 里 import 会炸
//   （`ERR_UNKNOWN_FILE_EXTENSION: .css`）。纯逻辑单独一个文件，测试才能直接跑。
//
// Created by Zhili
// Executive Produced by June
export const MD_EXT = /\.(md|markdown)$/i;
/**
 * ★ v0.24.0：md 预览从「读源码」改成「渲染」。
 *   两条边界（评审）：① 超过 200KB 或**已被截断**的不渲染 —— 截断可能停在半个代码围栏里；
 *   ② 相对图片改写成 /api/files/raw（三个根统一），不然插图全是 404；越界的 ../ 直接不换。
 */
export function isMarkdownPreview(name: string | undefined, text: string | null | undefined, truncated: boolean): boolean {
  if (!name || !MD_EXT.test(name)) return false;
  if (truncated) return false;
  return (text ?? '').length <= 200 * 1024;
}
/** 把 md 里的相对图片/链接地址换成本服务的 raw 地址；带 scheme 的和越界的不动 */
export function rewriteRelativeSrc(src: string, filePath: string, agent?: string): string {
  if (!src || /^([a-z]+:|\/\/|#)/i.test(src)) return src;
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/') + 1) : '';
  const joined = new URL(src, `http://x/${dir}`).pathname.replace(/^\/+/, '');
  if (!/^(self|shared|extra)\//.test(joined)) return src;
  const q = `path=${encodeURIComponent(joined)}${agent ? `&agent=${encodeURIComponent(agent)}` : ''}`;
  return `/api/files/raw?${q}`;
}
