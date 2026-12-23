// 文件动作菜单（v1.17.4 5b）：FilesPanel 与聊天窗口文件卡共用的一份动作表 + 执行器 + 菜单壳
//
// 仿 lib/messageActions.ts 的口径：**一份动作表构造器 + 一份执行器**，界面（FilesPanel / 附件卡）
// 只负责什么时候打开、坐标从哪来；文案 / 禁用 / 权限 / API 调用只在这里写一次。
//
// 冻结口径（PLAN v3 / 六月 A4 v3）：
//   · 有 path 的聊天窗口文件卡：预览 / 打开（系统默认软件）/ 打开文件位置 / 复制路径 / 塞进输入框，
//     **永远没有「删除」**（self/shared/extra 都一样）。
//   · FilesPanel：多一个「删除（进回收站）」（extra/ 只读不出；confirm 二次确认后删，成功后关匹配预览 + 刷新）。
//   · 仅 blob 的附件：只有「预览」「下载」；不伪造灰掉的 path 类动作。
//   · 打开 / 打开位置仅本机 isLocal 可用；!isLocal 时 disabled + title「只在跑 PodChat 那台电脑上有效」。
//   · 权限：只有 self/ 才带 agent（附件用 senderId；FilesPanel 用当前 agentId）；shared/ extra/ 不传。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import type { RailContent } from '../lib/rail.ts';
import { ContextMenu, type ContextMenuItem } from './ContextMenu.tsx';

/** 菜单项能执行的稳定动作 id（验收断言它，不靠文案） */
export type FileActionId = 'preview' | 'open' | 'reveal' | 'copy-path' | 'inject' | 'delete' | 'download';

/** 与 ContextMenu 的 ContextMenuItem 同形（可直接传给它） */
export interface FileActionItem extends ContextMenuItem {
  id: FileActionId;
}

export type FileActionSurface = 'files' | 'attachment';

export const LOCAL_ONLY_HINT = '只在跑 PodChat 那台电脑上有效';

/** 聊天窗口附件是否算「有合法虚拟 path」（严格 self|shared|extra 前缀） */
export function isAttachmentActionPath(path: unknown): path is string {
  return typeof path === 'string' && /^(self|shared|extra)\//.test(path);
}

/** 文件动作表的输入：目标形状 + 本机标记。文案 / 禁用 / 顺序只由这一处决定。 */
export interface FileActionSpec {
  /** files = FilesPanel；attachment = 聊天窗口文件卡 */
  surface: FileActionSurface;
  /** 打开 / 打开位置是否本机可用 */
  isLocal: boolean;
  /** 虚拟路径。附件只有合法路径才走 path 动作表；没有 / 前缀不合法 → blob 菜单 */
  path?: string | null;
  /** FilesPanel：条目类型；目录没有「预览」（沿用现状） */
  entryKind?: 'file' | 'dir';
  /** FilesPanel：是否出「删除」；extra/ 传 false。附件忽略此值（永不删） */
  allowDelete?: boolean;
}

const LABEL: Record<FileActionId, string> = {
  preview: '预览',
  open: '打开（系统默认软件）',
  reveal: '打开文件位置',
  'copy-path': '复制路径',
  inject: '塞进输入框',
  delete: '删除（进回收站）',
  download: '下载',
};

/**
 * 动作表构造器（纯函数；FilesPanel 与附件卡都调它，不是两份表）。
 * 有 path：预览（目录无）/ 打开 / 打开文件位置 / 复制路径 / 塞进输入框 /（仅 FilesPanel）删除；
 * 无合法 path 的附件：只有预览 / 下载，全部可用、无 hint。
 */
export function fileActionItems(spec: FileActionSpec): FileActionItem[] {
  const isFiles = spec.surface === 'files';
  const hasPath = isFiles ? typeof spec.path === 'string' && spec.path.length > 0 : isAttachmentActionPath(spec.path);
  if (!hasPath) {
    return isFiles
      ? []
      : [
          { id: 'preview', label: LABEL.preview },
          { id: 'download', label: LABEL.download },
        ];
  }
  const localHint = spec.isLocal ? undefined : LOCAL_ONLY_HINT;
  const items: FileActionItem[] = [];
  if (!isFiles || spec.entryKind !== 'dir') items.push({ id: 'preview', label: LABEL.preview });
  items.push(
    { id: 'open', label: LABEL.open, disabled: !spec.isLocal, hint: localHint },
    { id: 'reveal', label: LABEL.reveal, disabled: !spec.isLocal, hint: localHint },
    { id: 'copy-path', label: LABEL['copy-path'] },
    { id: 'inject', label: LABEL.inject },
  );
  // 删除只可能出现在 FilesPanel（附件永远没有这一项 —— 即使调用方误传 allowDelete）
  if (isFiles && spec.allowDelete) items.push({ id: 'delete', label: LABEL.delete, destructive: true });
  return items;
}

export interface FileActionBlob {
  messageId: string;
  index: number;
  name?: string;
}

/** 执行器依赖（默认接真 api + store；验收 / 测试可注入记录用的 stub） */
export interface FileActionDeps {
  openPreview: (path: string, agent?: string) => void;
  openBlobPreview: (messageId: string, index: number, name?: string) => void;
  injectComposer: (text: string) => void;
  fileOpen: (path: string, agent?: string) => Promise<unknown>;
  fileReveal: (path: string, agent?: string) => Promise<unknown>;
  fileDelete: (path: string, agent?: string) => Promise<unknown>;
  /** 返回是否成功；失败静默（剪贴板不可用就算了） */
  copyText: (text: string) => Promise<boolean>;
  confirm: (message: string) => boolean;
  /** 同源触发下载（默认 <a download> 点击；URL 是 /api/blobs/<hash>，不带 download=1） */
  startDownload: (url: string, name?: string) => void;
  railContent: () => RailContent | null;
  closePreview: () => void;
}

/** 执行上下文：调用方给路径 / 归属；API + store 由默认依赖接上，验收可注入 deps */
export interface FileActionContext {
  surface: FileActionSurface;
  isLocal: boolean;
  path?: string;
  /** self/ 的 agent（附件 senderId；FilesPanel 当前 agentId）；其它前缀执行器会忽略 */
  agent?: string;
  /** 显示名：删除确认文案 / 下载文件名 */
  name?: string;
  /** 仅 blob 附件：预览落点 */
  blob?: FileActionBlob;
  /** 仅 blob 附件：/api/blobs/<hash>（不带 download=1 —— 旧路由只认 size） */
  downloadUrl?: string;
  /** 删除成功后通知调用方刷新（FilesPanel 传 load） */
  onDeleted?: () => void;
  /** 复制成功（FilesPanel 可用来显示已复制） */
  onCopied?: (path: string) => void;
  /** 错误回调（不要静默失败）。不传时退回 console.error */
  onError?: (message: string) => void;
  /** 验收 / 测试可注入依赖 */
  deps?: Partial<FileActionDeps>;
}

async function copyTextForBrowser(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 非安全上下文没有 clipboard：退回老办法（与 MessageBubble 复制正文同口径）
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
}

function startDownloadForBrowser(url: string, name?: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = name ?? '';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** 默认真依赖：store 每次现取（和组件里 useStore.getState() 同口径），api 在调用时取 */
export const defaultFileActionDeps: FileActionDeps = {
  openPreview: (path, agent) => useStore.getState().openPreview(path, agent),
  openBlobPreview: (messageId, index, name) => useStore.getState().openBlobPreview(messageId, index, name),
  injectComposer: (text) => useStore.getState().injectComposer(text),
  fileOpen: (path, agent) => api.fileOpen(path, agent),
  fileReveal: (path, agent) => api.fileReveal(path, agent),
  fileDelete: (path, agent) => api.fileDelete(path, agent),
  copyText: copyTextForBrowser,
  confirm: (message) => window.confirm(message),
  startDownload: startDownloadForBrowser,
  railContent: () => useStore.getState().railContent,
  closePreview: () => useStore.getState().closePreview(),
};

/**
 * 一份执行器（右键菜单 onPick 调它）。权限在出口处再收一次：
 * 只有 self/ 路径才把 ctx.agent 传给 API；shared/ extra/ 一律 undefined。
 * 聊天窗口附件（surface !== 'files'）的 delete 是 no-op —— 聊天文件卡永远删不了。
 */
export async function runFileAction(id: FileActionId, ctx: FileActionContext): Promise<void> {
  const deps: FileActionDeps = { ...defaultFileActionDeps, ...ctx.deps };
  const path = typeof ctx.path === 'string' ? ctx.path : '';
  const agent = path.startsWith('self/') ? ctx.agent : undefined;
  const fail = (e: unknown): void => {
    const message = e instanceof Error ? e.message : String(e);
    if (ctx.onError) ctx.onError(message);
    else console.error('[FileActionMenu]', message);
  };
  try {
    switch (id) {
      case 'preview':
        if (ctx.blob) deps.openBlobPreview(ctx.blob.messageId, ctx.blob.index, ctx.blob.name);
        else if (path) deps.openPreview(path, agent);
        return;
      case 'open':
        if (!path || !ctx.isLocal) return;
        await deps.fileOpen(path, agent);
        return;
      case 'reveal':
        if (!path || !ctx.isLocal) return;
        await deps.fileReveal(path, agent);
        return;
      case 'copy-path': {
        if (!path) return;
        const ok = await deps.copyText(path);
        if (ok) ctx.onCopied?.(path);
        return;
      }
      case 'inject':
        if (!path) return;
        deps.injectComposer(path);
        return;
      case 'download':
        if (!ctx.downloadUrl) return;
        deps.startDownload(ctx.downloadUrl, ctx.name);
        return;
      case 'delete': {
        // 删除只属于 FilesPanel：聊天窗口文件卡（有 path 也没有）永远不出、也不执行
        if (ctx.surface !== 'files' || !path) return;
        if (!deps.confirm(`删除「${ctx.name || path}」？会移进回收站。`)) return;
        await deps.fileDelete(path, agent);
        const rc = deps.railContent();
        if (rc?.kind === 'preview' && rc.path === path) deps.closePreview();
        ctx.onDeleted?.();
        return;
      }
    }
  } catch (e) {
    fail(e);
  }
}

let localProbe: Promise<boolean> | null = null;
function probeIsLocal(): Promise<boolean> {
  if (!localProbe) {
    localProbe = api
      .healthLocal()
      .then((h) => !!h.local)
      .catch(() => false);
  }
  return localProbe;
}

/**
 * 打开 / 打开位置是否本机可用（FilesPanel 与附件卡共用；不再各发一次 /api/health）。
 * 初次渲染 false（SSR 同），mount 后探测；失败按 false 处理（沿用 FilesPanel 口径）。
 * 结果在页面生命周期里只探一次（模块级缓存 Promise，避免每条带附件的消息都打一次 health）。
 */
export function useFileActionsLocal(): boolean {
  const [isLocal, setIsLocal] = useState(false);
  useEffect(() => {
    let alive = true;
    probeIsLocal().then((v) => {
      if (alive) setIsLocal(v);
    });
    return () => {
      alive = false;
    };
  }, []);
  return isLocal;
}

export interface FileActionMenuProps {
  /** 视口坐标（鼠标位置；键盘触发用触发元素的左下角） */
  x: number;
  y: number;
  items: FileActionItem[];
  ariaLabel: string;
  onPick: (id: FileActionId) => void;
  onClose: () => void;
  /** 关闭后焦点还给谁（ContextMenu 自带；右键 / 长按 / 键盘都传触发元素） */
  returnFocusTo?: HTMLElement | null;
}

/**
 * 薄菜单壳：只把共用 ContextMenu 的回调 id 收窄成 FileActionId。
 * 定位夹、portal、键盘 ↑↓/Enter/Esc、关闭后还焦点都在 ContextMenu 里，不在这里重写。
 */
export function FileActionMenu({ x, y, items, ariaLabel, onPick, onClose, returnFocusTo }: FileActionMenuProps) {
  return (
    <ContextMenu
      x={x}
      y={y}
      items={items}
      ariaLabel={ariaLabel}
      onPick={(id) => onPick(id as FileActionId)}
      onClose={onClose}
      returnFocusTo={returnFocusTo}
    />
  );
}
