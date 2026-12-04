// ULID 生成（单调递增，消息 id 用）
//
// Created by Zhili
// Executive Produced by June
const ENC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastTime = 0;
let lastRand: number[] = [];

function randomChars(len: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = '';
  for (let i = 0; i < len; i++) out += ENC[(bytes[i] as number) & 31];
  return out;
}

/** 16 位全随机（同毫秒之外的情况用） */
function freshRand(): number[] {
  return Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b & 31);
}

/**
 * ★★ v0.21.12：把进位逻辑抽成**纯函数**并导出（评审 4:0 要求）。
 *
 *   为什么必须抽出来：原来进位埋在 `ulid()` 的 while 里，而 `lastRand` 是模块私有，
 *   验收根本驱不动它 —— 「循环生成 200 个 ulid 断言递增」撞上全 31 的概率是 1/2^80，
 *   那条断言**永远绿**，等于没测。
 *
 *   契约（写死，不给实现留选择）：
 *     · 不 mutate 入参（返回新数组）
 *     · 正常：末位 +1，遇 31 进位
 *     · ★ 溢出（16 位全是 31）：抛 `RangeError('ulid rand overflow')`
 *       —— 绝不返回全 0 冒充「正常翻转」（那会让 id 字典序变小）
 */
export function nextRand(prev: number[]): number[] {
  const out = prev.slice();
  let i = out.length - 1;
  while (i >= 0) {
    if ((out[i] as number) < 31) {
      out[i] = (out[i] as number) + 1;
      return out;
    }
    out[i] = 0;
    i--;
  }
  throw new RangeError('ulid rand overflow');
}

export function ulid(now: number = Date.now()): string {
  // ★ 逻辑时钟只进不退（时钟回拨 / 溢出推进 都用这一句兜住）
  let t = Math.max(now, lastTime);
  let rand: number[];
  try {
    rand = t === lastTime ? nextRand(lastRand) : freshRand();
  } catch {
    /**
     * ★★ 溢出：同一「逻辑毫秒」里已经把 16 位 32 进制用完了（2^80 次）。
     *   处理方式是**把逻辑毫秒推进 +1** 再随机 —— 这样 id 不会静默变小。
     *   ★ 关键是 `lastTime` 与 `lastRand` 必须一起更新，只改一个就是「回退」实现。
     */
    t = lastTime + 1;
    rand = freshRand();
  }
  // ★ 两条路径最后都执行这一句（收敛，不许各写一遍）
  lastTime = t;
  lastRand = rand;

  let timeChars = '';
  let x = t;
  for (let i = 9; i >= 0; i--) {
    timeChars = ENC[x % 32] + timeChars;
    x = Math.floor(x / 32);
  }
  return timeChars + rand.map((n) => ENC[n]).join('');
}

/**
 * ★★ v0.21.12：**只给验收用**的状态注入（双下划线 = 内部 API，业务代码不许调）。
 *
 *   为什么需要它：验收要测「`ulid()` 到底有没有真调 `nextRand()`」，
 *   而 `lastTime` / `lastRand` 是模块私有的，外面驱不动。
 *
 *   ★ 必须**同时设** `lastTime` 与 `lastRand`（只设一半，测试会串到下一个用例）。
 *   ★ 返回 `restore()`：验收跑完调一次，把原始状态还回去，别污染同进程里的后续用例。
 */
export function __setUlidStateForTest(state: { now: number; rand: number[] }): () => void {
  const prevTime = lastTime;
  const prevRand = lastRand;
  lastTime = state.now;
  lastRand = state.rand.slice();
  return () => {
    lastTime = prevTime;
    lastRand = prevRand;
  };
}

export function ulidTime(id: string): number {
  let t = 0;
  for (let i = 0; i < 10; i++) t = t * 32 + ENC.indexOf(id[i] as string);
  return t;
}

export { randomChars };
