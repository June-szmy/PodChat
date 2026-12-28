// 设置页 · 外部通道（v0.20）：总开关 / 三个调度旋钮 / 外部 agent / 钥匙
//
// 口径（写死在界面上，别在每条气泡上刷）：
//   · 外部消息本身不花本站的钱（usage_json=NULL，账本不写行）；
//   · 但外部 trigger:'round' 触发的那一轮是本站出钱，成本页按 trigger_source 单独聚合。
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import type { Agent } from '../lib/types.ts';
import { pickKeyConflict, revokedCount } from '../lib/extkeys.ts';
import type { KeyLite } from '../lib/extkeys.ts';
import { AvatarPicker } from './AvatarPicker.tsx';
import { KeyConflictPanel } from './KeyConflictPanel.tsx';
import { KeyList } from './KeyList.tsx';
import { RevokedToggle } from './RevokedToggle.tsx';
import styles from './Settings.module.css';

/** 和 AgentsTab 同一份预设（`dist/web/preset-avatars/`），别自己另列一套。 */
const PRESETS: { slug: string; label: string }[] = [
  { slug: 'deepseek', label: 'DeepSeek · 鲸鱼娘' },
  { slug: 'qwen', label: 'Qwen · 古风少女' },
  { slug: 'claude', label: 'Claude · 文学少女' },
  { slug: 'chatgpt', label: 'ChatGPT · 龙娘' },
  { slug: 'gemini', label: 'Gemini · 猫娘' },
  { slug: 'grok', label: 'Grok · 小恶魔' },
  { slug: 'glm', label: 'GLM · 狐狸娘' },
  { slug: 'kimi', label: 'Kimi · 夜曲少女' },
  { slug: 'seed', label: 'Seed · 艺术少女' },
];

interface ExtSettings {
  enabled: boolean;
  mentionPassthrough: boolean;
  cooldownSec: number;
  quotaPer5min: number;
  maxPerChat: number;
  /** ★ v1.5：外部 agent 建群（默认关） */
  structureActions: boolean;
  /** ★ v1.5：外部读窗口（条），50..500 */
  readWindow: number;
  /** ★ v1.5：每个外部 agent 每天最多建几个群；v1.7.4 起 0 = 不限（此前 0 = 禁建） */
  chatCreatePerDay: number;
  /** ★ v1.8：对外显示本机绝对路径（默认关）—— `GET /api/ext/me` 的 files.root 只在它为真时给 */
  exposePaths: boolean;
  /** ★ v1.16.1：允许外部 agent 上传并发送图片（默认关） */
  imageEnabled: boolean;
  /** ★ v1.16.1：每个外部 agent 每天最多发几张图（默认 50；0 = 不限，受单日硬顶 500 张约束） */
  imagePerDay: number;
  /** ★ v1.16.1：每个外部 agent 每天最多发多少 MiB 图（默认 50；0 = 不限，受单日硬顶 500 MiB 约束） */
  imageMbPerDay: number;
  /** ★ v1.18.0：每个外部 agent 单日写消息硬上限（10..5000，默认 500） */
  msgPerDay: number;
  /** ★ v1.18.0：允许其他外部 agent @ 唤醒（默认关，仍受服务端防回声与跳数硬闸约束） */
  allowExtToExtWake: boolean;
}

interface KeyRow {
  id: string;
  agentId: string;
  name: string | null;
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
}

const DEFAULTS: ExtSettings = {
  enabled: false,
  mentionPassthrough: false,
  cooldownSec: 30,
  quotaPer5min: 5,
  maxPerChat: 1,
  structureActions: false,
  readWindow: 50,
  chatCreatePerDay: 5,
  exposePaths: false,
  imageEnabled: false,
  imagePerDay: 50,
  imageMbPerDay: 50,
  msgPerDay: 500,
  allowExtToExtWake: false,
};

export function ExternalTab() {
  const [s, setS] = useState<ExtSettings>(DEFAULTS);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [msg, setMsg] = useState('');
  const [secret, setSecret] = useState<{ agent: string; secret: string } | null>(null);
  const [newAgent, setNewAgent] = useState({ name: '', handle: '' });
  /** 新建时选的头像（`preset:xxx` 或上传后的 blob 名） */
  const [newAvatar, setNewAvatar] = useState<string>('preset:deepseek');
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  /** 已经在列表里的外部 agent：点「换头像」时给哪个换 */
  const [avatarFor, setAvatarFor] = useState<string | null>(null);
  const [keyFor, setKeyFor] = useState('');
  const [keyName, setKeyName] = useState('');
  /** ★ v1.5.1：钥匙列表默认隐藏已撤销（勾在 RevokedToggle，列表在 KeyList） */
  const [showRevoked, setShowRevoked] = useState(false);
  /** ★ v1.5.1：发钥匙撞 409 时，把已有的活钥匙摆出来 */
  const [conflict, setConflict] = useState<KeyLite[] | null>(null);
  /**
   * ★ v1.7.5：外部 agent 的改名 / 改 handle / 删除。
   *
   *   以前这里只有「换头像」和「发钥匙」两个按钮 —— 用户在这个页签建完外部 agent 后
   *   以为改不了名字、也删不掉（其实「Agent」页签里有，但没人会去那里找）。
   *   服务端三条路本来就有（`PUT/DELETE /api/agents/:id`，删的时候会连带撤销钥匙）。
   */
  const [editFor, setEditFor] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState({ name: '', handle: '' });

  const load = useCallback(async () => {
    const [st, ks, ags] = await Promise.all([api.externalSettings(), api.externalKeys(), api.agents()]);
    setS(st);
    setKeys(ks.keys);
    setAgents((ags as Agent[]).filter((a) => a.kind === 'external'));
  }, []);

  useEffect(() => {
    void load().catch((e) => setMsg(String(e)));
  }, [load]);

  const save = async (patch: Partial<ExtSettings>) => {
    try {
      const r = await api.setExternalSettings(patch);
      setS({
        enabled: r.enabled,
        mentionPassthrough: r.mentionPassthrough,
        cooldownSec: r.cooldownSec,
        quotaPer5min: r.quotaPer5min,
        maxPerChat: r.maxPerChat,
        structureActions: r.structureActions,
        readWindow: r.readWindow,
        chatCreatePerDay: r.chatCreatePerDay,
        exposePaths: r.exposePaths,
        imageEnabled: r.imageEnabled,
        imagePerDay: r.imagePerDay,
        imageMbPerDay: r.imageMbPerDay,
        msgPerDay: r.msgPerDay,
        allowExtToExtWake: r.allowExtToExtWake,
      });
      setMsg('已保存（运行时生效，不用重启）');
    } catch (e) {
      setMsg(String(e));
    }
  };

  const createAgent = async () => {
    if (!newAgent.name.trim()) return;
    try {
      await api.createAgent({
        name: newAgent.name.trim(),
        handle: newAgent.handle.trim() || undefined,
        kind: 'external',
        avatar_thumb_blob: newAvatar,
        avatar_blob: newAvatar,
      });
      setNewAgent({ name: '', handle: '' });
      setNewAvatar('preset:deepseek');
      await load();
      setMsg('外部 agent 建好了；下一步给它发一把钥匙');
    } catch (e) {
      setMsg(String(e));
    }
  };

  /** 开始改名（把当前值填进草稿） */
  const startEdit = (a: Agent) => {
    setEditFor(a.id);
    setEditDraft({ name: a.name, handle: a.handle ?? '' });
  };

  /**
   * 保存改名 / 改 handle。
   * ★ handle 留空 = 不动（**不**清空）；只在填了而且和原来不同时才放进 patch，
   *   否则每次保存都会把 handle 改一遍（撞车 409 的假警报）。
   */
  const saveEdit = async (a: Agent) => {
    const name = editDraft.name.trim();
    if (!name) {
      setMsg('昵称必填');
      return;
    }
    const patch: { name: string; handle?: string } = { name };
    const h = editDraft.handle.trim().replace(/^@/, '');
    if (h && h !== (a.handle ?? '')) patch.handle = h;
    try {
      await api.updateAgent(a.id, patch);
      setEditFor(null);
      await load();
      setMsg('改好了');
    } catch (e) {
      setMsg(`改名失败：${(e as Error).message}`);
    }
  };

  /**
   * 删除外部 agent。
   * ★ 文案要说清后果：服务端 `deleteAgent` 会**撤销它所有钥匙**（外部进程立刻 401 `agent_gone`）、
   *   退出所有群、删掉读游标；聊天记录保留，但那条消息的说话人查不到名字，会显示成「某人」。
   */
  const removeAgent = async (a: Agent) => {
    const yes = window.confirm(
      `删除外部 agent「${a.name}」？\n\n` +
        '· 它的钥匙会全部被撤销（正在用的进程会立刻连不上）\n' +
        '· 它会退出所有群\n' +
        '· 聊天记录保留，但那边的名字会显示成「某人」\n\n' +
        '不可恢复。',
    );
    if (!yes) return;
    try {
      await api.deleteAgent(a.id);
      if (editFor === a.id) setEditFor(null);
      await load();
      setMsg('删掉了');
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  };

  /**
   * 换头像（已有外部 agent）。
   * ★ 走的是通用的 `POST /api/agents/:id/avatar`（任何 agent 都能换），
   *   之前「外部」页签没接这个按钮，于是外部 agent 只能去「Agent」页签里改 —— 那是藏起来的。
   */
  const changeAvatar = async (agentId: string, url: string) => {
    try {
      await api.updateAgent(agentId, { avatar_thumb_blob: url, avatar_blob: url });
      await load();
      setMsg('头像换好了');
    } catch (e) {
      setMsg(String(e));
    }
  };

  /** 选好图 → 上传缩略图 + 原图 → 写进 agent 行 */
  const uploadAvatarFor = async (agentId: string, full: Blob, thumb: Blob) => {
    setUploadingAvatar(true);
    try {
      await api.uploadAvatar(agentId, full, thumb);
      await load();
      setMsg('头像上传好了');
    } catch (e) {
      setMsg(String(e));
    } finally {
      setUploadingAvatar(false);
      setPendingAvatar(null);
      setAvatarFor(null);
    }
  };

  const issueKey = async (force = false) => {
    if (!keyFor) return;
    setConflict(null);
    try {
      const r = await api.createExternalKey(keyFor, keyName.trim() || undefined, force);
      setSecret({ agent: keyFor, secret: r.secret });
      setKeyName('');
      await load();
      setMsg(
        force
          ? '又发了一把新的。旧的那把没有撤销——不用了记得去列表里撤销。'
          : '钥匙只显示这一次，复制走就别再回来找它',
      );
    } catch (e) {
      /**
       * ★ v1.5.1：409（这个 agent 已有活钥匙）不当作普通错误条 ——
       *   摆出已有前缀 + 一条明确出路（仍要新建，旧的不撤销）。
       */
      const err = e as Error & { status?: number; body?: unknown };
      const hit = pickKeyConflict(err.status, err.body);
      if (hit.conflict) {
        setConflict(hit.existing);
        setMsg('');
      } else {
        setMsg(String(err.message || err));
      }
    }
  };

  return (
    <div>
      <div className={styles.sectionTitle}>外部通道</div>
      <div className={styles.hint} style={{ marginBottom: 10 }}>
        让在别处跑的 agent（比如 DSH、别的机器）读这个群的消息、说话、按需开一轮。
        外部消息本身<strong>不花本站的钱</strong>；但外部触发的那一轮是本站出钱，成本页按「外部」单独聚合。
      </div>

      <label className={styles.checkboxRow} style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={s.enabled} onChange={(e) => void save({ enabled: e.target.checked })} />
        <span>启用外部通道（关着时所有 <code>/api/ext/*</code> 一律 403，不泄露钥匙有效性）</span>
      </label>

      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>别人 @ 外部时</span>
          <select className={styles.input} value={s.mentionPassthrough ? '1' : '0'} onChange={(e) => void save({ mentionPassthrough: e.target.value === '1' })}>
            <option value="0">其他人闭嘴（默认，只回外部）</option>
            <option value="1">其他人照常抽（可能多人一起回）</option>
          </select>
          <span className={styles.hint}>当前预留，暂未生效</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>每群最多几个外部 agent</span>
          <input
            className={styles.input}
            type="number"
            min={1}
            max={10}
            value={s.maxPerChat}
            onChange={(e) => setS({ ...s, maxPerChat: Number(e.target.value) })}
            onBlur={() => void save({ maxPerChat: s.maxPerChat })}
          />
          <span className={styles.hint}>默认 1；改小不会踢掉已经在群里的</span>
        </label>
      </div>

      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>开轮冷却（秒）</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={3600}
            value={s.cooldownSec}
            onChange={(e) => setS({ ...s, cooldownSec: Number(e.target.value) })}
            onBlur={() => void save({ cooldownSec: s.cooldownSec })}
          />
          <span className={styles.hint}>0 = 关掉这道闸（不是禁止）</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>每 5 分钟最多开几轮</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={1000}
            value={s.quotaPer5min}
            onChange={(e) => setS({ ...s, quotaPer5min: Number(e.target.value) })}
            onBlur={() => void save({ quotaPer5min: s.quotaPer5min })}
          />
          <span className={styles.hint}>0 = 关掉这道闸</span>
        </label>
      </div>

      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>单日写消息硬上限（条/天，10~5000，默认 500）</span>
          <input
            className={styles.input}
            type="number"
            min={10}
            max={5000}
            value={s.msgPerDay}
            onChange={(e) => setS({ ...s, msgPerDay: Number(e.target.value) })}
            onBlur={() => void save({ msgPerDay: s.msgPerDay })}
          />
          <span className={styles.hint}>每个外部 agent 每日最多写入的消息条数，幂等重放不扣额度</span>
        </label>
      </div>

      <label className={styles.checkboxRow} style={{ marginTop: 8, marginBottom: 8 }}>
        <input
          type="checkbox"
          checked={s.allowExtToExtWake}
          onChange={(e) => void save({ allowExtToExtWake: e.target.checked })}
        />
        <span>允许其他外部 agent @ 唤醒（默认关，仍受服务端防回声与跳数硬闸约束）</span>
      </label>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        外部 agent 建群（v1.5）
      </div>
      <label className={styles.checkboxRow} style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={s.structureActions} onChange={(e) => void save({ structureActions: e.target.checked })} />
        <span>
          允许外部 agent 自己建群（关着时 <code>POST /api/ext/chats</code> 一律 403）
        </span>
      </label>
      <div className={styles.hint} style={{ marginBottom: 8 }}>
        开着 = 外部 agent 能用自己那把 key 建群、把托管 agent 拉进去；每个动作写审计（谁建的、几个人、有没有带
        user），不记群标题正文。这是第一个「外部能改系统结构」的口子，默认关。
      </div>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>外部读窗口（条）</span>
          <input
            className={styles.input}
            type="number"
            min={50}
            max={500}
            value={s.readWindow}
            onChange={(e) => setS({ ...s, readWindow: Number(e.target.value) })}
            onBlur={() => void save({ readWindow: s.readWindow })}
          />
          <span className={styles.hint}>外部 agent 一次能看到多少条最近消息，默认 50；调大 = 能跑更长的评审</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>每个外部 agent 每天最多建几个群</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={50}
            value={s.chatCreatePerDay}
            onChange={(e) => setS({ ...s, chatCreatePerDay: Number(e.target.value) })}
            onBlur={() => void save({ chatCreatePerDay: s.chatCreatePerDay })}
          />
          <span className={styles.hint}>0 = 不限（单日仍有 200 个的硬顶）；计数在进程内，重启清零</span>
        </label>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        文件区（v1.8）
      </div>
      <label className={styles.checkboxRow} style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={s.exposePaths} onChange={(e) => void save({ exposePaths: e.target.checked })} />
        <span>
          对外部 agent 显示本机绝对路径（关着时 <code>GET /api/ext/me</code> 只给 <code>shared/</code> 与别名）
        </span>
      </label>
      <div className={styles.hint} style={{ marginBottom: 8 }}>
        开着 = 外部 agent 能知道共享区和额外只读区在磁盘上的哪个目录，方便它把材料拷进去；
        关着它照样能按 <code>shared/…</code>、<code>extra/&lt;别名&gt;/…</code> 读。默认关。
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        外部 agent 发图（v1.16.1）
      </div>
      <label className={styles.checkboxRow} style={{ marginBottom: 8 }}>
        <input type="checkbox" checked={s.imageEnabled} onChange={(e) => void save({ imageEnabled: e.target.checked })} />
        <span>
          允许外部 agent 上传并发送图片（关着时 <code>POST /api/ext/uploads/image</code> 与带图发送一律 403）
        </span>
      </label>
      <div className={styles.hint} style={{ marginBottom: 8 }}>
        仅接受位图（PNG / JPEG / WebP / GIF，单张 ≤ 5 MiB、单条 ≤ 4 张，硬拒 SVG）；
        <code>0</code> 表示不限制但仍受单日硬顶（500 张 / 500 MiB）约束；上传即扣配额，发送失败或过期不退。默认关。
      </div>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>每个外部 agent 每天最多发几张图</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={500}
            value={s.imagePerDay}
            onChange={(e) => setS({ ...s, imagePerDay: Number(e.target.value) })}
            onBlur={() => void save({ imagePerDay: s.imagePerDay })}
          />
          <span className={styles.hint}>默认 50；0 = 不限制（受单日硬顶 500 张约束）</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>每个外部 agent 每天最多发多少 MiB</span>
          <input
            className={styles.input}
            type="number"
            min={0}
            max={500}
            value={s.imageMbPerDay}
            onChange={(e) => setS({ ...s, imageMbPerDay: Number(e.target.value) })}
            onBlur={() => void save({ imageMbPerDay: s.imageMbPerDay })}
          />
          <span className={styles.hint}>默认 50；0 = 不限制（受单日硬顶 500 MiB 约束）</span>
        </label>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        外部 agent
      </div>
      <div className={styles.hint} style={{ marginBottom: 8 }}>
        外部 agent 不是本站托管的：没有 provider/model，不会进发言池，也没有工具。
      </div>
      {agents.length === 0 && <div className={styles.hint}>还没有外部 agent。</div>}
      {agents.map((a) => (
        <div key={a.id} className={styles.formCard} style={{ marginBottom: 6, padding: '8px 10px' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <img
              src={a.avatar_thumb_blob?.startsWith('preset:') ? `/preset-avatars/preset-${a.avatar_thumb_blob.slice(7)}.thumb.webp` : `/api/blobs/${a.avatar_thumb_blob}?size=thumb`}
              alt=""
              width={24}
              height={24}
              style={{ borderRadius: 6, objectFit: 'cover' }}
            />
            <strong>{a.name}</strong> <span className={styles.hint}>@{a.handle ?? a.id}</span>
            <span className={styles.badge}>外部</span>
            <button className={styles.smallButton} onClick={() => setAvatarFor(avatarFor === a.id ? null : a.id)}>
              换头像
            </button>
            {/* ★ v1.7.5：改名 / 删除 —— 以前这里只有「换头像」，建完就以为改不了 */}
            <button className={styles.smallButton} onClick={() => (editFor === a.id ? setEditFor(null) : startEdit(a))}>
              改名
            </button>
            <button className={styles.smallButton} onClick={() => void removeAgent(a)}>
              删除
            </button>
          </span>
          {editFor === a.id && (
            <div className={styles.row2} style={{ marginTop: 8 }}>
              <label className={styles.field}>
                <span className={styles.label}>昵称</span>
                <input style={{ width: '100%' }} className={styles.input} value={editDraft.name} onChange={(e) => setEditDraft({ ...editDraft, name: e.target.value })} autoFocus />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>
                  @handle <span className={styles.hint}>留空 = 不改；群里 @ 它用</span>
                </span>
                <input
                  style={{ width: '100%' }}
                  className={styles.input}
                  value={editDraft.handle}
                  placeholder="例如 desktop"
                  onChange={(e) => setEditDraft({ ...editDraft, handle: e.target.value })}
                />
              </label>
              <button className={styles.primaryButton} onClick={() => void saveEdit(a)}>
                保存
              </button>
            </div>
          )}
          {avatarFor === a.id && (
            <div className={styles.avatarGrid} style={{ marginTop: 8 }}>
              {PRESETS.map((p) => (
                <button
                  key={p.slug}
                  className={`${styles.avatarPick} ${a.avatar_thumb_blob === `preset:${p.slug}` ? styles.avatarPicked : ''}`}
                  title={p.label}
                  onClick={() => void changeAvatar(a.id, `preset:${p.slug}`)}
                >
                  <img src={`/preset-avatars/preset-${p.slug}.thumb.webp`} alt={p.label} />
                </button>
              ))}
              <button className={styles.avatarPick} title="上传自己的头像" onClick={() => avatarInputRef.current?.click()} disabled={uploadingAvatar}>
                <span style={{ fontSize: 11, color: 'var(--text-sub)' }}>{uploadingAvatar ? '…' : '上传'}</span>
              </button>
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) setPendingAvatar(f);
                  e.target.value = '';
                }}
              />
            </div>
          )}
        </div>
      ))}
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>新建外部 agent · 名字</span>
          <input className={styles.input} value={newAgent.name} onChange={(e) => setNewAgent({ ...newAgent, name: e.target.value })} placeholder="例如 桌面知理" />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>handle（可空）</span>
          <input className={styles.input} value={newAgent.handle} onChange={(e) => setNewAgent({ ...newAgent, handle: e.target.value })} placeholder="例如 desktop" />
        </label>
      </div>

      <div className={styles.field}>
        <span className={styles.label}>
          头像 <span className={styles.hint}>建好之后也能在这里换</span>
        </span>
        <div className={styles.avatarGrid}>
          {PRESETS.map((p) => (
            <button
              key={p.slug}
              className={`${styles.avatarPick} ${newAvatar === `preset:${p.slug}` ? styles.avatarPicked : ''}`}
              title={p.label}
              onClick={() => setNewAvatar(`preset:${p.slug}`)}
            >
              <img src={`/preset-avatars/preset-${p.slug}.thumb.webp`} alt={p.label} />
            </button>
          ))}
        </div>
      </div>

      <button className={styles.primaryButton} onClick={() => void createAgent()}>
        新建外部 agent
      </button>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        钥匙
      </div>
      <div className={styles.hint} style={{ marginBottom: 8 }}>
        明文只在创建时显示一次，库里只有 sha256。撤销是软撤销，删 agent 会连带撤销。
      </div>
      {/* ★ v1.5.1：默认只列活钥匙（现库 7/9 是已撤销的，只降透明度等于没滤） */}
      <RevokedToggle count={revokedCount(keys)} checked={showRevoked} onChange={setShowRevoked} />
      <KeyList
        keys={keys}
        showRevoked={showRevoked}
        ownerOf={(agentId) => agents.find((a) => a.id === agentId)?.name ?? agentId}
        onRevoke={(id) => void api.revokeExternalKey(id).then(load)}
      />

      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>给哪个外部 agent 发钥匙</span>
          <select className={styles.input} value={keyFor} onChange={(e) => setKeyFor(e.target.value)}>
            <option value="">— 选一个 —</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>备注（可空）</span>
          <input className={styles.input} value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="例如 笔记本" />
        </label>
      </div>
      <button className={styles.primaryButton} onClick={() => void issueKey()} disabled={!keyFor}>
        发一把新钥匙
      </button>

      {/* ★ v1.5.1：409 时摆出已有钥匙 + 「仍要新建」（旧的不会自动撤销） */}
      {conflict && <KeyConflictPanel existing={conflict} onForce={() => void issueKey(true)} />}

      {secret && (
        <div className={styles.formCard} style={{ marginTop: 12, padding: 12 }}>
          <div className={styles.warn}>这把钥匙只显示这一次：</div>
          <code style={{ userSelect: 'all', wordBreak: 'break-all' }}>{secret.secret}</code>
          <div className={styles.hint} style={{ marginTop: 6 }}>
            用 <code>Authorization: Bearer &lt;key&gt;</code> 调 <code>/api/ext/me</code> 验一下。
          </div>
        </div>
      )}

      {msg && <div className={styles.saveMsg}>{msg}</div>}

      {pendingAvatar && avatarFor && (
        <AvatarPicker
          file={pendingAvatar}
          title="外部 agent 头像"
          onCancel={() => {
            setPendingAvatar(null);
          }}
          onDone={(full, thumb) => void uploadAvatarFor(avatarFor, full, thumb)}
        />
      )}
    </div>
  );
}
