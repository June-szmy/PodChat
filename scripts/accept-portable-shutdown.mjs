import './lib/isolate.mjs';

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_SERVER = path.join(ROOT, 'dist', 'server.js');
const LAUNCHER_SRC = path.join(ROOT, 'scripts', 'portable', 'launcher.mjs');
const RUN_DIR = path.join(ROOT, 'tmp', `accept-portable-shutdown-${Date.now()}-${process.pid}`);
fs.mkdirSync(RUN_DIR, { recursive: true });

let passed = 0;
let failed = 0;
const children = new Set();

function ok(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`[OK] ${name}`);
  } else {
    failed++;
    console.error(`[NG] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function rawHttp({ port, method = 'GET', path: reqPath, headers = {}, body = null, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* non-json */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout ${method} ${reqPath}`));
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function apiJson(port, reqPath, { method = 'GET', body, headers = {} } = {}) {
  const hdrs = { ...headers };
  let payload = null;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    hdrs['Content-Type'] = 'application/json';
    hdrs['Content-Length'] = String(Buffer.byteLength(payload));
  }
  return rawHttp({ port, method, path: reqPath, headers: hdrs, body: payload });
}

function waitForExit(child, timeoutMs = 12_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode, timedOut: false });
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish({ code: null, signal: null, timedOut: true }), timeoutMs);
    child.once('exit', (code, signal) => finish({ code, signal, timedOut: false }));
  });
}

async function startServer(name, { dataDir, port, extraEnv = {} } = {}) {
  const dir = dataDir ?? path.join(RUN_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  const p = port ?? (await getFreePort());
  const child = spawn(process.execPath, [DIST_SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: dir,
      PORT: String(p),
      PODCHAT_TEST: '1',
      NODE_ENV: 'test',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.add(child);
  const logs = { out: '', err: '' };
  child.stdout.on('data', (d) => (logs.out += d.toString('utf8')));
  child.stderr.on('data', (d) => (logs.err += d.toString('utf8')));
  child.once('exit', () => children.delete(child));

  const runtimePath = path.join(dir, '.runtime.json');
  const deadline = Date.now() + 20_000;
  let rt = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server ${name} exited early (${child.exitCode}): ${logs.err || logs.out}`);
    }
    if (fs.existsSync(runtimePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
        if (parsed?.port && parsed?.shutdownToken) {
          const h = await rawHttp({ port: parsed.port, path: '/api/health', timeoutMs: 1_000 }).catch(() => null);
          if (h?.status === 200 && h.json?.ok) {
            rt = parsed;
            break;
          }
        }
      } catch {
        /* still writing */
      }
    }
    await delay(100);
  }
  if (!rt) {
    throw new Error(`Server ${name} failed to start within 20s: ${logs.err || logs.out}`);
  }
  return { child, dir, port: rt.port, rt, runtimePath, logs };
}

function walSize(dir) {
  const wal = path.join(dir, 'app.db-wal');
  if (!fs.existsSync(wal)) return 0;
  try {
    return fs.statSync(wal).size;
  } catch {
    return 0;
  }
}

async function unlockServer(port, passphrase = 'portable-phase2-pass') {
  const res = await apiJson(port, '/api/unlock', { method: 'POST', body: { passphrase } });
  if (res.status !== 200) {
    throw new Error(`unlock failed: ${res.status} ${res.text}`);
  }
  return res.json;
}

async function ensureMockAgent(port) {
  const agentsRes = await apiJson(port, '/api/agents');
  const agentList = Array.isArray(agentsRes.json) ? agentsRes.json : (agentsRes.json?.agents ?? []);
  const provRes = await apiJson(port, '/api/providers');
  const provList = Array.isArray(provRes.json) ? provRes.json : (provRes.json?.providers ?? []);
  const mockProv = provList.find((p) => p.kind === 'mock' || p.id === 'mock' || p.id === 'p_mock');
  const mockPid = mockProv?.id ?? 'mock';
  let mockAgent = agentList.find(
    (a) =>
      a.kind !== 'external' &&
      (a.provider_id === mockPid || a.providerId === mockPid || a.provider_id === 'mock' || a.provider_id === 'p_mock'),
  );
  if (!mockAgent) {
    const created = await apiJson(port, '/api/agents', {
      method: 'POST',
      body: {
        name: 'MockBot',
        handle: 'mockbot',
        persona: 'Test mock bot for graceful shutdown acceptance.',
        provider_id: mockPid,
        model_id: 'mock-fast',
      },
    });
    if (created.status !== 200 && created.status !== 201) {
      throw new Error(`create mockAgent failed: ${created.status} ${created.text}`);
    }
    mockAgent = created.json?.agent ?? created.json;
  }
  if (!mockAgent?.id || !mockAgent?.handle) {
    throw new Error(`failed to resolve mockAgent: ${JSON.stringify(mockAgent)}`);
  }
  return mockAgent;
}

async function shutdownServer(port, token) {
  return rawHttp({
    port,
    method: 'POST',
    path: '/api/shutdown',
    headers: {
      'X-PodChat-Shutdown-Token': token,
      'Content-Length': '0',
    },
  });
}

function createPortableStage(stageDir) {
  fs.mkdirSync(stageDir, { recursive: true });
  fs.copyFileSync(LAUNCHER_SRC, path.join(stageDir, 'launcher.mjs'));
  fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify({ name: 'podchat-stage', type: 'module' }), 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(stageDir, 'node.exe'), '', 'utf8');
  }
  fs.symlinkSync(path.join(ROOT, 'dist'), path.join(stageDir, 'dist'), 'junction');
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(stageDir, 'node_modules'), 'junction');
}

function runLauncher(stageDir, args = [], extraEnv = {}) {
  const env = { ...process.env, PODCHAT_TEST: '1', PODCHAT_NO_BROWSER: '1', ...extraEnv };
  delete env.DATA_DIR;
  const child = spawn(process.execPath, [path.join(stageDir, 'launcher.mjs'), ...args], {
    cwd: stageDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.add(child);
  const logs = { out: '', err: '' };
  child.stdout.on('data', (d) => (logs.out += d.toString('utf8')));
  child.stderr.on('data', (d) => (logs.err += d.toString('utf8')));
  child.once('exit', () => children.delete(child));
  return { child, logs };
}

async function main() {
  if (!fs.existsSync(DIST_SERVER)) {
    throw new Error('dist/server.js not found; run npm run build first');
  }

  console.log('\n[Group 1] Triple security gate & zero token leak');
  {
    const srv = await startServer('g1-security');
    const token = srv.rt.shutdownToken;
    ok('shutdownToken is 64-char hex', typeof token === 'string' && /^[0-9a-f]{64}$/.test(token));

    const healthRes = await rawHttp({ port: srv.port, path: '/api/health' });
    const bootRes = await rawHttp({ port: srv.port, path: '/api/bootstrap' });
    ok('/api/health does not leak shutdownToken', !healthRes.text.includes(token));
    ok('/api/bootstrap does not leak shutdownToken', !bootRes.text.includes(token));

    const rXff = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        'X-Forwarded-For': '1.2.3.4',
        'X-PodChat-Shutdown-Token': token,
        'Content-Length': '0',
      },
    });
    ok('X-Forwarded-For rejected with 403 LOCAL_ONLY', rXff.status === 403 && rXff.json?.error === 'LOCAL_ONLY', `${rXff.status} ${rXff.text}`);

    const rHost = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        Host: 'evil.example:1234',
        'X-PodChat-Shutdown-Token': token,
        'Content-Length': '0',
      },
    });
    ok('non-loopback Host rejected with 403 LOCAL_ONLY', rHost.status === 403 && rHost.json?.error === 'LOCAL_ONLY', `${rHost.status} ${rHost.text}`);

    const rOrigin = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        Origin: 'https://evil.example',
        'X-PodChat-Shutdown-Token': token,
        'Content-Length': '0',
      },
    });
    ok('Origin header rejected with 403 FORBIDDEN_ORIGIN', rOrigin.status === 403 && rOrigin.json?.error === 'FORBIDDEN_ORIGIN', `${rOrigin.status} ${rOrigin.text}`);

    const rMissing = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/shutdown',
      headers: { 'Content-Length': '0' },
    });
    ok('missing token rejected with 403 INVALID_SHUTDOWN_TOKEN', rMissing.status === 403 && rMissing.json?.error === 'INVALID_SHUTDOWN_TOKEN', `${rMissing.status} ${rMissing.text}`);

    const rWrong = await rawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/shutdown',
      headers: {
        'X-PodChat-Shutdown-Token': '0'.repeat(64),
        'Content-Length': '0',
      },
    });
    ok('wrong token rejected with 403 INVALID_SHUTDOWN_TOKEN', rWrong.status === 403 && rWrong.json?.error === 'INVALID_SHUTDOWN_TOKEN', `${rWrong.status} ${rWrong.text}`);

    console.log('\n[Group 2] Concurrent 3-way valid shutdown (single-flight)');
    const [s1, s2, s3] = await Promise.all([
      shutdownServer(srv.port, token),
      shutdownServer(srv.port, token),
      shutdownServer(srv.port, token),
    ]);
    ok(
      '3 concurrent POST /api/shutdown all return 202',
      [s1, s2, s3].every((r) => r.status === 202 && r.json?.ok === true && r.json?.shuttingDown === true),
      `${s1.status}/${s2.status}/${s3.status}`,
    );
    const exit = await waitForExit(srv.child, 8_000);
    ok('single-flight shutdown exits cleanly with code 0', !exit.timedOut && exit.code === 0, JSON.stringify(exit));
  }

  console.log('\n[Group 3] Drain-then-abort & non-blocking long-poll release');
  {
    const srv = await startServer('g3-drain');
    await unlockServer(srv.port);

    // Enable external channel and create an external agent + API key
    const chCfg = await apiJson(srv.port, '/api/external/channel', { method: 'PUT', body: { enabled: true } });
    if (chCfg.status !== 200) throw new Error(`enable ext channel failed: ${chCfg.status} ${chCfg.text}`);

    const extAgentRes = await apiJson(srv.port, '/api/agents', {
      method: 'POST',
      body: { name: 'ExtWatcher', handle: 'extwatch', kind: 'external' },
    });
    if (extAgentRes.status !== 200 && extAgentRes.status !== 201) {
      throw new Error(`create ext agent failed: ${extAgentRes.status} ${extAgentRes.text}`);
    }
    const extAgent = extAgentRes.json;

    const keyRes = await apiJson(srv.port, '/api/external/keys', {
      method: 'POST',
      body: { agentId: extAgent.id, name: 'shutdown-test-key' },
    });
    if (keyRes.status !== 200 && keyRes.status !== 201) {
      throw new Error(`issue ext key failed: ${keyRes.status} ${keyRes.text}`);
    }
    const extSecret = keyRes.json.secret;

    const mockAgent = await ensureMockAgent(srv.port);

    const drainChatRes = await apiJson(srv.port, '/api/chats', {
      method: 'POST',
      body: {
        kind: 'group',
        title: 'Drain Test Group',
        members: [mockAgent.id],
        rules: { gate_mode: 'off', agent_can_pass: false },
      },
    });
    const chatId = drainChatRes.json.id;

    // Dedicated quiet chat for holding long-poll endpoints genuinely blocked until shutdown
    const waitChatCreate = await apiJson(srv.port, '/api/chats', {
      method: 'POST',
      body: {
        kind: 'group',
        title: 'Long-Poll Hold Group',
        members: [extAgent.id],
        rules: { gate_mode: 'off', agent_can_pass: false },
      },
    });
    const waitChatId = waitChatCreate.json.id;

    // Hold both long-poll endpoints (25s timeout) genuinely idle until shutdown interrupts them
    const extHeaders = { Authorization: `Bearer ${extSecret}` };
    const waitChatP = rawHttp({
      port: srv.port,
      path: `/api/ext/chats/${encodeURIComponent(waitChatId)}/wait?since=0&timeoutSec=25`,
      headers: extHeaders,
      timeoutMs: 10_000,
    });
    const waitEventsP = rawHttp({
      port: srv.port,
      path: `/api/ext/events/wait?cursors=${encodeURIComponent(`${waitChatId}:0`)}&timeoutSec=25`,
      headers: extHeaders,
      timeoutMs: 10_000,
    });
    await delay(150);

    // Script a ~500ms mock turn and send a user message targeting the mock agent
    await apiJson(srv.port, '/api/__mock__/script', {
      method: 'POST',
      body: { text: 'DRAIN_SURVIVED_OK', delayMs: 500, usage: { tokens_in: 50, tokens_out: 25 } },
    });
    const sendRes = await apiJson(srv.port, `/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: { text: `@${mockAgent.handle} please reply` },
    });
    if (sendRes.status !== 200 && sendRes.status !== 201) {
      throw new Error(`send message failed: ${sendRes.status} ${sendRes.text}`);
    }
    await delay(120);

    const t0 = Date.now();
    const shutRes = await shutdownServer(srv.port, srv.rt.shutdownToken);
    ok('drain shutdown accepted with 202', shutRes.status === 202);

    // New normal API request during shutdown must get 503 SHUTTING_DOWN
    const duringRes = await rawHttp({ port: srv.port, path: '/api/chats' }).catch((e) => ({ error: e.message }));
    ok(
      'normal API returns 503 SHUTTING_DOWN during drain',
      duringRes.status === 503 && duringRes.json?.error === 'SHUTTING_DOWN',
      `${duringRes.status} ${duringRes.text || duringRes.error}`,
    );

    const [waitChatRes, waitEventsRes] = await Promise.all([waitChatP, waitEventsP]);
    ok(
      '/api/ext/chats/:id/wait wakes with reason=interrupted',
      waitChatRes.status === 200 && waitChatRes.json?.reason === 'interrupted',
      `${waitChatRes.status} ${waitChatRes.text}`,
    );
    ok(
      '/api/ext/events/wait wakes with reason=interrupted',
      waitEventsRes.status === 200 && waitEventsRes.json?.reason === 'interrupted',
      `${waitEventsRes.status} ${waitEventsRes.text}`,
    );

    const exit = await waitForExit(srv.child, 8_000);
    const elapsed = Date.now() - t0;
    ok(`drain shutdown exited cleanly in ${elapsed}ms (< 5000ms)`, !exit.timedOut && exit.code === 0 && elapsed < 5_000, JSON.stringify(exit));
    ok('WAL truncated to 0 after drain shutdown', walSize(srv.dir) === 0, `walSize=${walSize(srv.dir)}`);

    // Verify in-flight mock turn completed and persisted to messages + cost_ledger
    const db = new DatabaseSync(path.join(srv.dir, 'app.db'), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT body_json, status FROM messages WHERE chat_id = ? AND sender_kind = 'agent' ORDER BY seq DESC LIMIT 1")
        .get(chatId);
      ok(
        'in-flight mock turn finished and persisted to messages',
        Boolean(row && String(row.body_json).includes('DRAIN_SURVIVED_OK') && row.status === 'done'),
        JSON.stringify(row),
      );
      const costRow = db
        .prepare('SELECT count(*) AS cnt FROM cost_ledger WHERE chat_id = ?')
        .get(chatId);
      ok(
        'in-flight mock turn persisted cost_ledger entry before exit',
        Number(costRow?.cnt) >= 1,
        JSON.stringify(costRow),
      );
    } finally {
      db.close();
    }
  }

  console.log('\n[Group 4] Idle shutdown WAL truncation & standalone app.db copy');
  {
    const srv = await startServer('g4-wal-truncate');
    await unlockServer(srv.port);

    const mockAgent = await ensureMockAgent(srv.port);
    const chatRes = await apiJson(srv.port, '/api/chats', {
      method: 'POST',
      body: {
        kind: 'dm',
        title: 'WAL Truncate Test',
        members: [mockAgent.id],
        rules: { gate_mode: 'off', agent_can_pass: true },
      },
    });
    const chatId = chatRes.json.id;

    for (let i = 1; i <= 20; i++) {
      await apiJson(srv.port, '/api/__mock__/script', { method: 'POST', body: { pass: true } });
      const r = await apiJson(srv.port, `/api/chats/${chatId}/messages`, {
        method: 'POST',
        body: { text: `wal-test-message-${i}` },
      });
      if (r.status !== 200 && r.status !== 201) {
        throw new Error(`write message ${i} failed: ${r.status} ${r.text}`);
      }
    }
    // Wait briefly for mock pass turns to settle
    await delay(300);

    const beforeWal = walSize(srv.dir);
    ok('app.db-wal is non-empty (> 0) before shutdown', beforeWal > 0, `beforeWal=${beforeWal}`);

    const t0 = Date.now();
    await shutdownServer(srv.port, srv.rt.shutdownToken);
    const exit = await waitForExit(srv.child, 8_000);
    ok(`idle shutdown exits 0 within 8s (${Date.now() - t0}ms)`, !exit.timedOut && exit.code === 0);
    ok('.runtime.json deleted on shutdown', !fs.existsSync(srv.runtimePath));
    ok('app.db-wal absent or 0 bytes after shutdown', walSize(srv.dir) === 0, `afterWal=${walSize(srv.dir)}`);

    // Copy ONLY app.db (no -wal/-shm) and verify all 20 user messages are intact
    const copyPath = path.join(RUN_DIR, 'g4-copied-only.db');
    fs.copyFileSync(path.join(srv.dir, 'app.db'), copyPath);
    const copyDb = new DatabaseSync(copyPath, { readOnly: true });
    try {
      const countRow = copyDb
        .prepare("SELECT count(*) AS cnt FROM messages WHERE chat_id = ? AND sender_kind = 'user' AND body_json LIKE '%wal-test-message-%'")
        .get(chatId);
      ok('copying only app.db preserves all 20 messages', Number(countRow?.cnt) === 20, `cnt=${countRow?.cnt}`);
    } finally {
      copyDb.close();
    }
  }

  console.log('\n[Group 5] WAL busy > 0 degradation');
  {
    const srv = await startServer('g5-wal-busy');
    await unlockServer(srv.port);

    // Create a few chats so WAL has dirty frames
    for (let i = 0; i < 3; i++) {
      await apiJson(srv.port, '/api/chats', { method: 'POST', body: { kind: 'group', title: `busy-${i}`, members: [] } });
    }

    // Hold an active read transaction from a second connection to force wal_checkpoint(TRUNCATE) busy > 0
    const holder = new DatabaseSync(path.join(srv.dir, 'app.db'), { readOnly: true });
    holder.exec('BEGIN; SELECT count(*) FROM chats;');
    try {
      await shutdownServer(srv.port, srv.rt.shutdownToken);
      const exit = await waitForExit(srv.child, 8_500);
      const combinedLogs = `${srv.logs.out}\n${srv.logs.err}`;
      ok('logs WAL_CHECKPOINT_BUSY when read lock held', combinedLogs.includes('WAL_CHECKPOINT_BUSY'), combinedLogs.slice(-400));
      ok('process still exits cleanly within watchdog', !exit.timedOut && exit.code === 0, JSON.stringify(exit));
    } finally {
      try {
        holder.exec('COMMIT;');
      } catch {
        /* ignore */
      }
      holder.close();
    }
  }

  console.log('\n[Group 6] launcher.mjs --stop 10s timeout gradient & graceful stop');
  {
    const launcherText = fs.readFileSync(LAUNCHER_SRC, 'utf8');
    const match = launcherText.match(/SHUTDOWN_WAIT_MS\s*=\s*([0-9_]+)/);
    const waitMs = match ? Number(match[1].replace(/_/g, '')) : 0;
    ok('launcher.mjs SHUTDOWN_WAIT_MS is 10_000 (> 8_000 watchdog)', waitMs === 10_000, `waitMs=${waitMs}`);

    const stageDir = path.join(RUN_DIR, 'g6-portable-stage');
    createPortableStage(stageDir);
    const port = await getFreePort();
    const dataDir = path.join(stageDir, 'data');
    const runtimePath = path.join(dataDir, '.runtime.json');

    const launched = runLauncher(stageDir, [], { PORT: String(port) });
    const deadline = Date.now() + 20_000;
    let rt = null;
    while (Date.now() < deadline) {
      if (launched.child.exitCode !== null) {
        throw new Error(`launcher exited early (${launched.child.exitCode}): ${launched.logs.out} ${launched.logs.err}`);
      }
      if (fs.existsSync(runtimePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
          if (parsed?.port) {
            const h = await rawHttp({ port: parsed.port, path: '/api/health', timeoutMs: 1_000 }).catch(() => null);
            if (h?.status === 200 && h.json?.ok) {
              rt = parsed;
              break;
            }
          }
        } catch {
          /* ignore */
        }
      }
      await delay(150);
    }
    if (!rt) throw new Error(`launcher failed to start: ${launched.logs.out} ${launched.logs.err}`);

    await unlockServer(rt.port);
    await apiJson(rt.port, '/api/chats', { method: 'POST', body: { kind: 'group', title: 'Launcher Stop Test', members: [] } });

    const stopper = runLauncher(stageDir, ['--stop']);
    const stopExit = await waitForExit(stopper.child, 12_000);
    const launchExit = await waitForExit(launched.child, 5_000);
    ok('launcher.mjs --stop exits 0 gracefully', !stopExit.timedOut && stopExit.code === 0, `${stopper.logs.out} ${stopper.logs.err}`);
    ok('foreground launcher exits after server stops', !launchExit.timedOut);
    ok('WAL truncated to 0 after launcher --stop', walSize(dataDir) === 0, `walSize=${walSize(dataDir)}`);
  }

  console.log('\n[Group 7] needsSetup boundaries & portable.json');
  {
    // (a) Fresh DB: needsSetup true -> after unlock false
    const srvFresh = await startServer('g7-fresh');
    const b1 = await apiJson(srvFresh.port, '/api/bootstrap');
    ok(
      'fresh DB has lock.locked === true and lock.needsSetup === true',
      b1.json?.lock?.locked === true && b1.json?.lock?.needsSetup === true,
      JSON.stringify(b1.json?.lock),
    );
    await unlockServer(srvFresh.port);
    const b2 = await apiJson(srvFresh.port, '/api/bootstrap');
    ok(
      'after unlock lock.locked === false and lock.needsSetup === false',
      b2.json?.lock?.locked === false && b2.json?.lock?.needsSetup === false,
      JSON.stringify(b2.json?.lock),
    );
    await shutdownServer(srvFresh.port, srvFresh.rt.shutdownToken);
    await waitForExit(srvFresh.child, 8_000);

    // (b) Legacy abnormal DB: salt present, sentinel absent -> needsSetup MUST be false
    const dbMut = new DatabaseSync(path.join(srvFresh.dir, 'app.db'));
    try {
      dbMut.exec("DELETE FROM settings WHERE key IN ('crypto.sentinel', 'crypto.sentinel.dek');");
    } finally {
      dbMut.close();
    }
    const srvLegacy = await startServer('g7-legacy', { dataDir: srvFresh.dir });
    const bLegacy = await apiJson(srvLegacy.port, '/api/bootstrap');
    ok(
      'DB with salt present & sentinel absent has locked=true, needsSetup=false',
      bLegacy.json?.lock?.locked === true && bLegacy.json?.lock?.needsSetup === false,
      JSON.stringify(bLegacy.json?.lock),
    );
    await shutdownServer(srvLegacy.port, srvLegacy.rt.shutdownToken);
    await waitForExit(srvLegacy.child, 8_000);

    // (c) portable.json custom relative dataDir via launcher --setup
    const stageDir = path.join(RUN_DIR, 'g7-portable-json');
    createPortableStage(stageDir);
    const setupRun = runLauncher(stageDir, ['--setup', './custom-portable-data']);
    const setupExit = await waitForExit(setupRun.child, 5_000);
    const cfgPath = path.join(stageDir, 'portable.json');
    const cfgExists = fs.existsSync(cfgPath);
    const cfgObj = cfgExists ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : null;
    ok(
      'launcher --setup writes portable.json with custom dataDir',
      !setupExit.timedOut && setupExit.code === 0 && cfgObj?.dataDir === './custom-portable-data',
      JSON.stringify(cfgObj),
    );

    const customDataDir = path.join(stageDir, 'custom-portable-data');
    const customRuntime = path.join(customDataDir, '.runtime.json');
    const port = await getFreePort();
    const launched = runLauncher(stageDir, [], { PORT: String(port) });
    const deadline = Date.now() + 20_000;
    let rt = null;
    while (Date.now() < deadline) {
      if (launched.child.exitCode !== null) {
        throw new Error(`launcher (portable.json) exited early: ${launched.logs.out} ${launched.logs.err}`);
      }
      if (fs.existsSync(customRuntime)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(customRuntime, 'utf8'));
          if (parsed?.port) {
            const h = await rawHttp({ port: parsed.port, path: '/api/health', timeoutMs: 1_000 }).catch(() => null);
            if (h?.status === 200 && h.json?.ok) {
              rt = parsed;
              break;
            }
          }
        } catch {
          /* ignore */
        }
      }
      await delay(150);
    }
    ok(
      'launcher respects portable.json relative dataDir',
      Boolean(rt && fs.existsSync(path.join(customDataDir, 'app.db'))),
      `rt=${Boolean(rt)}`,
    );

    const stopper = runLauncher(stageDir, ['--stop']);
    await waitForExit(stopper.child, 12_000);
    await waitForExit(launched.child, 5_000);
  }
}

try {
  await main();
} catch (err) {
  failed++;
  console.error('\n[FATAL]', err);
} finally {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
  await delay(200);
  try {
    fs.rmSync(RUN_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  console.log(`\n便携版二期：${passed}/${passed + failed} 通过`);
  if (failed > 0) process.exit(1);
}
