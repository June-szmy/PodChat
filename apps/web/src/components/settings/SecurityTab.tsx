//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「安全」页（锁状态 / 空闲自动锁 / 更换主口令）
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出；v1.22.8 by 知鱼：反思迁至 Agent 与记忆，代理与 LAN 迁至连接与网络，并清理死代码。

import { useEffect, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { PasswordField } from '../PasswordField.tsx';
import styles from '../Settings.module.css';

export function SecurityTab() {
  const locked = useStore((s) => s.locked);
  const setLocked = useStore((s) => s.setLocked);
  const [msg, setMsg] = useState('');
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [autolock, setAutolock] = useState<number | null>(null);
  const [autolockOptions, setAutolockOptions] = useState<number[]>([5, 10, 30, 60, 0]);
  const [autolockMsg, setAutolockMsg] = useState('');

  useEffect(() => {
    void (async () => {
      try {
        const r = await api.autolock();
        setAutolock(r.minutes);
        if (Array.isArray(r.options) && r.options.length) setAutolockOptions(r.options);
      } catch {
        /* 读不到就保持默认展示，别在安全页弹错误 */
      }
    })();
  }, []);

  async function saveAutolock(minutes: number) {
    setAutolockMsg('');
    try {
      const r = await api.setAutolock(minutes);
      setAutolock(r.minutes);
      setAutolockMsg(r.minutes === 0 ? '已保存：从不上锁' : `已保存：空闲 ${r.minutes} 分钟自动锁定（下一分钟生效）`);
    } catch (e) {
      setAutolockMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function lockNow() {
    await api.lock();
    setLocked(true);
    setMsg('已锁定（KEK 已从内存清除）');
  }

  async function changePass() {
    if (!oldPass.trim() || !newPass.trim()) {
      setMsg('原口令和新口令都要填');
      return;
    }
    if (newPass.length < 4) {
      setMsg('新口令至少要 4 个字符');
      return;
    }
    if (newPass !== confirmPass) {
      setMsg('两次输入的新口令不一致');
      return;
    }
    setBusy(true);
    setMsg('');
    try {
      const r = await api.changePassphrase(oldPass.trim(), newPass.trim());
      setMsg(`口令已更新${r.rewrapped ? `，重新包裹了 ${r.rewrapped} 条密钥` : ''}`);
      setOldPass('');
      setNewPass('');
      setConfirmPass('');
    } catch (e) {
      setMsg(`失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>安全</div>
      <div className={styles.kv}>
        <span className={styles.label}>当前状态</span>
        <span>{locked ? '已锁定' : '已解锁（KEK 在内存）'}</span>
      </div>
      <div className={styles.kv}>
        <span className={styles.label}>加密算法</span>
        <span>AES-256-GCM + scrypt(N=2^17, r=8, p=1, maxmem=256MB)</span>
      </div>
      <div className={styles.kv}>
        <span className={styles.label}>加密范围</span>
        <span>仅 API key / 代理密码 / token；消息正文明文（可 grep、可导出、可检索）</span>
      </div>

      <div className={styles.row2} style={{ marginTop: 14 }}>
        <button className={styles.smallButton} onClick={() => void lockNow()}>
          立即锁定
        </button>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 22 }}>
        空闲自动锁
      </div>
      <p className={styles.note} style={{ marginTop: 0 }}>
        多久没有动静就把内存里的 KEK 清掉（只对口令模式；自动模式用的是 master.key，不受影响）。
        选「从不上锁」就完全靠手动锁定（页面上点「锁定」立即生效）。
      </p>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>空闲多久自动锁定</span>
          <select
            className={styles.input}
            value={autolock === null ? '' : String(autolock)}
            onChange={(e) => void saveAutolock(Number(e.target.value))}
          >
            {autolock === null && <option value="">读取中…</option>}
            {autolockOptions.map((m) => (
              <option key={m} value={String(m)}>
                {m === 0 ? '从不上锁' : `${m} 分钟`}
              </option>
            ))}
          </select>
        </label>
        {autolockMsg ? (
          <span className={styles.note} style={{ marginLeft: 10 }}>
            {autolockMsg}
          </span>
        ) : null}
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 22 }}>
        改口令
      </div>
      <p className={styles.note} style={{ marginTop: 0 }}>
        改口令只重新包裹 DEK，不重新加密密文——所以很快，也不会动到你的 key。
      </p>
      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>原口令</span>
          <PasswordField value={oldPass} onChange={setOldPass} placeholder="当前口令" label="原口令" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>新口令</span>
          <PasswordField value={newPass} onChange={setNewPass} placeholder="至少 4 位" label="新口令" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>再输一次</span>
          <PasswordField value={confirmPass} onChange={setConfirmPass} placeholder="确认新口令" label="确认新口令" />
        </label>
      </div>
      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void changePass()} disabled={busy}>
          {busy ? '处理中…' : '更新口令'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>

      <p className={styles.warn}>
        ⚠ 忘口令 = 永远打不开密钥（没有恢复机制，这是设计的代价）。自动模式下 master.key 存在 configHome，不在 data/ 里——
        备份/分享 data 目录不会连带泄漏密钥。
      </p>
    </div>
  );
}
