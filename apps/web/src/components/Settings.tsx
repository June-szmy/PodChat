// 设置页：供应商 / Agent / 会话 / 群规则 / 数据 / 安全（DESIGN §11.1）
//
// Created by Zhili
// Executive Produced by June
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import { chatDisplayName, dmPartner } from '../lib/chatname.ts';
import { invalidateVisionMode } from '../lib/visionState.ts';
import { useFloatDrag } from '../lib/useFloatDrag.ts';
import { formatMoney, formatAmount, rateReady } from '../lib/money.ts';
import { readTemperature, writeTemperature, parseTemperatureInput, DEFAULT_TEMPERATURE } from '../lib/agentParams.ts';
import { StickersTab } from './StickerTab.tsx';
import { SharedTab } from './SharedTab.tsx';
import { Avatar } from './Avatar.tsx';
import { AvatarPicker } from './AvatarPicker.tsx';
import { DataTable } from './DataTable.tsx';
import { PasswordField } from './PasswordField.tsx';
import type { ColSpec } from '../lib/colresize.ts';
import type { Agent, Chat, ChatRules, Provider, ThemeMode } from '../lib/types.ts';
import styles from './Settings.module.css';
import { ExternalTab } from './ExternalTab.tsx';

type Tab = 'profile' | 'providers' | 'agents' | 'external' | 'chats' | 'ui' | 'rules' | 'stickers' | 'shared' | 'vision' | 'search' | 'cost' | 'data' | 'security';

/**
 * 人设的 L3 persona 块上限（与 `apps/server/src/core/memory.ts` 的 CORE_BLOCKS 对齐）。
 * ★ 前端只做提示和按钮禁用；**硬闸在服务端**（创建/编辑 agent、core/persona 两条路都校验）。
 */
const PERSONA_LIMIT = 800;

/** 预设头像（与 apps/server/src/media/presets.ts 一致） */
const PRESETS = [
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

/** 常见端点的 Base URL 快填（填错 /v1 是最常见的踩坑点） */
const BASE_URL_PRESETS = [
  { label: 'DeepSeek', url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: '通义千问（兼容模式）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { label: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Moonshot / Kimi', url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { label: '智谱 GLM', url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { label: '硅基流动', url: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  { label: 'Ollama（本机）', url: 'http://127.0.0.1:11434', model: 'deepseek-r1:7b' },
];

const PROVIDER_KINDS = [
  { value: 'openai-compat', label: 'openai-compat（绝大多数兼容端点）' },
  { value: 'ollama', label: 'ollama（本机）' },
  { value: 'anthropic', label: 'anthropic（P1 暂按兼容端点走）' },
  { value: 'gemini', label: 'gemini（P1 暂按兼容端点走）' },
  { value: 'mock', label: 'mock（开发/验收）' },
  { value: 'custom', label: 'custom' },
];

/**
 * ★★ v0.21.8：设置面板改成**可拖大小 + 可最大化**。
 *
 *   六月 2026-11-24：「设置页现在有点小了」「能不能改成可拖动、可最大化？」
 *   以前是写死的 `min(880px, 92vw) × min(680px, 88vh)` —— 在 1440p 上只占半个屏幕，
 *   而 Agent 页那种「左列表 + 右表单」的版式在 880 宽里必然挤。
 *
 *   口径：
 *     · 拖右下角一个把手（**只改大小，不改位置** —— 改成可拖位置会引出「拖出屏幕怎么办」，
 *       而这个面板是模态的，居中就好）
 *     · 双击把手 = 复位到默认大小
 *     · 最大化 = 铺满（留 16px 边），再点回默认大小
 *     · 尺寸存 `localStorage['podchat.settings.size']`，刷新还在
 *     · **夹在 [最小, 视口]**：不夹的话拖到 200 宽会把标签挤成竖排
 */
const SETTINGS_SIZE_KEY = 'podchat.settings.size';
const SETTINGS_MIN_W = 720;
const SETTINGS_MIN_H = 480;

function readSettingsSize(): { w: number; h: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(SETTINGS_SIZE_KEY) ?? 'null') as { w?: number; h?: number } | null;
    if (!v || !Number.isFinite(v.w) || !Number.isFinite(v.h)) return null;
    return { w: Number(v.w), h: Number(v.h) };
  } catch {
    return null;
  }
}

export function Settings({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('profile');
  /** 面板尺寸（null = 跟默认 CSS）；最大化时忽略 */
  const [size, setSize] = useState<{ w: number; h: number } | null>(() => readSettingsSize());
  const [maxed, setMaxed] = useState(false);
  const dragRef = useRef<{ startX: number; startY: number; startW: number; startH: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** ★ v0.21.9：整块面板可拖动（把手 = 标题栏），和「改大小」互不影响 */
  const float = useFloatDrag(panelRef, { disabled: maxed });

  const clamp = (w: number, h: number) => ({
    w: Math.max(SETTINGS_MIN_W, Math.min(window.innerWidth - 32, Math.round(w))),
    h: Math.max(SETTINGS_MIN_H, Math.min(window.innerHeight - 32, Math.round(h))),
  });

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      setSize(clamp(d.startW + (e.clientX - d.startX), d.startH + (e.clientY - d.startY)));
    };
    const onUp = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setSize((s) => {
        if (s) {
          try {
            localStorage.setItem(SETTINGS_SIZE_KEY, JSON.stringify(s));
          } catch {
            /* 记不住就记不住 */
          }
        }
        return s;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const style = maxed
    ? { width: 'calc(100vw - 16px)', height: 'calc(100dvh - 16px)', transform: 'none' }
    : size
      ? { width: size.w, height: size.h, transform: float.offsetTransform }
      : { transform: float.offsetTransform };

  return (
    <div className={styles.overlay}>
      <div className={styles.panel} style={style} onClick={(e) => e.stopPropagation()} ref={panelRef}>
        <header
          className={styles.header}
          onMouseDown={float.onHandleMouseDown}
          onDoubleClick={float.reset}
          title="拖动可移动（最大化时不可拖）"
        >
          <h2 className={styles.title}>设置</h2>
          <div className={styles.headerActions}>
            <button
              className={styles.headerBtn}
              title={maxed ? '还原（回到默认大小）' : '最大化'}
              aria-label={maxed ? '还原' : '最大化'}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => {
                // ★ 最大化时偏移必须清零：100vw 的宽度再叠 dx=300 会飞出右下角
                float.reset();
                setMaxed((v) => !v);
              }}
            >
              {maxed ? '❐' : '⛶'}
            </button>
            <button className={styles.close} onMouseDown={(e) => e.stopPropagation()} onClick={onClose}>
              ✕
            </button>
          </div>
        </header>
        <div className={styles.tabs}>
          {(
            [
              ['profile', '我'],
              ['providers', '供应商'],
              ['agents', 'Agent'],
              ['external', '外部'],
              ['chats', '会话'],
              ['ui', '界面'],
              ['rules', '群规则'],
              ['stickers', '表情'],
              ['shared', '共享区'],
              ['vision', '识图'],
              ['search', '联网搜索'],
              ['cost', '成本'],
              ['data', '数据'],
              ['security', '安全'],
            ] as [Tab, string][]
          ).map(([k, label]) => (
              <button
                key={k}
                className={`${styles.tab} ${tab === k ? styles.tabActive : ''}`}
                onClick={(e) => {
                  /**
                   * ★ v0.23.3：13 个页签靠横滑。点到不在视口里的那个时把它滚到中间 ——
                   *   不然用户不知道自己滚到哪了（评审小克/小嘎都点这条）。
                   */
                  setTab(k);
                  e.currentTarget.scrollIntoView({ inline: 'center', block: 'nearest' });
                }}
              >
              {label}
            </button>
          ))}
        </div>
        <div className={styles.body}>
          {tab === 'profile' && <ProfileTab />}
          {tab === 'providers' && <ProvidersTab />}
          {tab === 'agents' && <AgentsTab />}
          {tab === 'external' && <ExternalTab />}
          {tab === 'chats' && <ChatsTab />}
          {tab === 'ui' && <UiTab />}
          {tab === 'rules' && <RulesTab />}
          {tab === 'stickers' && <StickersTab />}
          {tab === 'shared' && <SharedTab />}
          {tab === 'vision' && <VisionTab />}
          {tab === 'search' && <SearchTab />}
          {tab === 'cost' && <CostTab />}
          {tab === 'data' && <DataTab />}
          {tab === 'security' && <SecurityTab />}
        </div>
        {/* ★ v0.21.8：右下角拖大小（双击复位）。只改大小不改位置 —— 模态面板居中就好 */}
        <span
          className={styles.sizeGrip}
          title="拖动改大小（双击复位）"
          onMouseDown={(e) => {
            e.preventDefault();
            const rect = panelRef.current?.getBoundingClientRect();
            if (!rect) return;
            setMaxed(false);
            dragRef.current = { startX: e.clientX, startY: e.clientY, startW: rect.width, startH: rect.height };
            document.body.style.cursor = 'nwse-resize';
            document.body.style.userSelect = 'none';
          }}
          onDoubleClick={() => {
            setSize(null);
            try {
              localStorage.removeItem(SETTINGS_SIZE_KEY);
            } catch {
              /* ignore */
            }
          }}
        />
      </div>
    </div>
  );
}

async function refreshStore(): Promise<void> {
  // ★ v0.21.18：设置保存后只刷数据。以前这里调 boot()，每存一次设置就多一条 WebSocket
  //   （旧的不关、事件被处理两遍），还会把用户的「将发到 X 段」清掉。
  await useStore.getState().refreshStore();
}

// ---------------------------------------------------------------- 我（用户资料卡）

/**
 * 「我」这个页签（v0.11）。
 *
 * 它回答的是「agent 眼里你是谁」，跟「口令」（解密钥）和「局域网令牌」（鉴权）是三件事。
 * 这段内容会整段进 system prompt 静态段 —— 所以名字和自我介绍都写短一点。
 */
function ProfileTab() {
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
function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

// ---------------------------------------------------------------- 供应商


interface ProviderDraft {
  id?: string;
  label: string;
  kind: string;
  base_url: string;
  api_key: string;
  model_hint?: string;
}

const emptyProvider = (): ProviderDraft => ({ label: '', kind: 'openai-compat', base_url: '', api_key: '' });

function ProvidersTab() {
  const providers = useStore((s) => s.providers);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [testing, setTesting] = useState<Record<string, string>>({});
  const [models, setModels] = useState<Record<string, string[]>>({});
  const [ollama, setOllama] = useState<{ ok: boolean; detail: string; models?: string[] } | null>(null);
  const [msg, setMsg] = useState('');

  async function test(p: Provider) {
    setTesting((t) => ({ ...t, [p.id]: '测试中…' }));
    try {
      const r = await api.testProvider(p.id);
      setTesting((t) => ({ ...t, [p.id]: `${r.ok ? '✓' : '✗'} ${r.detail}` }));
      if (r.models) setModels((m) => ({ ...m, [p.id]: r.models! }));
    } catch (e) {
      setTesting((t) => ({ ...t, [p.id]: `✗ ${(e as Error).message}` }));
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.label.trim() || !draft.base_url.trim()) {
      setMsg('名称和 Base URL 必填');
      return;
    }
    setMsg('');
    try {
      if (draft.id) {
        await api.updateProvider(draft.id, {
          label: draft.label.trim(),
          kind: draft.kind,
          base_url: draft.base_url.trim(),
          ...(draft.api_key.trim() ? { api_key: draft.api_key.trim() } : {}),
        });
      } else {
        await api.createProvider({
          label: draft.label.trim(),
          kind: draft.kind,
          base_url: draft.base_url.trim(),
          ...(draft.api_key.trim() ? { api_key: draft.api_key.trim() } : {}),
        });
      }
      await refreshStore();
      setDraft(null);
      setMsg('');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function remove(p: Provider) {
    if (!window.confirm(`删除供应商「${p.label}」？\n用到它的 agent 会失去模型来源。`)) return;
    try {
      await api.deleteProvider(p.id);
      await refreshStore();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>供应商</span>
        <button className={styles.primaryButton} onClick={() => { setDraft(emptyProvider()); setMsg(''); }}>
          + 新增供应商
        </button>
      </div>

      {msg && <p className={styles.saveMsg}>{msg}</p>}

      {draft && (
        <div className={styles.formCard}>
          <div className={styles.formTitle}>{draft.id ? '编辑供应商' : '新增供应商'}</div>

          <div className={styles.row2}>
            <label className={styles.field}>
              <span className={styles.label}>名称</span>
              <input
                className={styles.input}
                value={draft.label}
                placeholder="比如：DeepSeek 官方"
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                autoFocus
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>类型</span>
              <select className={styles.input} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                {PROVIDER_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className={styles.field}>
            <span className={styles.label}>Base URL</span>
            <input
              className={styles.input}
              value={draft.base_url}
              placeholder="https://api.deepseek.com/v1"
              onChange={(e) => setDraft({ ...draft, base_url: e.target.value })}
            />
          </label>
          <div className={styles.quickFill}>
            <span className={styles.quickLabel}>快填：</span>
            {BASE_URL_PRESETS.map((b) => (
              <button
                key={b.label}
                className={styles.chip}
                onClick={() =>
                  setDraft({ ...draft, base_url: b.url, model_hint: b.model, label: draft.label || b.label })
                }
              >
                {b.label}
              </button>
            ))}
          </div>

          <label className={styles.field}>
            <span className={styles.label}>
              API Key
              {draft.id && <span className={styles.labelHint}>（留空 = 不改动现有 key）</span>}
            </span>
            <input
              className={styles.input}
              type="password"
              value={draft.api_key}
              placeholder="sk-..."
              onChange={(e) => setDraft({ ...draft, api_key: e.target.value })}
            />
          </label>
          <p className={styles.hint}>key 会用 AES-256-GCM 加密后存库，界面上只显示打码，日志里不会出现明文。</p>

          {draft.model_hint && (
            <p className={styles.hint}>
              常用模型：<code>{draft.model_hint}</code>（建 Agent 时填这个）
            </p>
          )}

          <div className={styles.row2}>
            <button className={styles.primaryButton} onClick={() => void save()}>
              保存
            </button>
            <button className={styles.smallButton} onClick={() => setDraft(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      {providers.map((p) => (
        <div key={p.id} className={styles.providerCard}>
          <div className={styles.providerHead}>
            <span className={styles.providerName}>{p.label}</span>
            <span className={styles.badge}>{p.kind}</span>
            {p.has_key ? <span className={styles.keyMask}>{p.api_key_masked ?? '已配置'}</span> : <span className={styles.noKey}>无 key</span>}
          </div>
          <div className={styles.providerUrl}>{p.base_url}</div>
          <div className={styles.providerActions}>
            <button className={styles.smallButton} onClick={() => void test(p)}>
              测试连通
            </button>
            <button
              className={styles.smallButton}
              onClick={() => void api.providerModels(p.id).then((r) => setModels((m) => ({ ...m, [p.id]: r.models }))).catch((e) => setTesting((t) => ({ ...t, [p.id]: `✗ ${(e as Error).message}` })))}
            >
              拉模型列表
            </button>
            <button
              className={styles.smallButton}
              onClick={() => setDraft({ id: p.id, label: p.label, kind: p.kind, base_url: p.base_url, api_key: '' })}
            >
              编辑
            </button>
            <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void remove(p)}>
              删除
            </button>
          </div>
          {testing[p.id] && <div className={styles.testResult}>{testing[p.id]}</div>}
          {models[p.id] && models[p.id]!.length > 0 && (
            <div className={styles.modelList}>
              {models[p.id]!.slice(0, 16).map((m) => (
                <span key={m} className={styles.modelChip} title="点一下复制">
                  {m}
                </span>
              ))}
              {models[p.id]!.length > 16 && <span className={styles.modelChip}>+{models[p.id]!.length - 16}</span>}
            </div>
          )}
        </div>
      ))}

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        Ollama（测试路径）
      </div>
      <button
        className={styles.smallButton}
        onClick={() => void api.ollamaStatus().then(setOllama).catch((e) => setOllama({ ok: false, detail: (e as Error).message }))}
      >
        探测本机 Ollama
      </button>
      {ollama && (
        <div className={ollama.ok ? styles.testResult : styles.testError}>
          {ollama.ok ? '✓ ' : '✗ '}
          {ollama.detail}
        </div>
      )}
      <p className={styles.note}>
        产品默认路径是「填一个 API key」；Ollama 只作冒烟测试。P0 验收靠 mock provider，本机没装 Ollama 也不会卡住。
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- Agent

interface AgentDraft {
  id?: string;
  name: string;
  handle: string;
  persona: string;
  provider_id: string;
  model_id: string;
  /** ★ v1.4.0：`undefined` = 「不发送」这个参数（不是「没填」）。判据见 `lib/agentParams.ts` */
  temperature: number | undefined;
  max_tokens: number;
  /** ★ v0.19：思考等级（映射到各家 reasoning_effort；空 = 不传，跟模型默认；也允许自定义值） */
  reasoning: string;
  avatar_thumb_blob: string;
  speak_weight: number;
}

/** 思考等级预设：'' = 不传；不在列表里的值走「自定义」输入，原样进 reasoning_effort */
const REASONING_PRESETS = ['', 'off', 'low', 'medium', 'high'];
const isReasoningPreset = (v: string) => REASONING_PRESETS.includes(v);

/** ★ v1.4.0：与后端 `repo.ts` 的新建 agent 默认值同一口径（`params_json ?? '{"temperature":0.8,"max_tokens":65536}'`）。
 *  以前这里写 1024，新建表单显示 1024、点保存才变 65536 —— 中途改别的字段保存就会把 1024 写进库。
 *  `accept-max-tokens` 守着这两处不许再漂。 */
const DEFAULT_AGENT_MAX_TOKENS = 65536;

function toAgentDraft(a?: Agent | null): AgentDraft {
  /**
   * ★★ v1.4.0：温度走 `readTemperature()`，**不再用 `?? 0.8` 兜底**。
   *   `a?.params?.temperature ?? 0.8` 会把「键不存在」变成 0.8，
   *   而「键不存在」正是用户勾了「不发送」的表达 —— 兜底一写，状态就永远读不回来。
   *   纯函数在 `lib/agentParams.ts`，验收直接 import（`accept-temperature-unset`）。
   */
  const temp = readTemperature(a?.params as Record<string, unknown> | null, { isNew: !a });
  return {
    id: a?.id,
    name: a?.name ?? '',
    handle: a?.handle ?? '',
    persona: a?.persona ?? '',
    provider_id: a?.provider_id ?? '',
    model_id: a?.model_id ?? '',
    temperature: temp.value,
    max_tokens: a?.params?.max_tokens ?? DEFAULT_AGENT_MAX_TOKENS,
    reasoning: ((a?.params?.reasoning as AgentDraft['reasoning']) ?? ''),
    avatar_thumb_blob: a?.avatar_thumb_blob ?? '',
    speak_weight: a?.speak_weight ?? 1,
  };
}

/**
 * ★ v0.19.1：后台用途模型（门控 + 摘要）。
 *   为什么单独一张卡而不是塞进每个 agent：它是**全局**的——一次调用不知道是哪个 agent 触发，
 *   配在 agent 上会变成「谁的回合用谁的」，门控和摘要根本拿不到那个上下文。
 */
function UtilityModelCard() {
  const providers = useStore((s) => s.providers);
  const [pid, setPid] = useState('');
  const [mid, setMid] = useState('');
  const [models, setModels] = useState<Record<string, string[]>>({});
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api
      .modelTiers()
      .then((t) => {
        if (t.utility_model) {
          setPid(t.utility_model.provider_id);
          setMid(t.utility_model.model_id);
        }
      })
      .catch(() => undefined);
    void api
      .knownModels()
      .then((k) => {
        const map: Record<string, string[]> = {};
        for (const [id, v] of Object.entries(k.byProvider ?? {})) map[id] = v.models ?? [];
        setModels(map);
      })
      .catch(() => undefined);
  }, []);

  async function save(clear = false) {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.setModelTiers({
        utility_model: clear || !pid || !mid ? null : { provider_id: pid, model_id: mid },
      });
      if (clear) {
        setPid('');
        setMid('');
      }
      const w = r.warnings?.[0]?.message;
      setMsg(clear ? '已清除（门控/摘要回到房间档）' : w ? `已保存（提示：${w}）` : '已保存');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const options = [...new Set([...(models[pid] ?? []), ...(mid ? [mid] : [])])].sort();

  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, marginBottom: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>后台用途模型（可选）</div>
      <div style={{ fontSize: 12, opacity: 0.75, marginBottom: 8, lineHeight: 1.6 }}>
        门控和摘要用这个模型；聊天不受影响，反思也固定用主档。留空 = 跟房间档。
        ★ 窗口未登记的模型只用于门控（摘要会自动回房间档）。
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <select className={styles.input} style={{ width: 180 }} value={pid} onChange={(e) => { setPid(e.target.value); setMid(''); }}>
          <option value="">（不配）</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <select className={styles.input} style={{ width: 220 }} value={mid} onChange={(e) => setMid(e.target.value)} disabled={!pid}>
          <option value="">选模型…</option>
          {options.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <button className={styles.primaryButton} onClick={() => void save()} disabled={busy}>
          {busy ? '…' : '保存'}
        </button>
        <button className={styles.smallButton} onClick={() => void save(true)} disabled={busy}>
          清除
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>
    </div>
  );
}

function AgentsTab() {
  const agents = useStore((s) => s.agents);
  const providers = useStore((s) => s.providers);
  const [sel, setSel] = useState<string | null>(agents[0]?.id ?? null);
  const [draft, setDraft] = useState<AgentDraft | null>(null);
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  // ★ v0.11：头像自定义上传（api.uploadAvatar 一直在，只是没接按钮）
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [avatarMsg, setAvatarMsg] = useState('');
  /** 选好图还没裁剪 */
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const agentAvatarRef = useRef<HTMLInputElement>(null);

  // ★ v0.11.2：模型下拉（服务端缓存过的列表）+「自定义…」回到手输
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelHint, setModelHint] = useState('');
  /** 用户是不是在「自定义」模式（true 时下面多一个手输框） */
  const [modelCustom, setModelCustom] = useState(false);

  /**
   * ★ v0.19 省电档：每个 agent 一个（存 settings.llm.alt_models）。
   *   和主档分开放：主档跟着 agent 的 PUT 走，省电档单独即时保存（它不属于 agent 行）。
   */
  const [altModel, setAltModel] = useState('');
  const [altReasoning, setAltReasoning] = useState('');
  /** 省电档思考值是不是自定义（不在预设里） */
  const [altReasoningCustom, setAltReasoningCustom] = useState(false);
  const [altMsg, setAltMsg] = useState('');
  const [altBusy, setAltBusy] = useState(false);
  /**
   * ★ v0.21：主档模型的视觉能力（三态，存 models.supports_vision）。
   *   识图 self/both 档要靠它；不勾 = unknown = 按「看不了」处理（退 vlm 描述）。
   */
  const [visionCap, setVisionCap] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [visionBusy, setVisionBusy] = useState(false);
  const [visionMsg, setVisionMsg] = useState('');
  /**
   * ★★ v0.21.6：**省电档模型的视觉能力**（和主档分开，各存各的 `models` 行）。
   *
   *   起因（2026-11-24 六月实测）：「切了省电档也看不了图，是不是前端没相应设置项？」
   *   —— 是。上面那个视觉下拉框绑的是 `draft.model_id`（主档），
   *   省电档只有「模型 + 思考等级」两个下拉，**永远没有办法把省电模型的
   *   `supports_vision` 标成 1**。于是 `resolveVisionMode` 拿到 `unknown`，
   *   按「看不了」处理、静默退到 vlm 描述：看着像「省电档不支持识图」，
   *   其实是**没有人告诉系统它能看**。
   *
   *   ★ 这一族问题的形状都一样：字段在、判定在、就差一根线
   *     （v0.19 的 `no_tools`、v0.21.1 的「改价清能力」、v0.15 的 `retriable` 全是它）。
   */
  const [altVisionCap, setAltVisionCap] = useState<'unknown' | 'yes' | 'no'>('unknown');
  const [altVisionBusy, setAltVisionBusy] = useState(false);
  const [altVisionMsg, setAltVisionMsg] = useState('');
  /** 主档思考值是不是自定义（选择「自定义…」或存着的值不在预设里） */
  const [reasoningCustom, setReasoningCustom] = useState(false);
  /**
   * 当前 select 的值：自定义模式下固定选 `__custom__`；
   * 否则如果值不在列表里，也当作要选「自定义」—— 不然 select 会显示成空。
   */
  const modelChoice = modelCustom ? '__custom__' : draft?.model_id && modelOptions.includes(draft.model_id) ? draft.model_id : draft?.model_id ? draft.model_id : '__custom__';

  const agent = agents.find((a) => a.id === sel) ?? null;

  /**
   * 传一张自己的头像。
   *
   * ★ 这个按钮是最便宜的一条便利性优化：`api.uploadAvatar()` 从 v0.6 起就写好了
   *   （前端 Canvas 预缩 200×200 webp、原图和缩略图都传），服务端
   *   `/api/agents/:id/avatar` 也在 —— **全仓库就是没有一处调用它**。
   *   9 张预设摆在那儿大半年，用户想换成自己画的鲸鱼娘只能去改库。
   */
  async function onCroppedAgentAvatar(full: Blob, thumb: Blob) {
    setPendingAvatar(null);
    if (!agent) {
      setAvatarMsg('先保存这个 agent，再换头像');
      return;
    }
    setUploadingAvatar(true);
    setAvatarMsg('');
    try {
      const r = await api.uploadAvatar(agent.id, full, thumb);
      setDraft((d) => (d ? { ...d, avatar_thumb_blob: r.avatar_thumb_blob } : d));
      await refreshStore();
      setAvatarMsg('头像已换（已存进库，不用再点保存）');
    } catch (e) {
      setAvatarMsg(`上传失败：${(e as Error).message}`);
    } finally {
      setUploadingAvatar(false);
    }
  }

  /** 移除 agent 自定义头像 → 回到预设色块（预设头像也能再点） */
  async function removeAgentAvatar() {
    if (!agent) return;
    if (!window.confirm('移除自定义头像？会回到首字色块（预设头像还能再点）。')) return;
    setUploadingAvatar(true);
    setAvatarMsg('');
    try {
      await api.updateAgent(agent.id, { avatar_blob: null, avatar_thumb_blob: null });
      setDraft((d) => (d ? { ...d, avatar_thumb_blob: '' } : d));
      await refreshStore();
      setAvatarMsg('头像已移除');
    } catch (e) {
      setAvatarMsg(`移除失败：${(e as Error).message}`);
    } finally {
      setUploadingAvatar(false);
    }
  }

  /**
   * 拉模型列表。
   *
   * ★ `refresh=false` 时**读缓存**（服务端 `core/models.ts`），点了「刷新」才联网。
   *   切换供应商会自动拉一次（缓存没有才真联网）。
   */
  async function loadModels(refresh = false) {
    const pid = draft?.provider_id;
    if (!pid) {
      setModelOptions([]);
      setModelHint('先选供应商');
      return;
    }
    setModelsBusy(true);
    try {
      const r = await api.providerModels(pid, refresh);
      setModelOptions(r.models ?? []);
      if (r.note) setModelHint(r.note);
      else if (r.unbounded) setModelHint('这个供应商不提供模型列表，直接手输');
      else if (r.cached && r.at) {
        const days = Math.max(0, Math.floor((Date.now() - r.at) / 86400000));
        setModelHint(`缓存（${days === 0 ? '今天' : `${days} 天前`}拉的${r.stale ? '，已过期' : ''}）`);
      } else setModelHint(`刚从供应商拉到 ${r.models?.length ?? 0} 个`);
    } catch (e) {
      setModelOptions([]);
      setModelHint(`拉不到：${(e as Error).message.slice(0, 40)}（可以直接手输）`);
    } finally {
      setModelsBusy(false);
    }
  }

  useEffect(() => {
    setDraft(agent ? toAgentDraft(agent) : null);
    setMsg('');
    // ★ v0.19：省电档单独取（不在 agent 行里），换 agent 时重读
    setAltModel('');
    setAltReasoning('');
    setAltReasoningCustom(false);
    setAltMsg('');
    setReasoningCustom(!!agent?.params?.reasoning && !isReasoningPreset(agent.params.reasoning));
    if (agent?.id) {
      void api
        .modelTiers()
        .then((r) => {
          const alt = r.alt_models[agent.id];
          setAltModel(alt?.model_id ?? '');
          setAltReasoning(alt?.reasoning ?? '');
          setAltReasoningCustom(!!alt?.reasoning && !isReasoningPreset(alt.reasoning));
        })
        .catch(() => setAltModel(''));
    }
  }, [agent?.id]);

  /** ★ v0.19：切 agent / 换供应商时把模型下拉填上（省电档要选同一个 provider 的模型） */
  useEffect(() => {
    if (draft?.provider_id) void loadModels(false);
    else setModelOptions([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.provider_id]);

  /**
   * ★ v0.21：读当前主档模型的视觉能力（models.supports_vision 三态）。
   *   换 agent / 换模型都要重读 —— 它跟着「这个模型」走，不跟着 agent 走。
   */
  useEffect(() => {
    const pid = draft?.provider_id;
    const mid = draft?.model_id;
    setVisionMsg('');
    if (!pid || !mid) {
      setVisionCap('unknown');
      return;
    }
    let alive = true;
    void api
      .prices()
      .then((r) => {
        if (!alive) return;
        const row = r.prices.find((p) => p.provider_id === pid && p.model_id === mid);
        setVisionCap(row?.supports_vision === 1 ? 'yes' : row?.supports_vision === 0 ? 'no' : 'unknown');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [draft?.provider_id, draft?.model_id]);

  /** ★ v0.21：写视觉能力（unknown = 清成 NULL） */
  async function saveVisionCap(value: 'unknown' | 'yes' | 'no') {
    const pid = draft?.provider_id;
    const mid = draft?.model_id;
    if (!pid || !mid) {
      setVisionMsg('先选供应商和模型');
      return;
    }
    setVisionBusy(true);
    setVisionMsg('');
    try {
      await api.setPrice({
        provider_id: pid,
        model_id: mid,
        supports_vision: value === 'unknown' ? null : value === 'yes',
      });
      setVisionCap(value);
      setVisionMsg(value === 'unknown' ? '已设为未知（识图时按「看不了」处理）' : value === 'yes' ? '已设为支持（self 档会带原图）' : '已设为不支持（识图会退描述）');
    } catch (e) {
      setVisionMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setVisionBusy(false);
    }
  }

  /**
   * ★★ v0.21.6：读省电档模型的视觉能力。
   *   ★ 跟着 **altModel + provider** 走，不跟着 draft.model_id 走 —— 这是两行不同的 `models`。
   *   ★ 省电档没配（altModel 为空）就什么都不显示：这时候它本来就走主档。
   */
  useEffect(() => {
    const pid = draft?.provider_id;
    const mid = altModel;
    setAltVisionMsg('');
    if (!pid || !mid) {
      setAltVisionCap('unknown');
      return;
    }
    let alive = true;
    void api
      .prices()
      .then((r) => {
        if (!alive) return;
        const row = r.prices.find((p) => p.provider_id === pid && p.model_id === mid);
        setAltVisionCap(row?.supports_vision === 1 ? 'yes' : row?.supports_vision === 0 ? 'no' : 'unknown');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [draft?.provider_id, altModel]);

  /** ★ v0.21.6：写省电档模型的视觉能力（和主档同一个 `models` 表，只是另一行） */
  async function saveAltVisionCap(value: 'unknown' | 'yes' | 'no') {
    const pid = draft?.provider_id;
    const mid = altModel;
    if (!pid || !mid) {
      setAltVisionMsg('先选省电档模型');
      return;
    }
    setAltVisionBusy(true);
    setAltVisionMsg('');
    try {
      await api.setPrice({
        provider_id: pid,
        model_id: mid,
        supports_vision: value === 'unknown' ? null : value === 'yes',
      });
      setAltVisionCap(value);
      setAltVisionMsg(
        value === 'unknown'
          ? '已设为未知（切省电档时识图会退成描述）'
          : value === 'yes'
            ? '已设为支持（切省电档 + self 档时会带原图）'
            : '已设为不支持（切省电档时识图会退描述）',
      );
    } catch (e) {
      setAltVisionMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setAltVisionBusy(false);
    }
  }

  /** ★ v0.19：保存省电档（空值 = 清除；后端会校验同 provider / 模型在列表里） */
  async function saveAltModel(value: string, reasoning = altReasoning) {
    if (!draft?.id) return;
    setAltBusy(true);
    setAltMsg('');
    try {
      const r = await api.setModelTiers({
        alt_models: {
          [draft.id]: value
            ? { provider_id: draft.provider_id, model_id: value, ...(reasoning ? { reasoning } : {}) }
            : null,
        },
      });
      setAltModel(value);
      setAltReasoning(value ? reasoning : '');
      setAltReasoningCustom(!!reasoning && !isReasoningPreset(reasoning));
      const w = r.warnings?.[0]?.message;
      setAltMsg(w ? `已保存（提示：${w}）` : '已保存');
    } catch (e) {
      setAltMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setAltBusy(false);
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.name.trim()) {
      setMsg('昵称必填');
      return;
    }
    if (draft.persona.length > PERSONA_LIMIT) {
      setMsg(`人设超过 ${PERSONA_LIMIT} 字上限（当前 ${draft.persona.length} 字），请压缩后再保存`);
      return;
    }
    setSaving(true);
    setMsg('');
    try {
      /**
       * ★★ v1.4.0：勾了「不发送」时**不写 temperature 这个键**（不是写 null、不是写 0）。
       *   适配器那边是 `req.params?.temperature !== undefined`，键不在就不发 ——
       *   这是唯一能被正确识别、又不会误发任何值的表达。
       *   `writeTemperature()` 负责「删键」，纯函数、验收直接 import。
       */
      const tempParams = writeTemperature({}, { value: draft.temperature });
      const payload = {
        name: draft.name.trim(),
        handle: draft.handle.trim() || undefined,
        persona: draft.persona,
        provider_id: draft.provider_id || null,
        model_id: draft.model_id || null,
        avatar_thumb_blob: draft.avatar_thumb_blob || undefined,
        avatar_blob: draft.avatar_thumb_blob || undefined,
        params: {
          ...tempParams,
          max_tokens: draft.max_tokens,
          // 不选就不传 —— 有些供应商不认 reasoning_effort，传空串反而可能 400
          ...(draft.reasoning ? { reasoning: draft.reasoning } : {}),
        },
        speak_weight: draft.speak_weight,
      };
      if (draft.id) await api.updateAgent(draft.id, payload);
      else {
        const created = await api.createAgent(payload);
        setSel(created.id);
      }
      await refreshStore();
      setMsg('已保存');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!agent) return;
    if (!window.confirm(`删除 agent「${agent.name}」？它的记忆也会一起消失。`)) return;
    try {
      await api.deleteAgent(agent.id);
      setSel(null);
      await refreshStore();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  return (
    <>
      {/* ★ v0.14.7：全局回复超时（0 / 留空 = 不设超时） */}
      <GlobalLimitsCard />
      <ToolBudgetCard />
      <UtilityModelCard />
      <div className={styles.agentLayout}>
      <div className={styles.agentList}>
        <button className={styles.newAgentButton} onClick={() => { setSel(null); setDraft(toAgentDraft(null)); }}>
          + 新建 Agent
        </button>
        {agents.map((a) => (
          <button key={a.id} className={`${styles.agentItem} ${a.id === sel ? styles.agentActive : ''}`} onClick={() => setSel(a.id)}>
            <span>{a.name}</span>
            <span className={styles.agentHandle}>@{a.handle}</span>
          </button>
        ))}
      </div>
      <div className={styles.agentForm}>
        {!draft ? (
          <p className={styles.note}>左边选一个 agent，或者点「+ 新建 Agent」。</p>
        ) : (
          <>
            <div className={styles.row2}>
              <label className={styles.field}>
                <span className={styles.label}>昵称</span>
                <input className={styles.input} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>@handle（群聊里 @ 它用）</span>
                <input
                  className={styles.input}
                  value={draft.handle}
                  placeholder="留空自动生成"
                  onChange={(e) => setDraft({ ...draft, handle: e.target.value })}
                />
              </label>
            </div>

            <div className={styles.field}>
              <span className={styles.label}>
                头像 <span className={styles.hint}>点预设，或者「上传」自己的图（≤5MB，可裁剪成方形）</span>
              </span>
              <div className={styles.avatarGrid}>
                {PRESETS.map((p) => (
                  <button
                    key={p.slug}
                    className={`${styles.avatarPick} ${draft.avatar_thumb_blob === `preset:${p.slug}` ? styles.avatarPicked : ''}`}
                    title={p.label}
                    onClick={() => setDraft({ ...draft, avatar_thumb_blob: `preset:${p.slug}` })}
                  >
                    <img src={`/preset-avatars/preset-${p.slug}.thumb.webp`} alt={p.label} />
                  </button>
                ))}
                {/* ★ v0.11：自定义上传。api.uploadAvatar 早就写好了，一直没人接按钮 */}
                <button
                  className={`${styles.avatarPick} ${draft.avatar_thumb_blob && !draft.avatar_thumb_blob.startsWith('preset:') ? styles.avatarPicked : ''}`}
                  title="上传自己的头像"
                  onClick={() => agentAvatarRef.current?.click()}
                  disabled={uploadingAvatar}
                >
                  {draft.avatar_thumb_blob && !draft.avatar_thumb_blob.startsWith('preset:') ? (
                    <img src={`/api/blobs/${draft.avatar_thumb_blob}?size=thumb`} alt="自定义" />
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--text-sub)' }}>{uploadingAvatar ? '…' : '上传'}</span>
                  )}
                </button>
                <input
                  ref={agentAvatarRef}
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
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 }}>
                {avatarMsg && <span className={styles.saveMsg}>{avatarMsg}</span>}
                {agent && draft.avatar_thumb_blob && (
                  <button className={styles.smallButton} onClick={() => void removeAgentAvatar()} disabled={uploadingAvatar}>
                    移除头像
                  </button>
                )}
              </div>
            </div>

            <label className={styles.field}>
              <span className={styles.label}>
                人设（进 system prompt 静态段）{' '}
                <span className={styles.hint}>
                  {draft.persona.length}/{PERSONA_LIMIT} 字（L3 persona 块上限）
                </span>
              </span>
              <textarea
                className={styles.textarea}
                rows={7}
                value={draft.persona}
                placeholder="它是谁、怎么说话、有什么习惯…"
                onChange={(e) => setDraft({ ...draft, persona: e.target.value })}
              />
              {draft.persona.length > PERSONA_LIMIT && (
                <span className={styles.warn}>超了 {draft.persona.length - PERSONA_LIMIT} 字，保存会被服务端拒绝</span>
              )}
            </label>

            {/*
              ★★ v0.21.8：模型配置改成**两栏成对**（六月：「高档和省电模型的设置不在同一边」）。

                改之前的顺序是「供应商+模型 → 省电模型 → 省电档思考 → 省电档视觉 → 主档视觉 →
                温度等 → 主档思考等级」—— 主档的两项被省电档隔开，改个主档思考要滚到最底下。
                现在左栏全是高档、右栏全是省电档，宽度够时并排，窄屏自动叠成一列。
                ★ 共用项（温度 / max_tokens / 说话权重）留在两栏下面，它们不分档。
            */}
            <div className={styles.modelGrid}>
              <div className={styles.modelCard}>
                <div className={styles.modelCardTitle}>高档（主档）</div>
              <div className={styles.row2}>
                <label className={styles.field}>
                  <span className={styles.label}>供应商</span>
                  <select className={styles.input} value={draft.provider_id} onChange={(e) => setDraft({ ...draft, provider_id: e.target.value })}>
                    <option value="">（未选）</option>
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.field}>
                  <span className={styles.label}>
                    模型 ID{' '}
                    <span className={styles.hint}>
                      {modelHint || '点「刷新」从供应商拉一次，之后走缓存'}
                    </span>
                  </span>
                  {/*
                    ★ v0.11.2：从裸 input 改成「下拉 + 自定义」。
                      下拉里是**服务端缓存过的**模型列表（拉过一次就不再联网），
                      选「自定义…」才回到手输 —— 有些模型上游不列（比如刚上线的内测名）。
                  */}
                  <div style={{ display: 'flex', gap: 6 }}>
                    <select
                      className={styles.input}
                      style={{ flex: 1, minWidth: 0 }}
                      value={modelChoice}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v === '__custom__') {
                          setModelCustom(true);
                        } else {
                          setModelCustom(false);
                          setDraft((d) => (d ? { ...d, model_id: v } : d));
                        }
                      }}
                    >
                      {modelOptions.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                      {/* 当前值不在列表里（老配置 / 自定义过）也要能显示出来 */}
                      {!modelOptions.includes(draft.model_id) && !modelCustom && draft.model_id !== '' && (
                        <option value={draft.model_id}>{draft.model_id}（当前值）</option>
                      )}
                      <option value="__custom__">自定义…</option>
                    </select>
                    <button
                      className={styles.smallButton}
                      onClick={() => void loadModels(true)}
                      disabled={!draft.provider_id || modelsBusy}
                      title={draft.provider_id ? '从供应商重新拉一次模型列表' : '先选供应商'}
                    >
                      {modelsBusy ? '…' : '刷新'}
                    </button>
                  </div>
                  {modelCustom && (
                    <input
                      className={styles.input}
                      style={{ marginTop: 6 }}
                      value={draft.model_id}
                      placeholder="deepseek-chat / qwen-plus / deepseek-r1:7b"
                      onChange={(e) => setDraft({ ...draft, model_id: e.target.value })}
                      autoFocus
                    />
                  )}
                </label>
              </div>
              {/* ★ v0.19：思考等级（映射到 reasoning_effort；不是所有供应商都认，认不出的会被忽略） */}
              <label className={styles.field}>
                <span className={styles.label}>
                  思考等级 <span className={styles.hint}>（不设置 = 跟模型默认；也可以自定义一个值，原样进 reasoning_effort）</span>
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    className={styles.input}
                    style={{ flex: 1, minWidth: 0 }}
                    value={reasoningCustom ? '__custom__' : draft.reasoning}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === '__custom__') {
                        setReasoningCustom(true);
                        // 从预设切到自定义时，把当前值清掉，让用户从空开始填
                        if (isReasoningPreset(draft.reasoning)) setDraft({ ...draft, reasoning: '' });
                      } else {
                        setReasoningCustom(false);
                        setDraft({ ...draft, reasoning: v });
                      }
                    }}
                  >
                    <option value="">不设置（跟模型默认）</option>
                    <option value="off">关（off）</option>
                    <option value="low">低（low）</option>
                    <option value="medium">中（medium）</option>
                    <option value="high">高（high）</option>
                    <option value="__custom__">自定义…</option>
                  </select>
                  {reasoningCustom && (
                    <input
                      className={styles.input}
                      style={{ width: 160 }}
                      value={draft.reasoning}
                      maxLength={40}
                      placeholder="如 minimal / xhigh"
                      onChange={(e) => setDraft({ ...draft, reasoning: e.target.value })}
                      autoFocus
                    />
                  )}
                </div>
              </label>
              {/*
                ★ v0.21：主档模型的视觉能力（存 models.supports_vision）。
                  识图 self/both 档要带原图，判据是「模型勾了 support ∧ adapter 会发 image part」；
                  这里是其中一半。不勾 = 未知 = 按「看不了」处理（退回 vlm 描述），保守方向。
                  勾错成「支持」会让模型编造「我看到了」，所以默认不猜。
              */}
              <div className={styles.field}>
                <span className={styles.label}>
                  视觉（能不能直接看图） <span className={styles.hint}>识图选「agent 自己看 / 两者共用」时靠这个判断</span>
                </span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    className={styles.input}
                    style={{ flex: 1, minWidth: 160 }}
                    value={visionCap}
                    disabled={!draft.provider_id || !draft.model_id || visionBusy}
                    onChange={(e) => void saveVisionCap(e.target.value as 'unknown' | 'yes' | 'no')}
                  >
                    <option value="unknown">未知（按不支持处理）</option>
                    <option value="yes">支持看图</option>
                    <option value="no">不支持</option>
                  </select>
                  {visionBusy && <span className={styles.hint}>…</span>}
                  {visionMsg && <span className={styles.hint}>{visionMsg}</span>}
                </div>
                <span className={styles.hint}>
                  {draft.provider_id && draft.model_id
                    ? `当前模型：${draft.model_id}（勾「支持」后本群切 self 才会带原图）`
                    : '先选供应商和模型，才能设视觉能力'}
                </span>
              </div>
              </div>

              <div className={styles.modelCard}>
                <div className={styles.modelCardTitle}>
                  省电档 <span className={styles.hint}>（房间切「省电」时用它；留空 = 仍走主档）</span>
                </div>
              {/*
                ★ v0.19：省电档模型。
                  和主档分开放，是故意的 —— 省电档属于「房间用哪一档」的一半，
                  改它是即时生效的配置，不跟 persona/温度 一起攒到「保存」。
              */}
              <label className={styles.field}>
                <span className={styles.label}>
                  省电模型 <span className={styles.hint}>（留空 = 不配；本群切省电档时它仍走主档）</span>
                </span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <select
                    className={styles.input}
                    style={{ flex: 1, minWidth: 0 }}
                    value={altModel}
                    disabled={!draft.id || altBusy}
                    onChange={(e) => void saveAltModel(e.target.value)}
                  >
                    <option value="">（不配省电档）</option>
                    {modelOptions.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                    {altModel && !modelOptions.includes(altModel) && <option value={altModel}>{altModel}（当前值）</option>}
                  </select>
                  {altBusy && <span className={styles.hint}>…</span>}
                </div>
                {/*
                  ★ v0.19.1：省电档专属思考等级。
                    留空 = 沿用上面那个「思考等级」；填了只在房间切到省电档时生效。
                */}
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
                  <span className={styles.hint} style={{ width: 64, flex: 'none' }}>
                    省电档思考
                  </span>
                  <select
                    className={styles.input}
                    style={{ flex: 1, minWidth: 0 }}
                    value={altReasoningCustom ? '__custom__' : altReasoning}
                    disabled={!draft.id || !altModel || altBusy}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === '__custom__') {
                        setAltReasoningCustom(true);
                        if (isReasoningPreset(altReasoning)) setAltReasoning('');
                      } else {
                        setAltReasoningCustom(false);
                        setAltReasoning(v);
                        if (altModel) void saveAltModel(altModel, v);
                      }
                    }}
                  >
                    <option value="">跟 agent 设置</option>
                    <option value="off">关（off）</option>
                    <option value="low">低（low）</option>
                    <option value="medium">中（medium）</option>
                    <option value="high">高（high）</option>
                    <option value="__custom__">自定义…</option>
                  </select>
                  {altReasoningCustom && (
                    <input
                      className={styles.input}
                      style={{ width: 140 }}
                      value={altReasoning}
                      maxLength={40}
                      placeholder="如 minimal / xhigh"
                      disabled={!draft.id || !altModel || altBusy}
                      onChange={(e) => setAltReasoning(e.target.value)}
                      onBlur={() => {
                        if (altModel) void saveAltModel(altModel, altReasoning);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && altModel) void saveAltModel(altModel, altReasoning);
                      }}
                    />
                  )}
                </div>
                {altMsg && <span className={styles.hint}>{altMsg}</span>}
                <span className={styles.hint}>必须同一供应商；窗口比主档小、不支持工具的会提示。</span>
              </label>
              {/*
                ★★ v0.21.6：省电档模型的**视觉能力**。
                  这是六月 2026-11-24 实测报的那个 bug 的修法：「切了省电档也看不了图」——
                  它并不是「省电档不支持识图」，而是前端**从来没有地方**给省电模型勾这个。
                  `resolveVisionMode` 拿到 unknown 就按「看不了」处理、静默退描述，
                  于是看着像功能缺失，其实是配置面缺一根线。
                ★ 只在配了省电档时出现：没配就没有「省电模型」这回事。
              */}
              {/**
               * ★★ v0.21.9：同模型时**不渲染**第二个视觉下拉。
               *   「省电档视觉」写的是 `models` 表 `(provider, model_id)` 那一行；
               *   同模型时它和主档视觉**就是同一行**，摆两个下拉会让人以为能分别设。
               */}
              {altModel && altModel === draft.model_id && (
                <p className={styles.note}>
                  省电档和主档是同一个模型 —— 视觉能力共用上面「视觉」那一行，不用单独配。
                  这样配的意义是<b>只降思考强度</b>（同模型 high → low，输出 token 变少）。
                </p>
              )}
              {altModel && altModel !== draft.model_id && (
                <div className={styles.field}>
                  <span className={styles.label}>
                    省电档视觉 <span className={styles.hint}>切到省电档 + 识图选「自己看/共用」时靠它判断</span>
                  </span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      className={styles.input}
                      style={{ flex: 1, minWidth: 160 }}
                      value={altVisionCap}
                      disabled={!draft.provider_id || altVisionBusy}
                      onChange={(e) => void saveAltVisionCap(e.target.value as 'unknown' | 'yes' | 'no')}
                    >
                      <option value="unknown">未知（按不支持处理）</option>
                      <option value="yes">支持看图</option>
                      <option value="no">不支持</option>
                    </select>
                    {altVisionBusy && <span className={styles.hint}>…</span>}
                    {altVisionMsg && <span className={styles.hint}>{altVisionMsg}</span>}
                  </div>
                  <span className={styles.hint}>
                    {`当前省电模型：${altModel}（不勾 = 切省电档时识图会退成 vlm 描述，气泡上会写「配置是自看」）`}
                  </span>
                </div>
              )}
              </div>
            </div>

            <div className={styles.row3}>
              <label className={styles.field}>
                <span className={styles.label}>温度</span>
                <input
                  className={styles.input}
                  type="number"
                  step="0.1"
                  min="0"
                  max="2"
                  /**
                   * ★★ v1.4.0：`draft.temperature === undefined` = 「不发送」。
                   *   输入框这时显示空串（不是 0：清空会变 `Number('') = 0`，
                   *   那等于发一个温度 0 出去，正好是这次要避免的事）。
                   */
                  value={draft.temperature ?? ''}
                  disabled={draft.temperature === undefined}
                  onChange={(e) => setDraft({ ...draft, temperature: parseTemperatureInput(e.target.value) })}
                />
                <label className={styles.inlineCheck} title="有些模型不收 temperature（或只接受 1），传错会 400。勾上就完全不发这个参数">
                  <input
                    type="checkbox"
                    checked={draft.temperature === undefined}
                    onChange={(e) =>
                      setDraft({ ...draft, temperature: e.target.checked ? undefined : DEFAULT_TEMPERATURE })
                    }
                  />
                  不发送
                </label>
              </label>
              <label className={styles.field}>
                <span className={styles.label}>max_tokens</span>
                <input
                  className={styles.input}
                  type="number"
                  value={draft.max_tokens}
                  onChange={(e) => setDraft({ ...draft, max_tokens: Number(e.target.value) })}
                />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>说话权重（pooled 抽签）</span>
                <input
                  className={styles.input}
                  type="number"
                  step="0.1"
                  min="0"
                  value={draft.speak_weight}
                  onChange={(e) => setDraft({ ...draft, speak_weight: Number(e.target.value) })}
                />
              </label>
            </div>

            <div className={styles.row2}>
              <button
                className={styles.primaryButton}
                onClick={() => void save()}
                disabled={saving || draft.persona.length > PERSONA_LIMIT}
                title={draft.persona.length > PERSONA_LIMIT ? `人设超过 ${PERSONA_LIMIT} 字上限` : undefined}
              >
                {saving ? '保存中…' : '保存'}
              </button>
              {draft.id && (
                <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void remove()}>
                  删除这个 agent
                </button>
              )}
              {msg && <span className={styles.saveMsg}>{msg}</span>}
            </div>
            <p className={styles.note}>人设属于 agent 的只读 persona 块（L3）：agent 自己不可改写，只有你能改。</p>

            {pendingAvatar && (
              <AvatarPicker
                file={pendingAvatar}
                title="裁剪 agent 头像"
                onCancel={() => setPendingAvatar(null)}
                onDone={(full, thumb) => void onCroppedAgentAvatar(full, thumb)}
              />
            )}
          </>
        )}
      </div>
    </div>
    </>
  );
}

/**
 * 全局运行时限卡（v0.14.7）：目前只有「单 turn 回复超时」。
 *
 * ★ 用户的原话：「弄成全局吧，加一条留空或者为0时不设超时，有刹车应该不怕耗时过长」。
 *   所以这里的交互是：留空 = 不设；填秒数 = 到点中断；默认 60。
 * ★ 只提示不拦：硬闸在服务端（`core/limits.ts`，1 小时上限）。
 */
function GlobalLimitsCard() {
  const [sec, setSec] = useState('');
  const [defaultMs, setDefaultMs] = useState(60000);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  /** ★ v1.5：true = 后台三个调用**不带** temperature */
  const [bgOff, setBgOff] = useState(false);
  const [bgMsg, setBgMsg] = useState('');

  useEffect(() => {
    api
      .limits()
      .then((r) => {
        setDefaultMs(r.defaultTurnTimeoutMs);
        setSec(r.turnTimeoutMs > 0 ? String(Math.round(r.turnTimeoutMs / 1000)) : '');
        setBgOff(!r.backgroundTemperature);
      })
      .catch(() => setMsg('读不到当前设置'));
  }, []);

  async function saveBgTemp(send: boolean) {
    setBgMsg('');
    try {
      const r = await api.setBackgroundTemperature(send);
      setBgOff(!r.backgroundTemperature);
      setBgMsg(r.backgroundTemperature ? '已保存：后台调用带 temperature' : '已保存：后台调用不带 temperature（下一次调用生效）');
    } catch (e) {
      setBgMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      const trimmed = sec.trim();
      // ★ 留空 = 0；只接受非负整数秒
      const seconds = trimmed === '' ? 0 : Number(trimmed);
      if (!Number.isFinite(seconds) || seconds < 0) {
        setMsg('填 0 或留空 = 不设超时；否则填秒数（≥1）');
        return;
      }
      const r = await api.setTurnTimeout(seconds === 0 ? 0 : Math.round(seconds * 1000));
      setSec(r.turnTimeoutMs > 0 ? String(Math.round(r.turnTimeoutMs / 1000)) : '');
      setMsg(r.turnTimeoutMs > 0 ? `已保存：${Math.round(r.turnTimeoutMs / 1000)} 秒（下一轮生效）` : '已保存：不设超时（下一轮生效）');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.formCard} style={{ marginBottom: 12 }}>
      <div className={styles.formTitle}>全局：一次回复最多等多久</div>
      <div className={styles.hint} style={{ padding: '0 0 8px' }}>
        默认 {Math.round(defaultMs / 1000)} 秒。到点会<strong>中断这一轮</strong>（已经吐出来的字保留），这一轮后面还没说话的人跳过。
        <strong>留空或填 0 = 不设超时</strong>：一直等到模型说完。
        ★ 注意刹车只保证「不再开新轮」，卡在流里的那一条要用气泡上的「停止」掐。
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          className={styles.input}
          style={{ width: 110 }}
          placeholder={`${Math.round(defaultMs / 1000)}（秒）`}
          value={sec}
          onChange={(e) => setSec(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
        />
        <span className={styles.hint}>秒</span>
        <button className={styles.smallButton} onClick={() => void save()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>

      {/* ★ v1.5：门控 / 摘要 / 反思这三个后台调用也带 temperature；有些上游模型不收这个字段 */}
      <label className={styles.checkboxRow} style={{ marginTop: 12 }}>
        <input
          type="checkbox"
          checked={!bgOff}
          onChange={(e) => void saveBgTemp(!e.target.checked)}
        />
        <span>
          后台调用（门控 / 摘要 / 反思）<strong>发送</strong> temperature
        </span>
      </label>
      <div className={styles.hint} style={{ padding: '4px 0 0' }}>
        取消勾选 = 三处后台调用都不带这个字段。有些上游模型（例如只收 temperature=1 或完全不吃这个参数的）
        收到它会直接 400，而且这部分失败是<strong>悄悄退到兜底</strong>的 —— 门控退安全值、摘要退原文，
        页面上看不出来，只有账单和摘要质量能感觉到。
      </div>
      {bgMsg && <div className={styles.saveMsg} style={{ marginTop: 6 }}>{bgMsg}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- 会话

/**
 * 工具预算卡（v0.14.10）：单次读 / 每 turn 读 / 工具轮数。
 *
 * ★ 三个数是同一根旋钮：v0.14 的 8KB / 64KB / 2 轮读不完长文档 ——
 *   一份 447 行 / 29KB 的规格，8KB 要 4 次、64KB 只够两次、2 轮压根不给第三次。
 * ★ 默认按实用给足（64KB / 128KB / 4 轮）；「省钱模式」一键回到 v0.14 口径。
 * ★ 截断补偿：本轮结果被截断时服务端会多给「轮数的一半」（4 轮 → 多 2 轮，只加一次），
 *   2026-11-23 起**没有运行时硬上限**了；这里只展示不配置。
 */
function ToolBudgetCard() {
  const [kb, setKb] = useState('');
  const [turnKb, setTurnKb] = useState('');
  const [rounds, setRounds] = useState('');
  const [bonus, setBonus] = useState(2);
  /** ★ v0.21.8：运行时天花板（真跑多少）—— 和「能填多少」分开显示 */
  const [ceiling, setCeiling] = useState(64);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const fill = (b: ToolBudget) => {
    setKb(String(Math.round(b.readBytes / 1024)));
    setTurnKb(String(Math.round(b.turnReadBytes / 1024)));
    setRounds(String(b.toolRounds));
  };

  useEffect(() => {
    api
      .limits()
      .then((r) => {
        fill(r.budget);
        setBonus(r.truncationBonus);
        setCeiling(r.toolRoundCeiling ?? 64);
      })
      .catch(() => setMsg('读不到当前设置'));
  }, []);

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.setBudget({
        readBytes: Number(kb.trim()) * 1024,
        turnReadBytes: Number(turnKb.trim()) * 1024,
        toolRounds: Number(rounds.trim()),
      });
      fill(r.budget);
      setMsg('已保存（下一轮生效）');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function preset(kind: 'frugal' | 'default') {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.applyBudgetPreset(kind);
      fill(r.budget);
      setMsg(kind === 'frugal' ? '已切到省钱模式（下一轮生效）' : '已恢复默认（下一轮生效）');
    } catch (e) {
      setMsg(`失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.formCard} style={{ marginBottom: 12 }}>
      <div className={styles.formTitle}>全局：工具预算（读多少 / 几轮工具）</div>
      <div className={styles.hint} style={{ padding: '0 0 8px' }}>
        涨这三个数，agent 能一次读完更长的文档，但每轮更贵；调小则省钱、长文档要分几轮读。
        <strong>默认按实用给足</strong>（单次 64KB / 每轮 128KB / 4 轮）；「省钱模式」= 8KB / 64KB / 2 轮。
        结果被截断时服务端会多给 {bonus} 轮（= 工具轮数的一半，只加一次）。
        <br />
        {/* ★ v0.21.8：这句话以前写的是「没有硬上限」，但设置范围卡在 2~8 —— 用户填 10 被拒，前后对不上 */}
        工具轮数可填 <strong>2~64</strong>；实际一轮最多跑 <strong>{ceiling} 轮</strong>（基础轮数 + 截断补偿，到 {ceiling} 封顶）。
        一轮工具 = 一次模型调用，填太大时账单会很难看 —— 想清楚再调。
        预算真的用完时会明确告诉模型「别再调工具、直接回答」，不会静默吃掉工具调用。
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <label className={styles.field} style={{ width: 130 }}>
          <span className={styles.label}>单次读（KB）</span>
          <input className={styles.input} value={kb} onChange={(e) => setKb(e.target.value)} placeholder="64" />
        </label>
        <label className={styles.field} style={{ width: 130 }}>
          <span className={styles.label}>每轮读（KB）</span>
          <input className={styles.input} value={turnKb} onChange={(e) => setTurnKb(e.target.value)} placeholder="128" />
        </label>
        <label className={styles.field} style={{ width: 110 }}>
          <span className={styles.label}>工具轮数</span>
          <input className={styles.input} value={rounds} onChange={(e) => setRounds(e.target.value)} placeholder="4" />
        </label>
        <button className={styles.smallButton} onClick={() => void save()} disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </button>
        <button className={styles.smallButton} onClick={() => void preset('frugal')} disabled={busy}>
          省钱模式
        </button>
        <button className={styles.smallButton} onClick={() => void preset('default')} disabled={busy}>
          恢复默认
        </button>
      </div>
      {msg && <div className={styles.saveMsg} style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- 会话

function ChatsTab() {
  const chats = useStore((s) => s.chats);
  const agents = useStore((s) => s.agents);
  const [kind, setKind] = useState<'dm' | 'group'>('dm');
  const [title, setTitle] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [editing, setEditing] = useState<string | null>(null);

  const selectable = useMemo(() => agents.filter((a) => a.enabled === 1), [agents]);

  async function create() {
    if (picked.length === 0) {
      setMsg('至少选一个 agent');
      return;
    }
    if (kind === 'dm' && picked.length !== 1) {
      setMsg('私聊只能选一个 agent');
      return;
    }
    setMsg('');
    try {
      await api.createChat({ kind, title: kind === 'group' ? title.trim() || '新群聊' : undefined, members: picked });
      setPicked([]);
      setTitle('');
      await refreshStore();
      setMsg('已创建');
    } catch (e) {
      setMsg(`创建失败：${(e as Error).message}`);
    }
  }

  async function remove(c: Chat) {
    if (!window.confirm(`删除会话「${c.title ?? '私聊'}」？里面的消息会一起删掉（不可恢复）。`)) return;
    try {
      await api.deleteChat(c.id);
      await refreshStore();
    } catch (e) {
      setMsg(`删除失败：${(e as Error).message}`);
    }
  }

  /**
   * 归档（v0.14.3）：不删消息，只是从左栏挪进「归档文件夹」。
   * ★ 以前左栏那个按钮是死的；现在两边打通——这里归档，左栏恢复。
   */
  async function archive(c: Chat) {
    setMsg('');
    try {
      await api.updateChat(c.id, { archived: 1 });
      await refreshStore();
      setMsg(`已归档「${chatDisplayName(c, agents)}」，可以从左栏「归档文件夹」恢复`);
    } catch (e) {
      setMsg(`归档失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>新建会话</div>
      <div className={styles.formCard}>
        <div className={styles.row2}>
          <label className={styles.field}>
            <span className={styles.label}>类型</span>
            <select className={styles.input} value={kind} onChange={(e) => setKind(e.target.value as 'dm' | 'group')}>
              <option value="dm">私聊（1 个 agent）</option>
              <option value="group">群聊（多个 agent）</option>
            </select>
          </label>
          {kind === 'group' && (
            <label className={styles.field}>
              <span className={styles.label}>群名</span>
              <input className={styles.input} value={title} placeholder="比如：方案评审群" onChange={(e) => setTitle(e.target.value)} />
            </label>
          )}
        </div>
        <div className={styles.field}>
          <span className={styles.label}>成员（{kind === 'dm' ? '单选' : '可多选'}）</span>
          <div className={styles.pickList}>
            {selectable.map((a) => {
              const on = picked.includes(a.id);
              return (
                <button
                  key={a.id}
                  className={`${styles.pickItem} ${on ? styles.pickItemOn : ''}`}
                  onClick={() => setPicked(kind === 'dm' ? [a.id] : on ? picked.filter((x) => x !== a.id) : [...picked, a.id])}
                >
                  {a.avatar_thumb_blob?.startsWith('preset:') && (
                    <img src={`/preset-avatars/preset-${a.avatar_thumb_blob.slice(7)}.sm.webp`} alt="" />
                  )}
                  <span>{a.name}</span>
                  <span className={styles.pickHandle}>@{a.handle}</span>
                </button>
              );
            })}
            {selectable.length === 0 && <p className={styles.note}>还没有 agent，先去 Agent 页建一个。</p>}
          </div>
        </div>
        <div className={styles.row2}>
          <button className={styles.primaryButton} onClick={() => void create()}>
            创建
          </button>
          {msg && <span className={styles.saveMsg}>{msg}</span>}
        </div>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
        现有会话（{chats.length}）
      </div>
      {/*
        ★★ v0.21.8：现有会话改成**两栏**（六月：「如果设置页增加大小，现有会话应该可以做成两栏，
        私聊一栏、群聊一栏」）。面板从 880 放大到 1120 之后，单列长列表就浪费了一半宽度。
        ★ 分组顺序：私聊在前（数量多、常用），群聊在后；空组不画标题。
      */}
      {(() => {
        const dms = chats.filter((c) => c.kind === 'dm');
        const groups = chats.filter((c) => c.kind === 'group');
        const card = (c: Chat) => {
          const other = dmPartner(c, agents);
          return (
            <div key={c.id} className={styles.providerCard}>
              <div className={styles.providerHead}>
                <span className={styles.providerName}>{chatDisplayName(c, agents)}</span>
                <span className={styles.badge}>{c.kind === 'dm' ? '私聊' : '群聊'}</span>
                <span className={styles.keyMask}>{c.members.length} 位成员</span>
              </div>
              <div className={styles.providerUrl}>
                {c.rules.speak_policy} · {c.rules.mention_mode} · pool_size={c.rules.pool_size}
              </div>
              <div className={styles.providerActions}>
                <button className={styles.smallButton} onClick={() => setEditing(editing === c.id ? null : c.id)}>
                  {editing === c.id ? '收起' : '编辑'}
                </button>
                <button className={styles.smallButton} onClick={() => void archive(c)}>
                  归档
                </button>
                <button className={`${styles.smallButton} ${styles.dangerGhost}`} onClick={() => void remove(c)}>
                  删除
                </button>
              </div>
              {editing === c.id && <ChatEditPanel chat={c} agents={agents} other={other} onDone={() => setMsg('已保存')} />}
            </div>
          );
        };
        return (
          <div className={styles.chatColumns}>
            {/* ★ v0.21.9（DESIGN §4.2）：每栏各自限高，超了自己滚（不设 contain，滚到底要接力） */}
            <div className={`${styles.chatColumn} ${styles.chatColScroll}`}>
              <div className={styles.chatColumnTitle}>私聊（{dms.length}）</div>
              {dms.length === 0 ? <p className={styles.note}>还没有私聊。</p> : dms.map(card)}
            </div>
            <div className={`${styles.chatColumn} ${styles.chatColScroll}`}>
              <div className={styles.chatColumnTitle}>群聊（{groups.length}）</div>
              {groups.length === 0 ? <p className={styles.note}>还没有群聊。</p> : groups.map(card)}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

/**
 * 编辑一个已有会话（v0.11）：名字 / 头像 / 成员。
 *
 * ★ DM 的名字规则和群不一样：DM 显示的是「agent 名 - 自定义标题」，
 *   所以这里的输入框叫「会话备注」，placeholder 也照着说 ——
 *   别让用户以为能把 agent 名字改掉（他改的是备注，agent 名还是那个）。
 */
/**
 * ★ v0.21.8：`ChatEditPanel` **导出**出去，给聊天页的「···」菜单用。
 *
 *   六月的原话：「群聊改头像、拉新 agent 进群还要打开设置页才能做，能不能放进会话里的『···』」。
 *   ★ 为什么是「导出同一个组件」而不是「在 ChatView 里再写一遍」：
 *     头像裁剪 / 改群名 / 加删成员 / DM 备注这四件事各有一套口径
 *     （DM 改的是备注不是 agent 名、加成员要避开已在群的、删成员要确认…），
 *     抄一份出去就是两份会漂的实现 —— 而这轮修的全是「两份实现漂了」的账。
 */
export function ChatEditPanel({
  chat,
  agents,
  other,
  onDone,
}: {
  chat: Chat;
  agents: Agent[];
  other: Agent | undefined;
  onDone: () => void;
}) {
  const [title, setTitle] = useState(chat.title ?? '');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  /** 选好图还没裁剪 */
  const [pendingAvatar, setPendingAvatar] = useState<File | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const isDm = chat.kind === 'dm';

  const agentMembers = chat.members.filter((id) => agents.some((a) => a.id === id));
  const missing = agents.filter((a) => !chat.members.includes(a.id));

  async function saveTitle() {
    setBusy(true);
    setMsg('');
    try {
      await api.updateChat(chat.id, { title: title.trim() || null });
      await refreshStore();
      setMsg('已保存');
      onDone();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onCroppedChatAvatar(full: Blob, thumb: Blob) {
    setPendingAvatar(null);
    setBusy(true);
    setMsg('');
    try {
      await api.uploadChatAvatar(chat.id, full, thumb);
      await refreshStore();
      setMsg('头像已换');
    } catch (e) {
      setMsg(`上传失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function removeChatAvatar() {
    if (!window.confirm('移除这个会话的自定义头像？')) return;
    setBusy(true);
    setMsg('');
    try {
      await api.updateChat(chat.id, { avatar_blob: null, avatar_thumb_blob: null });
      await refreshStore();
      setMsg('头像已移除');
    } catch (e) {
      setMsg(`移除失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function addMember(agentId: string) {
    setMsg('');
    try {
      await api.addMember(chat.id, agentId);
      await refreshStore();
    } catch (e) {
      setMsg(`加成员失败：${(e as Error).message}`);
    }
  }

  async function dropMember(agentId: string) {
    setMsg('');
    try {
      await api.removeMember(chat.id, agentId);
      await refreshStore();
    } catch (e) {
      setMsg(`删成员失败：${(e as Error).message}`);
    }
  }

  return (
    <div style={{ marginTop: 10, borderTop: '1px dashed var(--line)', paddingTop: 10 }}>
      <div className={styles.row2}>
        <div className={styles.field}>
          <span className={styles.label}>头像</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Avatar chat={chat} agent={other} size={44} />
            <button className={styles.smallButton} onClick={() => fileRef.current?.click()} disabled={busy}>
              上传
            </button>
            {chat.avatar_thumb_blob && (
              <button className={styles.smallButton} onClick={() => void removeChatAvatar()} disabled={busy}>
                移除
              </button>
            )}
            <input
              ref={fileRef}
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
        </div>
        <label className={styles.field}>
          <span className={styles.label}>
            {isDm ? '会话备注' : '群名'} <span className={styles.hint}>{isDm ? '显示成「agent名 - 备注」，留空就只有 agent 名' : ''}</span>
          </span>
          <input
            className={styles.input}
            value={title}
            placeholder={isDm ? '例如：写 podchat 的那个会话' : '群名'}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      </div>
      <div className={styles.row2}>
        <button className={styles.smallButton} onClick={() => void saveTitle()} disabled={busy}>
          {busy ? '…' : '保存名字'}
        </button>
        {msg && <span className={styles.saveMsg}>{msg}</span>}
      </div>

      {!isDm && (
        <div style={{ marginTop: 10 }}>
          <span className={styles.label}>
            成员 <span className={styles.hint}>{agentMembers.length} 个 agent（至少要留一个，否则没人能说话）</span>
          </span>
          <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
            {agentMembers.map((id) => {
              const a = agents.find((x) => x.id === id);
              if (!a) return null;
              return (
                <span key={id} className={styles.badge} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {a.name}
                  <button
                    className={styles.smallButton}
                    style={{ padding: '0 4px', height: 18, lineHeight: '18px' }}
                    title={`把 ${a.name} 移出本群`}
                    onClick={() => void dropMember(id)}
                  >
                    ✕
                  </button>
                </span>
              );
            })}
          </div>
          {missing.length > 0 && (
            <select
              className={styles.input}
              value=""
              style={{ marginTop: 8 }}
              onChange={(e) => {
                if (e.target.value) void addMember(e.target.value);
              }}
            >
              <option value="">+ 加一个 agent 进来…</option>
              {missing.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}（@{a.handle}）
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {pendingAvatar && (
        <AvatarPicker
          file={pendingAvatar}
          title="裁剪会话头像"
          onCancel={() => setPendingAvatar(null)}
          onDone={(full, thumb) => void onCroppedChatAvatar(full, thumb)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 群规则

/**
 * 「界面」页（v0.23.3，六月）：外观 + 左栏分类方式 + 私聊自动弹卡 —— 都是「界面怎么摆」。
 *
 * ★ 以前这三样分居两处：「左栏布局」塞在「安全」页里（跟口令/自动锁/LAN 完全无关，翻不到），
 *   「界面偏好」塞在「会话」页里（跟新建会话/会话管理混着）。这一页**只搬家、不动接口**：
 *   外观和私聊弹卡走 `savePrefs`，分类方式走 `setChatLayout` —— 这两条路本来就是分开的（小克评审点名要核），
 *   搬的时候别顺手合并。
 */
function UiTab() {
  const prefs = useStore((s) => s.prefs);
  const savePrefs = useStore((s) => s.savePrefs);
  const chatLayout = useStore((s) => s.chatLayout);
  const setChatLayout = useStore((s) => s.setChatLayout);
  const [msg, setMsg] = useState('');

  async function toggleDmAutoCard(v: boolean): Promise<void> {
    setMsg('');
    try {
      await savePrefs({ dmAutoCard: v });
      setMsg(v ? '已开启：进私聊自动弹档案卡' : '已关闭：进私聊只显示成员名单');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function setTheme(v: ThemeMode): Promise<void> {
    setMsg('');
    try {
      await savePrefs({ theme: v });
      setMsg(v === 'dark' ? '已切到夜间模式' : v === 'auto' ? '已跟随系统外观' : '已切回浅色');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function saveChatLayout(mode: 'flat' | 'grouped'): Promise<void> {
    setMsg('');
    try {
      await setChatLayout(mode);
      setMsg(mode === 'flat' ? '左栏改成平铺（置顶块 ── 其余）' : '左栏按私聊 / 群聊分组');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  async function setToolCards(mode: 'all' | 'errors'): Promise<void> {
    setMsg('');
    try {
      await savePrefs({ toolCards: mode });
      setMsg(mode === 'errors' ? '工具卡：只显示失败项（成功调用不再占行）' : '工具卡：全部显示');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>外观</div>
      <div className={styles.formCard}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className={styles.label} style={{ margin: 0 }}>
            主题
          </span>
          <select className={styles.input} style={{ maxWidth: 200 }} value={prefs.theme} onChange={(e) => void setTheme(e.target.value as ThemeMode)}>
            <option value="light">浅色</option>
            <option value="dark">夜间（深灰）</option>
            <option value="auto">跟随系统</option>
          </select>
        </div>
      </div>

      <div className={styles.sectionTitle}>左栏</div>
      <div className={styles.formCard}>
        <label className={styles.field}>
          <span className={styles.label}>分类方式</span>
          <select className={styles.input} value={chatLayout} onChange={(e) => void saveChatLayout(e.target.value as 'flat' | 'grouped')}>
            <option value="grouped">分私聊 / 群聊（默认）</option>
            <option value="flat">平铺（置顶块 + 其余）</option>
          </select>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          会话按「置顶 + 活跃」排，不支持拖动排序。分组时每组内置顶在前；平铺时是 置顶块 ── 其余。
        </p>
      </div>

      <div className={styles.sectionTitle}>会话</div>
      <div className={styles.formCard}>
        <label className={styles.checkboxRow}>
          <input type="checkbox" checked={prefs.dmAutoCard} onChange={(e) => void toggleDmAutoCard(e.target.checked)} />
          <span>进入私聊时自动打开档案卡</span>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          关掉后，右栏只显示成员名单；点成员才打开档案卡。
        </p>
      </div>

      <div className={styles.sectionTitle}>工具卡</div>
      <div className={styles.formCard}>
        <label className={styles.field}>
          <span className={styles.label}>
            显示方式 <span className={styles.hint}>闲聊时只留失败卡，工作/排查时全显示</span>
          </span>
          <select
            className={styles.input}
            value={prefs.toolCards}
            onChange={(e) => void setToolCards(e.target.value as 'all' | 'errors')}
          >
            <option value="all">全部显示（默认）</option>
            <option value="errors">仅显示失败</option>
          </select>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          纯视图开关：不影响导出、统计和落库。选「仅显示失败」时，成功调用整张卡不渲染，有失败的卡照常显示（失败项 + 次数）。
        </p>
      </div>

      {msg && (
        <p className={styles.note} style={{ marginTop: 8, color: 'var(--accent)' }}>
          {msg}
        </p>
      )}
    </div>
  );
}

function RulesTab() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chats = useStore((s) => s.chats);
  /**
   * ★ 2026-12-01（六月）：群规则只列群聊。
   *   以前下拉里把私聊也列出来（标题写「私聊（dm）」），但 DM 没有「群规则」这回事，
   *   选中它只会让人以为在改群规则。DM 的说话策略走全局默认 / 内置默认，不在这里配。
   */
  const groups = useMemo(() => chats.filter((c) => c.kind === 'group'), [chats]);
  const [pick, setPick] = useState<string | null>(activeChatId);
  const chat = groups.find((c) => c.id === pick) ?? groups[0] ?? null;
  /** ★ 2026-12-01：本群独立配置 / 全局默认，共用下面同一份表单 */
  const [chatRulesState, setChatRulesState] = useState<ChatRules | null>(chat?.rules ?? null);
  const [globalRules, setGlobalRules] = useState<ChatRules | null>(null);
  const [scope, setScope] = useState<'chat' | 'global'>('chat');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    setChatRulesState(chat?.rules ?? null);
    setMsg('');
    setScope('chat');
  }, [chat?.id]);

  useEffect(() => {
    void api
      .globalRules()
      .then((r) => setGlobalRules(r.rules))
      .catch(() => setGlobalRules(null));
  }, []);

  const editingGlobal = scope === 'global';
  const rules = editingGlobal ? globalRules : chatRulesState;
  if (!chat) return <p className={styles.note}>还没有群聊。群规则只对群聊生效，先去「会话」页建一个群。</p>;
  if (!rules) return <p className={styles.note}>全局规则加载中…</p>;

  const isInherit = !editingGlobal && (chatRulesState?.rules_mode ?? 'custom') === 'inherit';

  function set<K extends keyof ChatRules>(k: K, v: ChatRules[K]) {
    if (editingGlobal) setGlobalRules((g) => (g ? { ...g, [k]: v } : g));
    else setChatRulesState((r) => (r ? { ...r, [k]: v } : r));
  }

  /**
   * ★★ v1.1：「连聊 N 轮」—— **不新增字段**，一个框直接写现有三项。
   *
   *   | N | auto_continue | maxAutoTurns | poolBudget |
   *   | 1 | false | 保持 | 保持 |
   *   | 2~8 | true | N | N-1 |
   *
   *   ★ 为什么不做「新增 discussion_rounds 再推导」：第 1 轮评审三人一致否决 ——
   *     推导会覆盖用户手设的 `maxAutoTurns`，配置面板直接和用户打架。
   *
   *   ★★ `dirty` 标记（第 3 轮小克）：
   *     设置页是**整表保存**（`save()` 一发就 `updateChat({rules})`）。
   *     老池化群是 `{auto_continue:true, maxAutoTurns:6, poolBudget:3}` ——
   *     如果用户只是改了群名/别的东西而**没碰这个框**，把三项一起写会
   *     悄悄把 `poolBudget` 从 3 改成 5。所以只有**真动过这个框**才写三项。
   */
  const [discussionDirty, setDiscussionDirty] = useState(false);

  /** 读回：关=1；开着就按 maxAutoTurns（夹到 1~8） */
  function readDiscussionRounds(r: ChatRules): number {
    if (!r.auto_continue) return 1;
    return Math.min(8, Math.max(1, Number(r.maxAutoTurns) || 1));
  }

  /** 「自定义组合」：开着但三项不构成一套一致的值（老群就是这种） */
  function isCustomCombo(r: ChatRules): boolean {
    if (!r.auto_continue) return false;
    const n = readDiscussionRounds(r);
    return Number(r.maxAutoTurns) !== n || Number(r.poolBudget) !== n - 1;
  }

  function writeDiscussionRounds(n: number) {
    const v = Math.min(8, Math.max(1, Math.floor(n) || 1));
    setDiscussionDirty(true);
    if (editingGlobal) {
      setGlobalRules((g) =>
        g
          ? v <= 1
            ? { ...g, auto_continue: false }
            : { ...g, auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 }
          : g,
      );
    } else {
      setChatRulesState((r) =>
        r
          ? v <= 1
            ? { ...r, auto_continue: false }
            : { ...r, auto_continue: true, maxAutoTurns: v, poolBudget: v - 1 }
          : r,
      );
    }
  }

  async function save() {
    try {
      /**
       * ★★ v1.1：**只有 N 框被真动过**，才把三项一起写。
       *   没动过 → 原样透传（老群的 poolBudget=3 一个字都不改）。
       *   这条是第 3 轮小克指出的「整表保存会偷改配置」，见 `discussionDirty` 的注释。
       */
      const payload = { ...rules! };
      if (!discussionDirty) {
        // 没动过连聊框：把三项还原成「进入表单时的原值」
        const base = editingGlobal ? null : chat?.rules;
        if (base) {
          payload.auto_continue = base.auto_continue;
          payload.maxAutoTurns = base.maxAutoTurns;
          payload.poolBudget = base.poolBudget;
        }
      }
      if (editingGlobal) {
        const r = await api.saveGlobalRules(payload);
        setGlobalRules(r.rules);
        setMsg('全局默认已保存（跟随全局的群立即生效）');
      } else {
        await api.updateChat(chat.id, { rules: payload });
        setMsg('已保存');
      }
      setDiscussionDirty(false);
      await refreshStore();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  /** 跟随全局 ↔ 独立配置：切换时把当前生效值写进去，避免「一保存就清空」 */
  async function switchMode(next: 'inherit' | 'custom') {
    try {
      await api.updateChat(chat.id, { rules: { ...rules!, rules_mode: next } });
      setChatRulesState({ ...rules!, rules_mode: next });
      setMsg(next === 'inherit' ? '已改为跟随全局' : '已改为独立配置（当前值已复制过来）');
      await refreshStore();
    } catch (e) {
      setMsg(`切换失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>群规则</span>
        <div className={styles.row2} style={{ gap: 6, flex: 'none' }}>
          <button
            className={scope === 'chat' ? styles.primaryButton : styles.smallButton}
            onClick={() => {
              setScope('chat');
              setMsg('');
            }}
          >
            这个群
          </button>
          <button
            className={scope === 'global' ? styles.primaryButton : styles.smallButton}
            onClick={() => {
              setScope('global');
              setMsg('');
            }}
          >
            全局默认
          </button>
        </div>
        {!editingGlobal && (
          <select className={styles.input} style={{ width: 220, flex: 'none' }} value={chat.id} onChange={(e) => setPick(e.target.value)}>
            {groups.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title ?? '群聊'}
              </option>
            ))}
          </select>
        )}
      </div>

      {editingGlobal && (
        <p className={styles.note}>
          这里只存**策略字段**；刹车、模型档、摘要开关永远只属单个群，不跟全局。改完对所有「跟随全局」的群立即生效。
        </p>
      )}
      {isInherit && (
        <div className={styles.formCard} style={{ marginBottom: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>🌐 这个群当前跟随全局</div>
          <p className={styles.note} style={{ margin: '4px 0 8px' }}>
            策略字段取「全局默认」；刹车、模型档、摘要开关仍只属本群。要单独改，点「改为独立配置」。
          </p>
          <div className={styles.row2}>
            <button className={styles.smallButton} onClick={() => void switchMode('custom')}>
              改为独立配置（复制当前值）
            </button>
            <button className={styles.smallButton} onClick={() => setScope('global')}>
              去编辑全局默认
            </button>
          </div>
          {msg && <p className={styles.saveMsg}>{msg}</p>}
        </div>
      )}

      {/*
        ★ v0.12 刹车总开关的设置入口。
          聊天区头部那个红按钮只管「立刻停/立刻恢复」；
          这里管的是「停多久」—— 事故现场没空选时长，所以那边默认不过期。
      */}
      {!editingGlobal && (
      <div
        className={styles.formCard}
        style={{
          marginBottom: 14,
          borderColor: rules.safe_mode ? 'color-mix(in srgb, var(--danger) 40%, var(--line))' : undefined,
          background: rules.safe_mode ? 'color-mix(in srgb, var(--danger) 6%, transparent)' : undefined,
        }}
      >
        <div className={styles.row2} style={{ alignItems: 'center' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: rules.safe_mode ? 'var(--danger)' : 'var(--text)' }}>
              🛑 刹车总开关 {rules.safe_mode ? '· 已启用' : '· 未启用'}
            </div>
            <p className={styles.note} style={{ margin: '4px 0 0' }}>
              开 = 这个会话里所有 agent 立刻闭嘴（不抽人、不接龙、@ 也不回）。你的消息照常存下来，
              解除后还能看到。聊天区头部那个红按钮是这个的快捷方式。
            </p>
          </div>
          <select
            className={styles.input}
            style={{ width: 150, flex: 'none' }}
            value=""
            onChange={(e) => {
              const v = e.target.value;
              if (!v) return;
              const [on, minutes] = v.split(':');
              void api
                .setSafeMode(chat.id, {
                  on: on === '1',
                  minutes: Number(minutes || 0),
                  reason: on === '1' ? '设置页手动开启' : '',
                })
                .then(() => refreshStore())
                .then(() => setMsg(on === '1' ? '刹车已开启' : '刹车已解除'))
                .catch((er) => setMsg(`操作失败：${(er as Error).message}`));
              e.target.value = '';
            }}
          >
            <option value="">{rules.safe_mode ? '解除 / 改时长…' : '开启刹车…'}</option>
            <option value="1:0">开启 · 不自动恢复</option>
            <option value="1:10">开启 · 10 分钟后自动恢复</option>
            <option value="1:30">开启 · 30 分钟</option>
            <option value="1:60">开启 · 1 小时</option>
            <option value="0:0">解除刹车</option>
          </select>
        </div>
        {rules.safe_mode && (
          <p className={styles.note} style={{ margin: '8px 0 0', color: 'var(--danger)' }}>
            {rules.safe_mode_until
              ? `会在 ${new Date(Number(rules.safe_mode_until)).toLocaleString('zh-CN')} 自动恢复。`
              : '只有手动解除才会恢复（服务重启后依然有效）。'}
            {rules.safe_mode_reason ? ` 理由：${rules.safe_mode_reason}` : ''}
          </p>
        )}
      </div>
      )}

      {isInherit ? null : (
        <>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>
            发言策略 <span className={styles.hint}>没人 @ 的时候，谁来说话</span>
          </span>
          <select className={styles.input} value={rules.speak_policy} onChange={(e) => set('speak_policy', e.target.value as never)}>
            <option value="mention">mention —— 只在你 @ 了才说话（最省钱）</option>
            <option value="pooled">pooled —— 从「最近没说过话的」里抽几个来说</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            有 @ 时还抽不抽 <span className={styles.hint}>决定 @ 的威力有多大</span>
          </span>
          <select className={styles.input} value={rules.mention_mode} onChange={(e) => set('mention_mode', e.target.value as never)}>
            <option value="exclusive">exclusive —— 只让被 @ 的人说</option>
            <option value="plus">plus —— 被 @ 的必回，另外再抽 N 个</option>
          </select>
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>
            pool_window <span className={styles.hint}>往前看几条消息，判断谁刚说过话</span>
          </span>
          <input className={styles.input} type="number" value={rules.pool_window} onChange={(e) => set('pool_window', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            pool_size <span className={styles.hint}>一轮抽几个人（抽多了就是一群人在抢话）</span>
          </span>
          <input className={styles.input} type="number" value={rules.pool_size} onChange={(e) => set('pool_size', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            max_speakers_per_round <span className={styles.hint}>本轮最多几人开口（人）· 硬上限，@all 也超不过</span>
          </span>
          <input
            className={styles.input}
            type="number"
            value={rules.max_speakers_per_round}
            onChange={(e) => set('max_speakers_per_round', Number(e.target.value))}
          />
        </label>
        {/**
         * ★★ 2026-11-26 新增：每人每轮最多说几次。
         *
         *   和上面那个字段**长得很像但管的是两件事**（千问评审专门点了撞名风险）：
         *     max_speakers_per_round —— 本轮最多**几个人**开口（数人头）
         *     max_speaks_per_agent   —— 每人最多说**几句**（数同一个人的次数）
         *   所以两个字段的单位括注必须写清楚：一个「人」，一个「次/人」。
         *
         *   ★ 默认 1 = 和以前完全一样（每人一轮只说一句），不会改变任何现有群的行为。
         *     想要「小群能连聊几轮」的，自己拨到 2。
         */}
        <label className={styles.field}>
          <span className={styles.label}>
            每人最多说几句（次/人）
            <span className={styles.hint}>
              {rules.max_speaks_per_agent <= 1
                ? '1 = 一人一句（现状，默认）'
                : `本轮同一个人最多被抽回 ${rules.max_speaks_per_agent} 次 · 被点名的人不受此限`}
            </span>
          </span>
          <input
            className={styles.input}
            type="number"
            min={1}
            max={5}
            value={rules.max_speaks_per_agent}
            onChange={(e) => set('max_speaks_per_agent', Number(e.target.value))}
          />
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>
            agent_can_pass <span className={styles.hint}>允许它回一个 [pass] 表示「我不想接」</span>
          </span>
          <select className={styles.input} value={String(rules.agent_can_pass)} onChange={(e) => set('agent_can_pass', e.target.value === 'true')}>
            <option value="true">开（默认）—— 抽中可以沉默</option>
            <option value="false">关 —— 抽中就必须说点什么</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            gate_mode <span className={styles.hint}>花不花一次小调用去判断「该不该接话」</span>
          </span>
          <select className={styles.input} value={rules.gate_mode} onChange={(e) => set('gate_mode', e.target.value as never)}>
            <option value="llm">llm —— 用 8-token 的小调用判（默认，准）</option>
            <option value="local">local —— 纯本地打分，0 调用（省钱但不准）</option>
            <option value="off">off —— 不判断，抽中就说话（最贵最准）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            min_speakers <span className={styles.hint}>全员都说 [pass] 时，至少逼几个人说话</span>
          </span>
          <input className={styles.input} type="number" value={rules.min_speakers} onChange={(e) => set('min_speakers', Number(e.target.value))} />
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>
            max_agent_chain <span className={styles.hint}>agent 之间互相 @ 最多接几棒（防两个 AI 对喷）</span>
          </span>
          <input className={styles.input} type="number" value={rules.max_agent_chain} onChange={(e) => set('max_agent_chain', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            maxAutoTurns <span className={styles.hint}>你不说话时最多自动接力几轮</span>
          </span>
          <input className={styles.input} type="number" value={rules.maxAutoTurns} onChange={(e) => set('maxAutoTurns', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            poolBudget <span className={styles.hint}>同一条消息最多触发几轮抽取</span>
          </span>
          <input className={styles.input} type="number" value={rules.poolBudget} onChange={(e) => set('poolBudget', Number(e.target.value))} />
        </label>
      </div>

      {/**
        * ★★ v1.1（六月第 3 条）：「一条消息让 agent 连聊几轮」。
        *
        *   ★ 这个框**不是新字段** —— 它直接读写上面那三项。所以不会出现
        *     「用户设了 maxAutoTurns=6，被推导层打回 1」那种打架（第 1 轮评审三人一致否掉了推导层）。
        *   ★ `speak_policy=mention` 时置灰：那个策略下 `shouldContinueRound` 第二道闸会直接拦，
        *     不置灰的话用户改了也看不到效果。（第 2 轮小克 / 猫猫都强调：**不自动替他切成 pooled**。）
        */}
      <div className={styles.field} style={{ marginTop: 4 }}>
        <span className={styles.label}>
          连聊几轮 <span className={styles.hint}>你发一条消息，群里最多自己接着聊几轮（1 = 说完就停，和以前一样）</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <input
            className={styles.input}
            style={{ width: 90, flex: 'none' }}
            type="number"
            min={1}
            max={8}
            value={readDiscussionRounds(rules)}
            disabled={rules.speak_policy !== 'pooled'}
            onChange={(e) => writeDiscussionRounds(Number(e.target.value))}
          />
          {rules.speak_policy !== 'pooled' ? (
            <>
              <span className={styles.hint}>发言策略是 mention，连聊不生效</span>
              <button className={styles.smallButton} onClick={() => set('speak_policy', 'pooled' as never)}>
                改成 pooled
              </button>
            </>
          ) : (
            <span className={styles.hint}>
              对应 auto_continue={String(rules.auto_continue)} / maxAutoTurns={rules.maxAutoTurns} / poolBudget={rules.poolBudget}
            </span>
          )}
        </div>
        {isCustomCombo(rules) && (
          <span className={styles.hint} style={{ display: 'block', marginTop: 4 }}>
            ★ 当前是自定义组合（maxAutoTurns={rules.maxAutoTurns} / poolBudget={rules.poolBudget}）。
            动这个框会把它重写成一套一致的值；只是改别的项再保存**不会**动这三项。
          </span>
        )}
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>auto_continue（自动接力，关掉就一轮即停）</span>
          <select className={styles.input} value={String(rules.auto_continue)} onChange={(e) => set('auto_continue', e.target.value === 'true')}>
            <option value="true">开（跑完继续抽，受三道闸限制）</option>
            <option value="false">关（一轮跑完就等用户）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>pool_mode（池空怎么办）</span>
          <select className={styles.input} value={rules.pool_mode} onChange={(e) => set('pool_mode', e.target.value as never)}>
            <option value="once">once（池空即本轮结束，默认）</option>
            <option value="merge">merge（已发言者降权 0.3 回池）</option>
          </select>
        </label>
      </div>

      <div className={styles.row3}>
        <label className={styles.field}>
          <span className={styles.label}>cooldown_seconds（冷却窗口秒）</span>
          <input className={styles.input} type="number" value={rules.cooldown_seconds} onChange={(e) => set('cooldown_seconds', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>cooldown_max（窗口内最多几条）</span>
          <input className={styles.input} type="number" value={rules.cooldown_max} onChange={(e) => set('cooldown_max', Number(e.target.value))} />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>cooldown_scope（冷却作用范围）</span>
          <select className={styles.input} value={rules.cooldown_scope} onChange={(e) => set('cooldown_scope', e.target.value as never)}>
            <option value="continue">continue（默认，只拦自动接力）</option>
            <option value="all">all（连用户这轮也拦，最严格）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>budget_max_tokens（预算闸，0=关）</span>
          <input className={styles.input} type="number" value={rules.budget_max_tokens} onChange={(e) => set('budget_max_tokens', Number(e.target.value))} />
        </label>
      </div>

      <p className={styles.note}>
        刹车说明：<code>maxAutoTurns</code> 管子轮总数、<code>max_agent_chain</code> 管 agent 互相 @ 的连续跳数、
        <code>poolBudget</code> 管 pooled 抽几轮，三道闸任何一道到顶就停。冷却只拦「自动抽人」，你手动 @ 谁不受限。
        预算闸按本 session 累计 token 算，超了本轮自动降级成「只回被 @ 的人」并在会话里留一条系统提示。
      </p>
        </>
      )}

      {!isInherit && (
        <div className={styles.row2}>
          <button className={styles.primaryButton} onClick={() => void save()}>
            {editingGlobal ? '保存全局默认' : '保存'}
          </button>
          {!editingGlobal && (
            <button className={styles.smallButton} onClick={() => void switchMode('inherit')}>
              改回跟随全局
            </button>
          )}
          {msg && <span className={styles.saveMsg}>{msg}</span>}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 数据

// ---------------------------------------------------------------- 成本

type CostData = Awaited<ReturnType<typeof api.cost>>;

const KIND_LABEL: Record<string, string> = {
  chat: '对话（含门控 pass）',
  summary: '摘要（后台）',
  reflect: '反思（后台）',
  other: '其它',
};

/**
 * 用途细分类（v0.6.1，千问建议）。
 * 这层比总额有用：总额看不出「钱花在用户根本没看见回复的地方」有多少。
 */
const PURPOSE_LABEL: Record<string, string> = {
  chat: '真·对话（产出了气泡）',
  gate: '门控（agent 决定不说，但钱花了）',
  summary: '摘要（一次过）',
  summary_heal: '摘要自愈重试（多花的那次）',
  reflect: '反思',
  vision: '识图（VLM 描述）',
  other: '其它',
};

/** 金额：小于 1 元给 4 位小数（不然全是 ¥0.00，看不出花了钱） */
function money(v: number): string {
  if (!v) return '¥0';
  if (v < 0.0001) return `¥${v.toExponential(1)}`;
  if (v < 1) return `¥${v.toFixed(4)}`;
  return `¥${v.toFixed(2)}`;
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function CostTab() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<CostData | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const providers = useStore((s) => s.providers);
  const chats = useStore((s) => s.chats);
  const agents = useStore((s) => s.agents);
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const prefs = useStore((s) => s.prefs);
  const savePrefs = useStore((s) => s.savePrefs);

  /**
   * ★★ v0.21.9：显示单位与汇率。
   *   · 单位存服务端偏好（全站跟随：成本页 / 气泡 / 识图缓存）；
   *   · 汇率单独存 `settings['cost.fx']`，由 `/api/cost` 带回来；
   *   · **没设汇率时美元选项不可选** —— 不假装能换算。
   */
  const rate = data?.fx?.cnyPerUsd ?? 0;
  const unit = prefs.costUnit ?? 'cny';
  const moneyCtx = { unit, rate };
  const money = (v: number) => formatMoney(v, moneyCtx);
  const canUsd = rateReady(rate);

  const [fxDraft, setFxDraft] = useState('');
  const [fxMsg, setFxMsg] = useState('');
  async function saveFx() {
    setFxMsg('');
    try {
      const r = await api.setFx(Number(fxDraft));
      void r;
      setFxDraft('');
      setFxMsg(`已保存：1 美元 = ${Number(fxDraft)} 元。只影响之后的录入和显示，**不改历史账**。`);
      load(days);
    } catch (e) {
      setFxMsg(`保存失败：${(e as Error).message}`);
    }
  }

  // 人工补充：金额 + 单位 + 备注
  const [manAmount, setManAmount] = useState('');
  const [manUnit, setManUnit] = useState<'cny' | 'usd'>('cny');
  const [manNote, setManNote] = useState('');
  const [manMsg, setManMsg] = useState('');
  async function addManual() {
    setManMsg('');
    try {
      const r = await api.addManualCost({ amount: Number(manAmount), unit: manUnit, note: manNote.trim() || undefined });
      setManAmount('');
      setManNote('');
      setManMsg(`已补一笔 ${formatMoney(r.cost, moneyCtx)}（人工补充不计入「调用次数」）`);
      load(days);
    } catch (e) {
      setManMsg(`补不了：${(e as Error).message}`);
    }
  }
  async function removeManual(id: string) {
    setManMsg('');
    try {
      await api.deleteManualCost(id);
      setManMsg('已删掉这笔人工补充');
      load(days);
    } catch (e) {
      setManMsg(`删不掉：${(e as Error).message}`);
    }
  }

  /**
   * ★ 清空成本账本。
   *   二次确认写成「点两下」而不是 window.confirm —— 这里清的是历史账，
   *   误触一次就没有了；两下比一个弹窗更难误点，也不用打断用户。
   */
  const [resetArmed, setResetArmed] = useState(false);

  async function resetCost() {
    if (!resetArmed) {
      setResetArmed(true);
      setMsg('再点一次「确认清空」就清零（只清账本，不动消息上的用量）');
      return;
    }
    setResetBusy(true);
    setMsg('');
    try {
      const r = await api.resetCost();
      setResetArmed(false);
      /**
       * ★★ v0.21.9：回执必须说清「人工补充还在」。
       *   只报「已清空 N 条」的话，用户看到总额不是 0 会以为没清干净。
       */
      setMsg(
        r.keptManual > 0
          ? `已清空 ${r.removed} 条 API 账目；另有 ${r.keptManual} 笔人工补充**保留**（要删得在下面逐笔删），所以总额不会归零`
          : `已清空 ${r.removed} 条账目（面板从现在起重新累计）`,
      );
      load(days);
    } catch (e) {
      setMsg(`清空失败：${(e as Error).message}`);
    } finally {
      setResetBusy(false);
    }
  }

  const load = useCallback(
    (d: number) => {
      setErr('');
      api
        .cost(d)
        .then(setData)
        .catch((e) => setErr((e as Error).message));
    },
    [],
  );

  useEffect(() => {
    load(days);
  }, [days, load]);

  // 价目录入：provider/model + 元/百万 token（含缓存价，v0.6.1）
  const [draft, setDraft] = useState({ provider_id: '', model_id: '', price_in: '', price_out: '', price_cached: '', price_cache_write: '' });

  /**
   * ★ v1.6：分档价草稿。`tiersModel` 记「这几档属于哪个 model」——
   *   用户把模型名删了改填另一个，旧档不能跟着带过去（那会写错模型）。
   *   保存时只有 `tiersModel === 当前 model_id` 才发 `tiers`；否则不发（= 不动）。
   */
  type TierDraft = { min: string; priceIn: string; priceOut: string; priceCached: string; priceCacheWrite: string };
  const [tiers, setTiers] = useState<TierDraft[]>([]);
  const [tiersModel, setTiersModel] = useState('');

  const toTierDrafts = (row?: { tiers?: { minTokensIn: number; priceIn: number; priceOut: number | null; priceCached: number | null; priceCacheWrite: number | null }[] }): TierDraft[] =>
    (row?.tiers ?? []).map((t) => ({
      min: String(t.minTokensIn),
      priceIn: String(t.priceIn),
      priceOut: t.priceOut == null ? '' : String(t.priceOut),
      priceCached: t.priceCached == null ? '' : String(t.priceCached),
      priceCacheWrite: t.priceCacheWrite == null ? '' : String(t.priceCacheWrite),
    }));

  /**
   * ★★ 2026-11-26：**模型名做成下拉**（以前是裸 input，得手打 `gpt-6-luna` 这种串，
   *   打错一个字就静默存了一条永远匹配不上的价目 —— 面板一直提示「未配价」，
   *   但你在价目表里明明看得见它）。
   *
   * 候选来源三层，全部来自服务端已经存着的东西，不额外打上游：
   *   ① **这个供应商已经拉到过的模型**（`/api/providers/:id/models` 读缓存，cache miss 才联网）
   *   ② **价目表里已有的模型**（`data.prices`）—— 改价时不用重新拉
   *   ③ 手输（`datalist` 本来就是「可选可输」，候选为空也不影响手填）
   *
   * ★ 用 `<input list=...>` + `<datalist>` 而不是 `<select>`：
   *   必须保留「供应商没有模型列表（ollama / 自建端点）」时的手填能力。
   */
  const [priceModelOptions, setPriceModelOptions] = useState<string[]>([]);
  const [priceModelHint, setPriceModelHint] = useState('');

  useEffect(() => {
    const pid = draft.provider_id;
    if (!pid) {
      setPriceModelOptions([]);
      setPriceModelHint('先选供应商');
      return;
    }
    let alive = true;
    setPriceModelHint('拉模型中…');
    api
      .providerModels(pid)
      .then((r) => {
        if (!alive) return;
        const fromProvider = r.models ?? [];
        // 把价目表里这个供应商已有的模型并进去（供应商列表拉不到时至少这些可选）
        const fromPrices = (data?.prices ?? []).filter((p) => p.providerId === pid).map((p) => p.modelId);
        const merged = [...new Set([...fromProvider, ...fromPrices])].sort((a, b) => a.localeCompare(b));
        setPriceModelOptions(merged);
        if (r.note) setPriceModelHint(r.note);
        else if (r.unbounded) setPriceModelHint('这个供应商不提供模型列表，直接手输');
        else if (r.cached) setPriceModelHint(`缓存里 ${merged.length} 个（也可以手输）`);
        else setPriceModelHint(`刚从供应商拉到 ${fromProvider.length} 个（也可以手输）`);
      })
      .catch((e) => {
        if (!alive) return;
        const fromPrices = (data?.prices ?? []).filter((p) => p.providerId === pid).map((p) => p.modelId);
        setPriceModelOptions([...new Set(fromPrices)].sort((a, b) => a.localeCompare(b)));
        setPriceModelHint(`拉不到模型列表：${(e as Error).message.slice(0, 40)}（可以直接手输）`);
      });
    return () => {
      alive = false;
    };
    // ★ 只跟着「选了哪个供应商」重拉；`data` 变了不重拉（否则存一次价就重打一遍接口）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.provider_id]);

  /** 选中一个已有价目的模型时，把它的现价填进表单 —— 「改价」不用重新回忆数字 */
  function pickExistingPrice(modelId: string) {
    const row = (data?.prices ?? []).find((p) => p.providerId === draft.provider_id && p.modelId === modelId);
    setDraft({
      ...draft,
      model_id: modelId,
      price_in: row?.priceIn == null ? '' : String(row.priceIn),
      price_out: row?.priceOut == null ? '' : String(row.priceOut),
      price_cached: row?.priceCached == null ? '' : String(row.priceCached),
      price_cache_write: row?.priceCacheWrite == null ? '' : String(row.priceCacheWrite),
    });
    // ★ v1.6：档位跟着模型走
    setTiers(toTierDrafts(row));
    setTiersModel(modelId);
    setMsg(
      row
        ? `已载入 ${modelId} 的现价（元/百万 token ${row.priceCurrency === 'USD' ? '· 按美元录入' : ''}，${toTierDrafts(row).length} 档），改完点保存`
        : `已填入 ${modelId}（这个模型还没有价目，填数字后保存）`,
    );
  }

  async function savePrice() {
    if (!draft.provider_id || !draft.model_id.trim()) {
      setMsg('供应商和模型名必填');
      return;
    }
    const modelId = draft.model_id.trim();
    /**
     * ★ v1.6：档位只在「这几档确实属于这个 model」时才发。
     *   传数组 = 整组替换；传 `[]` = 清空；**不传 = 不动**。
     *   这里刻意把「留空的列」写成 null（= 回落基础价），不是 0。
     */
    const tierPayload =
      tiersModel === modelId
        ? tiers.map((t) => ({
            minTokensIn: Number(t.min),
            priceIn: t.priceIn === '' ? NaN : Number(t.priceIn),
            priceOut: t.priceOut === '' ? null : Number(t.priceOut),
            priceCached: t.priceCached === '' ? null : Number(t.priceCached),
            priceCacheWrite: t.priceCacheWrite === '' ? null : Number(t.priceCacheWrite),
          }))
        : undefined;
    try {
      await api.setPrice({
        provider_id: draft.provider_id,
        model_id: modelId,
        price_in: draft.price_in === '' ? null : Number(draft.price_in),
        price_out: draft.price_out === '' ? null : Number(draft.price_out),
        // 留空 = 该模型没有单独的缓存价（按普通输入价算），不是「清空成 0」
        price_cached: draft.price_cached === '' ? null : Number(draft.price_cached),
        price_cache_write: draft.price_cache_write === '' ? null : Number(draft.price_cache_write),
        ...(tierPayload === undefined ? {} : { tiers: tierPayload }),
      });
      setMsg(`已保存：${modelId}（之后的新调用才按新价算，历史账本不改）`);
      setDraft({ ...draft, model_id: '', price_in: '', price_out: '', price_cached: '', price_cache_write: '' });
      setTiers([]);
      setTiersModel('');
      load(days);
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  const chatName = (id: string | null) => {
    if (!id) return '（不属于任何会话）';
    const c = chats.find((x) => x.id === id);
    if (!c) return id.slice(0, 8);
    return c.kind === 'dm' ? `私聊 ${c.title ?? ''}`.trim() : c.title ?? '群聊';
  };

  return (
    <div>
      <div className={styles.sectionHead}>
        <span className={styles.sectionTitle}>成本面板</span>
        <div className={styles.row2} style={{ gap: 6 }}>
          {[1, 7, 30, 0].map((d) => (
            <button key={d} className={styles.chip} onClick={() => setDays(d)} style={days === d ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}>
              {d === 0 ? '全部' : `近 ${d} 天`}
            </button>
          ))}
          <button
            className={styles.chip}
            onClick={() => void resetCost()}
            disabled={resetBusy}
            title="清空成本账本（cost_ledger）。消息上的用量角标、会话累计、价目表、识图缓存都不受影响。"
            style={resetArmed ? { borderColor: 'var(--danger, #c33)', color: 'var(--danger, #c33)' } : undefined}
          >
            {resetBusy ? '清空中…' : resetArmed ? '确认清空' : '重置'}
          </button>
          {resetArmed && (
            <button className={styles.chip} onClick={() => { setResetArmed(false); setMsg(''); }} disabled={resetBusy}>
              取消
            </button>
          )}
        </div>
      </div>

      {err && <p className={styles.saveMsg}>读不到成本数据：{err}</p>}
      {!data && !err && <p className={styles.note}>读取中…</p>}
      {msg && <p className={styles.saveMsg}>{msg}</p>}

      {data && (
        <>
          {/* ★ v0.21.9：单位切换 + 汇率（一处改，全站跟随） */}
          <div className={styles.fxBar}>
            <span className={styles.fxLabel}>显示单位</span>
            <button
              className={styles.chip}
              style={unit === 'cny' ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
              onClick={() => void savePrefs({ costUnit: 'cny' })}
            >
              人民币 ¥
            </button>
            <button
              className={styles.chip}
              style={unit === 'usd' ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
              disabled={!canUsd}
              title={canUsd ? '按当前汇率换算显示（历史人民币金额不变）' : '还没设汇率 —— 先填右上角「1 美元 = ? 元」'}
              onClick={() => void savePrefs({ costUnit: 'usd' })}
            >
              美元 $
            </button>
            <span className={styles.fxLabel}>汇率</span>
            <span className={styles.hint}>{canUsd ? `1 美元 = ${rate} 元` : '未设（美元视图不可用）'}</span>
            <input
              className={`${styles.input} ${styles.fxInput}`}
              value={fxDraft}
              onChange={(e) => setFxDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && fxDraft.trim() !== '' && void saveFx()}
              placeholder="1 美元 = ? 元"
              inputMode="decimal"
            />
            <button className={styles.chip} disabled={fxDraft.trim() === ''} onClick={() => void saveFx()}>
              保存汇率
            </button>
          </div>
          {fxMsg && <p className={styles.saveMsg}>{fxMsg}</p>}
          {/* ★ 未设汇率时**只在面板顶部说一句**，不往每个单元格里拼后缀（会把数字列撑换行） */}
          {unit === 'usd' && !canUsd && <p className={styles.warn}>汇率还没设，暂时按人民币显示。</p>}

          <div className={styles.costCards}>
            <div className={styles.costCard}>
              <span className={styles.costCardLabel}>总花费</span>
              <b className={styles.costCardValue}>{money(data.totalCost)}</b>
              <span className={styles.costCardSub}>
                {data.calls} 次调用
                {data.manualCount > 0 ? ` · 含人工 ${data.manualCount} 笔 ${money(data.manualCost)}` : ''}
              </span>
            </div>
            <div className={styles.costCard}>
              <span className={styles.costCardLabel}>输入 / 输出</span>
              <b className={styles.costCardValue}>
                {tokens(data.totalTokensIn)} / {tokens(data.totalTokensOut)}
              </b>
              <span className={styles.costCardSub}>token</span>
            </div>
            <div className={styles.costCard}>
              <span className={styles.costCardLabel}>已配价模型</span>
              <b className={styles.costCardValue}>{data.pricedModels}</b>
              <span className={styles.costCardSub}>{data.unpricedCalls > 0 ? `${data.unpricedCalls} 次调用未配价` : '全部已配价'}</span>
            </div>
          </div>

          {data.unpricedCalls > 0 && (
            <p className={styles.warn} style={{ marginTop: 12 }}>
              ⚠ 有 {data.unpricedCalls} 次调用<b>没有对应的价目</b>，它们的金额被记成 0 —— 这不是免费，是算不出来。
              在下面「价目表」里填上「元 / 百万 token」就会开始计价（只影响之后的调用）。
            </p>
          )}

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按天
          </div>
          {data.byDay.length === 0 && <p className={styles.note}>这段时间还没有账目。</p>}
          {data.byDay.length > 0 && <DayBars rows={data.byDay} />}

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按用途
          </div>
          <p className={styles.note} style={{ marginTop: 0 }}>
            这层比总额有用：<b>用户没看见回复但花了钱</b>的部分，全在这里。
          </p>
          {/*
            ★ v0.21.9（DESIGN §6.1）：四个维度块从 `.kv` 换成 `DataTable`。
              原来标签列是 90px 硬宽，长一点就被压成两行；现在每列可拖、数字右对齐。
              `maxRows={12}` 顺带把限高一起解决。
          */}
          <DataTable
            storageKey="cost-purpose"
            specs={DIM_COLS}
            maxRows={12}
            rows={(data.byPurpose ?? []).map((k) => ({
              key: k.purpose,
              cells: [
                <span title={k.purpose}>{PURPOSE_LABEL[k.purpose] ?? k.purpose}</span>,
                <span className={styles.num}>{money(k.cost)}</span>,
                <span className={styles.num}>{k.calls}</span>,
                <span className={styles.num}>{tokens(k.tin)}</span>,
                <span className={styles.num}>{tokens(k.tout)}</span>,
              ],
            }))}
            empty="这段时间没有账目。"
          />

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按种类
          </div>
          <DataTable
            storageKey="cost-kind"
            specs={DIM_COLS}
            maxRows={12}
            rows={data.byKind.map((k) => ({
              key: k.kind,
              cells: [
                <span title={k.kind}>{KIND_LABEL[k.kind] ?? k.kind}</span>,
                <span className={styles.num}>{money(k.cost)}</span>,
                <span className={styles.num}>{k.calls}</span>,
                <span className={styles.num}>{tokens(k.tin)}</span>,
                <span className={styles.num}>{tokens(k.tout)}</span>,
              ],
            }))}
            empty="这段时间没有账目。"
          />

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按模型
          </div>
          <DataTable
            storageKey="cost-model"
            specs={DIM_COLS}
            maxRows={12}
            rows={data.byModel.map((m) => ({
              key: `${m.providerId ?? ''}::${m.modelId}`,
              // ★ 模型名会被省略号截断，全文进 title（六月已确认可接受）
              title: m.modelId,
              cells: [
                <span className={styles.costName} title={m.modelId}>
                  {m.modelId}
                  {!m.priced && (
                    <em className={styles.costWarn}>
                      {m.unpricedCalls} 次未配价{m.unpricedCalls < m.calls ? '（其余已计价）' : ''}
                    </em>
                  )}
                  {typeof m.stampedCalls === 'number' && m.stampedCalls < m.calls && (
                    <em className={styles.costWarn}>{m.calls - m.stampedCalls} 条早期记录无单价快照</em>
                  )}
                  {m.currentPrice && (
                    <em className={styles.costPrice}>
                      现价 in {m.currentPrice.in}/out {m.currentPrice.out} 元每百万
                    </em>
                  )}
                </span>,
                <span className={styles.num}>{money(m.cost)}</span>,
                <span className={styles.num}>{m.calls}</span>,
                <span className={styles.num}>{tokens(m.tin)}</span>,
                <span className={styles.num}>{tokens(m.tout)}</span>,
              ],
            }))}
            empty="还没有模型账目。"
          />

          {/* ★ v0.20：外部触发的那一轮是本站出钱，单独一列；旧账 trigger_source 为 NULL → 「（未标记）」 */}
          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按触发方
          </div>
          <DataTable
            storageKey="cost-trigger"
            specs={DIM_COLS}
            maxRows={8}
            rows={(data.byTrigger ?? []).map((t) => ({
              key: t.trigger,
              cells: [
                <span title={t.trigger}>{t.trigger.startsWith('external:') ? `外部 · ${agentName(t.trigger.slice('external:'.length))}` : t.trigger === 'user' ? '用户 / 自动轮' : t.trigger}</span>,
                <span className={styles.num}>{money(t.cost)}</span>,
                <span className={styles.num}>{t.calls}</span>,
                <span className={styles.num}>{tokens(t.tin)}</span>,
                <span className={styles.num}>{tokens(t.tout)}</span>,
              ],
            }))}
            empty="还没有按触发方的账目。"
          />

          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            按会话
          </div>
          <DataTable
            storageKey="cost-chat"
            specs={DIM_COLS}
            maxRows={12}
            rows={data.byChat.slice(0, 20).map((c) => ({
              key: c.chatId ?? 'none',
              cells: [
                <span title={c.chatId ?? ''}>{chatName(c.chatId)}</span>,
                <span className={styles.num}>{money(c.cost)}</span>,
                <span className={styles.num}>{c.calls}</span>,
                <span className={styles.num}>{tokens(c.tin)}</span>,
                <span className={styles.num}>{tokens(c.tout)}</span>,
              ],
            }))}
            empty="还没有会话账目。"
          />
          {data.byChat.length > 20 && <p className={styles.note}>…还有 {data.byChat.length - 20} 个会话，只列前 20 个</p>}

          {/*
            ★ v0.21.9：人工补充（补前期没配价、甚至用 PodChat 之前就花掉的钱）。
              · 明细行显示「录入原值 · 当前约 …」—— 原值只在这里出现，汇总一律按当前汇率；
              · **不跟「重置」一起清**（六月 2026-11-24 拍板）：重置是「重新开始记 API 账」，
                不是「抹掉我手写的历史账单」。
          */}
          <div className={styles.sectionTitle} style={{ marginTop: 18 }}>
            人工补充（前期花费）
          </div>
          <p className={styles.note} style={{ marginTop: 0 }}>
            补进来的钱进总额、进按天/按用途，但<b>不算「调用次数」</b>、也不进「按模型/按会话」——
            它不是一次调用。<b>「重置」不会清掉它</b>，要删得在这里逐笔删。
          </p>
          <div className={styles.row3}>
            <input
              className={styles.input}
              value={manAmount}
              onChange={(e) => setManAmount(e.target.value)}
              placeholder="金额"
              inputMode="decimal"
            />
            <select className={styles.input} value={manUnit} onChange={(e) => setManUnit(e.target.value as 'cny' | 'usd')}>
              <option value="cny">人民币 ¥</option>
              <option value="usd">美元 $</option>
            </select>
            <input className={styles.input} value={manNote} onChange={(e) => setManNote(e.target.value)} placeholder="备注（可空，最多 200 字）" />
          </div>
          <div className={styles.auditBar}>
            <button className={styles.primaryButton} disabled={manAmount.trim() === ''} onClick={() => void addManual()}>
              补一笔
            </button>
            {manUnit === 'usd' && !canUsd && <span className={styles.hint}>美元需要先设汇率</span>}
          </div>
          {manMsg && <p className={styles.saveMsg}>{manMsg}</p>}
          {(data.manual ?? []).length === 0 && <p className={styles.note}>还没有人工补充。</p>}
          {(data.manual ?? []).map((m) => (
            <div key={m.id} className={styles.kv}>
              <span className={styles.label}>{new Date(m.at).toLocaleDateString()}</span>
              <span>
                {money(m.cost)}
                {/* ★ 原值只在这行副标里 —— 汇总不按它锁死 */}
                {m.entryCurrency && m.entryAmount != null
                  ? ` （录入 ${m.entryCurrency === 'USD' ? '$$' : '¥'}${formatAmount(m.entryAmount)} · 当前约 ${money(m.cost)}）`
                  : ''}
                {m.note ? ` · ${m.note}` : ''}
              </span>
              <button className={styles.tiny} onClick={() => void removeManual(m.id)}>
                删
              </button>
            </div>
          ))}

          <div className={styles.sectionTitle} style={{ marginTop: 22 }}>
            价目表（元 / 百万 token）
          </div>
          <p className={styles.note} style={{ marginTop: 0 }}>
            跟各家官网的计价口径一致（元 / 百万 token）。<b>没填价的模型不报错，只记 token</b> —— 面板会一直提示「未配价」。
            <br />
            缓存命中价 / 写缓存价留空 = 这个模型没有单独的缓存价，按输入价算（保守口径，不假装便宜）。
            3S 装配就是吃 cache 的，<b>不填这两列会把钱算高</b>。
          </p>
          <div className={styles.row3}>
            <label className={styles.field}>
              <span className={styles.label}>供应商</span>
              <select className={styles.input} value={draft.provider_id} onChange={(e) => setDraft({ ...draft, provider_id: e.target.value })}>
                <option value="">选择…</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>
                模型名
                {priceModelHint && <span className={styles.hint}> {priceModelHint}</span>}
              </span>
              {/**
               * ★★ 2026-11-26：`input + datalist`（可选可输）。
               *   不用 `<select>` 是因为 ollama / 自建端点常常拉不到模型列表，
               *   那时候必须还能手打。候选来自「该供应商已缓存模型 ∪ 价目表已有模型」。
               */}
              <input
                className={styles.input}
                value={draft.model_id}
                placeholder="deepseek-chat"
                list="podchat-price-models"
                onChange={(e) => setDraft({ ...draft, model_id: e.target.value })}
                onBlur={(e) => {
                  // 失焦时如果输入的正好是已有价目的模型，自动带出现价（省得手抄）
                  const v = e.target.value.trim();
                  if (v && v !== draft.model_id) return;
                  if (v && (data?.prices ?? []).some((p) => p.providerId === draft.provider_id && p.modelId === v) && !draft.price_in) {
                    pickExistingPrice(v);
                  }
                }}
              />
              <datalist id="podchat-price-models">
                {priceModelOptions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              {priceModelOptions.length > 0 && (
                <span className={styles.hint}>
                  <button
                    type="button"
                    className={styles.tiny}
                    onClick={() => {
                      // 循环到下一个候选：不想打字时点两下就能选
                      const idx = priceModelOptions.indexOf(draft.model_id);
                      const next = priceModelOptions[(idx + 1) % priceModelOptions.length] ?? '';
                      pickExistingPrice(next);
                    }}
                  >
                    ↓ 换一个（{priceModelOptions.length} 个候选）
                  </button>
                </span>
              )}
            </label>
            <label className={styles.field}>
              <span className={styles.label}>输入价</span>
              <input
                className={styles.input}
                value={draft.price_in}
                placeholder="1.0"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_in: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>输出价</span>
              <input
                className={styles.input}
                value={draft.price_out}
                placeholder="2.0"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_out: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>缓存命中价</span>
              <input
                className={styles.input}
                value={draft.price_cached}
                placeholder="留空=按输入价"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_cached: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>写缓存价</span>
              <input
                className={styles.input}
                value={draft.price_cache_write}
                placeholder="留空=按输入价"
                inputMode="decimal"
                onChange={(e) => setDraft({ ...draft, price_cache_write: e.target.value })}
              />
            </label>
          </div>
          {/* ★ v1.6：分档价（长上下文溢价） */}
          <div style={{ marginTop: 8 }}>
            <div className={styles.hint}>
              分档：输入达到阈值就按这一档的价<b>整单</b>算（不是只算超出部分）。留空的列回落上面的基础价。
              {tiersModel && tiersModel !== draft.model_id.trim() ? ' · 模型名改过了，这些档属于另一个模型，保存时不会带上' : ''}
            </div>
            {tiers.map((t, i) => (
              <div key={i} className={styles.row2} style={{ gap: 6, marginTop: 4 }}>
                {(
                  [
                    ['输入 ≥', 'min', '32000', 'numeric'],
                    ['档输入价', 'priceIn', '10', 'decimal'],
                    ['档输出价', 'priceOut', '留空=基础价', 'decimal'],
                    ['档缓存价', 'priceCached', '留空=基础价', 'decimal'],
                    ['档写缓存', 'priceCacheWrite', '留空=基础价', 'decimal'],
                  ] as const
                ).map(([label, key, ph, mode]) => (
                  <label key={key} className={styles.field}>
                    <span className={styles.label}>{label}</span>
                    <input
                      className={styles.input}
                      value={t[key]}
                      placeholder={ph}
                      inputMode={mode}
                      onChange={(e) => {
                        const next = [...tiers];
                        next[i] = { ...t, [key]: e.target.value };
                        setTiers(next);
                        setTiersModel(draft.model_id.trim());
                      }}
                    />
                  </label>
                ))}
                <button
                  className={styles.tiny}
                  title="删掉这一档"
                  onClick={() => {
                    setTiers(tiers.filter((_, j) => j !== i));
                    setTiersModel(draft.model_id.trim());
                  }}
                >
                  删这档
                </button>
              </div>
            ))}
            <button
              className={styles.tiny}
              onClick={() => {
                setTiers([...tiers, { min: '', priceIn: '', priceOut: '', priceCached: '', priceCacheWrite: '' }]);
                setTiersModel(draft.model_id.trim());
              }}
            >
              + 加一档
            </button>
          </div>
          <div className={styles.row2}>
            <button className={styles.primaryButton} onClick={() => void savePrice()}>
              保存价目
            </button>
            {msg && <span className={styles.saveMsg}>{msg}</span>}
          </div>

          {data.prices.length > 0 && (
            <div style={{ marginTop: 10 }}>
              {/*
                ★ 2026-11-26：价目行可点 —— 点了就把那一行载入上面的表单（改价不用重打模型名）。
                  以前只能看不能点，改价要自己把模型名再抄一遍。
              */}
              {data.prices.map((p) => (
                <div
                  key={`${p.providerId}::${p.modelId}`}
                  className={styles.kv}
                  style={{ cursor: 'pointer' }}
                  title="点一下把这一行载入上面的表单"
                  onClick={() => {
                    setDraft({
                      provider_id: p.providerId ?? '',
                      model_id: p.modelId,
                      price_in: p.priceIn == null ? '' : String(p.priceIn),
                      price_out: p.priceOut == null ? '' : String(p.priceOut),
                      price_cached: p.priceCached == null ? '' : String(p.priceCached),
                      price_cache_write: p.priceCacheWrite == null ? '' : String(p.priceCacheWrite),
                    });
                    // ★ v1.6：档位一起载入（改价不必重配档）
                    setTiers(toTierDrafts(p));
                    setTiersModel(p.modelId);
                    setMsg(`已载入 ${p.modelId} 的现价，改完点保存`);
                  }}
                >
                  <span className={styles.label}>{p.modelId}</span>
                  <span>
                    in {p.priceIn ?? '—'} / out {p.priceOut ?? '—'}
                    {p.priceCached != null || p.priceCacheWrite != null ? ` / 缓存 ${p.priceCached ?? '—'}·${p.priceCacheWrite ?? '—'}` : ''} 元/百万
                    {/* ★ v1.6：有分档就标出来 —— 不然「现价」显示基础价会让人以为一直是这个价 */}
                    {p.tiers && p.tiers.length > 0 ? <span className={styles.hint}> · {p.tiers.length} 档</span> : null}
                    {p.priceIn == null && p.priceOut == null ? '（未配）' : ''}
                    {/*
                      ★ v0.21.9：只写「按美元录入」说明**这个人民币价当时是怎么来的**。
                        不显示原始美元数、也不显示汇率 —— 那会让人以为能按新汇率重算，
                        而实际上这些人民币是快照，改了也不会变。
                    */}
                    {p.priceCurrency === 'USD' ? <span className={styles.hint}> · 按美元录入</span> : null}
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** 按天的小柱状图：纯 div，不引图表库 */
function DayBars({ rows }: { rows: { day: string; cost: number; tin: number; tout: number; calls: number }[] }) {
  const max = Math.max(...rows.map((r) => r.cost), 0.0000001);
  return (
    <div className={styles.dayBars}>
      {rows.map((r) => (
        <div key={r.day} className={styles.dayBarRow}>
          <span className={styles.dayBarLabel}>{r.day.slice(5)}</span>
          <div className={styles.dayBarTrack}>
            <div className={styles.dayBarFill} style={{ width: `${Math.max(1, (r.cost / max) * 100)}%` }} />
          </div>
          <span className={styles.dayBarValue}>
            {money(r.cost)} · {r.calls} 次
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * 识图设置（DESIGN §22.3，v0.7）。
 *
 * 这里只选「用哪个 provider 的哪个 model 看图」——**不新起一套凭据**，
 * key 的加密 / 打码 / 解锁全部复用「供应商」那一页现成的东西。
 */
function VisionTab() {
  const providers = useStore((s) => s.providers);
  const [cfg, setCfg] = useState<Awaited<ReturnType<typeof api.vision>> | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(false);

  const load = async () => {
    try {
      setCfg(await api.vision());
    } catch (e) {
      setMsg(`读取失败：${(e as Error).message}`);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  // 选中 provider 后拉它的模型清单
  useEffect(() => {
    const pid = cfg?.config.provider_id;
    if (!pid) {
      setModels([]);
      return;
    }
    void api
      .providerModels(pid)
      .then((r) => setModels(r.models ?? []))
      .catch(() => setModels([]));
  }, [cfg?.config.provider_id]);

  async function save(patch: Record<string, unknown>) {
    setLoading(true);
    setMsg('');
    try {
      const r = await api.saveVision(patch);
      await load();
      setMsg(r.ready ? '已保存（识图已启用）' : '已保存（当前还不可用：要选 provider + model 并勾上启用）');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  const c = cfg?.config;

  const [precheck, setPrecheck] = useState<{ name: string; effective: string; fallback: string | null }[]>([]);
  const [precheckMsg, setPrecheckMsg] = useState('');

  async function pickMode(mode: 'off' | 'vlm' | 'self' | 'both') {
    setLoading(true);
    setMsg('');
    try {
      await api.saveVision({ mode });
      // ★ v0.21.3：气泡按当前档位决定要不要显示「识图中…」——档变了要立刻作废缓存
      invalidateVisionMode(mode);
      await load();
      setMsg('已保存（下一轮生效）');
      if (mode === 'self' || mode === 'both') {
        try {
          const r = await api.visionPrecheck(mode);
          setPrecheck(r.agents);
          setPrecheckMsg(
            r.agents.length
              ? `注意：这 ${r.agents.length} 个 agent 会回退（模型不支持视觉 / 未知 / adapter 不发图），实际看的是描述或占位。`
              : '预检通过：本群所有 agent 都能自己看原图。',
          );
        } catch {
          setPrecheck([]);
          setPrecheckMsg('');
        }
      } else {
        setPrecheck([]);
        setPrecheckMsg('');
      }
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  }

  const mode = c?.mode ?? 'off';
  const MODES: { value: 'off' | 'vlm' | 'self' | 'both'; label: string; hint: string }[] = [
    { value: 'off', label: '关闭', hint: '不跑 VLM、也不带原图，占位「识图已关闭」' },
    { value: 'vlm', label: 'VLM 描述', hint: '发图后先让识图模型看一眼，写回文本给所有 agent（现状）' },
    { value: 'self', label: 'agent 自己看', hint: '能看图的模型直接看原图；看不了的才懒跑 VLM 描述' },
    { value: 'both', label: '两者共用', hint: '描述 + 原图都给；冲突以原图为准' },
  ];

  return (
    <div>
      <div className={styles.sectionTitle}>识图（四档）</div>
      <p className={styles.note}>
        <b>全局一档</b>，影响所有 agent 的下一轮。图活在「发图那一轮 + 紧接着的一轮」，之后滚掉（不补识历史）。
        原图只会发给<b>发言 agent 的 provider</b>——开了 self / both 之后，每个 agent 的供应商都会看到图。
        <br />
        <b>self / both 依赖模型「能看图」</b>：模型要勾 supports_vision，且 adapter 会发 image part；否则会回退（见下）。
      </p>

      <div className={styles.row2} style={{ flexWrap: 'wrap', gap: 8 }}>
        {MODES.map((m) => (
          <label key={m.value} className={styles.keyMask} title={m.hint}>
            <input type="radio" checked={mode === m.value} onChange={() => void pickMode(m.value)} /> {m.label}
          </label>
        ))}
        <span className={cfg?.ready ? styles.badge : styles.badge} style={{ color: cfg?.ready ? 'var(--accent)' : undefined }}>
          {cfg?.ready ? 'VLM 已就绪' : 'VLM 未就绪'}
        </span>
      </div>
      <p className={styles.note}>{MODES.find((m) => m.value === mode)?.hint}</p>
      {precheckMsg && (
        <p className={styles.note} style={{ color: 'var(--danger, #c33)' }}>
          {precheckMsg}
          {precheck.map((a) => `${a.name} → ${a.effective}${a.fallback ? `（${a.fallback}）` : ''}`).join('；')}
        </p>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        识图模型
      </div>
      <div className={styles.row2}>
        <select
          value={c?.provider_id ?? ''}
          onChange={(e) => void save({ provider_id: e.target.value || null, model_id: null })}
          className={styles.input}
        >
          <option value="">（选择供应商）</option>
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}（{p.kind}）
            </option>
          ))}
        </select>
        <select value={c?.model_id ?? ''} onChange={(e) => void save({ model_id: e.target.value || null })} className={styles.input}>
          <option value="">（选择模型）</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
          {/* 模型清单拉不到时，允许手填 */}
          {c?.model_id && !models.includes(c.model_id) && <option value={c.model_id}>{c.model_id}（手填）</option>}
        </select>
      </div>
      <p className={styles.note}>
        没有模型清单时（比如兼容端点不实现 <code>/v1/models</code>），可以直接在设置页填模型名，或者先用「供应商」页的「测试」按钮。
      </p>

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        行为
      </div>
      <div className={styles.row2}>
        <label className={styles.keyMask}>
          每轮最多识
          <input
            type="number"
            min={1}
            max={20}
            value={c?.maxPerTurn ?? 3}
            onChange={(e) => void save({ maxPerTurn: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          张
        </label>
        <label className={styles.keyMask}>
          每轮最多带
          <input
            type="number"
            min={1}
            max={8}
            value={c?.inlinePerTurn ?? 4}
            onChange={(e) => void save({ inlinePerTurn: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          张原图
        </label>
        <label className={styles.keyMask}>
          超时
          <input
            type="number"
            min={3}
            max={120}
            value={Math.round((c?.timeoutMs ?? 30000) / 1000)}
            onChange={(e) => void save({ timeoutMs: Number(e.target.value) * 1000 })}
            className={styles.input}
            style={{ width: 70 }}
          />
          秒
        </label>
      </div>
      {/**
       * ★ v0.21.14：图「活几轮」的窗口。
       *   以前这是写死的「当前轮 + 上一轮」，用户没法调；而长尾场景其实是
       *   「过了几轮才想起来追问」—— 那时只能靠 `view_image` 重看。
       *   ★ 只影响**选图窗口**，不影响摘要锚点（锚点永远由摘要自己定）。
       */}
      <div className={styles.row2} style={{ marginTop: 8 }}>
        <label className={styles.keyMask} title="图能活几个 user 轮。默认 1 = 当前轮 + 上一轮（和以前一样）">
          图活
          <select
            value={c?.windowTurns ?? 1}
            onChange={(e) => void save({ windowTurns: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 130 }}
          >
            <option value={0}>只看当前轮</option>
            <option value={1}>当前 + 上一轮</option>
            <option value={2}>再往前一轮</option>
          </select>
        </label>
      </div>
      <p className={styles.note}>
        窗口只影响<b>带不带原图</b>：滑出窗口的图会在上下文里留一行占位（不再静默），要看就重新发一次。
        窗口调大每轮会多花 token —— 一张图按 1200 token 估。
      </p>
      <p className={styles.note}>
        「每轮最多识」是主动跑 VLM 的额度（默认 3）；「最多带原图」是 self/both 透传的额度（默认 4，1~8）。
        单张 &gt; 4 MiB、总字节 &gt; 12 MiB（base64 后）、或格式不支持（HEIC）的图不会带原图，会改用识图描述兜底。
        动图<b>只识别第一帧</b>（抽帧要 ffmpeg，会破坏零原生依赖这条线）。
      </p>

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        提示词
      </div>
      <textarea
        className={styles.textarea}
        rows={5}
        value={c?.prompt ?? ''}
        placeholder={cfg?.defaultPrompt ?? ''}
        onChange={(e) => setCfg((prev) => (prev ? { ...prev, config: { ...prev.config, prompt: e.target.value } } : prev))}
      />
      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void save({ prompt: c?.prompt ?? '' })} disabled={loading}>
          保存提示词
        </button>
        <span className={styles.note}>留空就用内置的（三条规则：看不清就说看不清 / 简短 / 有文字先抄原文）</span>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        缓存
      </div>
      <p className={styles.note}>
        同一张图（同一内容哈希）+ 同一个模型，只花一次钱。缓存键里带模型名，
        <b>换了识图模型会重新看一遍</b>（不然旧描述会永远卡在那儿）。识别失败的<b>不入缓存</b>，下次还会重试。
      </p>
      <div className={styles.row2}>
        <span className={styles.keyMask}>
          已缓存 {cfg?.cache.entries ?? 0} 张 · 命中 {cfg?.cache.hits ?? 0} 次 · 累计 {money(cfg?.cache.cost ?? 0)}
        </span>
        <button
          className={styles.smallButton}
          onClick={async () => {
            await api.clearVisionCache().catch(() => undefined);
            await load();
            setMsg('缓存已清空');
          }}
        >
          清空缓存
        </button>
      </div>
      <div className={styles.row2}>
        <label className={styles.keyMask}>
          最多保留
          <input
            type="number"
            min={1}
            max={5000}
            value={c?.cacheLimit ?? 500}
            onChange={(e) => void save({ cacheLimit: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 90 }}
          />
          张（满了删最旧）
        </label>
      </div>

      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </div>
  );
}

/**
 * 联网搜索设置（DESIGN §23，v0.8）。
 *
 * 只选「用哪条 provider 的 key 打 DeepSeek 的 tools API」——不新起凭据。
 * 关键点要在 UI 上说清：**搜索能力属于服务端，跟会话模型是哪家无关**，
 * 所以这里选的是「谁来搜」，不是「谁来看」。
 */
function SearchTab() {
  const providers = useStore((s) => s.providers);
  const [data, setData] = useState<Awaited<ReturnType<typeof api.search>> | null>(null);
  const [msg, setMsg] = useState('');
  const [q, setQ] = useState('DeepSeek V4.1 发布');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<null | { ok: boolean; ms?: number; cost?: number; n?: number; error?: string; top?: { title?: string; url?: string; date?: string | null; authority?: number }[] }>(null);

  const load = async () => {
    try {
      setData(await api.search());
    } catch (e) {
      setMsg(`读取失败：${(e as Error).message}`);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  async function save(patch: Record<string, unknown>) {
    try {
      await api.saveSearch(patch);
      await load();
      setMsg('已保存');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function runTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api.testSearch(q.trim());
      setTestResult({ ok: true, ms: r.ms, cost: r.cost, n: r.results.length, top: r.results.slice(0, 3) });
    } catch (e) {
      const err = e as Error & { body?: { error?: string } };
      setTestResult({ ok: false, error: err.body?.error ?? err.message });
    } finally {
      setTesting(false);
    }
  }

  const c = data?.config;

  return (
    <div>
      <div className={styles.sectionTitle}>联网搜索</div>
      <p className={styles.note}>
        给 agent 加一个 <code>web_search</code> 工具，它不确定的事会自己去查，回答时带 URL。
        <br />
        <b>搜索能力在服务端执行，跟会话模型是哪家无关</b> —— qwen、kimi、本地 ollama 都能用，只要它会 tool calling。
        这里选的是「谁来搜」，不是「谁来看」。
      </p>

      <div className={styles.row2}>
        <label className={styles.keyMask}>
          <input type="checkbox" checked={!!c?.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /> 启用联网搜索
        </label>
        <span className={styles.badge} style={{ color: data?.ready ? 'var(--accent)' : undefined }}>
          {data?.ready ? '已就绪' : '未就绪'}
        </span>
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        用哪条 key 去搜
      </div>
      <select
        value={c?.provider_id ?? ''}
        onChange={(e) => void save({ provider_id: e.target.value || null })}
        className={styles.input}
      >
        <option value="">（选择供应商）</option>
        {providers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}（{p.kind}）
          </option>
        ))}
      </select>
      {c?.provider_id && data && !data.isDeepSeek && (
        <p className={styles.note} style={{ color: '#e0a33e' }}>
          ⚠ 这条 provider 不是 DeepSeek 的端点。目前只有 DeepSeek 提供 <code>/v1/tools/search</code>，
          换成别家的话搜索会失败——搜索执行方和会话模型是两件独立的事，这里必须是 DeepSeek。
        </p>
      )}

      <div className={styles.sectionTitle} style={{ marginTop: 16 }}>
        行为
      </div>
      <div className={styles.row2}>
        <label className={styles.keyMask}>
          单次返回
          <input
            type="number"
            min={1}
            max={50}
            value={c?.maxResults ?? 5}
            onChange={(e) => void save({ maxResults: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          条
        </label>
        <label className={styles.keyMask}>
          每轮最多搜
          <input
            type="number"
            min={1}
            max={10}
            value={c?.maxCallsPerTurn ?? 3}
            onChange={(e) => void save({ maxCallsPerTurn: Number(e.target.value) })}
            className={styles.input}
            style={{ width: 70 }}
          />
          次
        </label>
      </div>
      <label className={styles.keyMask} style={{ marginTop: 8 }}>
        <input type="checkbox" checked={!!c?.needContent} onChange={(e) => void save({ needContent: e.target.checked })} />
        同时取网页正文（更准，但更烧 token —— 搜索本身的钱不变）
      </label>
      <p className={styles.note}>
        按成功请求次数计费：<b>每 1000 次 ¥5</b>（失败和空结果不计费）。一轮最多搜几次是防跑飞的闸，
        超出的调用会返回错误给模型，让它基于已有信息回答。
      </p>

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        试搜一次
      </div>
      <div className={styles.row2}>
        <input value={q} onChange={(e) => setQ(e.target.value)} className={styles.input} placeholder="搜什么？" />
        <button className={styles.primaryButton} onClick={() => void runTest()} disabled={testing || !q.trim()}>
          {testing ? '搜…' : '测试'}
        </button>
      </div>
      {testResult && (
        <div className={styles.note} style={{ marginTop: 8 }}>
          {testResult.ok ? (
            <>
              <div>
                ✓ {testResult.n} 条 / {testResult.ms}ms / ¥{(testResult.cost ?? 0).toFixed(4)}
              </div>
              {testResult.top?.map((r, i) => (
                <div key={i} style={{ marginTop: 6 }}>
                  {i + 1}. {r.title}
                  <br />
                  <span style={{ color: 'var(--text-dim)' }}>{r.url}</span>
                  <br />
                  <span style={{ color: 'var(--text-dim)' }}>
                    {r.date ? String(r.date).slice(0, 10) : '时间未知'} · 权威分 {r.authority ?? '?'}
                  </span>
                </div>
              ))}
            </>
          ) : (
            <span style={{ color: '#e0a33e' }}>✗ {testResult.error}</span>
          )}
        </div>
      )}

      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </div>
  );
}

function DataTab() {
  const activeChatId = useStore((s) => s.activeChatId);
  const chat = useStore((s) => s.chatOf(activeChatId ?? ''));
  const [msg, setMsg] = useState('');
  const [sessions, setSessions] = useState<{ id: string; title: string; status: string; started_at: number; summary: string | null }[]>([]);
  /** ★ 2026-12-01：自动摘要全局开关 + 手动摘要 */
  const [summaryAuto, setSummaryAuto] = useState<boolean | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summaryMsg, setSummaryMsg] = useState('');

  useEffect(() => {
    if (!activeChatId) return;
    void api.sessions(activeChatId).then(setSessions).catch(() => setSessions([]));
  }, [activeChatId]);

  useEffect(() => {
    void api
      .summaryAuto()
      .then((r) => setSummaryAuto(r.enabled))
      .catch(() => setSummaryAuto(null));
  }, []);

  async function toggleSummaryAuto(v: boolean): Promise<void> {
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      const r = await api.setSummaryAuto(v);
      setSummaryAuto(r.enabled);
      setSummaryMsg(r.enabled ? '已开启自动摘要' : '已关闭自动摘要（已有摘要继续注入，手动摘要仍可用）');
    } catch (e) {
      setSummaryMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function setChatSummaryMode(mode: 'inherit' | 'on' | 'off'): Promise<void> {
    if (!chat) return;
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      await api.updateChat(chat.id, { rules: { ...chat.rules, summary_mode: mode } });
      await useStore.getState().refreshStore();
      setSummaryMsg(
        mode === 'inherit' ? '这个会话改为跟随全局' : mode === 'on' ? '这个会话强制开自动摘要' : '这个会话强制关自动摘要',
      );
    } catch (e) {
      setSummaryMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function summarizeNow(sessionId: string): Promise<void> {
    setSummaryBusy(true);
    setSummaryMsg('');
    try {
      const r = (await api.summarize(sessionId)) as { ok?: boolean; degraded?: boolean; attempts?: number; error?: string };
      const list = await api.sessions(activeChatId ?? '');
      setSessions(list);
      setSummaryMsg(
        r.ok
          ? `摘要完成${r.degraded ? '（降级成原文摘录）' : ''}${r.attempts ? ` · ${r.attempts} 次` : ''}`
          : `摘要失败：${r.error ?? '未知原因'}`,
      );
    } catch (e) {
      setSummaryMsg(`摘要失败：${(e as Error).message}`);
    } finally {
      setSummaryBusy(false);
    }
  }

  async function backup() {
    setMsg('备份中…');
    try {
      const r = await api.backup();
      setMsg(`已备份到：${r.file}（已剥离密钥，换机恢复后要重填 key）`);
    } catch (e) {
      setMsg(`备份失败：${(e as Error).message}`);
    }
  }

  return (
    <div>
      <div className={styles.sectionTitle}>一键备份</div>
      <p className={styles.note}>
        用 SQLite 的 <code>VACUUM INTO</code> 出完整副本，然后剥掉所有 API key 与哨兵。换机恢复后需要重填
        key——这是有意的，免得备份被误传就连钥匙一起送出。
      </p>
      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void backup()}>
          立即备份
        </button>
      </div>
      {msg && <p className={styles.saveMsg}>{msg}</p>}

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        自动摘要
      </div>
      <div className={styles.formCard}>
        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={summaryAuto ?? true}
            disabled={summaryAuto === null || summaryBusy}
            onChange={(e) => void toggleSummaryAuto(e.target.checked)}
          />
          <span>自动摘要（全局默认）</span>
        </label>
        <p className={styles.note} style={{ margin: '8px 0 0' }}>
          锚点后 ≥20 条或约 3 万 token 时后台压一次。关掉后不再自动生成，**已有摘要继续注入**，手动「立即摘要」仍可用。
        </p>
        {chat && (
          <label className={styles.field} style={{ marginTop: 10 }}>
            <span className={styles.label}>这个会话</span>
            <select
              className={styles.input}
              value={chat.rules.summary_mode ?? 'inherit'}
              disabled={summaryBusy}
              onChange={(e) => void setChatSummaryMode(e.target.value as 'inherit' | 'on' | 'off')}
            >
              <option value="inherit">跟随全局</option>
              <option value="on">强制开</option>
              <option value="off">强制关</option>
            </select>
          </label>
        )}
        {summaryMsg && <p className={styles.saveMsg}>{summaryMsg}</p>}
      </div>

      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        导出当前会话 {chat ? `（${chat.kind === 'dm' ? '私聊' : chat.title ?? '群聊'}）` : ''}
      </div>
      {!chat && <p className={styles.note}>先选一个会话。</p>}
      {/*
        ★ v0.21.9（DESIGN §4.2）：每段一张卡的列表限高 360px，超了自己滚。
          不设 `overscroll-behavior: contain` —— 滚到底要能接力滚 `.body`。
      */}
      {chat && <div className={styles.cardScroll}>{
        sessions.map((s) => (
          <div key={s.id} className={styles.providerCard}>
            <div className={styles.providerHead}>
              <span className={styles.providerName}>{s.title}</span>
              <span className={styles.badge}>{s.status}</span>
              <span className={styles.keyMask}>{new Date(s.started_at).toLocaleString()}</span>
            </div>
            {s.summary && <div className={styles.providerUrl}>摘要：{s.summary.slice(0, 120)}…</div>}
            <div className={styles.providerActions}>
              {(['md', 'jsonl', 'html'] as const).map((f) => (
                <a key={f} className={styles.smallButton} href={api.exportSession(s.id, f)} download>
                  导出 {f}
                </a>
              ))}
              <button className={styles.smallButton} disabled={summaryBusy} onClick={() => void summarizeNow(s.id)}>
                立即摘要
              </button>
            </div>
          </div>
        ))
      }</div>}

      {/* ★ v0.17.2：pdf 抽取缓存 */}
      <PdfCacheSection />

      {/* ★ v0.17.0：文件审计（日志一直在写，这一版才补上看它的界面） */}
      <FileAuditSection />
    </div>
  );
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** v0.17.2：pdf 抽取文本缓存（上限 200MB，LRU 淘汰；这里给手动清） */
function PdfCacheSection() {
  const [info, setInfo] = useState<{ files: number; bytes: number; dir: string; maxBytes: number } | null>(null);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    void api
      .pdfCache()
      .then(setInfo)
      .catch((e) => setMsg(`读不到缓存信息：${(e as Error).message}`));
  }, []);
  useEffect(load, [load]);
  async function clear() {
    setMsg('清理中…');
    try {
      const r = await api.clearPdfCache();
      setMsg(`清掉了 ${r.deleted} 个文件（${fmtBytes(r.bytes)}）`);
      load();
    } catch (e) {
      setMsg(`清理失败：${(e as Error).message}`);
    }
  }
  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        pdf 抽取缓存
      </div>
      <p className={styles.note}>
        第一次读某个 pdf 时会把文本抽出来存一份，之后再读就走缓存。上限 {fmtBytes(info?.maxBytes ?? 0)}，
        超了按最久没用过的先删（不会碰原文件）。这里可以手动清空。
      </p>
      <div className={styles.row2}>
        <span className={styles.keyMask}>
          {info ? `${info.files} 个缓存 · ${fmtBytes(info.bytes)}` : '读取中…'}
        </span>
        <button className={styles.smallButton} onClick={() => void clear()}>
          清空缓存
        </button>
      </div>
      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </>
  );
}

const AUDIT_OPS: { value: string; label: string }[] = [
  { value: '', label: '全部操作' },
  { value: 'read', label: 'read 读' },
  { value: 'list', label: 'list 列目录' },
  { value: 'search', label: 'search 全文搜索' },
  { value: 'grep', label: 'grep 正则搜索' },
  { value: 'write', label: 'write 写' },
  { value: 'append', label: 'append 追加' },
  { value: 'publish_write', label: 'publish_write 写发布区' },
  { value: 'delete', label: 'delete 删' },
  { value: 'publish_delete', label: 'publish_delete 真删发布区' },
  { value: 'empty_trash', label: 'empty_trash 清回收站' },
  { value: 'send', label: 'send 发文件' },
  { value: 'image_view', label: 'image_view 重看图片' },
  { value: 'pdf', label: 'pdf 抽取' },
  { value: 'shared_upload', label: 'shared_upload 用户上传' },
  { value: 'shared_delete', label: 'shared_delete 用户删除' },
];

/**
 * ★ v0.17.0：文件审计列表。
 *
 * 三条口径写进界面，别让用户以为这是「全部」：
 *   ① 只读**尾部 4MB**（和发布区归属一个窗口），筛更早的日期会提示「结果不全」；
 *   ② 只读，**不做回滚 / 撤销**；
 *   ③ 不自动清（10MB 轮转，归档文件留在 data/audit/）。
 */
function FileAuditSection() {
  const agents = useStore((s) => s.agents);
  const [rows, setRows] = useState<AuditEntryDto[]>([]);
  const [meta, setMeta] = useState<{
    window: AuditQueryResult['window'];
    sinceOutOfRange: boolean;
    message?: string;
    total: number;
    page: number;
    pageCount: number;
    hasPrev: boolean;
    hasNext: boolean;
  } | null>(null);
  const [agent, setAgent] = useState('');
  const [op, setOp] = useState('');
  const [days, setDays] = useState('7');
  const [limit, setLimit] = useState(100);
  /**
   * ★ v0.21.9：真分页。
   *   旧写法是 `before=last.ts` 的**单向游标**，而且 `e.ts >= before` 严格排除边界 ——
   *   同一毫秒的多条在翻页边界上整段丢，还不报错。
   *   现在服务端发一个**字节锚点**（锁死这段切片），我们只管 `offset` 加减一页。
   */
  const [anchor, setAnchor] = useState<AuditAnchorDto | null>(null);
  const [offset, setOffset] = useState(0);
  const [msg, setMsg] = useState('');

  const load = useCallback(
    (nextOffset: number, nextAnchor: AuditAnchorDto | null, resetAnchor = false) => {
      const patch: {
        agent?: string;
        op?: string;
        limit: number;
        since?: number;
        offset?: number;
        anchor?: AuditAnchorDto | null;
      } = { limit, offset: nextOffset };
      if (agent) patch.agent = agent;
      if (op) patch.op = op;
      // 只有第 1 页才带 since：翻页时不重算时间窗，否则两次请求的筛选条件不一样
      const d = Number(days);
      if (nextOffset === 0 && Number.isFinite(d) && d > 0) patch.since = Date.now() - d * 86_400_000;
      if (!resetAnchor && nextAnchor) patch.anchor = nextAnchor;
      setMsg('查…');
      void api
        .audit(patch)
        .then((r) => {
          setRows(r.entries);
          setAnchor(r.anchor);
          setOffset(r.offset);
          setMeta({
            window: r.window,
            sinceOutOfRange: r.sinceOutOfRange,
            message: r.message,
            total: r.total,
            page: r.page,
            pageCount: r.pageCount,
            hasPrev: r.hasPrev,
            hasNext: r.hasNext,
          });
          setMsg('');
        })
        .catch((e) => setMsg(`查询失败：${(e as Error).message}`));
    },
    [agent, op, days, limit],
  );

  // 筛选条件变了就回第 1 页、扔掉旧锚点
  useEffect(() => {
    setOffset(0);
    load(0, null, true);
  }, [load]);

  /**
   * ★ 2026-11-23（六月反馈）：审计表里的「谁」原来直接打 `agentId`（一串 01M847… 的 ULID），
   *   人根本认不出是哪个 agent。现在翻成名字，**右下角保留短码**（后 6 位）——
   *   光给名字时，「同名两个被我删掉的 agent」这类情况会分不清；短码够区分又不至于抢眼。
   *   查不到（agent 已被删）就写「已删除的 agent」+ 短码，别把八字码当名字。
   */
  const whoLabel = (agentId: string): { name: string; short: string; deleted: boolean } => {
    if (agentId === 'user') return { name: '用户', short: '', deleted: false };
    const hit = agents.find((a) => a.id === agentId);
    const short = agentId.length > 6 ? agentId.slice(-6) : agentId;
    return hit ? { name: hit.name, short, deleted: false } : { name: '已删除的 agent', short, deleted: true };
  };

  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 20 }}>
        文件审计
      </div>
      <p className={styles.note}>
        agent 动过哪些文件（读 / 写 / 追加 / 删 / 搜 / 抽 pdf）。<b>只读</b>，不能回滚；
        只查最近 4MB 的日志，筛更早的日期会明说「结果不全」。日志不自动清，10MB 切一份。
      </p>
      <div className={styles.row3}>
        <select className={styles.input} value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">所有 agent</option>
          <option value="user">用户（上传/删除）</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select className={styles.input} value={op} onChange={(e) => setOp(e.target.value)}>
          {AUDIT_OPS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <select className={styles.input} value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">最近 1 天</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
          <option value="0">不限时间</option>
        </select>
      </div>
      {/* ★ v0.21.8：按钮补 nowrap（以前被旁边 width:100% 的 select 压成两行），select 给固定宽度 */}
      <div className={styles.auditBar}>
        <button className={`${styles.smallButton} ${styles.noShrink}`} onClick={() => load(0, null, true)}>
          刷新
        </button>
        {/* ★ v0.21.9：真分页 —— 上一页 / 下一页 / 第 n 页，服务端算，前端只发 offset */}
        <button
          className={`${styles.smallButton} ${styles.noShrink}`}
          disabled={!meta?.hasPrev}
          onClick={() => load(Math.max(0, offset - limit), anchor)}
        >
          ‹ 上一页
        </button>
        <span className={`${styles.pageInfo} ${styles.noShrink}`}>
          {meta && meta.total > 0 ? `第 ${meta.page + 1} 页 / 共 ${meta.pageCount} 页` : '—'}
        </span>
        <button
          className={`${styles.smallButton} ${styles.noShrink}`}
          disabled={!meta?.hasNext}
          onClick={() => load(offset + limit, anchor)}
        >
          下一页 ›
        </button>
        <select className={`${styles.input} ${styles.auditLimit}`} value={String(limit)} onChange={(e) => setLimit(Number(e.target.value))}>
          {[50, 100, 200].map((n) => (
            <option key={n} value={n}>
              每次 {n} 条
            </option>
          ))}
        </select>
      </div>
      <p className={styles.hint}>
        共 {meta?.total ?? 0} 条 —— <b>只是「最近 4MB 日志里符合条件的条数」</b>，不是全部历史。
      </p>
      {meta?.message && <p className={styles.warn}>{meta.message}</p>}
      {meta?.window.truncated && (
        <p className={styles.hint}>
          可查范围：{meta.window.from ? new Date(meta.window.from).toLocaleString() : '—'} ~{' '}
          {meta.window.to ? new Date(meta.window.to).toLocaleString() : '—'}（共 {fmtBytes(meta.window.fileBytes)} 日志）
        </p>
      )}
      {msg && <p className={styles.saveMsg}>{msg}</p>}
      {rows.length === 0 && !msg && <p className={styles.note}>这段时间没有记录。</p>}
      {/**
       * ★★ v0.21.8：审计表换成**可拖列宽**的 DataTable。
       *
       *   六月原话：「操作是 grep 时后面显示内容时，操作列占满了列宽」+「最好每列可以拉伸」。
       *   根因是 `<table>` 没有 `table-layout: fixed` —— 浏览器自动布局给「内容最长的那列」更多宽度，
       *   于是 grep 的 pattern 一长，路径列就被挤成每行一个字。
       *
       *   两个修法一起上：
       *     ① pattern 截断到 40 字（全文进 `title`），它不再是「最长的那一列」
       *     ② 换成 grid 表，每列可拖，**只有路径列吃剩余宽度**
       */}
      <DataTable
        storageKey="audit"
        specs={AUDIT_COLS}
        maxRows={12}
        rows={rows.map((r, i) => {
          const who = whoLabel(r.agentId);
          const pat = r.op === 'grep' && r.pattern ? r.pattern : '';
          return {
            key: `${r.ts}-${i}`,
            title: pat ? `/${pat}/` : undefined,
            cells: [
              new Date(r.ts).toLocaleString(),
              <span title={r.agentId} style={who.deleted ? { opacity: 0.6 } : undefined}>
                {who.name}
                {who.short ? <span className={styles.auditTime}> · {who.short}</span> : null}
              </span>,
              <span>
                <span className={styles.badge}>{r.op}</span>
                {pat ? <span className={styles.auditTime} title={`/${pat}/`}> /{pat.length > 40 ? `${pat.slice(0, 40)}…` : pat}/</span> : null}
              </span>,
              <span className={styles.auditPath} title={r.path}>
                {r.path}
              </span>,
              r.result === 'ok' ? <span className={styles.testResult}>ok</span> : <span className={styles.testError}>{r.error ?? 'error'}</span>,
            ],
          };
        })}
        empty={msg ? undefined : '这段时间没有记录。'}
      />
    </>
  );
}

/**
 * ★ v0.21.9：成本页四个维度块共用的列。
 *   名称列弹性（吃剩余），四个数字列右对齐 + `tabular-nums`。
 */
const DIM_COLS: ColSpec[] = [
  { key: 'name', label: '名称', width: 260, flex: true },
  { key: 'cost', label: '花费', width: 110, min: 80, max: 220, align: 'right' },
  { key: 'calls', label: '次数', width: 80, min: 56, max: 160, align: 'right' },
  { key: 'tin', label: '输入', width: 90, min: 56, max: 180, align: 'right' },
  { key: 'tout', label: '输出', width: 90, min: 56, max: 180, align: 'right' },
];

/**
 * ★ v0.21.8：审计表的列定义。
 *   ★ **只有 path 是弹性列**（吃剩余宽度）—— 列全固定的话窗口变宽时右边会留一条空白。
 *   ★ min 值给的是「标签还能读」的下限：时间列要放得下 `2026/11/24 10:31:31`（约 130px）。
 */
const AUDIT_COLS: ColSpec[] = [
  { key: 'time', label: '时间', width: 150, min: 96, max: 260 },
  { key: 'who', label: '谁', width: 130, min: 70, max: 260 },
  { key: 'op', label: '操作', width: 190, min: 80, max: 420 },
  { key: 'path', label: '路径', width: 300, flex: true },
  { key: 'result', label: '结果', width: 90, min: 50, max: 240 },
];

// ---------------------------------------------------------------- 安全

function SecurityTab() {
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
  /** ★ v0.21.12：反思全局开关（null = 还没读到） */
  const [reflectEnabled, setReflectEnabled] = useState<boolean | null>(null);
  const [reflectMsg, setReflectMsg] = useState('');
  const chatLayout = useStore((s) => s.chatLayout);
  const setChatLayout = useStore((s) => s.setChatLayout);

  useEffect(() => {
    void (async () => {
      try {
        const r = await api.reflectEnabled();
        setReflectEnabled(r.enabled);
      } catch {
        /* 读不到就保持「读取中」，别在设置页弹错误 */
      }
    })();
  }, []);

  async function saveReflectEnabled(next: boolean) {
    setReflectMsg('');
    const before = reflectEnabled;
    setReflectEnabled(next);
    try {
      const r = await api.setReflectEnabled(next);
      setReflectEnabled(r.enabled);
      setReflectMsg(r.enabled ? '已开启自动反思' : '已关闭自动反思（手动仍可用）');
    } catch (e) {
      setReflectEnabled(before);
      setReflectMsg(`保存失败：${(e as Error).message}`);
    }
  }

  async function saveChatLayout(mode: 'flat' | 'grouped') {
    await setChatLayout(mode);
  }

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
      setMsg(`口令已更新${r.rewrapped ? `，重新包裹了 ${r.rewrapped} 条 provider key` : ''}`);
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
        反思（长期记忆）
      </div>
      <p className={styles.note} style={{ marginTop: 0 }}>
        agent 会定期把聊天里值得长期记住的东西提炼成记忆。关掉之后**自动反思全部暂停**
        （每轮结束的、归档时的都不跑），但你在会话里手动点「反思一下」仍然有效。
        <br />
        <span className={styles.hint}>
          ★ 这是**全局开关**（对所有会话生效）。状态按会话看，在右栏「反思」页签。关掉期间聊的内容不会被补反思：
          重开时会把水位线推到当前，跳过关闭期间的消息。
        </span>
      </p>
      <div className={styles.row2}>
        <label className={styles.field}>
          <span className={styles.label}>自动反思</span>
          <select
            className={styles.input}
            value={reflectEnabled === null ? '' : reflectEnabled ? '1' : '0'}
            onChange={(e) => void saveReflectEnabled(e.target.value === '1')}
          >
            {reflectEnabled === null && <option value="">读取中…</option>}
            <option value="1">开（默认）</option>
            <option value="0">关</option>
          </select>
        </label>
        {reflectMsg && <span className={styles.saveMsg}>{reflectMsg}</span>}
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

      <LanSection />
    </div>
  );
}

/**
 * 局域网访问（DESIGN §11.3 / §25）。
 *
 * ★ 这一块的文案比普通设置项啰嗦，是因为它有两个**很容易误会**的地方：
 *   ① 开了开关**当场不生效**——绑地址发生在 listen 那一刻，改库影响不到这一轮；
 *   ② 令牌和「口令」不是一回事（一个是进门的钥匙，一个开的是密钥信封）。
 */
function LanSection() {
  const [info, setInfo] = useState<{
    enabled: boolean;
    binding: 'loopback' | 'lan';
    needsRestart: boolean;
    token: string;
    urls: string[];
    addresses: string[];
    mockDisabled: boolean;
  } | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setInfo(await api.lan());
    } catch (e) {
      setMsg(`读不到局域网配置：${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * ★ v0.10.1：开局域网**必须过一次确认**。
   *
   *   以前是个 checkbox，点一下就记下了。而这一步的实际含义是：
   *   「同一个 Wi-Fi 下，任何拿到这条地址的人就是你 —— 能读全部聊天、能花你的 token 钱」。
   *   这句话不该藏在文档里，应该在点的当下说出来。
   *
   *   ★ 关掉不需要确认（关是往安全的方向走）。
   */
  async function toggle(next: boolean) {
    if (next) {
      const ok = window.confirm(
        [
          '打开局域网访问之后：',
          '',
          '· 同一个 Wi-Fi 下的任何设备都能连到这个服务',
          '· 凡是拿到下面那条带 #token 的地址的人，就等于「你」——能读全部聊天记录、能用你的 API key 花钱',
          '· 这台机器跑的是 HTTP，同一个 Wi-Fi 里的被动嗅探看得到流量',
          '',
          '确定要打开吗？（改完还要重启 PodChat 才生效）',
        ].join('\n'),
      );
      if (!ok) return;
    }
    setBusy(true);
    setMsg('');
    try {
      const r = await api.setLan({ enabled: next });
      setMsg(next ? '已记下。重启 PodChat 之后才会真的绑到局域网地址上。' : '已记下。重启 PodChat 之后就回到只允许本机访问。');
      await load();
      void r;
    } catch (e) {
      setMsg(`失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function rotate() {
    setBusy(true);
    setMsg('');
    try {
      await api.setLan({ rotate: true });
      setMsg('令牌换了。之前发出去的地址和 cookie 立即作废，要重新发一次。');
      await load();
    } catch (e) {
      setMsg(`失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  function copy(text: string) {
    void navigator.clipboard?.writeText(text).then(
      () => setMsg('已复制'),
      () => setMsg('浏览器不让剪贴板，手动选一下吧'),
    );
  }

  if (!info) return <div className={styles.note}>（读局域网配置…）</div>;

  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 26 }}>
        局域网访问
      </div>
      <p className={styles.note} style={{ marginTop: 0 }}>
        默认只有这台电脑能打开。打开下面的开关并<strong>重启</strong>之后，同一个 Wi-Fi 里的手机/平板也能用——
        但必须带访问令牌，没令牌的请求一律 401。
      </p>

      <div className={styles.row2}>
        <label className={styles.field} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" checked={info.enabled} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
          <span className={styles.label} style={{ margin: 0 }}>
            允许局域网访问
          </span>
        </label>
        <button className={styles.smallButton} onClick={() => void rotate()} disabled={busy}>
          换一个新令牌
        </button>
      </div>
      {info.binding === 'lan' && (
        <p className={styles.warn}>
          ⚠ **现在就是暴露状态**：任何拿到上面那条地址的人，等于拿到了你的账号。不用的时候记得关掉并重启。
        </p>
      )}

      {info.needsRestart && (
        <p className={styles.warn}>
          ⚠ 开关改了还没重启：现在实际绑的是 <code>{info.binding === 'lan' ? '0.0.0.0（已暴露）' : '127.0.0.1（只本机）'}</code>，
          跟开关期望的不一致。重启之后才生效。
        </p>
      )}

      <div className={styles.kv}>
        <span className={styles.label}>当前实际绑定</span>
        <span>{info.binding === 'lan' ? '0.0.0.0（局域网可达）' : '127.0.0.1（只本机）'}</span>
      </div>
      <div className={styles.kv}>
        <span className={styles.label}>测试口 /api/__mock__/*</span>
        <span>{info.mockDisabled ? '已关闭（局域网模式下强制关）' : '开着（只有本机能打，验收入口）'}</span>
      </div>
      <div className={styles.kv}>
        <span className={styles.label}>访问令牌</span>
        <span>
          <code>{info.token}</code>{' '}
          <button className={styles.smallButton} onClick={() => copy(info.token)}>
            复制
          </button>
        </span>
      </div>

      {info.urls.length > 0 ? (
        <>
          <p className={styles.note}>手机直接打开下面任意一条（令牌已经带在 # 后面，不会进服务端日志）：</p>
          {info.urls.map((u) => (
            <div key={u} className={styles.kv}>
              <code style={{ wordBreak: 'break-all' }}>{u}</code>{' '}
              <button className={styles.smallButton} onClick={() => copy(u)}>
                复制
              </button>
            </div>
          ))}
        </>
      ) : (
        <p className={styles.note}>没探到局域网 IPv4 地址（可能没连 Wi-Fi / 网线）。</p>
      )}

      <p className={styles.warn}>
        ⚠ 令牌不是口令：令牌管「能不能进这个服务」，口令管「provider 密钥解不解得开」，两件事。
        也别把这个端口映射到公网 —— 它只按设计防到「同一个局域网」这一层。
      </p>
      {msg && <p className={styles.saveMsg}>{msg}</p>}
    </>
  );
}
