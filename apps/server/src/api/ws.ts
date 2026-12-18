// WS hub：把事件总线广播给所有客户端；接收取消生成等命令
//
// Created by Zhili
// Executive Produced by June
import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { onEvent } from '../core/bus.js';
import { abortTurn } from '../core/turn.js';
import type { WsEvent } from '../core/types.js';
import { hostAllowed, loopbackFree, needsToken, originAllowed, verifyCredentialWithLimit } from './access.js';

let wss: WebSocketServer | null = null;
let unsubscribe: (() => void) | null = null;

export function attachWs(server: Server, allowOrigins: string[]): WebSocketServer {
  wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const reject = (line: string): void => {
      socket.write(line);
      socket.destroy();
    };

    // ★ WS 握手三条都要校验（DESIGN §11.3 / §25 / §25.8）：
    //   浏览器发起的 WS 不受 CORS 限制，所以 Host / Origin / 令牌一个都不能省。
    //   Host / Origin 与 HTTP 共用 access.ts 的同一份 helper；远程激活时回环也不再免令牌。
    if (!hostAllowed(req.headers.host)) return reject('HTTP/1.1 403 Forbidden\r\n\r\n');

    const origin = req.headers.origin;
    if (origin) {
      if (!originAllowed(origin, req.headers.host, 0, allowOrigins)) return reject('HTTP/1.1 403 Forbidden\r\n\r\n');
    }

    // 令牌：同源 cookie 或 Authorization 头（浏览器 WebSocket 构造函数给不了自定义头，
    // 所以浏览器一定走 cookie 那一路；命令行客户端走 Authorization）。查询串令牌不认。
    if (needsToken('/api/health')) {
      const remote = (socket as unknown as { remoteAddress?: string }).remoteAddress ?? '';
      if (!loopbackFree(remote)) {
        const r = verifyCredentialWithLimit({ headers: req.headers }, remote, { allowQuery: false });
        if (!r.ok) {
          if (r.status === 429) {
            return reject(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${r.retryAfterSec ?? 300}\r\nConnection: close\r\n\r\n`);
          }
          return reject('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        }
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

/**
 * 主动关闭全部已握手的 WS（v1.12.0-remote.1）：
 * 轮换访问令牌、开启/关闭/改远程 origin 时调用 —— 否则旧连接继续收广播，
 * 「立即失效」只对新握手成立。客户端走既有退避重连。
 */
export function dropAllWs(): void {
  if (!wss) return;
  for (const client of wss.clients) {
    try {
      client.close(4001, 'auth changed');
    } catch {
      /* ignore */
    }
  }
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
  unsubscribe?.();
  unsubscribe = null;
  wss?.close();
  wss = null;
}
