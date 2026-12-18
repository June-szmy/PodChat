//
// Created by Zhili
// Executive Produced by June
//
// 设置页 · 出站代理共用表单（SecurityTab 全局 / ProvidersTab 按 provider）

import type { ProxyConfigInput, ProxyPublicConfig } from '../../lib/api.ts';
import styles from '../Settings.module.css';

export interface ProxyFormState {
  mode: 'inherit' | 'direct' | 'proxy';
  url: string;
  noProxyMode: 'inherit' | 'clear' | 'replace';
  noProxy: string;
  username: string;
  password: string;
  clearAuth: boolean;
  hasAuth: boolean;
}

export interface ProxyModeLabels {
  inherit: string;
  direct: string;
  proxy: string;
}

export function defaultProxyForm(): ProxyFormState {
  return {
    mode: 'inherit',
    url: '',
    noProxyMode: 'inherit',
    noProxy: '',
    username: '',
    password: '',
    clearAuth: false,
    hasAuth: false,
  };
}

export function proxyFormFromPublic(pub?: ProxyPublicConfig | null): ProxyFormState {
  if (!pub) return defaultProxyForm();
  return {
    mode: pub.mode,
    url: pub.url ?? '',
    noProxyMode: pub.noProxyMode,
    noProxy: pub.noProxy,
    username: '',
    password: '',
    clearAuth: false,
    hasAuth: pub.hasAuth,
  };
}

export function proxyInputFromForm(form: ProxyFormState): ProxyConfigInput {
  const input: ProxyConfigInput = { mode: form.mode };
  if (form.mode === 'proxy') {
    input.url = form.url.trim();
    input.noProxyMode = form.noProxyMode;
    if (form.noProxyMode === 'replace') input.noProxy = form.noProxy;
  }
  if (form.clearAuth) {
    input.clearAuth = true;
  } else if (form.username || form.password) {
    input.username = form.username;
    input.password = form.password;
  }
  return input;
}

export function ProxyFields({
  form,
  onChange,
  locked,
  modeLabels,
}: {
  form: ProxyFormState;
  onChange: (next: ProxyFormState) => void;
  locked: boolean;
  modeLabels: ProxyModeLabels;
}) {
  return (
    <div>
      <label className={styles.field}>
        <span className={styles.label}>代理模式</span>
        <select
          className={styles.input}
          value={form.mode}
          onChange={(e) => onChange({ ...form, mode: e.target.value as ProxyFormState['mode'] })}
        >
          <option value="inherit">{modeLabels.inherit}</option>
          <option value="direct">{modeLabels.direct}</option>
          <option value="proxy">{modeLabels.proxy}</option>
        </select>
      </label>

      {form.mode === 'proxy' && (
        <>
          <label className={styles.field}>
            <span className={styles.label}>代理地址</span>
            <input
              className={styles.input}
              value={form.url}
              placeholder="http://127.0.0.1:7890"
              onChange={(e) => onChange({ ...form, url: e.target.value })}
            />
          </label>
          <div className={styles.row2}>
            <label className={styles.field}>
              <span className={styles.label}>NO_PROXY 模式</span>
              <select
                className={styles.input}
                value={form.noProxyMode}
                onChange={(e) => onChange({ ...form, noProxyMode: e.target.value as ProxyFormState['noProxyMode'] })}
              >
                <option value="inherit">跟随环境变量（PODCHAT_NO_PROXY）</option>
                <option value="clear">不用 NO_PROXY</option>
                <option value="replace">自定义</option>
              </select>
            </label>
            {form.noProxyMode === 'replace' && (
              <label className={styles.field}>
                <span className={styles.label}>NO_PROXY 规则</span>
                <input
                  className={styles.input}
                  value={form.noProxy}
                  placeholder="localhost,.internal,192.168.0.0/16"
                  onChange={(e) => onChange({ ...form, noProxy: e.target.value })}
                />
              </label>
            )}
          </div>
        </>
      )}

      {(form.mode === 'proxy' || form.hasAuth) && (
        <>
          <div className={styles.label} style={{ marginTop: 10 }}>
            代理凭据{form.hasAuth ? '（已保存；留空不改）' : '（可选，HTTP Basic）'}
          </div>
          <div className={styles.row2}>
            <label className={styles.field}>
              <span className={styles.label}>用户名</span>
              <input
                className={styles.input}
                value={form.username}
                disabled={locked || form.clearAuth}
                autoComplete="off"
                placeholder={form.hasAuth ? '留空不改' : '用户名'}
                onChange={(e) => onChange({ ...form, username: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>密码</span>
              <input
                className={styles.input}
                type="password"
                value={form.password}
                disabled={locked || form.clearAuth}
                autoComplete="new-password"
                placeholder={form.hasAuth ? '留空不改' : '密码'}
                onChange={(e) => onChange({ ...form, password: e.target.value })}
              />
            </label>
          </div>
          {form.hasAuth && (
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={form.clearAuth}
                disabled={locked}
                onChange={(e) =>
                  onChange({
                    ...form,
                    clearAuth: e.target.checked,
                    ...(e.target.checked ? { username: '', password: '' } : {}),
                  })
                }
              />
              <span>清除已保存凭据</span>
            </label>
          )}
          {locked && <p className={styles.warn}>vault 已锁定，解锁后才能保存 / 更换凭据。</p>}
        </>
      )}

      <p className={styles.hint}>
        回环地址永远直连；Ollama 默认直连，除非在供应商里单独配代理；不支持 SOCKS。DB 配置盖过 PODCHAT_PROXY，跟随才落回环境变量。
      </p>
    </div>
  );
}
