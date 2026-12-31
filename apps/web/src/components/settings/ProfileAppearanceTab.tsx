//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「个人与外观」页（组合 ProfileTab + UiTab）
// ★ v1.22.8 by 知鱼：保持两者独立保存路径零改动。

import styles from '../Settings.module.css';
import { ProfileTab } from './ProfileTab.tsx';
import { UiTab } from './UiTab.tsx';

export function ProfileAppearanceTab() {
  return (
    <div>
      <ProfileTab />
      <div className={styles.sectionDivider} />
      <UiTab />
    </div>
  );
}
