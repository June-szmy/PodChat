// 事件总线：WS hub 只订阅这里，core 不直接碰 socket
//
// Created by Zhili
// Executive Produced by June
import type { WsEvent } from './types.js';

type Listener = (ev: WsEvent) => void;

const listeners = new Set<Listener>();

export function onEvent(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emit(ev: WsEvent): void {
  for (const fn of listeners) {
    try {
      fn(ev);
    } catch {
      /* 单个订阅者异常不影响其它 */
    }
  }
}

export function listenerCount(): number {
  return listeners.size;
}
