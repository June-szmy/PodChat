// 前端入口
//
// ★ 这里在挂 React 之前先处理局域网令牌（DESIGN §11.3 / §25）：
//   地址栏带 `#token=xxx` → 存进 localStorage、换成 cookie、再把片段擦掉。
//   必须在 render 之前做完 —— 子组件一挂载就会打 /api/bootstrap，
//   晚一步就是先吃一个 401 再补一次请求。
//
// Created by Zhili
// Executive Produced by June
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './styles/theme.css';
import { setLanToken } from './lib/api.ts';
import { captureTokenFromUrl, exchangeToken, storedToken } from './lib/lan.ts';
import { applyTheme, cachedTheme } from './lib/theme.ts';

const el = document.getElementById('root');
if (!el) throw new Error('#root not found');

async function bootstrapLan(): Promise<void> {
  const fromUrl = captureTokenFromUrl();
  const token = fromUrl ?? storedToken();
  if (!token) return;
  setLanToken(token);
  try {
    // 换一个 HttpOnly cookie：头像 / 附件 / 导出下载走的是浏览器原生标签，带不了自定义头
    await exchangeToken(token);
  } catch {
    /* 换不到也没关系：Authorization 头那条路还在 */
  }
}

// ★ 在挂 React 之前先把主题挂上：等 bootstrap 回来再切会白屏闪一下
applyTheme(cachedTheme());

void bootstrapLan().finally(() => {
  createRoot(el!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
