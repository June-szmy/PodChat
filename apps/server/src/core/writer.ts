// per-chat 单写者队列：同一 chat 的所有写操作串行（DESIGN §3 关键工程约束）
//
// Created by Zhili
// Executive Produced by June
type Task<T> = () => Promise<T>;

interface Chain {
  tail: Promise<unknown>;
  pending: number;
}

const chains = new Map<string, Chain>();

/** 把任务排进该 chat 的写队列尾巴，返回任务自己的结果 */
export function enqueue<T>(chatId: string, task: Task<T>): Promise<T> {
  const cur = chains.get(chatId) ?? { tail: Promise.resolve(), pending: 0 };
  cur.pending++;
  const run = cur.tail.then(task, task);
  cur.tail = run.then(
    () => {
      cur.pending--;
      if (cur.pending <= 0) chains.delete(chatId);
    },
    () => {
      cur.pending--;
      if (cur.pending <= 0) chains.delete(chatId);
    },
  );
  chains.set(chatId, cur);
  return run;
}

export function pendingCount(chatId: string): number {
  return chains.get(chatId)?.pending ?? 0;
}

export function activeChats(): string[] {
  return [...chains.keys()];
}
