// 路径 chip（v0.18.0）：消息里识别出来的虚拟路径，点开预览 / 抽屉
//
// ★ 归属规则（两轮评审定的）：
//   · `shared/` / `extra/` 不需要 agent；
//   · `self/` 私聊直接绑对方；群聊只有「agent 发的消息」才渲染（绑发送者），用户写的 `self/…` 不渲染。
//   规则不在这里，在 `Markdown.tsx` 里算好了传 `agent` 进来（chip 保持哑组件）。
//
// Created by Zhili
// Executive Produced by June
import { useStore } from '../lib/store.ts';
import styles from './FileChip.module.css';

export function FileChip({ path, label, agent }: { path: string; label?: string; agent?: string }) {
  const openPreview = useStore((s) => s.openPreview);
  const focusFiles = useStore((s) => s.focusFiles);
  const isDir = path.endsWith('/');
  const text = label ?? path;
  return (
    <button
      type="button"
      className={styles.chip}
      title={isDir ? `${path}（点开目录）` : `${path}（点开预览）`}
      onClick={(e) => {
        e.stopPropagation();
        if (isDir) {
          const root = path.split('/')[0] as 'self' | 'shared' | 'extra';
          const rest = path.slice(root.length + 1).replace(/\/+$/, '');
          focusFiles({ root, dir: rest, agent });
        } else {
          openPreview(path, agent);
        }
      }}
    >
      <span className={styles.icon}>{isDir ? '📁' : '📄'}</span>
      <span className={styles.label}>{text.length > 40 ? `${text.slice(0, 39)}…` : text}</span>
    </button>
  );
}
