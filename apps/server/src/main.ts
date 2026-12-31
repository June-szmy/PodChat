// 启动入口：数据目录、迁移、reconcile、端口探测、静态资源、WS
//
// Created by Zhili
// Executive Produced by June
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { appRoot, DEFAULT_PORT, ensureDirs, HOST } from './config.js';
import { APP_VERSION as VERSION } from './version.js';
import { checkpointAndCloseDb, getDb, migrate } from './db/index.js';
import { initRulesEpoch, reconcileStale } from './core/repo.js';
import { buildFastify } from './api/app.js';
import { registerRoutes } from './api/routes.js';
import { attachWs, closeWs, rejectNewWs } from './api/ws.js';
import { stopExtSweepers } from './api/ext.js';
import { notifyExtShutdown } from './core/ext-events.js';
import { abortAllActiveChats, drainInflightActivity, markOrchestratorShuttingDown } from './core/orchestrator.js';
import { seedIfEmpty } from './core/seed.js';
import { keyring } from './crypto/envelope.js';
import { autoUnlockCandidates, unlockAuto } from './crypto/vault.js';
import { getSetting } from './core/repo.js';
import { readAutolockMinutes, shouldAutoLock } from './core/autolock.js';
import { activateLan, lanUrls, localIPv4, readLanConfig } from './core/lan.js';
import { logOutboundStartupStatus, resetOutboundProxyAgents } from './core/outbound.js';
import { installProxyResolver } from './core/proxy-config.js';
import { initExtMedia } from './core/ext-media.js';

/** ★ v0.21.21：版本号必须和 package.json 的 ersion 一致（发布脚本读它写 SHA256SUMS 旁边的说明） */

const startedAt = Date.now();
/**
 * ★★ v1.9.3（C10）：进程实例标识。写进 `.runtime.json`、随 `/api/health` 下发。
 *   用来回答「这个端口上应答的到底是哪一个进程」—— 同端口双实例（0.0.0.0 + 127.0.0.1）
 *   能并存，光靠 pid 之外的「端口有应答」会把两个实例当成一个。
 */
const instanceId = randomUUID();

function log(...args: unknown[]): void {
  // eslint-disable-next-line no-console
  console.log(...args);
}

/**
 * ★★ v1.9.3（C10）：同端口双实例 —— 「启动时探自己端口」这条**不管用**，所以没写。
 *
 *   A 绑 `0.0.0.0:PORT`、B 再绑 `127.0.0.1:PORT`，两边都成功；而**B 自己 fetch 127.0.0.1
 *   打回的是 B 自己的 pid**（自己连自己的绑定点），别的进程去探才拿到真实应答方。
 *   所以进程内自探永远是「一切正常」，写进代码只会是死代码。
 *
 *   真正的防线在**选端口**那一步：`portAnswers()` 先连一下再绑（见 `findFreePort`），
 *   有人应答就顺延 —— 第二个实例根本不会和第一个并存。
 *   另两道兜底：`/api/health` 报身份（启动器比「记录的那个」与「应答的那个」），
 *   以及启动器 `--stop` 只收自己数据目录里的实例。
 */

function bigBanner(url: string, extra: string[] = []): void {
  const lines = ['', '='.repeat(64), `  PodChat v${VERSION} 已启动`, `  →  ${url}`, ...extra.map((e) => `     ${e}`), '='.repeat(64), ''];
  // eslint-disable-next-line no-console
  console.log(lines.join('\n'));
}

/**
 * ★★ v1.9.3（C10）：端口「有人应答吗」—— **先连一下**，再谈绑定。
 *
 *   只靠「试着 bind」判占用在 Windows 上会漏：`0.0.0.0:P` 与 `127.0.0.1:P` **能同时 bind 成功**
 *   （`tmp/probe-dualbind-wild.mjs` / `probe-dualbind-third.mjs`）。于是第二个实例以为端口空着、
 *   绑上去之后：**新连接**打到它（具体地址优先），**已建立的连接**继续留在原来那个 ——
 *   同一个人两个页面能看到两份数据，谁都察觉不到。
 *
 *   连一下是唯一能把这种「通配 + 具体」形态算成「占用」的判据：有人应答就跳过这个端口，
 *   第二个实例自然顺延到下一个（和端点手工指定端口时的行为一致）。
 */
function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (busy: boolean) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(busy);
    };
    sock.setTimeout(300, () => done(false)); // 连上了但没人 accept / 超时：按「没人应答」处理
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false)); // ECONNREFUSED = 这个端口没人听
  });
}

async function findFreePort(start: number, attempts = 20, host = HOST): Promise<number> {
  for (let i = 0; i < attempts; i++) {
    const port = start + i;
    if (await portAnswers(port)) continue;
    const free = await new Promise<boolean>((resolve) => {
      const srv = http.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(port, host);
    });
    if (free) return port;
  }
  throw new Error(`端口 ${start}~${start + attempts - 1} 都被占用`);
}

/**
 * 自动模式：读 configHome/master.key 直接解锁。
 *
 * ★★ v0.21.4：**不再「拿到文件就当解开了」**。
 *   出事那次 `crypto.mode=auto`，可库里的 provider key 是用口令包的 ——
 *   旧实现不校验就直接 setKek，keyring 显示已解锁，实际每条 key 都解不开，
 *   用户看到的是「provider 配置不可用」。现在交给 `unlockAuto()` 用哨兵判：
 *   对不上就退回口令模式并说清楚，而不是假装成功。
 */
function maybeAutoUnlock(): void {
  const mode = getSetting('crypto.mode')?.plain;
  if (mode !== 'auto') return;
  const keys = autoUnlockCandidates({ ensure: false });
  if (keys.length === 0) {
    log('[crypto] 自动模式，但 configHome 里没有 master.key —— 保持锁定，请用口令解锁');
    return;
  }
  const r = unlockAuto(keys[0]!);
  if (r.ok) log('[crypto] 自动模式已解锁（master.key 来自 configHome，不在 data/ 内）');
  else log(`[crypto] 自动解锁失败：${r.reason}`);
}

async function main(): Promise<void> {
  const dirs = ensureDirs();
  log(`[boot] data dir: ${dirs.data}`);

  const db = getDb();
  migrate(db);
  initRulesEpoch();
  log(`[boot] schema ok`);

  // ★ 启动 reconcile：streaming/queued → interrupted（P0 硬门槛）
  const fixed = reconcileStale();
  if (fixed > 0) log(`[boot] reconcile: ${fixed} 条未完成消息 → interrupted`);

  try {
    initExtMedia();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[ext-media] init failed:', err);
  }

  maybeAutoUnlock();
  await seedIfEmpty();
  // R3b：DB 代理策略只装一个稳定 resolver（每次调用现读 current snapshot）
  installProxyResolver();

  /**
   * ★ v0.19：清理「指向不存在 agent」的省电档 key（幂等）。
   *   便携包恢复 / 手工改库之后 agentId 可能变；读时虽然会忽略，但留着只会越积越多。
   */
  try {
    const { pruneOrphanAltModels } = await import('./core/modeltier.js');
    const n = pruneOrphanAltModels();
    if (n > 0) log(`[boot] 模型档位：清掉 ${n} 条孤儿省电档`);
  } catch (e) {
    log(`[boot] 模型档位清理跳过：${(e as Error).message}`);
  }

  /**
   * ★ v0.15.0：给存量 agent 回填发布名（幂等）。
   *   分配点在「agent 创建时」，但升级上来的库没有映射行 —— 不回填的话静态段渲染不出
   *   发布路径，而写权限闸只放行冻结名（评审二轮第 1 条）。回填走同一个分配器：
   *   磁盘 ∪ 映射查重、同步写。
   */
  try {
    const { backfillPublishDirs, publishRootIsFile } = await import('./core/publish.js');
    const { listAgents } = await import('./core/repo.js');
    const n = backfillPublishDirs(listAgents().map((a) => ({ id: a.id, handle: a.handle, created_at: a.created_at })));
    if (n > 0) log(`[boot] 发布区：给 ${n} 个存量 agent 补了发布名`);
    if (publishRootIsFile()) log('[boot] 发布区：shared/agents 被一个同名文件占住了，agent 写不进去（设置 → 共享区 删掉它）');
  } catch (e) {
    log(`[boot] 发布区回填跳过：${(e as Error).message}`);
  }

  /**
   * ★ v0.14（DESIGN v0.14 §8.2）：文件索引的**启动扫描**。
   *
   *   为什么必须有它：v0.14 唯一的「公开文件」入口就是老大往 `data\files\shared\` 拖文件 ——
   *   没有上传事件、没有 watcher。不扫的话，拖进去的文件**永远搜不到**。
   *   这是纯懒判定的兜底（mtime+size 变了才重索引），不引入文件监听。
   */
  try {
    const { sweepDisk } = await import('./core/files.js');
    const { sweepFileIndex, sweepExtraRoots } = await import('./core/fileindex.js');
    const { readExtraRoots } = await import('./core/extrapaths.js');
    const { listAgents } = await import('./core/repo.js');
    const ids = listAgents().map((a) => a.id);
    const disk = sweepDisk(ids);
    const idx = sweepFileIndex(ids);
    // ★ v0.14.6：用户挂的额外只读区也要进索引（否则「读得到搜不到」）
    const ex = sweepExtraRoots(readExtraRoots());
    if (disk.tmp > 0 || disk.purged > 0) log(`[boot] 文件清理：${disk.tmp} 个 .tmp、${disk.purged} 个超龄回收站文件`);
    if (idx.indexed > 0 || idx.removed > 0) log(`[boot] 文件索引：扫了 ${idx.scanned} 个，补索引 ${idx.indexed}，摘掉 ${idx.removed}`);
    if (ex.indexed > 0 || ex.removed > 0) log(`[boot] 额外只读区：扫了 ${ex.scanned} 个，补索引 ${ex.indexed}，摘掉 ${ex.removed}`);
  } catch (e) {
    // 文件功能坏了不该让服务起不来
    log(`[boot] 文件扫描跳过：${(e as Error).message}`);
  }

  /**
   * ★ 局域网模式（DESIGN §11.3 / §25）：绑哪个地址只看**启动时**这一眼。
   *
   *   三种情况：
   *     PODCHAT_LAN_STRICT_LOOPBACK=1 —— 只给验收用：仍绑回环，但连回环也要求令牌
   *     lan.enabled = 1              —— 绑 0.0.0.0，强制令牌
   *     其它                          —— 绑回环，跟以前一模一样
   *
   *   开关改了要重启 —— 因为 Fastify 的 listen 已经发生，改库影响不到这一轮。
   *   所以设置页那句「改完需要重启」是真的，不是偷懒。
   */
  const strictLoop = process.env.PODCHAT_LAN_STRICT_LOOPBACK === '1';
  const lanCfg = readLanConfig();
  const useLan = lanCfg.enabled && !strictLoop;
  const bindHost = process.env.HOST || (useLan ? '0.0.0.0' : '127.0.0.1');
  const binding: 'loopback' | 'lan' = bindHost === '0.0.0.0' || bindHost === '::' ? 'lan' : 'loopback';
  activateLan(binding, lanCfg.token, strictLoop);

  const port = await findFreePort(DEFAULT_PORT, 20, bindHost);
  logOutboundStartupStatus();
  const shutdownToken = randomBytes(32).toString('hex');
  const runtimeFile = path.join(dirs.data, '.runtime.json');
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  let autolockTimer: ReturnType<typeof setInterval> | null = null;
  const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const app = buildFastify(port, { isShuttingDown: () => shuttingDown });

  const gracefulShutdown = (reason: string): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    const shutdownStartedAt = Date.now();
    shutdownPromise = (async () => {
      const watchdog = setTimeout(() => {
        // eslint-disable-next-line no-console
        console.error(`[shutdown] hard watchdog (8000ms) fired during ${reason}`);
        try {
          fs.rmSync(runtimeFile, { force: true });
        } catch {
          /* ignore */
        }
        process.exit(1);
      }, 8_000);
      watchdog.unref?.();

      try {
        log(`\n[shutdown] ${reason}`);
        // 1) 拒新请求(503) 与新 WS 升级
        shuttingDown = true;
        rejectNewWs();

        // 2) 立即释放在途外部长轮询并停后台定时器
        notifyExtShutdown();
        if (autolockTimer) {
          clearInterval(autolockTimer);
          autolockTimer = null;
        }
        stopExtSweepers();

        // 3) 限时 2s 排空在途回合落库与 cost_ledger；超时仍有剩余才强停并再短等 300ms 收尾
        markOrchestratorShuttingDown(true);
        const drained = await drainInflightActivity(2_000);
        if (!drained.drained) {
          abortAllActiveChats();
          await drainInflightActivity(300);
        }

        // 4) 主动关闭并强断全部前端 WS 连接
        closeWs();

        // 空闲 API 触发停机时给当前与并发到达的 202 响应留极短 flush 窗口，避免 app.close/process.exit 抢先重置 TCP
        if (reason === 'api_shutdown') {
          const flushRemain = 120 - (Date.now() - shutdownStartedAt);
          if (flushRemain > 0) await delay(flushRemain);
        }

        // 5) 关闭监听端口与收尾短响应（带 2s 上限防止半开连接饿死 WAL checkpoint）
        await Promise.race([app.close().catch(() => undefined), delay(2_000)]);

        // 6) WAL checkpoint(TRUNCATE) + 关闭 SQLite
        await checkpointAndCloseDb();

        // 7) 删除 .runtime.json → 干净退出
        try {
          fs.rmSync(runtimeFile, { force: true });
        } catch {
          /* 删不掉就算了，启动器会校验 pid */
        }
        clearTimeout(watchdog);
        process.exit(0);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[shutdown] error:', err);
        try {
          fs.rmSync(runtimeFile, { force: true });
        } catch {
          /* ignore */
        }
        clearTimeout(watchdog);
        process.exit(1);
      }
    })();
    return shutdownPromise;
  };

  registerRoutes(app, {
    version: VERSION,
    startedAt,
    port,
    instanceId,
    shutdownToken,
    requestShutdown: (r) => {
      void gracefulShutdown(r);
    },
    isShuttingDown: () => shuttingDown,
  });

  await app.listen({ port, host: bindHost });
  const raw = app.server as http.Server;
  const localOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (binding === 'lan') for (const ip of localIPv4()) localOrigins.push(`http://${ip}:${port}`);
  attachWs(raw, localOrigins);

  const url = `http://127.0.0.1:${port}`;
  const extra: string[] = [];
  if (port !== DEFAULT_PORT) extra.push(`★ 端口 ${DEFAULT_PORT} 被占，已顺延到 ${port}`);
  if (binding === 'lan') {
    extra.push('⚠ 已暴露到局域网：只有带令牌的地址能用，别把这个端口映射到公网');
    for (const u of lanUrls(port, lanCfg.token)) extra.push(`  ${u}`);
    if (localIPv4().length === 0) extra.push('  （没探到局域网 IPv4 地址，可能没连网）');
  }
  bigBanner(url, extra);
  /**
   * ★ v0.16：写 `<data>/.runtime.json`。
   *
   *   便携包要回答三个问题：**服务起来没有、在哪个端口、PID 是多少**。
   *   以前只有控制台大字打 URL —— 启动器（另一个进程）读不到，只能用「猜端口 + 试探」，
   *   而端口被占会自动顺延，猜出来的结果就是「浏览器打开了别人的服务」。
   *
   *   ★ 先删后写：崩溃留下的旧文件不能冒充这一轮（启动器还会校验 pid 是否活着）。
   *   ★ 只是**辅助信息**：启动器读到端口后仍然要打一次 `/api/health` 确认，
   *     不能只信文件（文件可以骗人，进程不会）。
   */
  try {
    fs.rmSync(runtimeFile, { force: true });
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ port, pid: process.pid, instanceId, startedAt, url, appRoot: appRoot(), version: VERSION, shutdownToken }, null, 2),
      'utf8',
    );
  } catch (e) {
    log(`[boot] 写 .runtime.json 失败（不影响使用）：${(e as Error).message}`);
  }
  /**
   * ★★ v1.9.3（C10）：同端口双实例的判据在这里**不做**（见下面的实测记录）。
   *
   *   实测（`accept-instance-id`）：A 绑 `0.0.0.0:PORT`、B 再绑 `127.0.0.1:PORT`，两边都成功；
   *   而 **B 自己 fetch 127.0.0.1 打回自己的 pid**（自己连自己的绑定点），别的进程去探才拿到 A。
   *   所以「启动时探一下自己端口」这条路**永远探不出双实例**，写进代码只会是死代码；
   *   判据放在启动器（它是**另一个进程**，探得到真实应答方），见 `scripts/portable/launcher.mjs`。
   */
  if (keyring.locked) log('[crypto] 当前锁定（口令模式）：请在页面输入口令解锁，provider key 才能解密使用');

  // 空闲自动锁（v0.14.9：分钟级设置项，0 = 从不上锁）
  // ★ 每 60 秒看一眼，**设置现读** —— 改完不用重启；锁的时候日志写实际档位。
  autolockTimer = setInterval(() => {
    const minutes = readAutolockMinutes();
    if (!shouldAutoLock({ locked: keyring.locked, mode: keyring.unlockMode, idleMs: keyring.idleMs(), minutes })) return;
    keyring.lock();
    resetOutboundProxyAgents();
    log(minutes === 0 ? '[crypto] 已锁定（手动）' : `[crypto] 空闲 ${minutes} 分钟，已自动锁定`);
  }, 60_000);
  autolockTimer.unref();

  // 静态资源路径打印（调试用）
  const webDist = path.join(appRoot(), 'dist', 'web');
  if (fs.existsSync(webDist)) log(`[boot] web dist: ${webDist}`);
  else log(`[boot] web dist 不存在（开发期走 vite dev）: ${webDist}`);

  process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('[fatal]', e);
  process.exit(1);
});
