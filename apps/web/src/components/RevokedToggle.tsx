// 「显示已撤销」勾（v1.5.1）
//
// ★ 单独一个组件：`KeyList` 只画列表，`已撤销` 三个字只出现在这里（勾标签）
//   与勾上之后的已撤销行上。验收断言要能分别渲染它们。
//
// Created by Zhili
// Executive Produced by June
import styles from './Settings.module.css';

export function RevokedToggle({
  count,
  checked,
  onChange,
}: {
  count: number;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className={styles.hint} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer', marginBottom: 6 }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      显示已撤销（{count}）
    </label>
  );
}