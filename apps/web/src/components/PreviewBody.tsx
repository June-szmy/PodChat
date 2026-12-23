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
// ★ v1.17.4（5a）：`source` 两源 —— `preview`（虚拟路径 → 原文件当前内容）与
//   `blob-preview`（发送时 blob 快照，绑定 message + index + chat）。
//   - 两源共用同一份文本 Markdown / 图片 / PDF / binary / 下载脚渲染（`PreviewView`）；
//   - path 源成功时顶部标「原文件（可能已更新）」；blob 源不标；
//   - A7（六月 v3）：path 源原路径不存在 / 不可读 / 变目录 / 越界 → 右栏**只**显示「原文件已删除」，
//     不降级调用 `/api/attachments/preview`、不展示发送时 blob 快照；限流 / 鉴权 / 成员错误照常显示；
//   - 不在客户端把 64MiB blob 当文本解码 —— 服务端只给前 64KiB JSON。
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

/** 侧栏级 1 里交给 PreviewBody 的两类源（与 RailContent 的 preview / blob-preview 同形） */
export type PreviewSource =
  | { kind: 'preview'; path: string; agent?: string }
  | { kind: 'blob-preview'; messageId: string; index: number; name?: string };

/** 预览加载结果（纯展示层用） */
export interface PreviewState {
  loading: boolean;
  data: FilePreviewResult | null;
  err: string;
  gone: boolean;
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * ★ A7（六月 v3）：原路径失效的 FileError code 清单 —— 对应「不存在 / 不可读 / 变目录 / 越界」。
 *   · `not_found`：stat / read 失败（不存在或读不到；previewFile 的这两处都归到它）
 *   · `is_dir`：原来的文件变成了目录
 *   · `path_outside`：路径带 `..` / 符号链接或 junction 指到允许根之外
 *   · `invalid_path`：路径本身不再合法（例如 self 无归属）→ 同样不可达
 *   其它码（`encoding_unknown` / `binary` / `pdf_*` / `pdf_unavailable` 等）是**文件还在但内容读不了**，照常报原错；
 *   429 限流 / 401 鉴权 / 403 成员校验没有 FileError code，绝不替换成「原文件已删除」。
 */
const PATH_GONE_CODES = new Set(['not_found', 'is_dir', 'path_outside', 'invalid_path']);

function errMessageOf(e: unknown): string {
  if (e && typeof e === 'object') {
    const x = e as { message?: unknown; body?: { message?: unknown; error?: unknown } };
    if (typeof x.message === 'string' && x.message) return x.message;
    if (typeof x.body?.message === 'string' && x.body.message) return x.body.message;
    if (typeof x.body?.error === 'string' && x.body.error) return x.body.error;
  }
  return String(e ?? '预览失败');
}

/** A7：这是不是「原路径失效」的 FileError？（api.ts 的 req 抛错带 status + body.code） */
export function isPathGoneError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const x = e as { status?: unknown; body?: { code?: unknown } };
  if (x.status !== 400 && x.status !== 404) return false;
  return typeof x.body?.code === 'string' && PATH_GONE_CODES.has(x.body.code);
}

/** 纯分类（PreviewBody catch 与验收共用）：blob 源永不 gone；path 源按 FileError code 判。 */
export function classifyPreviewError(sourceKind: 'preview' | 'blob-preview', e: unknown): { gone: boolean; message: string } {
  if (sourceKind === 'preview' && isPathGoneError(e)) return { gone: true, message: '原文件已删除' };
  return { gone: false, message: errMessageOf(e) };
}

/** 预览用到的两个 API 形状（验收可传 stub 记录调用；默认走真实 api） */
export type PreviewClient = {
  filePreview: (path: string, agent?: string, chat?: string) => Promise<FilePreviewResult>;
  attachmentPreview: (message: string, index: number, chat?: string) => Promise<FilePreviewResult>;
};

/**
 * 加载一次预览。path 源只调 `api.filePreview`；blob 源只调 `api.attachmentPreview`。
 * ★ A7：path 源失效时**只**返回 gone —— 这里没有、也不许有第二次 `attachmentPreview` 调用（不降级读快照）。
 */
export async function loadPreview(
  source: PreviewSource,
  chat: string | null,
  client?: PreviewClient,
): Promise<{ data: FilePreviewResult | null; err: string; gone: boolean }> {
  try {
    const data =
      source.kind === 'preview'
        ? await (client
            ? client.filePreview(source.path, source.agent, chat ?? undefined)
            : api.filePreview(source.path, source.agent, chat ?? undefined))
        : await (client
            ? client.attachmentPreview(source.messageId, source.index, chat ?? undefined)
            : api.attachmentPreview(source.messageId, source.index, chat ?? undefined));
    return { data, gone: false, err: '' };
  } catch (e) {
    const c = classifyPreviewError(source.kind, e);
    return { data: null, err: c.gone ? '' : c.message, gone: c.gone };
  }
}

/**
 * ★ v1.17.4（5a）：纯展示层（验收可 SSR）—— path 源与 blob-preview 源共用这一份渲染，不复制分支。
 *   · path 源成功：顶部「原文件（可能已更新）」；下载 `/api/files/raw?…&download=1`
 *   · blob 源：不标「原文件」；下载 `/api/blobs/<hash>`（旧路由原样）
 *   · gone：只显示「原文件已删除」，清掉内容 / 图片 / 下载脚；非 gone 错误照原样显示错误
 *   · 文本 Markdown 用现有 `MarkdownCore`，其它文本 `<pre>`；PDF 抽文本 `<pre>`；图片 `<img>`；binary note
 */
export function PreviewView({ source, state }: { source: PreviewSource; state: PreviewState }) {
  const { loading, data, err, gone } = state;
  const rawUrl = data?.downloadUrl ?? (source.kind === 'preview' ? api.fileRawUrl(source.path, source.agent) : '');
  // path：原文件下载要加 download=1；blob：旧 `/api/blobs/<hash>` 原样即可（它只看 size 参数）
  const downloadUrl = source.kind === 'preview' ? `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}download=1` : rawUrl;
  /** gone 时只留那一句（连下载脚也没有）；blob 源在还没数据 / 出错时没有可下载地址 */
  const showFoot = !gone && rawUrl.length > 0 && (source.kind === 'preview' || !!data);
  const isText = data ? data.kind === 'text' : false;

  return (
    <>
      <div className={styles.body}>
        {loading && <div className={styles.placeholder}>读取中…</div>}
        {!loading && gone && <div className={styles.error}>原文件已删除</div>}
        {!loading && !gone && err && <div className={styles.error}>{err}</div>}
        {!loading && !gone && !err && data && (
          <>
            {source.kind === 'preview' && <div className={styles.note}>原文件（可能已更新）</div>}
            {isText &&
              (isMarkdownPreview(data.name, data.text, !!data.truncated) ? (
                <div className={styles.markdown}>
                  <MarkdownCore
                    text={data.text ?? ''}
                    styles={mdStyles}
                    chips={false}
                    Img={({ src, alt }) => (
                      <img
                        // 虚拟路径的 md 相对图片走 /api/files/raw 改写；blob 快照没有虚拟路径，原样交给 markdown 渲染
                        src={source.kind === 'preview' ? rewriteRelativeSrc(src ?? '', source.path, source.agent) : (src ?? '')}
                        alt={alt ?? ''}
                      />
                    )}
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
            {data.truncated && isText && (
              <div className={styles.note}>只显示前 64KB（共 {fmtBytes(data.bytes)}），要全文下载看</div>
            )}
          </>
        )}
      </div>

      {showFoot && (
        <div className={styles.foot}>
          <span className={styles.meta}>{data ? fmtBytes(data.bytes) : ''}</span>
          {downloadUrl && (
            <a className={styles.download} href={downloadUrl} target="_blank" rel="noreferrer">
              下载
            </a>
          )}
        </div>
      )}
    </>
  );
}

export function PreviewBody({ source }: { source: PreviewSource }) {
  const activeChatId = useStore((s) => s.activeChatId);
  const key =
    source.kind === 'preview'
      ? `preview|${source.path}|${source.agent ?? ''}|${activeChatId ?? ''}`
      : `blob|${source.messageId}|${source.index}|${source.name ?? ''}|${activeChatId ?? ''}`;
  const [st, setSt] = useState<{ key: string; loading: boolean; data: FilePreviewResult | null; err: string; gone: boolean }>({
    key: '',
    loading: true,
    data: null,
    err: '',
    gone: false,
  });

  /**
   * ★ v0.21.9：常驻侧栏之后**从 A 直接点 B 时组件不卸载** —— effect 里 alive 丢弃晚归响应，
   *   且 state 带 key（渲染只认当前 key）：换源 / 换 chat 立刻清掉旧内容，不出现「B 的路径配 A 的内容」。
   *
   * ★ v1.17.4 手测修正：同 path 的预览已经打开时再点同一张文件卡，key 字符串不会变；但
   *   `openPreview()` 每次都写入新 `railContent` 对象引用 → 这里把 `source` 也放进依赖，
   *   重复点击同样重新读盘（原文件被改写 / 删除后不会停留在旧内容）。
   */
  useEffect(() => {
    let alive = true;
    setSt({ key, loading: true, data: null, err: '', gone: false });
    void loadPreview(source, activeChatId).then((r) => {
      if (alive) setSt({ key, loading: false, ...r });
    });
    return () => {
      alive = false;
    };
  }, [key, source, activeChatId]);

  const cur = st.key === key ? st : { key, loading: true, data: null, err: '', gone: false };
  return <PreviewView source={source} state={{ loading: cur.loading, data: cur.data, err: cur.err, gone: cur.gone }} />;
}
