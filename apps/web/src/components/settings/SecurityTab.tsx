//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「安全」页（口令 / 锁 / 局域网）
// ★ 2026-12-11 v1.9.2：从 Settings.tsx（5029 行）拆出（只搬未改）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, setLanToken, type ToolBudget, type AuditEntryDto, type AuditQueryResult, type AuditAnchorDto, type RemoteAccessState } from '../../lib/api.ts';
import { exchangeToken } from '../../lib/lan.ts';
import { useStore } from '../../lib/store.ts';
import { PasswordField } from '../PasswordField.tsx';
import styles from '../Settings.module.css';
import { ProxyFields, proxyFormFromPublic, proxyInputFromForm } from './ProxyFields.tsx';
import type { ProxyFormState } from './ProxyFields.tsx';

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
  /** ★ v0.21.12：反思全局开关（null = 还没读到） */
  const [reflectEnabled, setReflectEnabled] = useState<boolean | null>(null);
  const [reflectMsg, setReflectMsg] = useState('');
  const [proxyForm, setProxyForm] = useState<ProxyFormState | null>(null);
  const [proxyMsg, setProxyMsg] = useState('');
  const [proxyBusy, setProxyBusy] = useState(false);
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

  useEffect(() => {
    void (async () => {
      try {
        const r = await api.getProxyConfig();
        setProxyForm(proxyFormFromPublic(r.global));
      } catch (e) {
        setProxyMsg(`读取出站代理配置失败：${(e as Error).message}`);
      }
    })();
  }, []);

  async function saveProxy() {
    if (!proxyForm) return;
    if (!!proxyForm.username !== !!proxyForm.password) {
      setProxyMsg('用户名和密码要同时填写');
      return;
    }
    setProxyBusy(true);
    setProxyMsg('');
    try {
      const r = await api.putProxyConfig(proxyInputFromForm(proxyForm));
      setProxyForm(proxyFormFromPublic(r.global));
      setProxyMsg('已保存');
    } catch (e) {
      setProxyMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setProxyBusy(false);
    }
  }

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

      <div className={styles.sectionTitle} style={{ marginTop: 26 }}>
        出站代理
      </div>
      {proxyForm ? (
        <ProxyFields
          form={proxyForm}
          onChange={setProxyForm}
          locked={locked}
          modeLabels={{ inherit: '跟随环境变量', direct: '直连（忽略环境代理）', proxy: '使用代理' }}
        />
      ) : (
        <p className={styles.note}>（读取出站代理配置…）</p>
      )}
      <div className={styles.row2}>
        <button className={styles.primaryButton} onClick={() => void saveProxy()} disabled={proxyBusy || !proxyForm}>
          {proxyBusy ? '保存中…' : '保存代理配置'}
        </button>
        {proxyMsg && <span className={styles.saveMsg}>{proxyMsg}</span>}
      </div>

      <LanSection />
      <RemoteSection />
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

export function LanSection() {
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

/**
 * 远程访问（DESIGN §25.8 / v1.12.0-remote.1）。
 *
 * ★ 与局域网开关的两个不同：
 *   - 保存即生效（不换监听地址）；开启后连本机回环也要访问令牌
 *   - Host / Origin 只认这里填的一个 https origin；TLS 由云端反代 / 隧道负责
 */
export function RemoteSection() {
  const [info, setInfo] = useState<RemoteAccessState | null>(null);
  const [origin, setOrigin] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.remote();
      setInfo(r);
      setOrigin(r.origin);
    } catch (e) {
      setMsg(`读不到远程访问配置：${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function copy(text: string) {
    void navigator.clipboard?.writeText(text).then(
      () => setMsg('已复制'),
      () => setMsg('浏览器不让剪贴板，手动选一下吧'),
    );
  }

  async function save(enabled: boolean) {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.setRemote(enabled ? { enabled: true, origin: origin.trim() } : { enabled: false });
      setInfo(r);
      setOrigin(r.origin);
      if (r.active && r.link) {
        const m = /#token=([A-Za-z0-9_-]+)/.exec(r.link);
        if (m?.[1]) {
          // 开启后本页也落入「所有请求要令牌」：用响应 link 里的令牌接上当前页，免得立刻弹令牌卡。
          setLanToken(m[1]);
          try {
            await exchangeToken(m[1]);
          } catch {
            /* 换不到 cookie 时 Authorization 头那条路还在 */
          }
        }
      }
      setMsg(enabled ? (r.active ? '已启用并热生效；当前页已带上令牌，远程入口见下方。' : '已保存，但当前未生效。') : '已关闭远程访问，本机恢复原有访问方式。');
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const problemText =
    info?.problem === 'REMOTE_ORIGIN_INVALID'
      ? '保存的远程地址无效（只接受 https://host[:port]）'
      : info?.problem === 'REMOTE_CONFIG_INVALID'
        ? '保存的配置损坏（不是 v1 JSON），当前按关闭处理'
        : '';

  return (
    <>
      <div className={styles.sectionTitle} style={{ marginTop: 26 }}>
        远程访问（反代 / 隧道）
      </div>
      <p className={styles.note} style={{ marginTop: 0 }}>
        默认关。只接受一个外部 HTTPS 地址（<code>https://host[:port]</code>，不带路径、查询串或账号密码）。
        开启后所有 API 与 WebSocket（包括本机 127.0.0.1）都要访问令牌；本机专属按钮与外部通道的 <code>files.root</code>
        在远程访问期间关闭；外部通道 <code>/api/ext/*</code> 只允许本机 Host 调用；<code>/api/__mock__/*</code> 返回
        404。保存即生效，不需要重启；开启、关闭、改地址或轮换令牌会断开已有 WS 让客户端重连。
        TLS 证书由云端反代负责（例如 Caddy 给公网 IP 申请 Let&apos;s Encrypt IP 证书，经 frp 转回本机）。
      </p>

      {info ? (
        <>
          <div className={styles.kv}>
            <span className={styles.label}>当前状态</span>
            <span>
              {info.active ? '已生效' : info.enabled ? '已保存但未生效' : '关闭'}
              {problemText ? `（${problemText}）` : ''}
            </span>
          </div>
          <div className={styles.row2}>
            <label className={styles.field}>
              <span className={styles.label}>外部访问地址（https:// 开头）</span>
              <input
                className={styles.input}
                value={origin}
                disabled={busy}
                onChange={(e) => setOrigin(e.target.value)}
                placeholder="https://34.84.231.214"
                spellCheck={false}
              />
            </label>
          </div>
          <div className={styles.row2}>
            <button className={styles.primaryButton} onClick={() => void save(true)} disabled={busy}>
              {busy ? '处理中…' : info.active ? '更新远程地址' : '启用远程访问'}
            </button>
            {info.active && (
              <button className={styles.smallButton} onClick={() => void save(false)} disabled={busy}>
                关闭远程访问
              </button>
            )}
          </div>
          {info.active && info.link && (
            <div className={styles.kv}>
              <span className={styles.label}>远程入口（带令牌）</span>
              <span>
                <code style={{ wordBreak: 'break-all' }}>{info.link}</code>{' '}
                <button className={styles.smallButton} onClick={() => copy(info.link ?? '')}>
                  复制
                </button>
              </span>
            </div>
          )}
          {msg && <p className={styles.saveMsg}>{msg}</p>}
        </>
      ) : (
        <p className={styles.note}>{msg || '（读取远程访问配置…）'}</p>
      )}
    </>
  );
}
