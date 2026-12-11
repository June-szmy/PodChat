//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「我」页
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { Avatar } from '../Avatar.tsx';
import { AvatarPicker } from '../AvatarPicker.tsx';
import styles from '../Settings.module.css';
import { refreshStore, utf8Bytes } from './shared.tsx';

export function ProfileTab() {
  const me = useStore((s) => s.me);
  const [name, setName] = useState(me.name);
  const [bio, setBio] = useState(me.bio ?? '');
  const [avatar, setAvatar] = useState<string | null>(me.avatar ?? null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  /** 选好图但还没裁剪 —— 非空就渲染裁剪浮层 */
  const [pending, setPending] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const nameBytes = utf8Bytes(name);
  const bioBytes = utf8Bytes(bio);

  useEffect(() => {
    void api
      .userProfile()
      .then((r) => {
        setName(r.profile.name);
        setBio(r.profile.bio);
        setAvatar(r.profile.avatarThumbBlob);
      })
      .catch(() => undefined);
  }, []);

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.saveUserProfile({ name, bio });
      setName(r.profile.name);
      setBio(r.profile.bio);
      await refreshStore();
      setMsg('已保存。agent 下一轮看到的就是新的你。');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  /** 裁剪完再上传：full = 最长边 512，thumb = 200×200（都由裁剪器出） */
  async function onCroppedAvatar(full: Blob, thumb: Blob) {
    // 先关裁剪器：上传失败时错误要显示在「我」页面上，而不是被浮层盖住
    setPending(null);
    setBusy(true);
    setMsg('');
    try {
      const r = await api.uploadUserAvatar(full, thumb);
      setAvatar(r.avatar_thumb_blob);
      setPending(null);
      await refreshStore();
      setMsg('头像已换');
    } catch (e) {
      setMsg(`上传失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function removeAvatar() {
    if (!window.confirm('移除头像？会回到名字首字的色块。')) return;
    setBusy(true);
    setMsg('');
    try {
      const r = await api.saveUserProfile({ avatarBlob: null, avatarThumbBlob: null });
      setAvatar(r.profile.avatarThumbBlob);
      await refreshStore();
      setMsg('头像已移除');
    } catch (e) {
      setMsg(`移除失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>我</div>
      <p className={styles.note}>
        这里填的东西会整段交给 agent —— 它据此知道「在跟谁说话」。和「口令」「局域网令牌」是三件事，互不相干。
      </p>

      <div className={styles.row2} style={{ alignItems: 'flex-start' }}>
        <div className={styles.field}>
          <span className={styles.label}>头像</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <Avatar isUser name={name} blob={avatar} size={64} />
            <div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className={styles.smallButton} onClick={() => fileRef.current?.click()} disabled={busy}>
                  上传图片
                </button>
                {avatar && (
                  <button className={styles.smallButton} onClick={() => void removeAvatar()} disabled={busy}>
                    移除
                  </button>
                )}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) setPending(f);
                  e.target.value = '';
                }}
              />
              <p className={styles.note} style={{ margin: '6px 0 0' }}>
                选完可以裁剪成方形；动图不裁剪，缩略图取第一帧
              </p>
            </div>
          </div>
        </div>

        <label className={styles.field}>
          <span className={styles.label}>
            名字 <span className={styles.hint}>agent 会这么称呼你（{nameBytes}/20 字节，约 6 个汉字）</span>
          </span>
          <input
            className={styles.input}
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            placeholder="用户"
            title="默认「用户」。这个名字只影响显示和 prompt，不会改数据库里的身份 id"
          />
          {nameBytes > 20 && <span className={styles.warn}>超了，会保存失败（中文一个汉字 3 字节）</span>}
        </label>
      </div>

      <label className={styles.field} style={{ marginTop: 14 }}>
        <span className={styles.label}>
          自我介绍 <span className={styles.hint}>写「我是谁、在哪、别用什么语气」这类（{bioBytes}/600 字节，约 200 汉字）</span>
        </span>
        <textarea
          className={styles.textarea}
          rows={6}
          value={bio}
          onChange={(e) => setBio(e.target.value)}
          placeholder="一句话介绍自己，以及希望它怎么跟你说话"
        />
      </label>
      <p className={styles.note} style={{ marginTop: 4 }}>
        ★ 这段话会以「**是他自己说的，不是已证实的事实**」的措辞交给 agent —— 它不会把你的自述当铁律。
      </p>

      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void save()} disabled={busy || nameBytes > 20}>
          {busy ? '保存中…' : '保存'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>

      {pending && (
        <AvatarPicker
          file={pending}
          title="裁剪头像"
          onCancel={() => setPending(null)}
          onDone={(full, thumb) => void onCroppedAvatar(full, thumb)}
        />
      )}
    </div>
  );
}

/** UTF-8 字节数（中文一个汉字 3 字节 —— 用 `s.length` 判会放过三倍长的东西） */
