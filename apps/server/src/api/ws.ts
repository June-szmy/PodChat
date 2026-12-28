// WS hub：把事件总线广播给所有客户端；接收取消生成等命令
//
// Created by Zhili
// Executive Produced by June
import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { onEvent } from '../core/bus.js';
import { abortTurn } from '../core/turn.js';
import type { WsEvent } from '../core/types.js';
import {
  activeTokenOf,
  authBlockedFor,
  clearAuthFailures,
  cookieMatches,
  isAllowedHost,
  isLoopbackAddress,
  lanActive,
  noteAuthFailure,
  normalizeAddr,
  strictLoopback,
} from '../core/lan.js';

let wss: WebSocketServer | null = null;
let unsubscribe: (() => void) | null = null;
let rejectingNewWs = false;

export function rejectNewWs(): void {
  rejectingNewWs = true;
}

export function attachWs(server: Server, allowOrigins: string[]): WebSocketServer {
  rejectingNewWs = false;
  wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const reject = (line: string): void => {
      socket.write(line);
      socket.destroy();
    };
    if (rejectingNewWs || !wss) return reject('HTTP/1.1 503 Service Unavailable\r\n\r\n');

    // ★ WS 握手三条都要校验（DESIGN §11.3）：
    //   浏览器发起的 WS 不受 CORS 限制，所以 Host / Origin / 令牌一个都不能省。
    const lan = lanActive();
    const host = normalizeAddr((req.headers.host ?? '').split(':')[0]);
    if (!isAllowedHost(host, lan)) return reject('HTTP/1.1 403 Forbidden\r\n\r\n');

    const origin = req.headers.origin;
    if (origin) {
      try {
        const u = new URL(origin);
        const okHost = isAllowedHost(normalizeAddr(u.hostname), lan) || allowOrigins.includes(origin);
        if (!okHost) return reject('HTTP/1.1 403 Forbidden\r\n\r\n');
      } catch {
        return reject('HTTP/1.1 403 Forbidden\r\n\r\n');
      }
    }

    // 令牌：同源 cookie 或 Authorization 头（浏览器 WebSocket 构造函数给不了自定义头，
    // 所以浏览器一定走 cookie 那一路；命令行客户端走 Authorization）
    if (lanActive() || strictLoopback()) {
      const remote = normalizeAddr((socket as unknown as { remoteAddress?: string }).remoteAddress);
      const loopbackFree = !strictLoopback() && isLoopbackAddress(remote);
      if (!loopbackFree) {
        const wait = authBlockedFor(remote);
        if (wait > 0) return reject(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${Math.ceil(wait / 1000)}\r\n\r\n`);
        const auth = req.headers['authorization'];
        const bearer = typeof auth === 'string' && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
        const ok = bearer === activeTokenOf() || cookieMatches(req.headers['cookie'], activeTokenOf());
        if (!ok) {
          noteAuthFailure(remote);
          return reject('HTTP/1.1 401 Unauthorized\r\n\r\n');
        }
        clearAuthFailures(remote);
      }
    }

    if (!req.url || !req.url.startsWith('/ws')) return reject('HTTP/1.1 404 Not Found\r\n\r\n');

    wss!.handleUpgrade(req, socket, head, (ws) => wss!.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket) => {
    ws.send(JSON.stringify({ t: 'hello', at: Date.now() }));
    ws.on('message', (raw) => {
      let msg: { t?: string; msgId?: string } | null = null;
      try {
        msg = JSON.parse(String(raw)) as { t?: string; msgId?: string };
      } catch {
        return;
      }
      if (msg?.t === 'stop' && msg.msgId) abortTurn(msg.msgId);
      if (msg?.t === 'ping') ws.send(JSON.stringify({ t: 'pong', at: Date.now() }));
    });
  });

  if (!unsubscribe) {
    unsubscribe = onEvent((ev: WsEvent) => broadcast(ev));
  }
  return wss;
}

export function broadcast(ev: WsEvent | Record<string, unknown>): void {
  if (!wss) return;
  const data = JSON.stringify(ev);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

export function clientCount(): number {
  return wss?.clients.size ?? 0;
}

export function closeWs(): void {
  rejectingNewWs = true;
  unsubscribe?.();
  unsubscribe = null;
  if (wss) {
    for (const c of wss.clients) {
      try {
        c.close(1001, 'Server shutting down');
      } catch {
        /* ignore */
      }
      try {
        c.terminate();
      } catch {
        /* ignore */
      }
    }
    try {
      wss.close();
    } catch {
      /* ignore */
    }
    wss = null;
  }
}
