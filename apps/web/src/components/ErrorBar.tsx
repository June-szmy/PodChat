// ★ v0.21.6：错误条 —— 自己会消失、也能被关掉。
//
// 起因（六月 2026-11-24 实测截图）：撤回超过 2 分钟那条红底白字**一直挂在屏幕顶上**，
// 既不等它消失也没有关闭按钮，只能重启页面。翻代码发现根因很蠢：
// `error` 是个普通字符串，全仓只有「出错时写入」和「boot 成功时置 null」两个动作。
//
// 三条规矩：
//   ① 4 秒后自动淡出（`errorAt` 变一次就重置计时 —— 同一句话连报两次也要重新计时）
//   ② 鼠标悬停时**暂停计时**：用户正在读，别从他眼皮底下收走
//   ③ 右上角 ×，点了立刻走
//   ★ 计时器只在组件里，不进 store —— store 里挂定时器会在热重载/多标签页时叠起来。
//
// Created by Zhili
// Executive Produced by June
import { useEffect, useRef, useState } from 'react';
import { useStore } from '../lib/store.ts';
import styles from './ErrorBar.module.css';

/** 停留多久（毫秒）。够读完一句 20 字的报错，又不至于挡着聊天区 */
export const ERROR_HOLD_MS = 4000;

export function ErrorBar() {
  const error = useStore((s) => s.error);
  const errorAt = useStore((s) => s.errorAt);
  const clearError = useStore((s) => s.clearError);
  /** 鼠标在上面就暂停 */
  const [paused, setPaused] = useState(false);
  /** 淡出动画：先加这个类，动画结束才真正清掉 */
  const [leaving, setLeaving] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // 换了一条错（或同一条又报一次）：重置淡出状态
    setLeaving(false);
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!error || paused) return;
    timerRef.current = setTimeout(() => setLeaving(true), ERROR_HOLD_MS);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [error, errorAt, paused]);

  if (!error) return null;

  return (
    <div
      className={`${styles.bar} ${leaving ? styles.leaving : ''}`}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      /**
       * ★ 淡出动画结束时才真清 —— 瞬间消失会让人怀疑「我刚刚是不是眼花了」。
       *   `onAnimationEnd` 只挂在 .leaving 上（没加类时不会触发）。
       */
      onAnimationEnd={() => {
        if (leaving) clearError();
      }}
      role="alert"
      title={error}
    >
      <span className={styles.text}>{error}</span>
      <button className={styles.close} onClick={() => clearError()} aria-label="关闭" title="关闭">
        ×
      </button>
    </div>
  );
}
