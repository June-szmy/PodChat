//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 「连接与网络」页（供应商与模型 / 外部通道 / 代理与局域网）
// ★ v1.22.8 by 知鱼：D2=A 复用 SubTabs + 惰性首次挂载与隐藏保活；承接原 SecurityTab 出站代理与 LanSection。

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.ts';
import { useStore } from '../../lib/store.ts';
import { ExternalTab } from '../ExternalTab.tsx';
import styles from '../Settings.module.css';
import { ProvidersTab } from './ProvidersTab.tsx';
import { ProxyFields, proxyFormFromPublic, proxyInputFromForm, type ProxyFormState } from './ProxyFields.tsx';
import { SubTabs, type SubTabItem } from './shared.tsx';

export function NetworkTab() {
  const items: readonly SubTabItem<'providers' | 'external' | 'outbound'>[] = [
    { key: 'providers', label: '供应商与模型' },
    { key: 'external', label: '外部通道' },
    { key: 'outbound', label: '代理与局域网' },
  ];
  const [sub, setSub] = useState<'providers' | 'external' | 'outbound'>('providers');
  const [mounted, setMounted] = useState<Set<'providers' | 'external' | 'outbound'>>(() => new Set(['providers']));

  function onSwitch(next: 'providers' | 'external' | 'outbound') {
    setSub(next);
    setMounted((prev) => {
      if (prev.has(next)) return prev;
      const copy = new Set(prev);
      copy.add(next);
      return copy;
    });
  }

  return (
    <div>
      <SubTabs items={items} active={sub} onChange={onSwitch} ariaLabel="连接与网络子页签" />
      {mounted.has('providers') && (
        <div className={sub === 'providers' ? undefined : styles.hiddenPane} hidden={sub !== 'providers'}>
          <ProvidersTab />
        </div>
      )}
      {mounted.has('external') && (
        <div className={sub === 'external' ? undefined : styles.hiddenPane} hidden={sub !== 'external'}>
          <ExternalTab />
        </div>
      )}
      {mounted.has('outbound') && (
        <div className={sub === 'outbound' ? undefined : styles.hiddenPane} hidden={sub !== 'outbound'}>
          <OutboundNetworkCard />
        </div>
      )}
    </div>
  );
}

export function OutboundNetworkCard() {
  const locked = useStore((s) => s.locked);
  const [proxyForm, setProxyForm] = useState<ProxyFormState | null>(null);
  const [proxyMsg, setProxyMsg] = useState('');
  const [proxyBusy, setProxyBusy] = useState(false);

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

  return (
    <div>
      <div className={styles.sectionTitle}>出站代理</div>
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
