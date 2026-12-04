// 给验收套件找一个**真的能监听**的端口。
//
// 起因：2026-11-23 全量跑的时候有 6 套在 `listen` 上直接 `EACCES`（不是断言红、不是 EADDRINUSE）：
//   accept-files / accept-shared / accept-extra / accept-turn-timeout / accept-vision / accept-cost-snapshot
// 全都写死了 146xx~148xx 的端口。EACCES 在 Windows 上不是「端口被占」，而是
// 「这个端口现在不许监听」（排除区间 / 保留段 / 安全软件）。事后单独复跑同一批端口全都能绑，
// 说明**写死端口这件事本身就是脆的** —— 换台机器、重启一次、开个 Hyper-V，就可能换一批区间。
//
// 所以：让系统分配（bind 0），拿到立刻释放，再用这个端口。
// 严格说这里有一个「释放到使用」之间的窗口，但在验收里可以接受：
// 真撞了也只是这一套红一次，重跑就好；比「写死端口，撞了区域就永远红」强。
//
// ★★ 2026-11-24（v0.21.7）：**系统分配的端口也可能「不能用」—— 而且要避开两类。**
//
//   并行跑抓到两次，症状完全不同但根因一样（都是 freePort 给了一个「绑得上、fetch 不了」的号）：
//
//   ① **undici 的 forbidden port 列表**：`fetch('http://127.0.0.1:4045/...')` 直接抛
//      `TypeError: fetch failed [cause]: Error: bad port`，**根本不是网络问题**。
//      `accept-recall` 就这么红的（那次分到 4045）。
//      WHATWG fetch 规范里有一张「绝对不能连」的端口表（telnet/smtp/irc/…… 1719、1720、1723、2049、
//      3659、4045、4190、5060、6000、6665~6669……），Node 的 undici 照它拒。`net.Server.listen` 不管这张表。
//      ★ 所以「绑得上」和「能 fetch」不是同一件事 —— 这正是「两份判据只查了一张表」的又一次现场。
//
//   ② **Windows 的排除端口段**：`listen` 直接 EACCES（就是上面那段历史）。
//
//   → `freePort` 现在两种都避开：拿到的号不在 forbiddenPorts 里、且真的 `listen` 成功了才算数。
//     ★ 这样一改，「并行才红」的那两套（recall / shared）在串行下也是同一个修法生效 ——
//       不是「并行更容易撞」，是**这个 bug 一直都在**，串行只是没那么容易抽中那几个号。
import net from 'node:net';

/**
 * WHATWG fetch 规范禁止连接的端口（Node/undici 照单拒，报 `bad port`）。
 * ★ 完整表见 fetch 规范 §"bad port"；这里抄 Node 实际会拒的那些。
 *   `net` 层不管这张表，所以必须自己排。
 */
export const FORBIDDEN_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135,
  137, 138, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719,
  1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isFetchablePort(port) {
  return Number.isInteger(port) && port > 0 && port < 65536 && !FORBIDDEN_PORTS.has(port);
}

function tryListenOnce() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(null));
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * ★★ v0.24.0：**重试几次，别把 fallback 直接交出去**。
 *
 *   2026-11-30 全量并行（100 套同时起服务）时 `accept-runner-selftest` 红了：
 *   「真抽 30 个端口，一个都不在 forbidden 里 — 坏的：0,0,0,0,0」。
 *   根因：机器负载高的时候 `listen(0)` 偶尔直接 error（或分到一个 forbidden 号），
 *   老实现立刻 `resolve(fallback)` —— fallback 是 0，调用方拿到 0 就等于「没有端口」。
 *   ★ 这不是「并行才有的 bug」，只是串行时不容易撞上；重试才是对的：
 *     单次失败是正常的，**连续 20 次都拿不到**才说明环境真有问题（这时才回 fallback）。
 */
export async function freePort(fallback = 0, attempts = 20) {
  for (let i = 0; i < attempts; i++) {
    const port = await tryListenOnce();
    if (isFetchablePort(port)) return port;
  }
  return fallback;
}

/**
 * 一次要两个（服务 + 假端点）时用：保证两个不同、且**两个都能 fetch**。
 * ★ 以前只判「b !== a」，现在还要判 forbidden —— 否则两个都合法不同、但其中一个 fetch 不了。
 */
export async function freePortPair() {
  for (;;) {
    const a = await freePort(0);
    if (!isFetchablePort(a)) continue;
    const b = await freePort(0);
    if (b !== a && isFetchablePort(b)) return [a, b];
  }
}
