// 删除已归档会话段的共享二次确认弹窗（SessionBar 与 ChatList 归档文件夹共用）
//
// Created by Zhili
// Executive Produced by June
import { useEffect } from 'react';
import type { DeleteSessionTarget } from '../lib/sendtarget.ts';
import styles from './ChatList.module.css';

export interface DeleteSessionConfirmModalProps {
  target: DeleteSessionTarget | null;
  busy: boolean;
  error: string | null;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

export function DeleteSessionConfirmModal({
  target,
  busy,
  error,
  onConfirm,
  onCancel,
}: DeleteSessionConfirmModalProps) {
  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, busy, onCancel]);

  if (!target) return null;

  return (
    <div
      className={styles.modalOverlay}
      style={{ zIndex: 210 }}
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        className={styles.modal}
        onClick={(e) => e.stopPropagation()}
        role="alertdialog"
        aria-modal="true"
        aria-label="确认永久删除已归档会话段"
      >
        <div className={styles.modalHead}>
          <span style={{ color: 'var(--danger, #d93025)' }}>确认永久删除</span>
          <button
            className={styles.modalClose}
            onClick={() => {
              if (!busy) onCancel();
            }}
            disabled={busy}
            title="关闭"
          >
            ✕
          </button>
        </div>
        {target.chatTitle && (
          <p className={styles.modalNote} style={{ margin: '0 0 6px' }}>
            所属会话：{target.chatTitle}
          </p>
        )}
        <p className={styles.modalNote} style={{ margin: '4px 0 12px', lineHeight: 1.5 }}>
          将永久删除已归档会话段「{target.title}」（共 {target.messageCount} 条消息）及其检索索引，不可恢复、无回收站。已记录的成本账本统计与长期记忆将保留。
        </p>
        {error && (
          <p className={styles.modalMsg} style={{ color: 'var(--danger, #d93025)', margin: '0 0 12px' }}>
            {error}
          </p>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className={styles.archiveRestore} onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            className={styles.archiveRestore}
            style={{
              background: 'var(--danger, #d93025)',
              color: '#fff',
              borderColor: 'var(--danger, #d93025)',
              opacity: busy ? 0.6 : 1,
            }}
            onClick={() => void onConfirm()}
            disabled={busy}
          >
            {busy ? '删除中…' : '确认永久删除'}
          </button>
        </div>
      </div>
    </div>
  );
}
