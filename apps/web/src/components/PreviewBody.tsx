// 文件预览正文（右侧栏级 1 的一个内容页，v0.21.9 从「预览浮层」拆出来）
//
// ★ 服务端保证：预览不渲染 HTML / SVG（那些只给下载），文本只给前 64KB，
//   而且回的是 JSON（不是直接把文件塞进 DOM）—— 前端这边只负责显示纯文本 / 图片。
// ★ 打开时带 `chat`：服务端据此校验 agent 是不是本群成员（群聊里的 chip 用）。
//
// ★ v0.21.9：外壳（遮罩 / ✕ / Esc / 宽度）交给 `SideRail`，这里只留正文。
//   为什么不合在 SideRail 里：正文有自己的一整套请求 / 竞态处理，
//   混进外壳会让那个文件变成第二个 App.tsx。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useState } from 'react';
import { api, type FilePreviewResult } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import styles from './PreviewBody.module.css';
import { MarkdownCore } from './MarkdownCore.tsx';
import mdStyles from './Markdown.module.css';
import { isMarkdownPreview, rewriteRelativeSrc } from '../lib/mdpreview.ts';

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function PreviewBody({ path: filePath, agent }: { path: string; agent?: string }) {
  const activeChatId = useStore((s) => s.activeChatId);
  const [data, setData] = useState<FilePreviewResult | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  /**
   * ★ v0.21.9：常驻侧栏之后**从 A 直接点 B 时组件不卸载**，
   *   所以 effect 里用 `alive` 标志丢弃晚归的旧响应 ——
   *   不然会看到「B 的路径配着 A 的内容」。
   */
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr('');
    setData(null);
    api
      .filePreview(filePath, agent, activeChatId ?? undefined)
      .then((r) => {
        if (alive) setData(r);
      })
      .catch((e) => {
        if (alive) setErr((e as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [filePath, agent, activeChatId]);

  const rawUrl = data?.downloadUrl ?? api.fileRawUrl(filePath, agent);
  const downloadUrl = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}download=1`;

  return (
    <>
      <div className={styles.body}>
        {loading && <div className={styles.placeholder}>读取中…</div>}
        {!loading && err && <div className={styles.error}>{err}</div>}
        {!loading && !err && data && (
          <>
            {data.kind === 'text' &&
              (isMarkdownPreview(data.name, data.text, !!data.truncated) ? (
                <div className={styles.markdown}>
                  <MarkdownCore
                    text={data.text ?? ''}
                    styles={mdStyles}
                    chips={false}
                    Img={({ src, alt }) => <img src={rewriteRelativeSrc(src ?? '', filePath, agent)} alt={alt ?? ''} />}
                  />
                </div>
              ) : (
                <pre className={styles.text}>{data.text ?? ''}</pre>
              ))}
            {data.kind === 'pdf' && (
              <pre className={styles.text}>
                {data.text}
                {data.pages ? `\n\n（pdf 共 ${data.totalPages} 页${data.truncated ? '，只显示前 64KB' : ''}）` : ''}
              </pre>
            )}
            {data.kind === 'image' && <img className={styles.image} src={rawUrl} alt={data.name} />}
            {data.kind === 'binary' && (
              <div className={styles.placeholder}>
                {data.note ?? '这个类型不支持预览'}
                <div className={styles.binarySize}>{fmtBytes(data.bytes)}</div>
              </div>
            )}
            {data.truncated && data.kind === 'text' && (
              <div className={styles.note}>只显示前 64KB（共 {fmtBytes(data.bytes)}），要全文下载看</div>
            )}
          </>
        )}
      </div>

      <div className={styles.foot}>
        <span className={styles.meta}>{data ? fmtBytes(data.bytes) : ''}</span>
        <a className={styles.download} href={downloadUrl} target="_blank" rel="noreferrer">
          下载
        </a>
      </div>
    </>
  );
}
