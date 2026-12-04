// 口令可见/不可见切换（v0.21.12）
//
// ★ 为什么单独抽一个组件而不是各处手写：
//   三个地方要用（解锁浮层 1 格 + 设置页改口令 3 格），手写四遍必然漂 ——
//   最典型的就是「切换时光标跳末尾」这一条，四处里总有两处忘。
//
// ★ 光标位置保留（这不是洁癖）：
//   `<input>` 的 type 从 password 改成 text 时，浏览器会把光标重置到末尾。
//   用户打一半点眼睛，光标跳走 → 接着打字就跑到最后。
//   做法：切换前记 selectionStart/End，切换后**在下一帧**用 requestAnimationFrame 塞回去
//   （React 要先把 type 的 DOM 属性刷掉，同步塞回去会被覆盖）。
//
// ★ 为什么不给「记住可见状态」：
//   口令框默认可见 = 谁在你背后都能看见。默认一定是 password，每次都要手动点。

import { useRef, useState } from 'react';
import styles from './PasswordField.module.css';

export interface PasswordFieldProps {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  /** 回车提交（解锁浮层用；设置页那三格不需要） */
  onEnter?: () => void;
  className?: string;
  /** 无障碍：可见状态要念出来（跟状态翻，不是固定文案） */
  label?: string;
}

export function PasswordField({ value, onChange, placeholder, autoFocus, onEnter, className, label }: PasswordFieldProps) {
  const [visible, setVisible] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  function toggle() {
    const el = inputRef.current;
    const start = el?.selectionStart ?? null;
    const end = el?.selectionEnd ?? null;
    setVisible((v) => !v);
    // ★ 必须在下一帧塞回去：这一帧 DOM 的 type 还是旧的
    requestAnimationFrame(() => {
      const box = inputRef.current;
      if (!box) return;
      box.focus();
      if (start !== null && end !== null) {
        try {
          box.setSelectionRange(start, end);
        } catch {
          /* 某些输入法/浏览器不支持就算了，不该因此报错 */
        }
      }
    });
  }

  return (
    <div className={styles.wrap}>
      <input
        ref={inputRef}
        className={className ? `${className} ${styles.input}` : styles.input}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
        placeholder={placeholder}
        autoFocus={autoFocus}
        // ★ 口令框必须带这个：密码管理器靠它认「这是当前口令」才能自动填充
        autoComplete="current-password"
        aria-label={label ?? placeholder ?? '口令'}
      />
      <button
        type="button"
        className={styles.eye}
        onClick={toggle}
        // ★ 跟着状态翻：读屏用户听到的应该是「现在是什么状态 / 按了会怎样」
        aria-label={visible ? '隐藏口令' : '显示口令'}
        aria-pressed={visible}
        title={visible ? '隐藏口令' : '显示口令'}
        // ★ 不许把 tab 焦点吃进眼睛按钮：口令框 → 直接到提交按钮，别多一跳
        tabIndex={-1}
      >
        {visible ? '🙈' : '👁'}
      </button>
    </div>
  );
}
