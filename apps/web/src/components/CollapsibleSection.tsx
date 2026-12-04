// 右栏「综合」页里的可折叠小节（v0.23.2）
//
// 六月 2026-11-30：「右栏既然改成了综合，往后可能还会继续加内容 —— 每一项都做成可折叠的」。
//   所以这里不是写死「成员 + 上下文」，而是一个通用外壳：
//   以后再加「最近文件」「反思摘要」之类，只要往 `sections` 里塞一条就行。
//
// ★ 折叠状态存 localStorage（按 section id），不占服务端字段：
//   这是纯视图偏好，换台设备重新选一次无所谓；写进 settings 反而要动接口。
// ★ 折叠起来时**不渲染内容**（不是 CSS 藏）：
//   上下文那块每 5 秒轮询一次，藏起来还跑就是白耗流量 —— 折叠即停。
//
// Created by Zhili
// Executive Produced by June
import { type ReactNode } from 'react';
import styles from './CollapsibleSection.module.css';

const KEY = 'podchat.rail.sections';

/** 读折叠状态：`{ [id]: true }`；缺省 = 展开 */
export function readSectionOpen(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function writeSectionOpen(next: Record<string, boolean>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 隐私模式存不了就算了，这次会话内还是能折叠的 */
  }
}

export function CollapsibleSection({
  id,
  title,
  meta,
  open,
  onToggle,
  children,
  className,
}: {
  id: string;
  title: string;
  /** 标题右边的一行小字（比如「7 人」） */
  meta?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`${styles.section} ${className ?? ''}`} data-section={id}>
      <button className={styles.head} onClick={onToggle} aria-expanded={open} title={open ? '收起' : '展开'}>
        <span className={`${styles.chevron} ${open ? styles.chevronOpen : ''}`} aria-hidden>
          ›
        </span>
        <span className={styles.title}>{title}</span>
        {meta !== undefined && <span className={styles.meta}>{meta}</span>}
      </button>
      {/* ★ 折叠时不渲染内容：上下文会轮询，藏起来还跑就是白耗 */}
      {open && <div className={styles.body}>{children}</div>}
    </section>
  );
}
