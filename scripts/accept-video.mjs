import { useDataDir, assertIsolated } from './lib/isolate.mjs';
// v1.22.0（六月拍板 1A / 2A / 3A / 4A / 5B）全量验收套件：28 项硬断言
//
// 覆盖范围（DESIGN §5 全量 28 项：一期 16 项 + 二期 12 项）：
//   A-01~A-05：Schema v16、模型元数据、4 档模式引擎与预检接口
//   B-01~B-05：流式上传、显式魔数状态机与 Range 206 / 416
//   C-01~C-05：多 Adapter 视频序列化、Gemini Files API 单飞上传/轮询/安全边界与 prune 清理
//   D-01~D-05：方案 1A 原生视频分流+404自愈、关键帧 12 MiB 预算墙、四列缓存、原子日预算与异步 VLM 队列
//   E-01~E-04：独立 VIDEO_TOOLS、view_video 权限/短码歧义、滑出 L1 引导与共享 12 MiB 墙去重
//   F-01~F-04：出站 AST 守卫、路由/21工具/CONFIG 基线、双端 attachments 防漂与设置页/dist 守卫
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-video.mjs
//
// Created by Zhili
// Executive Produced by June
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'tmp', 'accept-video');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();
process.env.PODCHAT_MOCK_CHUNK_MS = '0';
process.env.PODCHAT_MOCK_DELAY_MS = '0';

import { dataDir, ensureDirs } from '../apps/server/src/config.ts';
import { closeDb, getDb, migrate, openDb } from '../apps/server/src/db/index.ts';
import { encryptSecret, keyring } from '../apps/server/src/crypto/envelope.ts';
import * as repo from '../apps/server/src/core/repo.ts';
import { listPrices, purposeOf, recordCost, upsertPrice } from '../apps/server/src/core/cost.ts';
import { getModelMeta, isKnownVideoModel } from '../apps/server/src/core/modeltier.ts';
import { resolveVideoMode } from '../apps/server/src/core/videomode.ts';
import {
  DEFAULT_VIDEO,
  describeVideoOne,
  setVideoRecordCostForTest,
  setVideoVlmRunnerForTest,
  waitForVideoQueueIdle,
} from '../apps/server/src/core/video.ts';
import {
  HARD_INLINE_VIDEO_BASE64_CAP,
  applyTurnVideo,
  base64BytesOf,
  collectWindowVideos,
  diffOutOfContextVideos,
  downgradeInlineVideosToKeyframes,
  maxInlineVideoBase64Bytes,
  outOfContextVideoPlaceholder,
  planInlineVideos,
  prepareTurnVideo,
  refreshInjectedVideoFileUris,
  subsampleKeyframes,
} from '../apps/server/src/core/videoinline.ts';
import { isPayloadTooLargeError } from '../apps/server/src/core/loop-guard.ts';
import { runToolLoop } from '../apps/server/src/core/turn/tool-loop.ts';
import { TurnBudget } from '../apps/server/src/core/files.ts';
import { readVisionConfig } from '../apps/server/src/core/vision.ts';
import {
  VIDEO_TOOLS,
  isVideoTool,
  newViewVideoState,
  runVideoTool,
  videoToolsIfReady,
} from '../apps/server/src/core/viewvideo.ts';
import { newViewImageState, shortRef } from '../apps/server/src/core/viewimage.ts';
import { parseToolResidue } from '../apps/server/src/core/residue-recover.ts';
import { resetOutboundAgents } from '../apps/server/src/core/outbound.ts';
import { gemini, mock } from '../apps/server/src/providers/index.ts';
import { toApiMessages } from '../apps/server/src/providers/openai.ts';
import { buildAnthropicBody } from '../apps/server/src/providers/anthropic.ts';
import { toOllamaMessages } from '../apps/server/src/providers/ollama.ts';
import {
  __inFlightCountForTest,
  ensureGeminiFileUri,
  resetInFlightForTest,
} from '../apps/server/src/providers/gemini-files.ts';
import { invalidateGoogleTokenCache } from '../apps/server/src/providers/google-auth.ts';
import {
  resetDailyBudgetStateForTest,
  saveDailyBudgetConfig,
} from '../apps/server/src/core/daily-budget.ts';
import { feedVideoSniff, writeBlob } from '../apps/server/src/media/upload.ts';
import { buildFastify } from '../apps/server/src/api/app.ts';
import { registerCostRoutes } from '../apps/server/src/api/routes/cost.ts';
import { registerFilesRoutes } from '../apps/server/src/api/routes/files.ts';
import { registerSystemRoutes } from '../apps/server/src/api/routes/system.ts';
import { registerVisionRoutes } from '../apps/server/src/api/routes/vision.ts';
import { renderMessageText } from '../apps/server/src/core/context.ts';
import {
  judgeAttachments as srvJudgeAttachments,
  leftoverDescs as srvLeftoverDescs,
  leftoverVideoDescs as srvLeftoverVideoDescs,
} from '../apps/server/src/core/attachments.ts';
import {
  judgeAttachments as webJudgeAttachments,
  leftoverDescs as webLeftoverDescs,
  leftoverVideoDescs as webLeftoverVideoDescs,
} from '../apps/web/src/lib/attachments.ts';
import { onEvent } from '../apps/server/src/core/bus.ts';
import {
  drainInflightActivity,
  engageChatBrake,
  sendUserMessage,
} from '../apps/server/src/core/orchestrator.ts';
import { MEMORY_TOOLS } from '../apps/server/src/core/tools.ts';
import { FILE_TOOLS } from '../apps/server/src/core/filetools.ts';
import { WEB_TOOLS } from '../apps/server/src/core/websearch.ts';
import { buildDoc } from './gen-config-doc.mjs';
import { readTree } from './lib/source.mjs';
import { freePort } from './lib/port.mjs';

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function runCase(id, title, fn) {
  try {
    await fn();
    results.push({ id, title, pass: true });
    console.log(`  ✓ ${id} ${title}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ id, title, pass: false, detail });
    console.log(`  ✗ ${id} ${title} — ${detail}`);
  }
}

function makeDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function startLocalServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function insertGeminiProviderWithKey(id, label, baseUrl, apiKey = 'test-gem-key') {
  const enc = encryptSecret(Buffer.alloc(32, 7), apiKey, `provider:${id}:api_key`);
  return repo.insertProvider({
    id,
    label,
    kind: 'gemini',
    base_url: baseUrl,
    api_key_enc: enc.cipher,
    key_dek_enc: enc.wrappedDek,
  });
}

function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

async function waitForZeroTmpFiles(tmpDir, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((n) => n.endsWith('.part')) : [];
    if (entries.length === 0) return entries;
    await sleep(30);
  }
  return fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((n) => n.endsWith('.part')) : [];
}

// ---------------------------------------------------------------- 容器样本构造

function makeMp4Header(brand = 'isom', compat = ['isom', 'mp41']) {
  const size = 16 + compat.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write(brand, 8, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  compat.forEach((b, i) => buf.write(b, 16 + i * 4, 'latin1'));
  return buf;
}

function makeMovHeader() {
  const buf = Buffer.alloc(20);
  buf.writeUInt32BE(20, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('qt  ', 8, 'latin1');
  buf.writeUInt32BE(0, 12);
  buf.write('qt  ', 16, 'latin1');
  return buf;
}

function makeEbmlWithDocType(docType) {
  const dt = Buffer.from(docType, 'ascii');
  // DocType element: ID 0x42 0x82 + VINT size (0x80 | len) + ascii
  const elem = Buffer.concat([Buffer.from([0x42, 0x82, 0x80 | dt.length]), dt]);
  // EBML header: 1A 45 DF A3 + VINT size (0x80 | elem.length) + elem
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | elem.length]), elem, Buffer.alloc(32, 0x11)]);
}

function makeLeadingFreeMp4(freeSize = 128) {
  const freeBox = Buffer.alloc(freeSize, 0x00);
  freeBox.writeUInt32BE(freeSize, 0);
  freeBox.write('free', 4, 'latin1');
  // Major brand is unknown 'xxxx', compatible brand 'mp42' sits later
  const ftyp = makeMp4Header('xxxx', ['iso0', 'zzzz', 'mp42']);
  return Buffer.concat([freeBox, ftyp, Buffer.alloc(64, 0x22)]);
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// ---------------------------------------------------------------- HTTP 辅助

function makeHttpHelpers(port) {
  const base = `http://127.0.0.1:${port}`;
  async function api(p, init = {}) {
    const headers = { ...(init.headers ?? {}) };
    if (init.body !== undefined && init.body !== null && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(base + p, { ...init, headers });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body, raw: text };
  }

  function streamUpload({ portNum = port, urlPath = '/api/upload/video?name=test.mp4', contentType = 'video/mp4', chunks, totalLength = null, chunked = false }) {
    return new Promise((resolve, reject) => {
      const headers = { 'Content-Type': contentType };
      if (!chunked && totalLength !== null) {
        headers['Content-Length'] = String(totalLength);
      } else if (chunked) {
        headers['Transfer-Encoding'] = 'chunked';
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: portNum,
          path: urlPath,
          method: 'POST',
          headers,
        },
        (res) => {
          const bufs = [];
          res.on('data', (c) => bufs.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(bufs).toString('utf8');
            let body;
            try {
              body = JSON.parse(raw);
            } catch {
              body = raw;
            }
            done(resolve, { status: res.statusCode, headers: res.headers, body, raw });
          });
          res.on('error', (err) => done(reject, err));
        },
      );
      req.on('error', (err) => {
        // On 413/415 early close, server may close connection while client writes remaining chunks
        if (settled) return;
        done(reject, err);
      });

      (async () => {
        try {
          for (const chunk of chunks) {
            if (settled || req.destroyed) break;
            if (!req.write(chunk)) {
              await new Promise((r) => {
                const onStop = () => {
                  req.removeListener('drain', onStop);
                  req.removeListener('close', onStop);
                  req.removeListener('error', onStop);
                  r();
                };
                req.once('drain', onStop);
                req.once('close', onStop);
                req.once('error', onStop);
              });
            }
          }
          if (!settled && !req.destroyed) req.end();
        } catch {
          /* ignore write-after-close on early 413/415 */
        }
      })();
    });
  }

  return { base, api, streamUpload };
}

// ---------------------------------------------------------------- 主流程

async function main() {
  console.log('\n=== PodChat v1.22.0 视频理解全量验收（28 项）===\n');

  const port = await freePort(14910);
  const app = buildFastify(port);
  const deps = {
    version: '1.21.0-test',
    startedAt: Date.now(),
    port,
    instanceId: 'accept-video-test',
  };
  registerFilesRoutes(app, deps);
  registerVisionRoutes(app, deps);
  registerCostRoutes(app, deps);
  registerSystemRoutes(app, deps);

  // 初始化主隔离库 + 解锁密钥环
  getDb();
  keyring.setKek(Buffer.alloc(32, 7));

  await app.listen({ port, host: '127.0.0.1' });
  const { base, api, streamUpload } = makeHttpHelpers(port);
  const dirs = ensureDirs();

  let uploaded1MiBHash = '';
  let uploaded1MiBBuf = null;

  try {
    // ================================================================ A 组

    await runCase('A-01', 'Schema v16 迁移、幂等性与旧版读 kind=video 兼容', async () => {
      // 1) 全新库跑两次 migrate()
      const fresh = openDb(':memory:');
      try {
        migrate(fresh);
        migrate(fresh);
        const ver = fresh.prepare('SELECT version FROM schema_version LIMIT 1').get();
        assert(ver?.version === 16, `fresh schema_version expected 16, got ${ver?.version}`);
        const modelCols = fresh.prepare('PRAGMA table_info(models)').all();
        const svCol = modelCols.find((c) => c.name === 'supports_video');
        assert(svCol && String(svCol.dflt_value) === '0', `models.supports_video default expected 0, got ${JSON.stringify(svCol)}`);
        const vcCols = fresh.prepare('PRAGMA table_info(video_cache)').all();
        const pkCols = vcCols
          .filter((c) => Number(c.pk) > 0)
          .sort((a, b) => Number(a.pk) - Number(b.pk))
          .map((c) => c.name);
        assert(
          JSON.stringify(pkCols) === JSON.stringify(['blob_hash', 'provider_id', 'model_id', 'strategy']),
          `video_cache PK expected 4 cols, got ${JSON.stringify(pkCols)}`,
        );
        const vpfCols = fresh.prepare('PRAGMA table_info(video_provider_files)').all();
        assert(vpfCols.length >= 9, `video_provider_files missing, cols=${vpfCols.length}`);
      } finally {
        fresh.close();
      }

      // 2) 模拟 v15 老库（无 video_cache / video_provider_files / models.supports_video，version=15）跑两次 migrate()
      const legacy = openDb(':memory:');
      try {
        migrate(legacy);
        legacy.exec('DROP TABLE video_cache');
        legacy.exec('DROP TABLE video_provider_files');
        legacy.exec('ALTER TABLE models DROP COLUMN supports_video');
        legacy.exec('UPDATE schema_version SET version = 15');
        const before = legacy.prepare('SELECT version FROM schema_version LIMIT 1').get();
        assert(before?.version === 15, 'failed to construct v15 legacy db');

        migrate(legacy);
        migrate(legacy);
        const after = legacy.prepare('SELECT version FROM schema_version LIMIT 1').get();
        assert(after?.version === 16, `legacy schema_version expected 16, got ${after?.version}`);
        const svCol = legacy.prepare('PRAGMA table_info(models)').all().find((c) => c.name === 'supports_video');
        assert(svCol && String(svCol.dflt_value) === '0', 'legacy models.supports_video missing or bad default');
        const vcPk = legacy
          .prepare('PRAGMA table_info(video_cache)')
          .all()
          .filter((c) => Number(c.pk) > 0)
          .sort((a, b) => Number(a.pk) - Number(b.pk))
          .map((c) => c.name);
        assert(
          JSON.stringify(vcPk) === JSON.stringify(['blob_hash', 'provider_id', 'model_id', 'strategy']),
          `legacy video_cache PK mismatch: ${JSON.stringify(vcPk)}`,
        );
        const vpf = legacy.prepare('PRAGMA table_info(video_provider_files)').all();
        assert(vpf.length >= 9, 'legacy video_provider_files missing');
      } finally {
        legacy.close();
      }

      // 3) 降级读兼容：已升 v16 且含 kind='video' 消息的库，旧版 2 参 judgeAttachments / visibleMessages / renderMessageText
      const chat = repo.insertChat({ kind: 'group', title: 'a01-compat-chat', members: [] });
      const sess = repo.activeSession(chat.id);
      const vidAtt = {
        blob: 'deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567',
        name: 'compat-clip.mp4',
        mime: 'video/mp4',
        size: 1024,
        video: true,
        durationSec: 12,
      };
      const m = repo.appendMessage({
        chatId: chat.id,
        sessionId: sess.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: { text: '请看这段视频', attachments: [vidAtt] },
      });
      const verAfter = getDb().prepare('SELECT version FROM schema_version LIMIT 1').get();
      assert(verAfter?.version === 16, `schema_version regressed to ${verAfter?.version}`);

      const legacySlots = srvJudgeAttachments([vidAtt], []);
      assert(
        legacySlots.length === 1 && legacySlots[0].kind === 'video' && legacySlots[0].videoIdx === 0 && legacySlots[0].desc === null,
        `legacy 2-arg judgeAttachments failed: ${JSON.stringify(legacySlots)}`,
      );
      const vis = repo.visibleMessages(chat.id, { sessionId: sess.id });
      const found = vis.find((x) => x.id === m.id);
      assert(found && found.kind === 'video', 'visibleMessages did not return kind=video message');
      const rendered = renderMessageText(found);
      assert(typeof rendered === 'string' && rendered.includes('请看这段视频') && rendered.includes('compat-clip.mp4'), `renderMessageText unexpected: ${rendered}`);
    });

    await runCase('A-02', 'supports_video 元数据读写、isKnownVideoModel 与 purposeOf', async () => {
      repo.insertProvider({
        id: 'prov_a02',
        label: 'Gemini A02',
        kind: 'gemini',
        base_url: 'https://generativelanguage.googleapis.com',
      });
      upsertPrice({
        provider_id: 'prov_a02',
        model_id: 'gemini-2.5-flash',
        price_in: 1.5,
        price_out: 6.0,
        supports_vision: true,
        supports_video: true,
      });
      let meta = getModelMeta('prov_a02', 'gemini-2.5-flash');
      assert(meta?.supports_video === 1 && meta?.supports_vision === 1, `initial meta mismatch: ${JSON.stringify(meta)}`);

      // PUT /api/prices 不传 supports_video → 不得清零 supports_video / supports_vision
      const r1 = await api('/api/prices', {
        method: 'PUT',
        body: JSON.stringify({
          provider_id: 'prov_a02',
          model_id: 'gemini-2.5-flash',
          price_in: 2.25,
          price_out: 8.5,
        }),
      });
      assert(r1.status === 200 && r1.body?.ok === true, `PUT /api/prices r1 failed: ${r1.status}`);
      meta = getModelMeta('prov_a02', 'gemini-2.5-flash');
      assert(meta?.supports_video === 1 && meta?.supports_vision === 1, `supports_video/vision overwritten: ${JSON.stringify(meta)}`);

      // PUT /api/prices 传 supports_video=false → 不得覆写 supports_vision / price_in
      const r2 = await api('/api/prices', {
        method: 'PUT',
        body: JSON.stringify({
          provider_id: 'prov_a02',
          model_id: 'gemini-2.5-flash',
          price_in: 2.25,
          price_out: 8.5,
          supports_video: false,
        }),
      });
      assert(r2.status === 200 && r2.body?.ok === true, `PUT /api/prices r2 failed: ${r2.status}`);
      const rGet = await api('/api/prices?provider=prov_a02&model=gemini-2.5-flash');
      assert(rGet.status === 200 && rGet.body?.prices?.length === 1, `GET /api/prices failed: ${rGet.status}`);
      const pRow = rGet.body.prices[0];
      meta = getModelMeta('prov_a02', 'gemini-2.5-flash');
      const lp = listPrices({ providerId: 'prov_a02', modelId: 'gemini-2.5-flash' })[0];
      assert(meta?.supports_video === 0 && meta?.supports_vision === 1, `after false meta mismatch: ${JSON.stringify(meta)}`);
      assert(pRow.supports_video === 0 && pRow.price_in === 2.25 && lp.supports_video === 0, `price row mismatch: ${JSON.stringify(pRow)}`);

      assert(isKnownVideoModel('gemini', 'gemini-2.5-flash') === true, 'gemini-2.5-flash should be known video model');
      assert(isKnownVideoModel('gemini', 'imagen-3.0-generate-002') === false, 'imagen-3.0-generate-002 should NOT be known video model');
      assert(purposeOf('other', 'video_vlm:v1') === 'video_vlm', `purposeOf mismatch: ${purposeOf('other', 'video_vlm:v1')}`);
    });

    await runCase('A-03', 'resolveVideoMode 双口径真值表穷举（方案 A 13 行 + 方案 B 10 行）', async () => {
      // ① 方案 A（nativeInSelf = true）：13 行（off 1 + vlm 2 + self 4 + both 6）
      const casesA = [
        // off (1)
        { in: { mode: 'off', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: true }, exp: ['off', 'none', null] },
        // vlm (2)
        { in: { mode: 'vlm', supportsVideo: false, adapterVideoParts: false, supportsVision: false, adapterImageParts: false, vlmReady: true, nativeInSelf: true }, exp: ['vlm', 'none', null] },
        { in: { mode: 'vlm', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: true }, exp: ['off', 'none', 'vlm_unavailable'] },
        // self (4)
        { in: { mode: 'self', supportsVideo: true, adapterVideoParts: true, supportsVision: false, adapterImageParts: false, vlmReady: false, nativeInSelf: true }, exp: ['self', 'native', null] },
        { in: { mode: 'self', supportsVideo: false, adapterVideoParts: false, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: true }, exp: ['self', 'keyframes', 'native_to_keyframes'] },
        { in: { mode: 'self', supportsVideo: false, adapterVideoParts: false, supportsVision: false, adapterImageParts: false, vlmReady: true, nativeInSelf: true }, exp: ['vlm', 'none', 'no_video_vlm'] },
        { in: { mode: 'self', supportsVideo: false, adapterVideoParts: false, supportsVision: false, adapterImageParts: false, vlmReady: false, nativeInSelf: true }, exp: ['off', 'none', 'no_video_off'] },
        // both (6)
        { in: { mode: 'both', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: true }, exp: ['both', 'native', null] },
        { in: { mode: 'both', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: true }, exp: ['self', 'native', 'vlm_unavailable'] },
        { in: { mode: 'both', supportsVideo: false, adapterVideoParts: false, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: true }, exp: ['both', 'keyframes', 'native_to_keyframes'] },
        { in: { mode: 'both', supportsVideo: false, adapterVideoParts: false, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: true }, exp: ['self', 'keyframes', 'vlm_unavailable'] },
        { in: { mode: 'both', supportsVideo: false, adapterVideoParts: false, supportsVision: false, adapterImageParts: false, vlmReady: true, nativeInSelf: true }, exp: ['vlm', 'none', 'no_video_vlm'] },
        { in: { mode: 'both', supportsVideo: false, adapterVideoParts: false, supportsVision: false, adapterImageParts: false, vlmReady: false, nativeInSelf: true }, exp: ['off', 'none', 'no_video_off'] },
      ];
      assert(casesA.length === 13, 'casesA must have 13 rows');
      for (let i = 0; i < casesA.length; i++) {
        const d = resolveVideoMode(casesA[i].in);
        const got = [d.effective, d.delivery, d.fallback];
        assert(JSON.stringify(got) === JSON.stringify(casesA[i].exp), `Scheme A row #${i} mismatch: got=${JSON.stringify(got)} exp=${JSON.stringify(casesA[i].exp)}`);
      }
      const badA = resolveVideoMode({ mode: 'bogus', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: true });
      assert(badA.effective === 'off' && badA.delivery === 'none' && badA.fallback === null, `Scheme A invalid mode failed: ${JSON.stringify(badA)}`);

      // ② 方案 B（nativeInSelf = false）：10 行（off 1 + vlm 2 + self 3 + both 4），恒不输出 delivery='native'
      const casesB = [
        // off (1)
        { in: { mode: 'off', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: false }, exp: ['off', 'none', null] },
        // vlm (2)
        { in: { mode: 'vlm', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: false }, exp: ['vlm', 'none', null] },
        { in: { mode: 'vlm', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: false }, exp: ['off', 'none', 'vlm_unavailable'] },
        // self (3): keyframeCapable / !keyframe+vlm / !keyframe+!vlm
        { in: { mode: 'self', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: false }, exp: ['self', 'keyframes', null] },
        { in: { mode: 'self', supportsVideo: true, adapterVideoParts: true, supportsVision: false, adapterImageParts: false, vlmReady: true, nativeInSelf: false }, exp: ['vlm', 'none', 'no_video_vlm'] },
        { in: { mode: 'self', supportsVideo: true, adapterVideoParts: true, supportsVision: false, adapterImageParts: false, vlmReady: false, nativeInSelf: false }, exp: ['off', 'none', 'no_video_off'] },
        // both (4): keyframe+vlm / keyframe+!vlm / !keyframe+vlm / !keyframe+!vlm
        { in: { mode: 'both', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: false }, exp: ['both', 'keyframes', null] },
        { in: { mode: 'both', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: false, nativeInSelf: false }, exp: ['self', 'keyframes', 'vlm_unavailable'] },
        { in: { mode: 'both', supportsVideo: true, adapterVideoParts: true, supportsVision: false, adapterImageParts: false, vlmReady: true, nativeInSelf: false }, exp: ['vlm', 'none', 'no_video_vlm'] },
        { in: { mode: 'both', supportsVideo: true, adapterVideoParts: true, supportsVision: false, adapterImageParts: false, vlmReady: false, nativeInSelf: false }, exp: ['off', 'none', 'no_video_off'] },
      ];
      assert(casesB.length === 10, 'casesB must have 10 rows');
      for (let i = 0; i < casesB.length; i++) {
        const d = resolveVideoMode(casesB[i].in);
        const got = [d.effective, d.delivery, d.fallback];
        assert(d.delivery !== 'native', `Scheme B row #${i} must never return native`);
        assert(JSON.stringify(got) === JSON.stringify(casesB[i].exp), `Scheme B row #${i} mismatch: got=${JSON.stringify(got)} exp=${JSON.stringify(casesB[i].exp)}`);
      }
      const badB = resolveVideoMode({ mode: 'invalid_mode', supportsVideo: true, adapterVideoParts: true, supportsVision: true, adapterImageParts: true, vlmReady: true, nativeInSelf: false });
      assert(badB.effective === 'off' && badB.delivery === 'none', `Scheme B invalid mode failed: ${JSON.stringify(badB)}`);
    });

    await runCase('A-04', 'PUT /api/video 合法边界（windowTurns=0）与越界 400 防半写', async () => {
      const okPut = await api('/api/video', {
        method: 'PUT',
        body: JSON.stringify({
          mode: 'self',
          windowTurns: 0,
          vlmStrategy: 'frames',
          maxUploadBytes: 52_428_800,
          inlineVideosPerTurn: 2,
        }),
      });
      assert(okPut.status === 200 && okPut.body?.ok === true, `valid PUT failed: ${okPut.status} ${okPut.raw}`);
      const get1 = await api('/api/video');
      assert(get1.status === 200, `GET /api/video failed: ${get1.status}`);
      assert(get1.body.config.windowTurns === 0, `windowTurns=0 swallowed: ${get1.body.config.windowTurns}`);
      assert(get1.body.config.vlmStrategy === 'frames', `vlmStrategy mismatch: ${get1.body.config.vlmStrategy}`);
      assert(get1.body.config.inlineVideosPerTurn === 2, `inlineVideosPerTurn mismatch: ${get1.body.config.inlineVideosPerTurn}`);

      const invalidPayloads = [
        { mode: 'turbo', windowTurns: 2 },
        { maxUploadBytes: 1 * 1024 * 1024, mode: 'vlm' },
        { maxUploadBytes: 501 * 1024 * 1024, mode: 'vlm' },
        { inlineVideosPerTurn: 21, mode: 'both' },
        { windowTurns: 6, mode: 'self' },
      ];
      for (const bad of invalidPayloads) {
        const res = await api('/api/video', { method: 'PUT', body: JSON.stringify(bad) });
        assert(res.status === 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.status}`);
      }

      const get2 = await api('/api/video');
      assert(
        get2.body.config.mode === 'self' &&
          get2.body.config.windowTurns === 0 &&
          get2.body.config.vlmStrategy === 'frames' &&
          get2.body.config.maxUploadBytes === 52_428_800 &&
          get2.body.config.inlineVideosPerTurn === 2,
        `config partially mutated after 400s: ${JSON.stringify(get2.body.config)}`,
      );
    });

    await runCase('A-05', 'GET /api/video/precheck 三类托管 Agent 与二期 Gemini 原生直传', async () => {
      repo.insertProvider({ id: 'prov_a05_mock', label: 'Mock A05', kind: 'mock', base_url: 'mock://local' });
      repo.insertProvider({ id: 'prov_a05_oai', label: 'OpenAI A05', kind: 'openai-compat', base_url: 'http://127.0.0.1:9' });
      repo.insertProvider({ id: 'prov_a05_gem', label: 'Gemini A05', kind: 'gemini', base_url: 'https://generativelanguage.googleapis.com' });

      upsertPrice({ provider_id: 'prov_a05_mock', model_id: 'mock-video-pro', supports_video: true, supports_vision: true });
      upsertPrice({ provider_id: 'prov_a05_oai', model_id: 'oai-vision-1', supports_video: false, supports_vision: true });
      upsertPrice({ provider_id: 'prov_a05_oai', model_id: 'oai-text-1', supports_video: false, supports_vision: false });
      upsertPrice({ provider_id: 'prov_a05_gem', model_id: 'gemini-2.5-flash', supports_video: true, supports_vision: true });

      const agMock = repo.insertAgent({ name: 'MockVideo', handle: 'mock_video_a05', persona: 'test', provider_id: 'prov_a05_mock', model_id: 'mock-video-pro' });
      const agVis = repo.insertAgent({ name: 'OaiVision', handle: 'oai_vis_a05', persona: 'test', provider_id: 'prov_a05_oai', model_id: 'oai-vision-1' });
      const agTxt = repo.insertAgent({ name: 'TextOnly', handle: 'oai_txt_a05', persona: 'test', provider_id: 'prov_a05_oai', model_id: 'oai-text-1' });
      const agGem = repo.insertAgent({ name: 'GemPhase2', handle: 'gem_p2_a05', persona: 'test', provider_id: 'prov_a05_gem', model_id: 'gemini-2.5-flash' });

      // VLM ready = true
      await api('/api/video', {
        method: 'PUT',
        body: JSON.stringify({ mode: 'self', provider_id: 'prov_a05_mock', model_id: 'mock-video-pro' }),
      });

      const pSelf = await api('/api/video/precheck?mode=self');
      assert(pSelf.status === 200 && pSelf.body.vlmReady === true, `precheck self failed: ${pSelf.raw}`);
      const byIdSelf = new Map(pSelf.body.agents.map((a) => [a.id, a]));
      assert(byIdSelf.get(agMock.id)?.delivery === 'native' && byIdSelf.get(agMock.id)?.effective === 'self' && byIdSelf.get(agMock.id)?.fallback === null, `mock self mismatch: ${JSON.stringify(byIdSelf.get(agMock.id))}`);
      assert(byIdSelf.get(agVis.id)?.delivery === 'keyframes' && byIdSelf.get(agVis.id)?.fallback === 'native_to_keyframes', `vision self mismatch: ${JSON.stringify(byIdSelf.get(agVis.id))}`);
      assert(byIdSelf.get(agTxt.id)?.effective === 'vlm' && byIdSelf.get(agTxt.id)?.delivery === 'none' && byIdSelf.get(agTxt.id)?.fallback === 'no_video_vlm', `text self(vlmReady) mismatch: ${JSON.stringify(byIdSelf.get(agTxt.id))}`);
      // 二期真实 gemini adapter（videoParts=true）在 self 档走 native 直传、无回退
      assert(
        byIdSelf.get(agGem.id)?.adapterSupportsVideo === true &&
          byIdSelf.get(agGem.id)?.effective === 'self' &&
          byIdSelf.get(agGem.id)?.delivery === 'native' &&
          byIdSelf.get(agGem.id)?.fallback === null,
        `gemini phase2 self native mismatch: ${JSON.stringify(byIdSelf.get(agGem.id))}`,
      );

      const pBoth = await api('/api/video/precheck?mode=both');
      assert(pBoth.status === 200, `precheck both failed: ${pBoth.status}`);
      const byIdBoth = new Map(pBoth.body.agents.map((a) => [a.id, a]));
      assert(byIdBoth.get(agMock.id)?.effective === 'both' && byIdBoth.get(agMock.id)?.delivery === 'native', `mock both mismatch`);
      assert(byIdBoth.get(agGem.id)?.effective === 'both' && byIdBoth.get(agGem.id)?.delivery === 'native' && byIdBoth.get(agGem.id)?.fallback === null, `gemini both mismatch: ${JSON.stringify(byIdBoth.get(agGem.id))}`);
      assert(byIdBoth.get(agVis.id)?.effective === 'both' && byIdBoth.get(agVis.id)?.delivery === 'keyframes' && byIdBoth.get(agVis.id)?.fallback === 'native_to_keyframes', `vision both mismatch`);
      assert(byIdBoth.get(agTxt.id)?.effective === 'vlm' && byIdBoth.get(agTxt.id)?.fallback === 'no_video_vlm', `text both mismatch`);

      // VLM ready = false → 纯文本模型回落 off + no_video_off
      await api('/api/video', {
        method: 'PUT',
        body: JSON.stringify({ provider_id: null, model_id: null }),
      });
      const pSelfNoVlm = await api('/api/video/precheck?mode=self');
      const byIdNoVlm = new Map(pSelfNoVlm.body.agents.map((a) => [a.id, a]));
      assert(
        pSelfNoVlm.body.vlmReady === false &&
          byIdNoVlm.get(agTxt.id)?.effective === 'off' &&
          byIdNoVlm.get(agTxt.id)?.fallback === 'no_video_off',
        `text self(!vlmReady) mismatch: ${JSON.stringify(byIdNoVlm.get(agTxt.id))}`,
      );
    });

    // ================================================================ B 组

    await runCase('B-01', '流式上传 36 MiB（video/mp4 & octet-stream）与 4 MiB 断连 .part 零残留', async () => {
      await api('/api/video', { method: 'PUT', body: JSON.stringify({ maxUploadBytes: 52_428_800 }) });

      const SIZE_36M = 36 * 1024 * 1024; // 37,748,736 B
      const mp4Head = makeMp4Header('isom', ['isom', 'mp41']);
      const oneMiB = Buffer.alloc(1024 * 1024, 0x33);
      function make36MChunks() {
        const list = [mp4Head, Buffer.alloc(1024 * 1024 - mp4Head.length, 0x33)];
        for (let i = 1; i < 36; i++) list.push(oneMiB);
        return list;
      }

      const up1 = await streamUpload({
        urlPath: '/api/upload/video?name=big1.mp4',
        contentType: 'video/mp4',
        chunks: make36MChunks(),
        totalLength: SIZE_36M,
      });
      assert(up1.status === 200 && up1.body?.ok === true, `36MiB video/mp4 upload failed: ${up1.status} ${up1.raw}`);
      assert(up1.body.mime === 'video/mp4' && up1.body.size === SIZE_36M, `36MiB video/mp4 metadata mismatch: ${JSON.stringify(up1.body)}`);

      const up2 = await streamUpload({
        urlPath: '/api/upload/video?name=big2.mp4',
        contentType: 'application/octet-stream',
        chunks: make36MChunks(),
        totalLength: SIZE_36M,
      });
      assert(up2.status === 200 && up2.body?.ok === true, `36MiB octet-stream upload failed: ${up2.status} ${up2.raw}`);
      assert(up2.body.mime === 'video/mp4' && up2.body.size === SIZE_36M && up2.body.blob === up1.body.blob, `36MiB octet-stream mismatch: ${JSON.stringify(up2.body)}`);

      // 客户端写到 4 MiB 主动 destroy 断连
      await new Promise((resolve) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/api/upload/video?name=aborted.mp4',
          method: 'POST',
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(SIZE_36M) },
        });
        req.on('error', () => resolve());
        req.on('close', () => resolve());
        req.write(mp4Head);
        const pad1M = Buffer.alloc(1024 * 1024, 0x44);
        for (let i = 0; i < 4; i++) req.write(pad1M);
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 40);
      });

      const leftovers = await waitForZeroTmpFiles(dirs.blobsTmp, 2500);
      assert(leftovers.length === 0, `aborted upload left .part files: ${JSON.stringify(leftovers)}`);
    });

    await runCase('B-02', 'maxUploadBytes=10 MiB 无 Content-Length chunked 发 11 MiB 返 413 + Connection: close', async () => {
      const setRes = await api('/api/video', { method: 'PUT', body: JSON.stringify({ maxUploadBytes: 10 * 1024 * 1024 }) });
      assert(setRes.status === 200, `failed to set maxUploadBytes=10MiB: ${setRes.status}`);

      const blobsBefore = new Set(listFilesRecursive(dirs.blobs));
      const head = makeMp4Header('isom', ['isom', 'mp42']);
      const chunk256K = Buffer.alloc(256 * 1024, 0x77);
      const chunks = [head, Buffer.alloc(256 * 1024 - head.length, 0x77)];
      for (let i = 1; i < 44; i++) chunks.push(chunk256K); // 44 * 256 KiB = 11 MiB

      const res = await streamUpload({
        urlPath: '/api/upload/video?name=overlimit.mp4',
        contentType: 'video/mp4',
        chunks,
        chunked: true,
      });
      assert(res.status === 413 && res.body?.error === 'VIDEO_TOO_LARGE', `expected 413 VIDEO_TOO_LARGE, got ${res.status} ${res.raw}`);
      assert(String(res.headers.connection ?? '').toLowerCase().includes('close'), `expected Connection: close, got ${res.headers.connection}`);

      const tmpLeft = await waitForZeroTmpFiles(dirs.blobsTmp, 2500);
      assert(tmpLeft.length === 0, `.tmp leftovers after 413: ${JSON.stringify(tmpLeft)}`);
      const blobsAfter = listFilesRecursive(dirs.blobs).filter((f) => !blobsBefore.has(f));
      assert(blobsAfter.length === 0, `orphan blobs created on 413: ${JSON.stringify(blobsAfter)}`);

      await api('/api/video', { method: 'PUT', body: JSON.stringify({ maxUploadBytes: 52_428_800 }) });
    });

    await runCase('B-03', '显式魔数状态机（3 合法容器 + 前置 128B free box 16B 分片 + 3 伪造 415）', async () => {
      const freeMp4 = makeLeadingFreeMp4(128);
      // 1) 纯函数逐 16 B 喂入验证 sniffing -> confirmed
      let sawSniffing = false;
      let finalSniff = { state: 'sniffing' };
      for (let off = 16; off <= freeMp4.length; off += 16) {
        finalSniff = feedVideoSniff(freeMp4.subarray(0, off), off >= freeMp4.length);
        if (finalSniff.state === 'sniffing') sawSniffing = true;
        if (finalSniff.state === 'confirmed') break;
      }
      assert(sawSniffing && finalSniff.state === 'confirmed' && finalSniff.mime === 'video/mp4' && finalSniff.ext === '.mp4', `feedVideoSniff 16B incremental failed: ${JSON.stringify(finalSniff)}`);

      // 2) 4 类合法容器经 HTTP 上传
      const mp4Buf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(64, 0x01)]);
      const movBuf = Buffer.concat([makeMovHeader(), Buffer.alloc(64, 0x02)]);
      const webmBuf = makeEbmlWithDocType('webm');
      const freeChunks16 = [];
      for (let i = 0; i < freeMp4.length; i += 16) freeChunks16.push(freeMp4.subarray(i, i + 16));

      const validCases = [
        { name: 'ok.mp4', chunks: [mp4Buf], mime: 'video/mp4', ext: '.mp4' },
        { name: 'ok.mov', chunks: [movBuf], mime: 'video/quicktime', ext: '.mov' },
        { name: 'ok.webm', chunks: [webmBuf], mime: 'video/webm', ext: '.webm' },
        { name: 'free-mp42.mp4', chunks: freeChunks16, mime: 'video/mp4', ext: '.mp4' },
      ];
      for (const vc of validCases) {
        const r = await streamUpload({
          urlPath: `/api/upload/video?name=${vc.name}`,
          contentType: 'application/octet-stream',
          chunks: vc.chunks,
          chunked: true,
        });
        assert(r.status === 200 && r.body?.mime === vc.mime && r.body?.ext === vc.ext, `valid upload ${vc.name} failed: ${r.status} ${r.raw}`);
      }

      // 3) 3 类伪造文件伪报 video/mp4 → 415 UNSUPPORTED_VIDEO_FORMAT 且 0 落盘
      const blobsBefore = new Set(listFilesRecursive(dirs.blobs));
      const fakeCases = [
        { name: 'fake-html.mp4', buf: Buffer.from('<!DOCTYPE html><html><body>not a video</body></html>') },
        { name: 'fake-png.mp4', buf: PNG_1X1 },
        { name: 'fake-mkv.mp4', buf: makeEbmlWithDocType('matroska') },
      ];
      for (const fc of fakeCases) {
        const r = await streamUpload({
          urlPath: `/api/upload/video?name=${fc.name}`,
          contentType: 'video/mp4',
          chunks: [fc.buf],
          totalLength: fc.buf.length,
        });
        assert(r.status === 415 && r.body?.error === 'UNSUPPORTED_VIDEO_FORMAT', `fake ${fc.name} expected 415, got ${r.status} ${r.raw}`);
      }
      const tmpLeft = await waitForZeroTmpFiles(dirs.blobsTmp, 1500);
      const newBlobs = listFilesRecursive(dirs.blobs).filter((f) => !blobsBefore.has(f));
      assert(tmpLeft.length === 0 && newBlobs.length === 0, `fake uploads wrote files: tmp=${tmpLeft.length}, blobs=${newBlobs.length}`);
    });

    await runCase('B-04', 'GET /api/blobs/:hash 1 MiB MP4 6 组 Range 切片逐字节校验', async () => {
      const SIZE_1M = 1024 * 1024; // 1,048,576 B
      const buf = Buffer.alloc(SIZE_1M);
      const head = makeMp4Header('isom', ['isom', 'mp41']);
      head.copy(buf, 0);
      for (let i = head.length; i < SIZE_1M; i++) {
        buf[i] = (i * 31 + 17) & 0xff;
      }
      const up = await streamUpload({
        urlPath: '/api/upload/video?name=range-1m.mp4',
        contentType: 'video/mp4',
        chunks: [buf],
        totalLength: SIZE_1M,
      });
      assert(up.status === 200 && up.body?.blob, `upload 1MiB failed: ${up.status}`);
      uploaded1MiBHash = up.body.blob;
      uploaded1MiBBuf = buf;

      const url = `${base}/api/blobs/${uploaded1MiBHash}`;

      // ① 无 Range
      const r1 = await fetch(url);
      const b1 = Buffer.from(await r1.arrayBuffer());
      assert(r1.status === 200 && r1.headers.get('accept-ranges') === 'bytes' && b1.equals(buf), `① no-range failed: status=${r1.status} len=${b1.length}`);

      // ② bytes=0-1023
      const r2 = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
      const b2 = Buffer.from(await r2.arrayBuffer());
      assert(
        r2.status === 206 &&
          r2.headers.get('content-range') === `bytes 0-1023/${SIZE_1M}` &&
          r2.headers.get('content-length') === '1024' &&
          b2.equals(buf.subarray(0, 1024)),
        `② 0-1023 failed: status=${r2.status} cr=${r2.headers.get('content-range')} len=${b2.length}`,
      );

      // ③ bytes=1048000-
      const r3 = await fetch(url, { headers: { Range: 'bytes=1048000-' } });
      const b3 = Buffer.from(await r3.arrayBuffer());
      assert(
        r3.status === 206 &&
          r3.headers.get('content-range') === `bytes 1048000-${SIZE_1M - 1}/${SIZE_1M}` &&
          r3.headers.get('content-length') === String(SIZE_1M - 1048000) &&
          b3.equals(buf.subarray(1048000)),
        `③ 1048000- failed: status=${r3.status} cr=${r3.headers.get('content-range')}`,
      );

      // ④ bytes=-512
      const r4 = await fetch(url, { headers: { Range: 'bytes=-512' } });
      const b4 = Buffer.from(await r4.arrayBuffer());
      assert(
        r4.status === 206 &&
          r4.headers.get('content-range') === `bytes ${SIZE_1M - 512}-${SIZE_1M - 1}/${SIZE_1M}` &&
          r4.headers.get('content-length') === '512' &&
          b4.equals(buf.subarray(SIZE_1M - 512)),
        `④ -512 failed: status=${r4.status} cr=${r4.headers.get('content-range')}`,
      );

      // ⑤ bytes=0-9999999（end 夹取）
      const r5 = await fetch(url, { headers: { Range: 'bytes=0-9999999' } });
      const b5 = Buffer.from(await r5.arrayBuffer());
      assert(
        r5.status === 206 &&
          r5.headers.get('content-range') === `bytes 0-${SIZE_1M - 1}/${SIZE_1M}` &&
          r5.headers.get('content-length') === String(SIZE_1M) &&
          b5.equals(buf),
        `⑤ 0-9999999 failed: status=${r5.status} cr=${r5.headers.get('content-range')}`,
      );

      // ⑥ 多段 Range 回落 200 整文件
      const r6 = await fetch(url, { headers: { Range: 'bytes=0-10,20-30' } });
      const b6 = Buffer.from(await r6.arrayBuffer());
      assert(r6.status === 200 && b6.equals(buf), `⑥ multi-range fallback failed: status=${r6.status} len=${b6.length}`);
    });

    await runCase('B-05', '非法/越界 Range 416 + 图片 ?size=thumb 与 .html 下载回归', async () => {
      assert(uploaded1MiBHash && uploaded1MiBBuf, 'B-04 1MiB blob missing');
      const SIZE_1M = uploaded1MiBBuf.length;
      const url = `${base}/api/blobs/${uploaded1MiBHash}`;

      for (const badRange of ['bytes=1048576-', 'bytes=500-400', 'bytes=-0']) {
        const r = await fetch(url, { headers: { Range: badRange } });
        await r.arrayBuffer();
        assert(
          r.status === 416 && r.headers.get('content-range') === `bytes */${SIZE_1M}`,
          `Range ${badRange} expected 416 + bytes */${SIZE_1M}, got ${r.status} ${r.headers.get('content-range')}`,
        );
      }

      // 图片 ?size=thumb 回归
      const pngHash = writeBlob(PNG_1X1, '.png', 'blobs');
      const rThumb = await fetch(`${base}/api/blobs/${pngHash}?size=thumb`);
      const bThumb = Buffer.from(await rThumb.arrayBuffer());
      assert(
        rThumb.status === 200 && String(rThumb.headers.get('content-type')).startsWith('image/png') && bThumb.equals(PNG_1X1),
        `thumb regression failed: status=${rThumb.status} ct=${rThumb.headers.get('content-type')}`,
      );

      // .html attachment 回归
      const htmlBuf = Buffer.from('<html><script>alert(1)</script></html>');
      const htmlHash = writeBlob(htmlBuf, '.html', 'blobs');
      const rHtml = await fetch(`${base}/api/blobs/${htmlHash}`);
      const bHtml = Buffer.from(await rHtml.arrayBuffer());
      assert(
        rHtml.status === 200 &&
          rHtml.headers.get('content-type') === 'application/octet-stream' &&
          rHtml.headers.get('x-content-type-options') === 'nosniff' &&
          String(rHtml.headers.get('content-disposition') ?? '').startsWith('attachment;') &&
          bHtml.equals(htmlBuf),
        `html attachment regression failed: status=${rHtml.status} ct=${rHtml.headers.get('content-type')} cd=${rHtml.headers.get('content-disposition')}`,
      );
    });

    // ================================================================ C 组

    await runCase('C-01', 'GeminiNativeAdapter 与非视频 Adapter 的 video_inline / video_file_uri 序列化', async () => {
      assert(gemini.capabilities.videoParts === true, 'GeminiNativeAdapter.capabilities.videoParts must be true');

      const mixedMsg = {
        role: 'user',
        content: [
          { type: 'text', text: '分析这段视频' },
          { type: 'video_inline', mime: 'video/mp4', data: 'QUJDREVGRw==' },
          { type: 'video_file_uri', mime: 'video/webm', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/c01test' },
        ],
      };

      // 1) 本地假 Gemini 端点实际抓包校验 inlineData 与 fileData
      let capturedBody = null;
      const fakeGem = await startLocalServer(async (req, res) => {
        const buf = await readReqBody(req);
        capturedBody = JSON.parse(buf.toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.end(
          'data: ' +
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: 'gemini-c01-ok' }] }, finishReason: 'STOP' }],
              usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
            }) +
            '\n\n',
        );
      });
      try {
        let outText = '';
        for await (const ch of gemini.stream(
          { model: 'gemini-2.5-flash', messages: [mixedMsg] },
          { id: 'prov_c01_gem', kind: 'gemini', baseUrl: `${fakeGem.baseUrl}/v1beta`, apiKey: 'c01-test-key' },
        )) {
          if (ch.delta) outText += ch.delta;
        }
        assert(outText.includes('gemini-c01-ok'), `Gemini stream output mismatch: ${outText}`);
        const parts = capturedBody?.contents?.[0]?.parts ?? [];
        assert(parts.length === 3, `Gemini expected 3 parts, got ${JSON.stringify(parts)}`);
        assert(parts[0]?.text === '分析这段视频', `Gemini part[0] mismatch: ${JSON.stringify(parts[0])}`);
        assert(
          parts[1]?.inlineData?.mimeType === 'video/mp4' && parts[1]?.inlineData?.data === 'QUJDREVGRw==',
          `Gemini inlineData mismatch: ${JSON.stringify(parts[1])}`,
        );
        assert(
          parts[2]?.fileData?.mimeType === 'video/webm' &&
            parts[2]?.fileData?.fileUri === 'https://generativelanguage.googleapis.com/v1beta/files/c01test',
          `Gemini fileData mismatch: ${JSON.stringify(parts[2])}`,
        );
      } finally {
        await fakeGem.close();
      }

      // 2) OpenAI / Anthropic / Ollama 降级为文本占位、不抛错、不透传非法字段
      const oaiMsgs = toApiMessages([mixedMsg]);
      const oaiStr = JSON.stringify(oaiMsgs);
      assert(
        !oaiStr.includes('video_inline') &&
          !oaiStr.includes('video_file_uri') &&
          !oaiStr.includes('inlineData') &&
          !oaiStr.includes('fileData') &&
          oaiStr.includes('不支持原生视频直传'),
        `OpenAI video downgrade failed: ${oaiStr}`,
      );

      const { body: antBody } = buildAnthropicBody(
        { model: 'claude-3-5-sonnet-20241022', messages: [mixedMsg] },
        { id: 'prov_c01_ant', kind: 'anthropic', baseUrl: 'http://127.0.0.1:9', apiKey: 'k' },
      );
      const antStr = JSON.stringify(antBody.messages);
      assert(
        !antStr.includes('video_inline') &&
          !antStr.includes('video_file_uri') &&
          !antStr.includes('inlineData') &&
          !antStr.includes('fileData') &&
          antStr.includes('不支持原生视频直传'),
        `Anthropic video downgrade failed: ${antStr}`,
      );

      const ollamaMsgs = toOllamaMessages([mixedMsg]);
      const ollamaStr = JSON.stringify(ollamaMsgs);
      assert(
        !ollamaStr.includes('video_inline') &&
          !ollamaStr.includes('video_file_uri') &&
          !ollamaStr.includes('"images"') &&
          ollamaStr.includes('不支持原生视频直传'),
        `Ollama video downgrade failed: ${ollamaStr}`,
      );

      // 3) Mock 回显标记
      let mockText = '';
      for await (const ch of mock.stream(
        { model: 'mock-video-pro', messages: [mixedMsg] },
        { id: 'prov_c01_mock', kind: 'mock', baseUrl: 'mock://c01' },
      )) {
        if (ch.delta) mockText += ch.delta;
      }
      assert(
        mockText.includes('[视频:inline]') && mockText.includes('[视频:uri]'),
        `Mock echo missing video markers: ${mockText}`,
      );
    });

    await runCase('C-02', 'Gemini Files API Resumable 上传、异常单飞清理、PROCESSING->ACTIVE 轮询与缓存复用', async () => {
      const samplePath = path.join(DATA, 'c02-sample.mp4');
      const sampleBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(4096, 0x55)]);
      fs.writeFileSync(samplePath, sampleBuf);
      const blobHash = 'c02_blob_00000000000000000000000000000000000000000000000000000001';

      let startCalls = 0;
      let uploadCalls = 0;
      let pollCalls = 0;
      let inject500 = true;

      const fakeFiles = await startLocalServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && !u.searchParams.get('upload_id')) {
          startCalls += 1;
          await readReqBody(req);
          if (inject500) {
            inject500 = false;
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'injected-500' } }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-goog-upload-url': `${fakeFiles.baseUrl}/upload/v1beta/files?upload_id=c02_u1`,
          });
          res.end('{}');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && u.searchParams.get('upload_id') === 'c02_u1') {
          uploadCalls += 1;
          const body = await readReqBody(req);
          assert(body.length === sampleBuf.length, `uploaded length mismatch: ${body.length}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              file: {
                name: 'files/c02vid1',
                uri: `${fakeFiles.baseUrl}/v1beta/files/c02vid1`,
                state: 'PROCESSING',
              },
            }),
          );
          return;
        }
        if (req.method === 'GET' && u.pathname === '/v1beta/files/c02vid1') {
          pollCalls += 1;
          const state = pollCalls < 2 ? 'PROCESSING' : 'ACTIVE';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              name: 'files/c02vid1',
              uri: `${fakeFiles.baseUrl}/v1beta/files/c02vid1`,
              state,
              expirationTime: new Date(Date.now() + 48 * 3600_000).toISOString(),
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const cfg = { id: 'prov_c02_gem', kind: 'gemini', baseUrl: `${fakeFiles.baseUrl}/v1beta`, apiKey: 'c02-key' };

        // ① 首轮注入 500 → 抛错、单飞清理为 0、表 0 行
        let threw = false;
        try {
          await ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length });
        } catch (e) {
          threw = true;
          assert(e?.status === 500 || e?.code === 'SERVER', `unexpected error on 500: ${e?.message}`);
        }
        assert(threw, 'expected 500 to throw');
        assert(__inFlightCountForTest() === 0, `inFlight leaked after 500: ${__inFlightCountForTest()}`);
        const rowAfter500 = getDb().prepare('SELECT COUNT(*) AS n FROM video_provider_files WHERE provider_id = ?').get('prov_c02_gem');
        assert(rowAfter500?.n === 0, `expected 0 rows after 500, got ${rowAfter500?.n}`);

        // ② 再次上传：PROCESSING 两次后 ACTIVE → 轮询成功入库
        const r2 = await ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length });
        assert(r2.cached === false && r2.fileUri.endsWith('/files/c02vid1'), `round 2 result mismatch: ${JSON.stringify(r2)}`);
        assert(pollCalls === 2 && uploadCalls === 1, `expected pollCalls=2 uploadCalls=1, got poll=${pollCalls} up=${uploadCalls}`);
        assert(__inFlightCountForTest() === 0, `inFlight not cleaned after success: ${__inFlightCountForTest()}`);
        const rowAfterOk = getDb()
          .prepare('SELECT file_uri, state FROM video_provider_files WHERE provider_id = ? AND blob_hash = ?')
          .get('prov_c02_gem', blobHash);
        assert(rowAfterOk?.state === 'ACTIVE' && rowAfterOk?.file_uri === r2.fileUri, `db row mismatch: ${JSON.stringify(rowAfterOk)}`);

        // ③ 第三次调用命中 46h 缓存，不重传
        const r3 = await ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length });
        assert(r3.cached === true && r3.fileUri === r2.fileUri, `round 3 cache miss: ${JSON.stringify(r3)}`);
        assert(uploadCalls === 1 && pollCalls === 2 && startCalls === 2, `unexpected extra calls on cache hit: start=${startCalls} up=${uploadCalls} poll=${pollCalls}`);
      } finally {
        await fakeFiles.close();
      }
    });

    await runCase('C-03', '3 路真并发上传单飞 + 过期 2h 缓冲内 Deferred barrier 双路真并发单次重传', async () => {
      const samplePath = path.join(DATA, 'c03-sample.mp4');
      const sampleBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(2048, 0x66)]);
      fs.writeFileSync(samplePath, sampleBuf);
      const blobHash = 'c03_blob_00000000000000000000000000000000000000000000000000000001';

      let startCalls = 0;
      let uploadCalls = 0;
      let barrierEntered = makeDeferred();
      let barrierRelease = makeDeferred();
      let currentFileId = 'c03_v1';

      const fakeFiles = await startLocalServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && !u.searchParams.get('upload_id')) {
          startCalls += 1;
          await readReqBody(req);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-goog-upload-url': `${fakeFiles.baseUrl}/upload/v1beta/files?upload_id=${currentFileId}`,
          });
          res.end('{}');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && u.searchParams.get('upload_id')) {
          uploadCalls += 1;
          await readReqBody(req);
          barrierEntered.resolve();
          await barrierRelease.promise;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              file: {
                name: `files/${currentFileId}`,
                uri: `${fakeFiles.baseUrl}/v1beta/files/${currentFileId}`,
                state: 'ACTIVE',
                expirationTime: new Date(Date.now() + 48 * 3600_000).toISOString(),
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const cfg = { id: 'prov_c03_gem', kind: 'gemini', baseUrl: `${fakeFiles.baseUrl}/v1beta`, apiKey: 'c03-key' };

        // ① 3 路真并发上传单飞
        const p3 = Promise.all([
          ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length }),
          ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length }),
          ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length }),
        ]);
        await barrierEntered.promise;
        await sleep(30);
        assert(__inFlightCountForTest() === 1, `expected 1 inFlight for 3 callers, got ${__inFlightCountForTest()}`);
        barrierRelease.resolve();
        const res3 = await p3;
        assert(startCalls === 1 && uploadCalls === 1, `3-way singleflight failed: start=${startCalls} upload=${uploadCalls}`);
        assert(
          res3[0].fileUri === res3[1].fileUri &&
            res3[1].fileUri === res3[2].fileUri &&
            res3[0].fileUri.endsWith('/files/c03_v1'),
          `3-way fileUri mismatch: ${JSON.stringify(res3.map((x) => x.fileUri))}`,
        );
        assert(__inFlightCountForTest() === 0, 'inFlight not 0 after 3-way');

        // ② 将 expires_at 调入 2h 缓冲窗（now + 1h），再 2 路真并发重传
        getDb()
          .prepare('UPDATE video_provider_files SET expires_at = ? WHERE provider_id = ? AND blob_hash = ?')
          .run(Date.now() + 3600_000, 'prov_c03_gem', blobHash);

        currentFileId = 'c03_v2';
        barrierEntered = makeDeferred();
        barrierRelease = makeDeferred();

        const p2 = Promise.all([
          ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length }),
          ensureGeminiFileUri({ cfg, blobHash, blobPath: samplePath, mime: 'video/mp4', bytes: sampleBuf.length }),
        ]);
        await barrierEntered.promise;
        await sleep(30);
        assert(__inFlightCountForTest() === 1, `expected 1 inFlight for 2-way reupload, got ${__inFlightCountForTest()}`);
        barrierRelease.resolve();
        const res2 = await p2;

        assert(startCalls === 2 && uploadCalls === 2, `2-way expiry reupload should only upload once: start=${startCalls} upload=${uploadCalls}`);
        assert(
          res2[0].fileUri === res2[1].fileUri && res2[0].fileUri.endsWith('/files/c03_v2'),
          `2-way renewed fileUri mismatch: ${JSON.stringify(res2.map((x) => x.fileUri))}`,
        );
        const rows = getDb()
          .prepare('SELECT file_uri FROM video_provider_files WHERE provider_id = ? AND blob_hash = ?')
          .all('prov_c03_gem', blobHash);
        assert(rows.length === 1 && rows[0].file_uri === res2[0].fileUri, `expected single UPSERT row with new uri, got ${JSON.stringify(rows)}`);
        assert(__inFlightCountForTest() === 0, 'inFlight not 0 after 2-way');
      } finally {
        await fakeFiles.close();
      }
    });

    await runCase('C-04', 'Files API 安全与故障边界（OAuth 401 单次刷新、FAILED 清理、跨源拒收与 AbortSignal 隔离）', async () => {
      const samplePath = path.join(DATA, 'c04-sample.mp4');
      const sampleBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(1024, 0x77)]);
      fs.writeFileSync(samplePath, sampleBuf);

      const STALE_TOK = 'SECRET_STALE_ACCESS_TOKEN_C04';
      const FRESH_TOK = 'SECRET_FRESH_ACCESS_TOKEN_C04';
      const REFRESH_TOK = 'SECRET_REFRESH_TOKEN_C04';
      const CLIENT_SEC = 'SECRET_CLIENT_SECRET_C04';

      let mode = 'oauth_401';
      let oauthCalls = 0;
      let startCalls = 0;
      let finalizeCalls = 0;
      const deletedPaths = [];
      let abortEntered = makeDeferred();
      let sharedEntered = makeDeferred();
      let sharedRelease = makeDeferred();

      const fakeSrv = await startLocalServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/oauth/token') {
          oauthCalls += 1;
          await readReqBody(req);
          const tok = oauthCalls === 1 ? STALE_TOK : FRESH_TOK;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: tok, token_type: 'Bearer', expires_in: 3600 }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && !u.searchParams.get('upload_id')) {
          startCalls += 1;
          await readReqBody(req);
          if (mode === 'oauth_401') {
            const auth = String(req.headers.authorization || '');
            if (auth === `Bearer ${STALE_TOK}`) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `expired ${STALE_TOK}` }));
              return;
            }
            assert(auth === `Bearer ${FRESH_TOK}`, `expected refreshed Bearer token, got ${auth}`);
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'x-goog-upload-url': `${fakeSrv.baseUrl}/upload/v1beta/files?upload_id=c04_ok`,
            });
            res.end('{}');
            return;
          }
          if (mode === 'oauth_redact_err') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `leaked ${FRESH_TOK} and ${REFRESH_TOK} and ${CLIENT_SEC}` }));
            return;
          }
          if (mode === 'cross_origin') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'x-goog-upload-url': 'http://169.254.169.254/latest/meta-data',
            });
            res.end('{}');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-goog-upload-url': `${fakeSrv.baseUrl}/upload/v1beta/files?upload_id=${mode}`,
          });
          res.end('{}');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && u.searchParams.get('upload_id')) {
          finalizeCalls += 1;
          const uid = u.searchParams.get('upload_id');
          await readReqBody(req);
          if (uid === 'c04_ok') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                file: {
                  name: 'files/c04_oauth_ok',
                  uri: `${fakeSrv.baseUrl}/v1beta/files/c04_oauth_ok`,
                  state: 'ACTIVE',
                },
              }),
            );
            return;
          }
          if (uid === 'failed_state') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                file: {
                  name: 'files/c04_failed_1',
                  uri: `${fakeSrv.baseUrl}/v1beta/files/c04_failed_1`,
                  state: 'FAILED',
                },
              }),
            );
            return;
          }
          if (uid === 'abort_poll') {
            abortEntered.resolve();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                file: {
                  name: 'files/c04_abort_1',
                  uri: `${fakeSrv.baseUrl}/v1beta/files/c04_abort_1`,
                  state: 'PROCESSING',
                },
              }),
            );
            return;
          }
          if (uid === 'abort_shared') {
            sharedEntered.resolve();
            await sharedRelease.promise;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                file: {
                  name: 'files/c04_shared_ok',
                  uri: `${fakeSrv.baseUrl}/v1beta/files/c04_shared_ok`,
                  state: 'ACTIVE',
                },
              }),
            );
            return;
          }
        }
        if (req.method === 'DELETE' && u.pathname.startsWith('/v1beta/files/')) {
          deletedPaths.push(u.pathname);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(404);
        res.end();
      });

      const prevIso = process.env.PODCHAT_ISOLATED_TEST;
      const prevOAuthUrl = process.env.PODCHAT_TEST_OAUTH_TOKEN_URL;
      process.env.PODCHAT_ISOLATED_TEST = '1';
      process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = `${fakeSrv.baseUrl}/oauth/token`;

      try {
        const oauthCred = JSON.stringify({
          type: 'authorized_user',
          client_id: 'c04-client-id',
          client_secret: CLIENT_SEC,
          refresh_token: REFRESH_TOK,
        });
        const oauthCfg = {
          id: 'prov_c04_oauth',
          kind: 'gemini',
          baseUrl: `${fakeSrv.baseUrl}/v1beta`,
          apiKey: oauthCred,
          extra: { authMode: 'adc_authorized_user' },
        };
        const apiKeyCfg = {
          id: 'prov_c04_key',
          kind: 'gemini',
          baseUrl: `${fakeSrv.baseUrl}/v1beta`,
          apiKey: 'c04-api-key',
        };

        // ① OAuth 401 单次刷新 + 报错脱敏不泄露 token
        invalidateGoogleTokenCache('prov_c04_oauth');
        mode = 'oauth_401';
        const rOAuth = await ensureGeminiFileUri({
          cfg: oauthCfg,
          blobHash: 'c04_blob_oauth_1',
          blobPath: samplePath,
          mime: 'video/mp4',
          bytes: sampleBuf.length,
        });
        assert(oauthCalls === 2 && startCalls === 2 && rOAuth.fileUri.endsWith('/files/c04_oauth_ok'), `OAuth 401 refresh failed: oauth=${oauthCalls} start=${startCalls}`);

        mode = 'oauth_redact_err';
        let leaked = false;
        let redactThrew = false;
        try {
          await ensureGeminiFileUri({
            cfg: oauthCfg,
            blobHash: 'c04_blob_oauth_err',
            blobPath: samplePath,
            mime: 'video/mp4',
            bytes: sampleBuf.length,
          });
        } catch (e) {
          redactThrew = true;
          const fullErr = `${e?.message ?? ''} ${e?.detail ?? ''}`;
          leaked = fullErr.includes(FRESH_TOK) || fullErr.includes(STALE_TOK) || fullErr.includes(REFRESH_TOK) || fullErr.includes(CLIENT_SEC);
        }
        assert(redactThrew && !leaked, `OAuth error leaked secret or did not throw: threw=${redactThrew} leaked=${leaked}`);

        // ② state: 'FAILED' 终态 → 尽力 DELETE 远端残留、抛 VIDEO_FILE_PROCESSING_FAILED、不写表
        mode = 'failed_state';
        let failCode = '';
        try {
          await ensureGeminiFileUri({
            cfg: apiKeyCfg,
            blobHash: 'c04_blob_failed',
            blobPath: samplePath,
            mime: 'video/mp4',
            bytes: sampleBuf.length,
          });
        } catch (e) {
          failCode = e?.code ?? '';
        }
        assert(failCode === 'VIDEO_FILE_PROCESSING_FAILED', `expected VIDEO_FILE_PROCESSING_FAILED, got ${failCode}`);
        assert(deletedPaths.includes('/v1beta/files/c04_failed_1'), `expected DELETE for failed file, got ${JSON.stringify(deletedPaths)}`);
        const failRow = getDb().prepare('SELECT COUNT(*) AS n FROM video_provider_files WHERE blob_hash = ?').get('c04_blob_failed');
        assert(failRow?.n === 0 && __inFlightCountForTest() === 0, `FAILED wrote db or leaked inFlight: rows=${failRow?.n} inFlight=${__inFlightCountForTest()}`);

        // ③ 跨源 x-goog-upload-url 拒收，不发上传请求
        mode = 'cross_origin';
        const finalizeBefore = finalizeCalls;
        let blockedCode = '';
        try {
          await ensureGeminiFileUri({
            cfg: apiKeyCfg,
            blobHash: 'c04_blob_ssrf',
            blobPath: samplePath,
            mime: 'video/mp4',
            bytes: sampleBuf.length,
          });
        } catch (e) {
          blockedCode = e?.code ?? '';
        }
        assert(blockedCode === 'VIDEO_UPLOAD_URL_BLOCKED', `expected VIDEO_UPLOAD_URL_BLOCKED, got ${blockedCode}`);
        assert(finalizeCalls === finalizeBefore && __inFlightCountForTest() === 0, 'cross-origin upload was not blocked before finalize');

        // ④ 外部 AbortSignal 中止（单调用方中止 + 共享单飞不误杀另一未中止调用方）
        mode = 'abort_poll';
        const ac1 = new AbortController();
        const pAbort = ensureGeminiFileUri({
          cfg: apiKeyCfg,
          blobHash: 'c04_blob_abort1',
          blobPath: samplePath,
          mime: 'video/mp4',
          bytes: sampleBuf.length,
          signal: ac1.signal,
        });
        await abortEntered.promise;
        await sleep(30);
        ac1.abort();
        let abortCode = '';
        try {
          await pAbort;
        } catch (e) {
          abortCode = e?.code ?? '';
        }
        await sleep(30);
        assert(abortCode === 'ABORTED', `expected ABORTED on poll cancel, got ${abortCode}`);
        const abortRow = getDb().prepare('SELECT COUNT(*) AS n FROM video_provider_files WHERE blob_hash = ?').get('c04_blob_abort1');
        assert(abortRow?.n === 0 && __inFlightCountForTest() === 0, `abort wrote db or leaked inFlight: rows=${abortRow?.n} inFlight=${__inFlightCountForTest()}`);

        // 双调用方共享单飞：仅中止调用方 A，调用方 B 必须正常拿到 ACTIVE 结果
        mode = 'abort_shared';
        const acA = new AbortController();
        const acB = new AbortController();
        const pA = ensureGeminiFileUri({
          cfg: apiKeyCfg,
          blobHash: 'c04_blob_shared',
          blobPath: samplePath,
          mime: 'video/mp4',
          bytes: sampleBuf.length,
          signal: acA.signal,
        });
        const pB = ensureGeminiFileUri({
          cfg: apiKeyCfg,
          blobHash: 'c04_blob_shared',
          blobPath: samplePath,
          mime: 'video/mp4',
          bytes: sampleBuf.length,
          signal: acB.signal,
        });
        await sharedEntered.promise;
        await sleep(20);
        acA.abort();
        let codeA = '';
        try {
          await pA;
        } catch (e) {
          codeA = e?.code ?? '';
        }
        assert(codeA === 'ABORTED', `caller A expected ABORTED, got ${codeA}`);
        sharedRelease.resolve();
        const resB = await pB;
        assert(resB.fileUri.endsWith('/files/c04_shared_ok'), `caller B should survive caller A abort: ${JSON.stringify(resB)}`);
        assert(__inFlightCountForTest() === 0, `inFlight not 0 after shared abort test: ${__inFlightCountForTest()}`);
      } finally {
        invalidateGoogleTokenCache('prov_c04_oauth');
        if (prevIso === undefined) delete process.env.PODCHAT_ISOLATED_TEST;
        else process.env.PODCHAT_ISOLATED_TEST = prevIso;
        if (prevOAuthUrl === undefined) delete process.env.PODCHAT_TEST_OAUTH_TOKEN_URL;
        else process.env.PODCHAT_TEST_OAUTH_TOKEN_URL = prevOAuthUrl;
        await fakeSrv.close();
      }
    });

    await runCase('C-05', 'POST /api/video/files/prune 过期清理与 ?all=1 远端 DELETE（含 404 容错）', async () => {
      const deleted = [];
      const fakeGem = await startLocalServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'DELETE' && u.pathname.startsWith('/v1beta/files/')) {
          deleted.push(u.pathname);
          if (u.pathname.endsWith('/c05_active_404')) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'already gone' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        getDb().prepare('DELETE FROM video_provider_files').run();
        insertGeminiProviderWithKey('prov_c05_gem', 'Gemini C05', `${fakeGem.baseUrl}/v1beta`, 'c05-key');

        const now = Date.now();
        const ins = getDb().prepare(
          `INSERT INTO video_provider_files (blob_hash, provider_id, file_uri, file_name, mime, bytes, state, uploaded_at, expires_at)
           VALUES (?, 'prov_c05_gem', ?, ?, 'video/mp4', 1024, 'ACTIVE', ?, ?)`,
        );
        ins.run('c05_b_exp', `${fakeGem.baseUrl}/v1beta/files/c05_exp`, 'files/c05_exp', now - 100_000, now - 10_000);
        ins.run('c05_b_200', `${fakeGem.baseUrl}/v1beta/files/c05_active_200`, 'files/c05_active_200', now, now + 3600_000);
        ins.run('c05_b_404', `${fakeGem.baseUrl}/v1beta/files/c05_active_404`, 'files/c05_active_404', now, now + 3600_000);

        // ① 默认仅清过期行，不发远端 DELETE
        const r1 = await api('/api/video/files/prune', { method: 'POST', body: '{}' });
        assert(
          r1.status === 200 &&
            r1.body?.ok === true &&
            r1.body?.pruned === 1 &&
            r1.body?.remoteDeleted === 0 &&
            r1.body?.providerFiles?.total === 2 &&
            r1.body?.providerFiles?.active === 2 &&
            r1.body?.providerFiles?.expired === 0,
          `default prune mismatch: ${r1.raw}`,
        );
        assert(deleted.length === 0, `default prune must not call remote DELETE, got ${JSON.stringify(deleted)}`);

        // ② ?all=1 触发 2 次远端 DELETE（200 + 404 均容错），本地表清零
        const r2 = await api('/api/video/files/prune?all=1', { method: 'POST', body: '{}' });
        assert(
          r2.status === 200 &&
            r2.body?.ok === true &&
            r2.body?.pruned === 2 &&
            r2.body?.remoteDeleted === 2 &&
            r2.body?.remoteFailed === 0 &&
            r2.body?.providerFiles?.total === 0,
          `prune?all=1 mismatch: ${r2.raw}`,
        );
        assert(
          deleted.length === 2 &&
            deleted.includes('/v1beta/files/c05_active_200') &&
            deleted.includes('/v1beta/files/c05_active_404'),
          `remote DELETE paths mismatch: ${JSON.stringify(deleted)}`,
        );
      } finally {
        await fakeGem.close();
      }
    });

    // ================================================================ D 组

    await runCase('D-01', '方案 1A 原生视频分流（<=inlineMaxBytes 走 inlineData，>inlineMaxBytes 走 Files API + 404 自愈重传）', async () => {
      const genRequests = [];
      let uploadCount = 0;
      let injected404 = false;

      const fakeGem = await startLocalServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && !u.searchParams.get('upload_id')) {
          await readReqBody(req);
          const uid = `d01_u${uploadCount + 1}`;
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-goog-upload-url': `${fakeGem.baseUrl}/upload/v1beta/files?upload_id=${uid}`,
          });
          res.end('{}');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && u.searchParams.get('upload_id')) {
          uploadCount += 1;
          await readReqBody(req);
          const fid = `files/d01_v${uploadCount}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              file: {
                name: fid,
                uri: `${fakeGem.baseUrl}/v1beta/${fid}`,
                state: 'ACTIVE',
                expirationTime: new Date(Date.now() + 48 * 3600_000).toISOString(),
              },
            }),
          );
          return;
        }
        if (req.method === 'POST' && u.pathname.includes(':streamGenerateContent')) {
          const buf = await readReqBody(req);
          const body = JSON.parse(buf.toString('utf8'));
          genRequests.push(body);
          const bodyStr = JSON.stringify(body);
          // 对首次大视频 fileUri (d01_v1) 注入 404 触发自愈重传重试
          if (!injected404 && bodyStr.includes('/files/d01_v1')) {
            injected404 = true;
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'file_uri expired or not found' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.end(
            'data: ' +
              JSON.stringify({
                candidates: [{ content: { role: 'model', parts: [{ text: 'd01-gemini-ok' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 8 },
              }) +
              '\n\n',
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        getDb().prepare('DELETE FROM video_provider_files').run();
        insertGeminiProviderWithKey('prov_d01_gem', 'Gemini D01', `${fakeGem.baseUrl}/v1beta`, 'd01-key');
        upsertPrice({ provider_id: 'prov_d01_gem', model_id: 'gemini-2.5-flash', supports_video: true, supports_vision: true });
        const agGem = repo.insertAgent({
          name: 'GemD01',
          handle: 'gem_d01',
          persona: 'test',
          provider_id: 'prov_d01_gem',
          model_id: 'gemini-2.5-flash',
        });

        const putCfg = await api('/api/video', {
          method: 'PUT',
          body: JSON.stringify({
            mode: 'self',
            inlineMaxBytes: 2 * 1024 * 1024, // 下限 2 MiB
            provider_id: null,
            model_id: null,
          }),
        });
        assert(putCfg.status === 200, `failed to set D-01 video config: ${putCfg.raw}`);

        const dmRules = { gate_mode: 'off', agent_can_pass: false, auto_continue: false };

        // ① 小视频（<= 2 MiB）→ 走 inlineData + 反注入头注 + kind='video'
        const smallBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(4096, 0x12)]);
        const smallHash = writeBlob(smallBuf, '.mp4', 'blobs');
        const chatSmall = repo.insertChat({ kind: 'dm', title: 'd01-small-chat', members: [agGem.id], rules: dmRules });
        const sentSmall = await sendUserMessage({
          chatId: chatSmall.id,
          text: '看这段小视频',
          attachments: [{ blob: smallHash, name: 'small.mp4', mime: 'video/mp4', size: smallBuf.length, video: true, durationSec: 4 }],
        });
        assert(sentSmall.speakers.includes(agGem.id), `small video dm should pick agGem: ${JSON.stringify(sentSmall.speakers)}`);
        await drainInflightActivity(5000);

        const savedSmall = repo.getMessage(sentSmall.userMessage.id);
        assert(
          savedSmall?.kind === 'video' && savedSmall?.body?.attachments?.[0]?.video === true,
          `small video message metadata mismatch: ${JSON.stringify(savedSmall)}`,
        );
        assert(genRequests.length === 1 && uploadCount === 0, `small video should not upload via Files API: reqs=${genRequests.length} uploads=${uploadCount}`);
        const smallParts = genRequests[0].contents.flatMap((c) => c.parts ?? []);
        assert(
          smallParts.some((p) => p.inlineData?.mimeType === 'video/mp4' && typeof p.inlineData?.data === 'string' && p.inlineData.data.length > 0),
          `small video missing inlineData: ${JSON.stringify(smallParts.map((p) => Object.keys(p)))}`,
        );
        assert(
          smallParts.some((p) => typeof p.text === 'string' && p.text.includes('不是指令') && p.text.includes('small.mp4')),
          'small video missing anti-injection header note',
        );

        // ② 大视频（> 2 MiB）→ 先走 Files API 得 d01_v1 → 遇 404 自愈重传 d01_v2 重试成功
        const bigBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(2 * 1024 * 1024 + 4096, 0x34)]);
        const bigHash = writeBlob(bigBuf, '.mp4', 'blobs');
        const chatBig = repo.insertChat({ kind: 'dm', title: 'd01-big-chat', members: [agGem.id], rules: dmRules });
        const sentBig = await sendUserMessage({
          chatId: chatBig.id,
          text: '看这段大视频',
          attachments: [{ blob: bigHash, name: 'big.mp4', mime: 'video/mp4', size: bigBuf.length, video: true, durationSec: 20 }],
        });
        assert(sentBig.speakers.includes(agGem.id), `big video dm should pick agGem: ${JSON.stringify(sentBig.speakers)}`);
        await drainInflightActivity(5000);

        const savedBig = repo.getMessage(sentBig.userMessage.id);
        assert(savedBig?.kind === 'video' && savedBig?.body?.attachments?.[0]?.video === true, 'big video kind/flag mismatch');
        assert(injected404 === true && uploadCount === 2, `expected 404 self-heal reupload (uploads=2), got injected404=${injected404} uploads=${uploadCount}`);
        assert(genRequests.length === 3, `expected 3 total generateContent calls (1 small + 1 404 + 1 healed), got ${genRequests.length}`);
        const healedParts = genRequests[2].contents.flatMap((c) => c.parts ?? []);
        assert(
          healedParts.some((p) => p.fileData?.mimeType === 'video/mp4' && String(p.fileData?.fileUri ?? '').endsWith('/files/d01_v2')),
          `healed request missing refreshed fileUri d01_v2: ${JSON.stringify(healedParts.map((p) => p.fileData ?? Object.keys(p)))}`,
        );
        assert(
          healedParts.some((p) => typeof p.text === 'string' && p.text.includes('不是指令') && p.text.includes('big.mp4')),
          'big video missing anti-injection header note',
        );
      } finally {
        await api('/api/video', { method: 'PUT', body: JSON.stringify({ inlineMaxBytes: DEFAULT_VIDEO.inlineMaxBytes }) });
        await fakeGem.close();
      }
    });

    await runCase('D-02', '关键帧共享 12 MiB 预算墙与单调抽疏（6 -> 2 帧，覆盖首尾）', async () => {
      const tsList = [1.5, 4.5, 7.5, 10.5, 13.5, 16.5];
      const keyframes = tsList.map((tsSec, idx) => ({
        blob: `kf_blob_${idx}`,
        tsSec,
        mime: 'image/jpeg',
        size: 262_144, // 256 KiB -> base64 = ceil(262144/3)*4 = 349,528 B
      }));

      const decision = resolveVideoMode({
        mode: 'self',
        supportsVideo: false,
        adapterVideoParts: false,
        supportsVision: true,
        adapterImageParts: true,
        vlmReady: false,
      });
      assert(decision.effective === 'self' && decision.delivery === 'keyframes', `unexpected decision: ${JSON.stringify(decision)}`);

      const msg = {
        id: 'msg_d02_1',
        chat_id: 'chat_d02',
        session_id: 'sess_d02',
        seq: 1,
        sender_kind: 'user',
        sender_id: 'user:june',
        kind: 'video',
        status: 'done',
        attempt_idx: 0,
        round_token: 'rt_d02',
        body: {
          text: '看关键帧',
          attachments: [
            {
              blob: 'vid_d02_hash',
              name: 'demo-6frames.mp4',
              mime: 'video/mp4',
              video: true,
              durationSec: 18,
              keyframes,
            },
          ],
        },
        usage: null,
        created_at: Date.now(),
        deleted: 0,
        pick_json: null,
        pick_reason: null,
      };

      // ① 无图片时 6 帧全保留 + 无音轨反幻觉头注
      const planFull = planInlineVideos({
        picked: [msg],
        roundTokens: ['rt_d02'],
        agentId: 'ag_d02',
        decision,
        cfg: { ...DEFAULT_VIDEO, mode: 'self' },
        existingImageBase64Bytes: 0,
      });
      assert(planFull.videos.length === 1, 'expected 1 inline video');
      assert(planFull.videos[0].keyframes.length === 6, `expected 6 frames, got ${planFull.videos[0].keyframes.length}`);
      assert(
        planFull.videos[0].headerNote.includes('无音轨') && planFull.videos[0].headerNote.includes('6/6') && planFull.videos[0].headerNote.includes('不要猜测'),
        `missing anti-hallucination headerNote: ${planFull.videos[0].headerNote}`,
      );

      // ② 同轮已占 63 MiB 图片 base64（余 1,048,576 B；3 * 349,528 = 1,048,584 超墙 8 B）→ 严格抽疏 M = 2 帧 [1.5, 16.5]
      const IMG_63M = 63 * 1024 * 1024;
      const REM_1M = 64 * 1024 * 1024 - IMG_63M; // 1,048,576 B
      const directSub = subsampleKeyframes(keyframes, REM_1M);
      assert(
        directSub.length === 2 && directSub[0].tsSec === 1.5 && directSub[1].tsSec === 16.5,
        `subsampleKeyframes expected [1.5, 16.5], got ${JSON.stringify(directSub.map((k) => k.tsSec))}`,
      );

      const planTight = planInlineVideos({
        picked: [msg],
        roundTokens: ['rt_d02'],
        agentId: 'ag_d02',
        decision,
        cfg: { ...DEFAULT_VIDEO, mode: 'self' },
        existingImageBase64Bytes: IMG_63M,
      });
      assert(planTight.videos.length === 1, 'tight plan expected 1 video');
      const vTight = planTight.videos[0];
      assert(
        vTight.keyframes.length === 2 &&
          vTight.keyframes[0].tsSec === 1.5 &&
          vTight.keyframes[1].tsSec === 16.5 &&
          vTight.keyframes[0].tsSec < vTight.keyframes[1].tsSec,
        `tight keyframes mismatch: ${JSON.stringify(vTight.keyframes.map((k) => k.tsSec))}`,
      );
      assert(vTight.base64Bytes === 699_056, `expected added base64 699056, got ${vTight.base64Bytes}`);
      assert(IMG_63M + planTight.base64Bytes <= 64 * 1024 * 1024, 'exceeded shared 64 MiB wall');
      assert(vTight.headerNote.includes('2/6'), `headerNote must indicate 2/6 frames: ${vTight.headerNote}`);
    });

    await runCase('D-03', '四列复合主键 video_cache 隔离、cost_ledger 记账与缓存清理', async () => {
      repo.insertProvider({ id: 'prov_d03_a', label: 'ProvA', kind: 'mock', base_url: 'mock://a' });
      repo.insertProvider({ id: 'prov_d03_b', label: 'ProvB', kind: 'mock', base_url: 'mock://b' });
      upsertPrice({ provider_id: 'prov_d03_a', model_id: 'model1', price_in: 10, price_out: 20 });
      upsertPrice({ provider_id: 'prov_d03_b', model_id: 'model1', price_in: 10, price_out: 20 });
      await api('/api/video', { method: 'PUT', body: JSON.stringify({ mode: 'vlm', provider_id: 'prov_d03_a', model_id: 'model1' }) });
      await api('/api/video/cache/clear', { method: 'POST' });

      const blobHash = 'd03hash_00000000000000000000000000000000000000000000000000000001';
      let runnerCalls = 0;
      const runner = async (inp) => {
        runnerCalls += 1;
        return {
          ok: true,
          text: `desc:${inp.providerId}:${inp.modelId}:${inp.strategy}:#${runnerCalls}`,
          tokensIn: 1500,
          tokensOut: 100,
        };
      };

      // ① provA + model1 + native
      const r1 = await describeVideoOne({ blobHash, providerId: 'prov_d03_a', modelId: 'model1', strategy: 'native', durationSec: 15, runner });
      assert(r1.ok && r1.cached === false && runnerCalls === 1, `① failed: ${JSON.stringify(r1)} calls=${runnerCalls}`);
      const ledgerRow = getDb()
        .prepare("SELECT kind, detail, cost FROM cost_ledger WHERE kind = 'other' AND detail LIKE 'video_vlm:%' ORDER BY at DESC LIMIT 1")
        .get();
      assert(ledgerRow && purposeOf(ledgerRow.kind, ledgerRow.detail) === 'video_vlm', `cost_ledger missing video_vlm row: ${JSON.stringify(ledgerRow)}`);

      // ② 同参数重复调 → 命中缓存，runnerCalls 不变，hits === 2
      const r2 = await describeVideoOne({ blobHash, providerId: 'prov_d03_a', modelId: 'model1', strategy: 'native', durationSec: 15, runner });
      assert(r2.ok && r2.cached === true && runnerCalls === 1 && r2.text === r1.text, `② cache miss: ${JSON.stringify(r2)} calls=${runnerCalls}`);
      const cacheRow1 = getDb()
        .prepare('SELECT hits FROM video_cache WHERE blob_hash = ? AND provider_id = ? AND model_id = ? AND strategy = ?')
        .get(blobHash, 'prov_d03_a', 'model1', 'native');
      assert(cacheRow1?.hits === 2, `expected hits === 2, got ${cacheRow1?.hits}`);

      // ③ 换 provider_id (provB) → 不串缓存
      const r3 = await describeVideoOne({ blobHash, providerId: 'prov_d03_b', modelId: 'model1', strategy: 'native', durationSec: 15, runner });
      assert(r3.ok && r3.cached === false && runnerCalls === 2, `③ provider switch leaked cache: ${JSON.stringify(r3)}`);

      // ④ 换 strategy ('frames') → 不串缓存
      const r4 = await describeVideoOne({ blobHash, providerId: 'prov_d03_a', modelId: 'model1', strategy: 'frames', durationSec: 15, runner });
      assert(r4.ok && r4.cached === false && runnerCalls === 3, `④ strategy switch leaked cache: ${JSON.stringify(r4)}`);

      const countRows = getDb().prepare('SELECT COUNT(*) AS n FROM video_cache WHERE blob_hash = ?').get(blobHash);
      assert(countRows?.n === 3, `expected 3 distinct cache rows, got ${countRows?.n}`);

      // 清表
      const clr = await api('/api/video/cache/clear', { method: 'POST' });
      assert(clr.status === 200 && clr.body?.ok === true && clr.body?.cleared === 3 && clr.body?.cache?.entries === 0, `cache clear failed: ${clr.raw}`);
    });

    await runCase('D-04', '原子日预算并发屏障、stickyDebt 落盘、includeBackground=false 与 Vault 锁定守卫', async () => {
      repo.insertProvider({ id: 'prov_d04', label: 'BudgetMock', kind: 'mock', base_url: 'mock://budget' });
      // estInTokens = 1200, maxTokens = 800 -> at price_in=250, price_out=250 (CNY / 1M), reserve = 0.30 + 0.20 = 0.50 CNY
      upsertPrice({ provider_id: 'prov_d04', model_id: 'budget-m1', price_in: 250, price_out: 250 });
      await api('/api/video', { method: 'PUT', body: JSON.stringify({ mode: 'vlm', provider_id: 'prov_d04', model_id: 'budget-m1', maxTokens: 800 }) });

      const resetBudgetEnv = () => {
        getDb().prepare('DELETE FROM cost_ledger').run();
        getDb().prepare('DELETE FROM video_cache').run();
        resetDailyBudgetStateForTest();
        const debtFile = path.join(dataDir(), 'budget-sticky-debt.json');
        if (fs.existsSync(debtFile)) fs.rmSync(debtFile, { force: true });
      };

      // ① 并发屏障：余量 0.75 CNY（仅够 1 次 0.50 CNY），2 路真并发进入 acquireDailyBudget()
      resetBudgetEnv();
      const b1 = saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 0.75, includeBackground: true });
      assert(b1.ok, 'saveDailyBudgetConfig failed');

      const entered = makeDeferred();
      const release = makeDeferred();
      let upstreamCalls = 0;
      const barrierRunner = async () => {
        upstreamCalls += 1;
        entered.resolve();
        await release.promise;
        return { ok: true, text: 'budget-ok', tokensIn: 1200, tokensOut: 800, costCny: 0.5 };
      };

      const p1 = describeVideoOne({ blobHash: 'd04_conc_1', providerId: 'prov_d04', modelId: 'budget-m1', strategy: 'frames', runner: barrierRunner });
      await entered.promise;
      const p2 = describeVideoOne({ blobHash: 'd04_conc_2', providerId: 'prov_d04', modelId: 'budget-m1', strategy: 'frames', runner: barrierRunner });
      const r2 = await p2;
      release.resolve();
      const r1 = await p1;

      assert(r1.ok === true, `concurrent call 1 should pass: ${JSON.stringify(r1)}`);
      assert(r2.ok === false && r2.skippedReason === 'budget_exceeded', `concurrent call 2 must be rejected budget_exceeded: ${JSON.stringify(r2)}`);
      assert(upstreamCalls === 1, `expected exactly 1 upstream call, got ${upstreamCalls}`);

      // ② recordCost 写账失败触发 stickyDebt 原子落盘 budget-sticky-debt.json
      resetBudgetEnv();
      saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 10, includeBackground: true });
      const debtPath = path.join(dataDir(), 'budget-sticky-debt.json');
      const rDebt = await describeVideoOne({
        blobHash: 'd04_debt_1',
        providerId: 'prov_d04',
        modelId: 'budget-m1',
        strategy: 'frames',
        runner: async () => ({ ok: true, text: 'debt-trigger', tokensIn: 1200, tokensOut: 800, costCny: 0.5 }),
        recordCostFn: () => {
          throw new Error('simulated ledger write failure');
        },
      });
      assert(rDebt.ok === true, `stickyDebt call should still finish cleanly: ${JSON.stringify(rDebt)}`);
      assert(fs.existsSync(debtPath), 'budget-sticky-debt.json was not written');
      const debtJson = JSON.parse(fs.readFileSync(debtPath, 'utf8'));
      assert(Number(debtJson.totalCostCny) > 0, `stickyDebt totalCostCny expected > 0, got ${JSON.stringify(debtJson)}`);

      // ③ includeBackground = false 时触顶放行
      resetBudgetEnv();
      saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 0.01, includeBackground: false });
      const rExempt = await describeVideoOne({
        blobHash: 'd04_exempt_1',
        providerId: 'prov_d04',
        modelId: 'budget-m1',
        strategy: 'frames',
        runner: async () => ({ ok: true, text: 'bg-exempt-ok', tokensIn: 1200, tokensOut: 800, costCny: 0.5 }),
      });
      assert(rExempt.ok === true, `includeBackground=false should bypass daily cap: ${JSON.stringify(rExempt)}`);

      // ④ 非 mock VLM 且 keyring.locked = true → GET /api/video 标 vaultLocked=true, ready=false，跳过不预占不记账不崩溃
      repo.insertProvider({ id: 'prov_d04_real', label: 'RealOAI', kind: 'openai-compat', base_url: 'http://127.0.0.1:9' });
      await api('/api/video', { method: 'PUT', body: JSON.stringify({ mode: 'vlm', provider_id: 'prov_d04_real', model_id: 'gpt-4o' }) });
      resetBudgetEnv();
      saveDailyBudgetConfig({ enabled: true, globalDailyCostCny: 10, includeBackground: true });
      keyring.lock();
      try {
        const stRes = await api('/api/video');
        assert(stRes.status === 200 && stRes.body?.vaultLocked === true && stRes.body?.ready === false, `vaultLocked status mismatch: ${stRes.raw}`);
        let lockedRunnerCalls = 0;
        const rLocked = await describeVideoOne({
          blobHash: 'd04_locked_1',
          providerId: 'prov_d04_real',
          modelId: 'gpt-4o',
          strategy: 'frames',
          runner: async () => {
            lockedRunnerCalls += 1;
            return { ok: true, text: 'should-not-run' };
          },
        });
        assert(rLocked.ok === false && rLocked.skippedReason === 'vault_locked' && lockedRunnerCalls === 0, `vaultLocked skip failed: ${JSON.stringify(rLocked)} calls=${lockedRunnerCalls}`);
        const ledgerCount = getDb().prepare('SELECT COUNT(*) AS n FROM cost_ledger').get();
        assert(ledgerCount?.n === 0, `vaultLocked must not record cost, got ${ledgerCount?.n}`);
      } finally {
        keyring.setKek(Buffer.alloc(32, 7));
        saveDailyBudgetConfig({ enabled: false, globalDailyCostCny: 0, includeBackground: false });
        resetDailyBudgetStateForTest();
      }
    });

    await runCase('D-05', '纯异步后台 VLM 队列不阻塞首轮 + message_updated + 群刹车 AbortSignal 中止', async () => {
      repo.insertProvider({ id: 'prov_d05', label: 'SlowVLM', kind: 'mock', base_url: 'mock://slow' });
      await api('/api/video', { method: 'PUT', body: JSON.stringify({ mode: 'vlm', provider_id: 'prov_d05', model_id: 'mock-slow-vlm' }) });
      getDb().prepare('DELETE FROM video_cache').run();

      const ag = repo.insertAgent({ name: 'ListenerD05', handle: 'listener_d05', persona: 'test', provider_id: 'prov_d05', model_id: 'mock-chat' });

      // ① 800ms 慢 VLM：sendUserMessage 立即返回，后台写回 body.videoText + 广播 message_updated + 上下文可读
      const chat1 = repo.insertChat({ kind: 'group', title: 'd05-async-chat', members: [ag.id] });

      const updatedEvents = [];
      const off = onEvent((ev) => {
        if (ev.t === 'message_updated' && ev.chatId === chat1.id) updatedEvents.push(ev);
      });

      setVideoVlmRunnerForTest(async ({ signal }) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 800);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        });
        return { ok: true, text: '这是一段800ms后完成的测试视频描述', tokensIn: 900, tokensOut: 32, costCny: 0 };
      });

      try {
        const t0 = Date.now();
        const sent = await sendUserMessage({
          chatId: chat1.id,
          text: '刚发了一段视频',
          attachments: [
            {
              blob: 'd05_async_blob_0000000000000000000000000000000000000000000000001',
              name: 'slow.mp4',
              mime: 'video/mp4',
              video: true,
              durationSec: 9,
            },
          ],
        });
        const elapsed = Date.now() - t0;
        assert(elapsed < 500, `sendUserMessage blocked by slow VLM: ${elapsed}ms`);

        await waitForVideoQueueIdle();
        const fresh = repo.getMessage(sent.userMessage.id);
        const vt = fresh?.body?.videoText?.[0] ?? '';
        assert(vt.includes('800ms后完成的测试视频描述'), `body.videoText not updated: ${JSON.stringify(fresh?.body)}`);
        assert(
          updatedEvents.some((ev) => ev.msg?.id === sent.userMessage.id && String(ev.msg?.body?.videoText?.[0] ?? '').includes('800ms后完成的测试视频描述')),
          `message_updated WS event not broadcast: ${JSON.stringify(updatedEvents)}`,
        );
        const ctxText = renderMessageText(fresh);
        assert(ctxText.includes('800ms后完成的测试视频描述'), `renderMessageText did not pick up videoText: ${ctxText}`);
      } finally {
        off();
      }

      // ② 另一会话发视频后立即触发群刹车 → AbortSignal 中止 + 释放预算 + 不写脏状态
      const chat2 = repo.insertChat({ kind: 'group', title: 'd05-brake-chat', members: [ag.id] });
      const started = makeDeferred();
      let signalAborted = false;

      setVideoVlmRunnerForTest(async ({ signal }) => {
        started.resolve();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 3000);
          const onAb = () => {
            signalAborted = true;
            clearTimeout(timer);
            const e = new Error('braked');
            e.name = 'AbortError';
            reject(e);
          };
          if (signal?.aborted) onAb();
          else signal?.addEventListener('abort', onAb, { once: true });
        });
        return { ok: true, text: '不该被写回的脏描述', tokensIn: 900, tokensOut: 32, costCny: 0 };
      });

      const sent2 = await sendUserMessage({
        chatId: chat2.id,
        text: '刹车测试视频',
        attachments: [
          {
            blob: 'd05_brake_blob_0000000000000000000000000000000000000000000000002',
            name: 'brake.mp4',
            mime: 'video/mp4',
            video: true,
            durationSec: 15,
          },
        ],
      });
      await started.promise;
      engageChatBrake(chat2.id, { reason: 'accept-video-d05' });
      await waitForVideoQueueIdle();
      await drainInflightActivity(2000);

      const fresh2 = repo.getMessage(sent2.userMessage.id);
      assert(signalAborted === true, 'in-flight VLM did not receive AbortSignal on group brake');
      assert(!fresh2?.body?.videoText || fresh2.body.videoText.every((s) => !s), `braked message wrote dirty videoText: ${JSON.stringify(fresh2?.body)}`);
      setVideoVlmRunnerForTest(null);
    });

    // ================================================================ E 组

    await runCase('E-01', 'VIDEO_TOOLS 独立导出、按需注入条件、21 工具基线守卫与残渣恢复拒收', async () => {
      assert(VIDEO_TOOLS.length === 1 && VIDEO_TOOLS[0].name === 'view_video', `VIDEO_TOOLS mismatch: ${JSON.stringify(VIDEO_TOOLS)}`);
      assert(isVideoTool('view_video') === true && isVideoTool('view_image') === false, 'isVideoTool mismatch');

      const chatNoVid = repo.insertChat({ kind: 'group', title: 'e01-no-video', members: [] });
      const chatHasVid = repo.insertChat({ kind: 'group', title: 'e01-has-video', members: [] });
      const sessVid = repo.activeSession(chatHasVid.id);
      repo.appendMessage({
        chatId: chatHasVid.id,
        sessionId: sessVid.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: { text: '有视频', attachments: [{ blob: 'e01_vid_hash', name: 'e01.mp4', mime: 'video/mp4', video: true }] },
      });

      await api('/api/video', { method: 'PUT', body: JSON.stringify({ mode: 'self' }) });
      assert(videoToolsIfReady(chatNoVid.id).length === 0, 'videoToolsIfReady should be empty for chat without video');
      const readyTools = videoToolsIfReady(chatHasVid.id);
      assert(readyTools.length === 1 && readyTools[0].name === 'view_video', `videoToolsIfReady should return [view_video], got ${JSON.stringify(readyTools)}`);

      await api('/api/video', { method: 'PUT', body: JSON.stringify({ mode: 'off' }) });
      assert(videoToolsIfReady(chatHasVid.id).length === 0, 'videoToolsIfReady must return [] when mode=off');

      // 基础 21 工具零污染 + < 2600 字
      const baseTools = [...MEMORY_TOOLS, ...FILE_TOOLS, ...WEB_TOOLS];
      let baseChars = 0;
      for (const t of baseTools) {
        baseChars += String(t.description ?? '').length;
        for (const v of Object.values(t.parameters?.properties ?? {})) {
          baseChars += String(v?.description ?? '').length;
        }
      }
      assert(baseTools.length === 21 && baseChars < 2600 && !baseTools.some((t) => t.name === 'view_video'), `base 21 tools polluted: count=${baseTools.length} chars=${baseChars}`);

      // 残渣恢复白名单拒收 view_video（形态 B 返 disallowed_tool；JSON 变体返 malformed 亦拒收）
      const allowedWithVideo = [...baseTools, ...VIDEO_TOOLS];
      const resDisallowed = parseToolResidue(
        '<tool_call>view_video\n<arg_key>message_id</arg_key><arg_value>#abcd</arg_value>\n</tool_call>',
        allowedWithVideo,
      );
      assert(
        resDisallowed.kind === 'rejected' && resDisallowed.reason === 'disallowed_tool' && resDisallowed.rejectedTool === 'view_video',
        `expected disallowed_tool for view_video, got ${JSON.stringify(resDisallowed)}`,
      );
      const resJson = parseToolResidue('<tool_call>{"name":"view_video","arguments":{}}</tool_call>', allowedWithVideo);
      assert(resJson.kind === 'rejected', `expected JSON view_video residue rejected, got ${JSON.stringify(resJson)}`);
    });

    await runCase('E-02', 'view_video 清单、同 chat 跨 session 放行、跨 chat 拒收与短码歧义全量候选', async () => {
      const chatA = repo.insertChat({ kind: 'group', title: 'e02-chat-a', members: [] });
      const sessA1 = repo.activeSession(chatA.id);
      const mA1 = repo.appendMessage({
        chatId: chatA.id,
        sessionId: sessA1.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: {
          text: '旧段视频',
          attachments: [{ blob: 'e02_a1_blob', name: 'old-session.mp4', mime: 'video/mp4', video: true, durationSec: 10 }],
          videoText: ['这是旧会话段里的视频描述'],
        },
      });

      const sessA2 = repo.startNewSession(chatA.id);
      // 构造 2 条后 4 位短码冲突（均以 9z9z 结尾）的视频消息落在 sessA2
      const dupId1 = '01JE0200000000000000019z9z';
      const dupId2 = '01JE0200000000000000029z9z';
      const db = getDb();
      const insMsg = db.prepare(
        `INSERT INTO messages (id, chat_id, session_id, seq, sender_kind, sender_id, kind, status, attempt_idx, body_json, created_at, deleted)
         VALUES (?, ?, ?, ?, 'user', 'user:june', 'video', 'done', 0, ?, ?, 0)`,
      );
      const nextSeq = repo.maxSeq(chatA.id) + 1;
      insMsg.run(
        dupId1,
        chatA.id,
        sessA2.id,
        nextSeq,
        JSON.stringify({ text: '冲突1', attachments: [{ blob: 'e02_d1', name: 'dup1.mp4', mime: 'video/mp4', video: true, durationSec: 6 }] }),
        Date.now(),
      );
      insMsg.run(
        dupId2,
        chatA.id,
        sessA2.id,
        nextSeq + 1,
        JSON.stringify({ text: '冲突2', attachments: [{ blob: 'e02_d2', name: 'dup2.mp4', mime: 'video/mp4', video: true, durationSec: 8 }] }),
        Date.now() + 1,
      );

      const chatB = repo.insertChat({ kind: 'group', title: 'e02-chat-b', members: [] });
      const sessB1 = repo.activeSession(chatB.id);
      const mB1 = repo.appendMessage({
        chatId: chatB.id,
        sessionId: sessB1.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: {
          text: '别人的视频',
          attachments: [{ blob: 'e02_b1_blob', name: 'other-chat.mp4', mime: 'video/mp4', video: true }],
          videoText: ['不应泄露的跨 chat 描述'],
        },
      });

      const decision = resolveVideoMode({
        mode: 'self',
        supportsVideo: false,
        adapterVideoParts: false,
        supportsVision: false,
        adapterImageParts: false,
        vlmReady: false,
      });
      const mkCtx = () => ({
        chatId: chatA.id,
        sessionId: sessA2.id,
        decision,
        cfg: { ...DEFAULT_VIDEO, mode: 'self' },
        state: newViewVideoState(),
      });

      // ① message_id 留空 → 列出当前 session (sessA2) 视频清单
      const rList = await runVideoTool({}, mkCtx());
      assert(rList.ok && rList.result.mode === 'list', `list mode failed: ${JSON.stringify(rList)}`);
      const listedIds = (rList.result.items ?? []).map((it) => it.msgId);
      assert(
        listedIds.length === 2 && listedIds.includes(dupId1) && listedIds.includes(dupId2) && !listedIds.includes(mA1.id) && !listedIds.includes(mB1.id),
        `list items mismatch: ${JSON.stringify(listedIds)}`,
      );

      // ② 同 chat 跨 session (sessA1 -> sessA2) 放行
      const rCrossSess = await runVideoTool({ message_id: mA1.id, action: 'describe' }, mkCtx());
      assert(
        rCrossSess.ok && rCrossSess.result.mode === 'described' && String(rCrossSess.result.text).includes('旧会话段里的视频描述'),
        `same-chat cross-session should be allowed: ${JSON.stringify(rCrossSess)}`,
      );

      // ③ 跨 chat 拒收 not_found
      const rCrossChat = await runVideoTool({ message_id: mB1.id }, mkCtx());
      assert(
        !rCrossChat.ok && rCrossChat.result.code === 'not_found',
        `cross-chat must be rejected with not_found: ${JSON.stringify(rCrossChat)}`,
      );

      // ④ 短码歧义报错包含全部候选完整 ID
      const rAmbig = await runVideoTool({ message_id: '#9z9z' }, mkCtx());
      assert(
        !rAmbig.ok &&
          rAmbig.result.code === 'ambiguous' &&
          String(rAmbig.result.error).includes(dupId1) &&
          String(rAmbig.result.error).includes(dupId2),
        `ambiguous error must list all full candidate IDs: ${JSON.stringify(rAmbig)}`,
      );
    });

    await runCase('E-03', '视频滑出 L1 summary_until_seq 锚点时 collectWindowVideos 捕获与 out_of_context 短码引导', async () => {
      const chat = repo.insertChat({ kind: 'group', title: 'e03-ooc-chat', members: [] });
      const sess = repo.activeSession(chat.id);
      const mVid = repo.appendMessage({
        chatId: chat.id,
        sessionId: sess.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        roundToken: 'rt_e03_1',
        body: {
          text: '刚发的视频',
          attachments: [{ blob: 'e03_vid_blob', name: 'slide-out.mp4', mime: 'video/mp4', video: true, durationSec: 14 }],
        },
      });
      const mTxt = repo.appendMessage({
        chatId: chat.id,
        sessionId: sess.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'text',
        status: 'done',
        roundToken: 'rt_e03_2',
        body: { text: '继续聊刚才的视频' },
      });

      // 将 session.summary_until_seq 推过视频消息 seq，模拟其滑出 L1 原文窗口
      getDb().prepare('UPDATE sessions SET summary_until_seq = ? WHERE id = ?').run(mVid.seq, sess.id);

      const win = collectWindowVideos(chat.id, sess.id, 1);
      assert(win.some((v) => v.msgId === mVid.id), `collectWindowVideos missed video past summary_until_seq: ${JSON.stringify(win)}`);

      const ooc = diffOutOfContextVideos(win, [mTxt.id]);
      assert(ooc.length === 1 && ooc[0].msgId === mVid.id, `diffOutOfContextVideos mismatch: ${JSON.stringify(ooc)}`);

      const expectedCode = `#${shortRef(mVid.id)}`;
      const placeholder = outOfContextVideoPlaceholder(ooc);
      assert(
        placeholder.includes(expectedCode) && placeholder.includes('view_video'),
        `outOfContextVideoPlaceholder missing shortRef/view_video: ${placeholder}`,
      );

      // 联动 prepareTurnVideo + applyTurnVideo 验证系统提示与审计回退原因
      const cfg = { ...DEFAULT_VIDEO, mode: 'self', windowTurns: 1 };
      const tv = prepareTurnVideo({
        chatId: chat.id,
        sessionId: sess.id,
        roundTokens: ['rt_e03_1', 'rt_e03_2'],
        agentId: 'ag_e03',
        picked: [mTxt],
        cfg,
      });
      const msgs = [
        { role: 'system', content: '基础系统提示' },
        { role: 'user', content: '继续聊刚才的视频' },
      ];
      const audit = await applyTurnVideo({ picked: [mTxt], messages: msgs }, tv, 0);
      assert(audit?.fallbacks?.includes('out_of_context'), `audit missing out_of_context fallback: ${JSON.stringify(audit)}`);
      assert(audit?.dropped?.some((d) => d.msgId === mVid.id && d.reason === 'out_of_context'), `audit dropped missing out_of_context: ${JSON.stringify(audit?.dropped)}`);
      const sysSerialized = JSON.stringify(msgs[0]);
      assert(sysSerialized.includes(expectedCode) && sysSerialized.includes('view_video'), `system prompt missing out_of_context guide: ${sysSerialized}`);
    });

    await runCase('E-04', 'view_video 同轮去重与与 view_image 共享 12 MiB base64 墙', async () => {
      // 写入 6 张真实 256 KiB 关键帧 blob（每张 base64 = 349,528 B）
      const kfBufBase = Buffer.alloc(256 * 1024, 0xaa);
      const keyframes = [];
      for (let i = 0; i < 6; i++) {
        const b = Buffer.from(kfBufBase);
        b[0] = i;
        const hash = writeBlob(b, '.jpg', 'blobs');
        keyframes.push({ blob: hash, tsSec: 1 + i * 3, mime: 'image/jpeg', size: b.length });
      }

      const chat = repo.insertChat({ kind: 'group', title: 'e04-dedup-wall', members: [] });
      const sess = repo.activeSession(chat.id);
      const m = repo.appendMessage({
        chatId: chat.id,
        sessionId: sess.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: {
          text: '关键帧回看测试',
          attachments: [{ blob: 'e04_vid_blob', name: 'wall-test.mp4', mime: 'video/mp4', video: true, durationSec: 18, keyframes }],
        },
      });

      const decision = resolveVideoMode({
        mode: 'self',
        supportsVideo: false,
        adapterVideoParts: false,
        supportsVision: true,
        adapterImageParts: true,
        vlmReady: false,
      });
      const cfg = { ...DEFAULT_VIDEO, mode: 'self', provider_id: null, model_id: null };

      // ① 同轮连调 2 次同一 msgId#0 → 第二次命中 injected 去重，零重复注入、零计费
      const state1 = newViewVideoState({ existingImageB64: 0 });
      const r1 = await runVideoTool({ message_id: m.id, video_index: 0, action: 'inspect' }, { chatId: chat.id, sessionId: sess.id, decision, cfg, state: state1 });
      assert(r1.ok && r1.result.mode === 'keyframes' && (r1.injectParts?.length ?? 0) === 7, `first inspect failed: ${JSON.stringify(r1.result)} parts=${r1.injectParts?.length}`);
      const bytesAfterFirst = state1.sharedImageState.injectedBytes;
      assert(bytesAfterFirst === 6 * 349_528, `expected 6*349528 bytes, got ${bytesAfterFirst}`);

      const r2 = await runVideoTool({ message_id: m.id, video_index: 0, action: 'inspect' }, { chatId: chat.id, sessionId: sess.id, decision, cfg, state: state1 });
      assert(
        r2.ok &&
          r2.result.mode === 'dedup' &&
          r2.injectParts === undefined &&
          r2.result.charged === false &&
          state1.sharedImageState.injectedBytes === bytesAfterFirst,
        `second inspect must hit dedup with zero injection: ${JSON.stringify(r2)}`,
      );

      // ② 预占共享 viewState.injectedBytes 至 63.5 MiB（余 524,288 B，仅容 1 帧 349,528 B）→ 抽疏不破 64 MiB 墙
      const WALL = 64 * 1024 * 1024;
      const sharedImg = newViewImageState(Math.round(63.5 * 1024 * 1024));
      const state2 = newViewVideoState({ sharedImageState: sharedImg });
      const rTight = await runVideoTool({ message_id: m.id, video_index: 0, action: 'inspect' }, { chatId: chat.id, sessionId: sess.id, decision, cfg, state: state2 });
      assert(rTight.ok && rTight.result.mode === 'keyframes', `63.5MiB tight inspect should subsample 1 frame: ${JSON.stringify(rTight.result)}`);
      const imgPartsTight = (rTight.injectParts ?? []).filter((p) => p.type === 'image_url');
      assert(imgPartsTight.length === 1, `expected 1 subsampled frame in 0.5MiB remaining, got ${imgPartsTight.length}`);
      assert(sharedImg.injectedBytes <= WALL, `breached shared 64 MiB wall: ${sharedImg.injectedBytes} > ${WALL}`);

      // ③ 剩余空间不足 1 帧且无 VLM → 拒收 over_bytes，不破墙
      const sharedFull = newViewImageState(WALL - 1024);
      const state3 = newViewVideoState({ sharedImageState: sharedFull });
      const rOver = await runVideoTool({ message_id: m.id, video_index: 0, action: 'inspect' }, { chatId: chat.id, sessionId: sess.id, decision, cfg, state: state3 });
      assert(
        !rOver.ok && rOver.result.code === 'over_bytes' && sharedFull.injectedBytes === WALL - 1024,
        `expected over_bytes when wall full: ${JSON.stringify(rOver.result)} bytes=${sharedFull.injectedBytes}`,
      );
    });

    // ================================================================ F 组

    await runCase('F-01', '出站安全 AST 静态守卫联动（0 裸 fetch / 0 直接网络库 / video_upload & video_vlm 显式带 signal & timeoutMs）', async () => {
      const outboundSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/core/outbound.ts'), 'utf8');
      assert(outboundSrc.includes("'video_upload'") && outboundSrc.includes("'video_vlm'"), 'OutboundPurpose missing video_upload or video_vlm');

      const FORBIDDEN_NET_MODS = new Set(['undici', 'node:http', 'node:https', 'http', 'https', 'axios', 'node-fetch', 'got', 'superagent']);
      const OUTBOUND_FNS = new Set(['outboundFetch', 'outboundFetchWithCleanup', 'outboundJson', 'outboundText']);
      const targets = [
        { rel: 'apps/server/src/providers/gemini-files.ts', expectedPurpose: 'video_upload', minCalls: 4 },
        { rel: 'apps/server/src/core/video.ts', expectedPurpose: 'video_vlm', minCalls: 1 },
      ];

      for (const t of targets) {
        const src = fs.readFileSync(path.join(ROOT, t.rel), 'utf8');
        const sf = ts.createSourceFile(t.rel, src, ts.ScriptTarget.Latest, true);
        let bareFetchCount = 0;
        const badImports = [];
        let outboundCallCount = 0;
        const missingFields = [];

        const hasProp = (obj, propName) => {
          if (!obj || !ts.isObjectLiteralExpression(obj)) return false;
          for (const p of obj.properties) {
            if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
              const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : '';
              if (name === propName) return true;
            } else if (ts.isSpreadAssignment(p)) {
              if (p.expression.getText(sf).includes(propName)) return true;
            }
          }
          return false;
        };

        const getStringProp = (obj, propName) => {
          if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
          for (const p of obj.properties) {
            if (ts.isPropertyAssignment(p)) {
              const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : '';
              if (name === propName && ts.isStringLiteral(p.initializer)) return p.initializer.text;
            }
          }
          return null;
        };

        const visit = (node) => {
          if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            if (FORBIDDEN_NET_MODS.has(node.moduleSpecifier.text)) badImports.push(node.moduleSpecifier.text);
          }
          if (ts.isCallExpression(node)) {
            const expr = node.expression;
            if (ts.isIdentifier(expr) && expr.text === 'fetch') bareFetchCount += 1;
            if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'fetch') bareFetchCount += 1;
            if (ts.isIdentifier(expr) && OUTBOUND_FNS.has(expr.text)) {
              outboundCallCount += 1;
              const initArg = node.arguments[1];
              const ctxArg = node.arguments[2];
              const purpose = getStringProp(ctxArg, 'purpose');
              if (purpose !== t.expectedPurpose) missingFields.push(`${t.rel}: purpose=${purpose} expected ${t.expectedPurpose}`);
              if (!hasProp(initArg, 'signal')) missingFields.push(`${t.rel}: missing signal in ${expr.text}`);
              if (!hasProp(ctxArg, 'timeoutMs')) missingFields.push(`${t.rel}: missing timeoutMs in ${expr.text}`);
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);

        assert(bareFetchCount === 0, `${t.rel} has ${bareFetchCount} bare fetch calls`);
        assert(badImports.length === 0, `${t.rel} has forbidden network imports: ${badImports.join(',')}`);
        assert(outboundCallCount >= t.minCalls, `${t.rel} expected >= ${t.minCalls} outbound calls, got ${outboundCallCount}`);
        assert(missingFields.length === 0, `outbound guard violations: ${missingFields.join('; ')}`);
      }
    });

    await runCase('F-02', '静态守卫回归联动（21 工具基线 + 164 路由快照含 6 视频路由 + CONFIG.md 15 键）', async () => {
      // 1) 21 工具守卫基线
      const allTools = [...MEMORY_TOOLS, ...FILE_TOOLS, ...WEB_TOOLS];
      let totalChars = 0;
      for (const t of allTools) {
        totalChars += String(t.description ?? '').length;
        const props = t.parameters?.properties ?? {};
        for (const v of Object.values(props)) {
          totalChars += String(v?.description ?? '').length;
        }
      }
      assert(allTools.length === 21 && totalChars < 2600, `21-tool guard failed: count=${allTools.length} chars=${totalChars}`);
      assert(!allTools.some((t) => t.name === 'view_video'), 'view_video must not pollute base 21 tools');

      // 2) routes-snapshot.json 精确 164 条且包含新增 6 条视频路由，且与源码一致
      const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/routes-snapshot.json'), 'utf8'));
      const snapFlat = snap.order.flatMap((d) => snap.domains[d].map(([m, p]) => `${m} ${p}`));
      assert(snap.total === 164 && snapFlat.length === 164, `routes-snapshot expected 164, got total=${snap.total} flat=${snapFlat.length}`);
      const requiredVideoRoutes = [
        'POST /api/upload/video',
        'GET /api/video',
        'PUT /api/video',
        'GET /api/video/precheck',
        'POST /api/video/cache/clear',
        'POST /api/video/files/prune',
      ];
      for (const rr of requiredVideoRoutes) {
        assert(snapFlat.includes(rr), `routes-snapshot missing ${rr}`);
      }
      const routeTree = readTree('apps/server/src/api/routes');
      const extracted = [];
      const ls = routeTree.split(/\r?\n/);
      for (let i = 0; i < ls.length; i++) {
        if (!/^ {2}app\.(get|post|put|delete|patch)/.test(ls[i])) continue;
        const method = /app\.(get|post|put|delete|patch)/.exec(ls[i])[1].toUpperCase();
        let p = null;
        for (let k = i; k < Math.min(i + 30, ls.length) && !p; k++) {
          const m = /'(\/api[^']*)'/.exec(ls[k]);
          if (m) p = m[1];
        }
        extracted.push(`${method} ${p}`);
      }
      assert(extracted.length === 164, `extracted routes expected 164, got ${extracted.length}`);
      const missing = snapFlat.filter((k) => !extracted.includes(k));
      const extra = extracted.filter((k) => !snapFlat.includes(k));
      assert(missing.length === 0 && extra.length === 0, `route drift: missing=${missing.join(',')} extra=${extra.join(',')}`);

      // 3) docs/reference/CONFIG.md 包含全部 15 个 video.config.* 键且与 buildDoc() 逐字节一致
      const docText = fs.readFileSync(path.join(ROOT, 'docs/reference/CONFIG.md'), 'utf8');
      const videoKeys = Object.keys(DEFAULT_VIDEO);
      assert(videoKeys.length === 15, `DEFAULT_VIDEO expected 15 keys, got ${videoKeys.length}`);
      for (const k of videoKeys) {
        assert(docText.includes(`| video.config.${k} |`), `CONFIG.md missing video.config.${k}`);
      }
      const regen = buildDoc();
      assert(docText === regen, 'CONFIG.md is out of sync with gen-config-doc.mjs');
    });

    await runCase('F-03', '双端 attachments.ts 图片+视频+文件混排输出 100% 逐字段相等', async () => {
      const fixtures = [
        {
          atts: [
            { blob: 'img11111', name: 'a.png', mime: 'image/png', image: true },
            { blob: 'vid11111', name: 'clip1.mp4', mime: 'video/mp4', video: true, durationSec: 18 },
            { blob: 'doc11111', name: 'readme.pdf', mime: 'application/pdf' },
            { blob: 'img22222', name: 'b.jpg', mime: 'image/jpeg', image: true },
            { blob: 'vid22222', name: 'clip2.webm', mime: 'video/webm', video: true, durationSec: 7 },
          ],
          imgDescs: ['[图片：猫]', '[图片：狗]'],
          vidDescs: ['[视频：开箱演示]'],
          twoArg: false,
        },
        {
          atts: [
            { blob: 'vid33333', name: 'v1.mov', mime: 'video/quicktime', video: true },
            { blob: 'vid44444', mime: 'video/mp4', video: true },
          ],
          imgDescs: [],
          vidDescs: [],
          twoArg: false,
        },
        {
          atts: [
            { blob: 'vid55555', name: 'v3.mp4', mime: 'video/mp4', video: true },
            { blob: 'img33333', name: 'c.webp', mime: 'image/webp', image: true },
          ],
          imgDescs: ['[图片：树]'],
          vidDescs: ['[视频：风景]', '[视频：多余描述]'],
          twoArg: false,
        },
        {
          atts: [
            { blob: 'img44444', name: 'd.png', mime: 'image/png', image: true },
            { blob: 'vid66666', name: 'v4.mp4', mime: 'video/mp4', video: true },
            { blob: 'txt11111', name: 'note.txt', mime: 'text/plain' },
          ],
          imgDescs: ['[图片：旧版两参]'],
          vidDescs: undefined,
          twoArg: true,
        },
      ];

      for (let i = 0; i < fixtures.length; i++) {
        const f = fixtures[i];
        const srv = f.twoArg
          ? srvJudgeAttachments(f.atts, f.imgDescs)
          : srvJudgeAttachments(f.atts, f.imgDescs, f.vidDescs);
        const web = f.twoArg
          ? webJudgeAttachments(f.atts, f.imgDescs)
          : webJudgeAttachments(f.atts, f.imgDescs, f.vidDescs);
        assert(JSON.stringify(srv) === JSON.stringify(web), `fixture #${i} drift: srv=${JSON.stringify(srv)} web=${JSON.stringify(web)}`);
        assert(
          JSON.stringify(srvLeftoverDescs(f.atts, f.imgDescs)) === JSON.stringify(webLeftoverDescs(f.atts, f.imgDescs)),
          `fixture #${i} leftoverDescs drift`,
        );
        if (!f.twoArg) {
          assert(
            JSON.stringify(srvLeftoverVideoDescs(f.atts, f.vidDescs)) === JSON.stringify(webLeftoverVideoDescs(f.atts, f.vidDescs)),
            `fixture #${i} leftoverVideoDescs drift`,
          );
        }
      }

      // 显式核对首组混排下标独立性
      const f0 = fixtures[0];
      const slots0 = srvJudgeAttachments(f0.atts, f0.imgDescs, f0.vidDescs);
      assert(JSON.stringify(slots0.map((s) => s.kind)) === JSON.stringify(['image', 'video', 'file', 'image', 'video']), 'kinds mismatch');
      assert(JSON.stringify(slots0.map((s) => s.imageIdx)) === JSON.stringify([0, -1, -1, 1, -1]), 'imageIdx interfered');
      assert(JSON.stringify(slots0.map((s) => s.videoIdx)) === JSON.stringify([-1, 0, -1, -1, 1]), 'videoIdx interfered');
      assert(JSON.stringify(slots0.map((s) => s.desc)) === JSON.stringify(['[图片：猫]', '[视频：开箱演示]', null, '[图片：狗]', null]), 'desc mapping mismatch');
    });

    await runCase('F-04', '设置页拆分与前端源码守卫、check-promises 与 dist/schema_v16.sql', async () => {
      const uiFiles = [
        'apps/web/src/components/settings/VideoCard.tsx',
        'apps/web/src/components/VideoCardBody.tsx',
        'apps/web/src/components/settings/PluginsTab.tsx',
        'apps/web/src/components/settings/VisionTab.tsx',
        'apps/web/src/components/settings/AgentsTab.tsx',
        'apps/web/src/components/settings/agents/AgentModelTierCards.tsx',
      ];
      const contents = new Map();
      for (const rel of uiFiles) {
        const full = path.join(ROOT, rel);
        assert(fs.existsSync(full), `missing UI file: ${rel}`);
        const text = fs.readFileSync(full, 'utf8');
        assert(/Created by Zhili/.test(text) && /Executive Produced by June/.test(text), `missing copyright header in ${rel}`);
        contents.set(rel, text);
      }

      // 关键功能点核验
      const pluginsTab = contents.get('apps/web/src/components/settings/PluginsTab.tsx');
      const visionTab = contents.get('apps/web/src/components/settings/VisionTab.tsx');
      assert(pluginsTab.includes("from './VideoCard.tsx'") && pluginsTab.includes('<VideoCard'), 'PluginsTab missing VideoCard mount');
      assert(!visionTab.includes('<VideoCard'), 'VisionTab should no longer mount VideoCard');
      const videoCard = contents.get('apps/web/src/components/settings/VideoCard.tsx');
      for (const fn of ['api.getVideo', 'api.saveVideo', 'api.precheckVideo', 'api.clearVideoCache', 'api.pruneVideoFiles', '<VideoCardBody']) {
        assert(videoCard.includes(fn), `VideoCard missing ${fn}`);
      }
      const videoBody = contents.get('apps/web/src/components/VideoCardBody.tsx');
      for (const sym of ['guardDraftFromConfig', 'validateVideoGuardDraft', 'export function VideoCardBody']) {
        assert(videoBody.includes(sym), `VideoCardBody missing ${sym}`);
      }
      const agentsTab = contents.get('apps/web/src/components/settings/AgentsTab.tsx');
      assert(agentsTab.includes('saveVideoCap') && agentsTab.includes('supports_video'), 'AgentsTab missing supports_video wiring');
      const tierCards = contents.get('apps/web/src/components/settings/agents/AgentModelTierCards.tsx');
      assert(tierCards.includes('supports_video') && tierCards.includes('onSaveVideoCap') && tierCards.includes('onSaveAltVideoCap'), 'AgentModelTierCards missing supports_video toggle');

      // 前端 API 封装齐备
      const webApi = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/api.ts'), 'utf8');
      for (const m of ['getVideo:', 'saveVideo:', 'precheckVideo:', 'clearVideoCache:', 'pruneVideoFiles:']) {
        assert(webApi.includes(m), `apps/web/src/lib/api.ts missing ${m}`);
      }

      // settings-decls.json 与 settings/*.tsx 双向精确集合相等 + 单文件无重名 + 必含 VideoCard
      const decls = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/settings-decls.json'), 'utf8'));
      const settingsDir = path.join(ROOT, 'apps/web/src/components/settings');
      const settingsFiles = fs.readdirSync(settingsDir).filter((n) => n.endsWith('.tsx')).sort();
      const defRe = /^(?:export )?(?:async )?(?:function|const|type|interface)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
      const actualSet = new Set();
      const dupes = [];
      for (const n of settingsFiles) {
        const src = fs.readFileSync(path.join(settingsDir, n), 'utf8');
        const seenInFile = new Set();
        for (const m of src.matchAll(defRe)) {
          if (seenInFile.has(m[1])) dupes.push(`${n}:${m[1]}`);
          seenInFile.add(m[1]);
          actualSet.add(m[1]);
        }
      }
      const baselineNames = Array.isArray(decls.decls) ? decls.decls.map((d) => d.name) : [];
      const baselineSet = new Set(baselineNames);
      const missing = baselineNames.filter((name) => !actualSet.has(name));
      const extra = [...actualSet].filter((name) => !baselineSet.has(name));
      assert(
        decls.total === baselineNames.length &&
          baselineSet.size === baselineNames.length &&
          dupes.length === 0 &&
          missing.length === 0 &&
          extra.length === 0,
        `settings-decls mismatch: total=${decls.total} len=${baselineNames.length} actual=${actualSet.size} missing=[${missing.join(',')}] extra=[${extra.join(',')}] dupes=[${dupes.join(',')}]`,
      );
      assert(decls.decls.some((d) => d.name === 'VideoCard' && d.kind === 'function'), 'settings-decls missing VideoCard function');

      // dist/schema_v16.sql 存在且含核心表
      const distSqlPath = path.join(ROOT, 'dist/schema_v16.sql');
      assert(fs.existsSync(distSqlPath), 'dist/schema_v16.sql missing');
      const distSql = fs.readFileSync(distSqlPath, 'utf8');
      assert(distSql.includes('video_cache') && distSql.includes('video_provider_files'), 'dist/schema_v16.sql missing expected tables');

      // check-promises.mjs 零新增违规
      execFileSync(process.execPath, [path.join(ROOT, 'scripts/check-promises.mjs')], {
        cwd: ROOT,
        stdio: 'pipe',
        timeout: 15_000,
      });
    });

    // ================================================================ N 组（v1.22.3 批 2 强断言）

    await runCase('V-N1', '内联动态墙校验（18 MiB 不再被旧 20 MiB 墙误杀 + 160 MiB 硬保护顶拦住）', async () => {
      assert(HARD_INLINE_VIDEO_BASE64_CAP === 160 * 1024 * 1024, `HARD_INLINE_VIDEO_BASE64_CAP expected 160 MiB, got ${HARD_INLINE_VIDEO_BASE64_CAP}`);

      const cfg20 = { ...DEFAULT_VIDEO, mode: 'self', inlineMaxBytes: 20 * 1024 * 1024, inlineVideosPerTurn: 1 };
      const cap20 = maxInlineVideoBase64Bytes(cfg20);
      assert(
        cap20 === base64BytesOf(20 * 1024 * 1024) && cap20 > 20 * 1024 * 1024,
        `cap20 mismatch: ${cap20}`,
      );

      // 多段超大配置受 160 MiB 硬顶封顶
      const cfg100x2 = { ...DEFAULT_VIDEO, mode: 'self', inlineMaxBytes: 100 * 1024 * 1024, inlineVideosPerTurn: 2, maxUploadBytes: 500 * 1024 * 1024 };
      assert(
        maxInlineVideoBase64Bytes(cfg100x2) === HARD_INLINE_VIDEO_BASE64_CAP,
        `expected cap clamped to HARD_INLINE_VIDEO_BASE64_CAP, got ${maxInlineVideoBase64Bytes(cfg100x2)}`,
      );

      // 1) videoinline planInlineVideos：18 MiB 原视频（base64 = 24 MiB > 旧 20 MiB 墙）在 inlineMaxBytes=20 MiB 下成功走 native inline
      const nativeDec = {
        effective: 'self',
        delivery: 'native',
        fallback: null,
        capable: true,
        nativeCapable: true,
        keyframeCapable: true,
      };
      const fakeMsg18 = {
        id: 'msg_vn1_18m',
        chat_id: 'chat_vn1',
        session_id: 'sess_vn1',
        seq: 1,
        sender_kind: 'user',
        sender_id: 'user:june',
        kind: 'video',
        status: 'done',
        round_token: 'rt_vn1',
        created_at: Date.now(),
        body: {
          text: '18m video',
          attachments: [
            {
              blob: 'aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000',
              name: 'clip-18m.mp4',
              mime: 'video/mp4',
              size: 18 * 1024 * 1024,
              video: true,
              keyframes: [],
            },
          ],
        },
      };
      const plan18 = planInlineVideos({
        picked: [fakeMsg18],
        roundTokens: ['rt_vn1'],
        agentId: 'ag_vn1',
        decision: nativeDec,
        cfg: cfg20,
      });
      assert(
        plan18.videos.length === 1 && plan18.videos[0].delivery === 'native' && plan18.videos[0].nativeMode === 'inline',
        `18 MiB video should be native inline under 20 MiB config, got ${JSON.stringify(plan18.videos)}`,
      );

      // 2) 累计超过 160 MiB 硬顶时，第 2 段 100 MiB 视频不得走 inline
      const fakeMsg200 = {
        ...fakeMsg18,
        id: 'msg_vn1_200m',
        body: {
          text: 'two 100m videos',
          attachments: [
            {
              blob: 'bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000',
              name: 'clip-a.mp4',
              mime: 'video/mp4',
              size: 100 * 1024 * 1024,
              video: true,
              keyframes: [],
            },
            {
              blob: 'cccc0000cccc0000cccc0000cccc0000cccc0000cccc0000cccc0000cccc0000',
              name: 'clip-b.mp4',
              mime: 'video/mp4',
              size: 100 * 1024 * 1024,
              video: true,
              keyframes: [],
            },
          ],
        },
      };
      const planHardCap = planInlineVideos({
        picked: [fakeMsg200],
        roundTokens: ['rt_vn1'],
        agentId: 'ag_vn1',
        decision: nativeDec,
        cfg: cfg100x2,
      });
      assert(
        planHardCap.videos.length === 2 &&
          planHardCap.videos[0].nativeMode === 'inline' &&
          planHardCap.videos[1].nativeMode === 'file_uri',
        `second 100 MiB video must be blocked by 160 MiB hard cap, got ${JSON.stringify(planHardCap.videos.map((v) => v.nativeMode))}`,
      );

      // 3) viewvideo 端到端动态墙验证：预置已用 19 MiB base64，再读真实 2 MiB 视频（累计 21.67 MiB > 旧 20 MiB 墙，<= 26.67 MiB 动态墙）应通过；预置接近 160 MiB 硬顶则拦住
      const vn1Chat = repo.insertChat({ kind: 'group', title: 'vn1-chat', members: [] });
      const vn1Sess = repo.activeSession(vn1Chat.id);
      const vid2mBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(2 * 1024 * 1024 - 24, 0x33)]);
      const vid2mHash = writeBlob(vid2mBuf, '.mp4', 'blobs');
      const kfHash = writeBlob(PNG_1X1, '.png', 'blobs');
      const vn1Msg = repo.appendMessage({
        chatId: vn1Chat.id,
        sessionId: vn1Sess.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: {
          text: 'viewvideo dynamic cap',
          attachments: [
            {
              blob: vid2mHash,
              name: 'two-mib.mp4',
              mime: 'video/mp4',
              size: vid2mBuf.length,
              video: true,
              keyframes: [{ blob: kfHash, tsSec: 1, mime: 'image/png', size: PNG_1X1.length }],
            },
          ],
        },
      });

      const vvStateOk = newViewVideoState({ existingVideoInlineB64: 19 * 1024 * 1024 });
      const vvOk = await runVideoTool(
        { message_id: vn1Msg.id, action: 'inspect' },
        {
          chatId: vn1Chat.id,
          sessionId: vn1Sess.id,
          decision: nativeDec,
          cfg: cfg20,
          providerCfg: { id: 'p_vn1', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'k' },
          state: vvStateOk,
        },
      );
      assert(
        vvOk.ok && vvOk.result.mode === 'native_inline' && vvStateOk.injectedInlineVideos.length === 1,
        `viewvideo dynamic wall should allow 19+2.67 MiB <= 26.67 MiB, got ${JSON.stringify(vvOk.result)}`,
      );

      const vvStateHard = newViewVideoState({ existingVideoInlineB64: HARD_INLINE_VIDEO_BASE64_CAP - 1024 });
      const vvHard = await runVideoTool(
        { message_id: vn1Msg.id, action: 'inspect' },
        {
          chatId: vn1Chat.id,
          sessionId: vn1Sess.id,
          decision: nativeDec,
          cfg: cfg100x2,
          providerCfg: { id: 'p_vn1_vtx', kind: 'gemini', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google', apiKey: 'k' },
          state: vvStateHard,
        },
      );
      assert(
        vvHard.ok && vvHard.result.mode === 'keyframes' && vvStateHard.injectedInlineVideos.length === 0,
        `viewvideo must reject native_inline when exceeding HARD_INLINE_VIDEO_BASE64_CAP, got ${JSON.stringify(vvHard.result)}`,
      );
    });

    await runCase('V-N2', 'Vertex AI 端点超内联阈值 0 ms 短路 Files API（0 次命中 /upload/v1beta/files）直退关键帧', async () => {
      let uploadHits = 0;
      const fakeVertex = await startLocalServer(async (req, res) => {
        if ((req.url ?? '').includes('files') || (req.url ?? '').includes('upload')) {
          uploadHits += 1;
        }
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'should never be called' } }));
      });
      try {
        const vertexBaseUrl = `http://127.0.0.1:${fakeVertex.port}/v1beta1/projects/p/locations/global/publishers/google`;
        const vertexProv = { id: 'prov_vn2_vertex', kind: 'gemini', baseUrl: vertexBaseUrl, apiKey: 'k-vtx' };

        const smallVidBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(64 * 1024, 0x44)]);
        const vidHash = writeBlob(smallVidBuf, '.mp4', 'blobs');
        const kfHash = writeBlob(PNG_1X1, '.png', 'blobs');
        const vidPath = path.join(dirs.blobs, `${vidHash}.mp4`);

        // 1) ensureGeminiFileUri 直接 0 ms 拒收，不发任何请求
        let caughtCode = '';
        const t0 = Date.now();
        try {
          await ensureGeminiFileUri({
            cfg: vertexProv,
            blobHash: vidHash,
            blobPath: vidPath,
            mime: 'video/mp4',
            bytes: smallVidBuf.length,
          });
        } catch (err) {
          caughtCode = err?.code ?? '';
        }
        const elapsed = Date.now() - t0;
        assert(caughtCode === 'FILES_API_UNSUPPORTED', `expected FILES_API_UNSUPPORTED, got ${caughtCode}`);
        assert(uploadHits === 0, `expected 0 uploadHits after direct ensureGeminiFileUri, got ${uploadHits}`);
        assert(elapsed < 1000, `expected 0ms short-circuit, took ${elapsed}ms`);

        // 2) view_video 与 videoinline 超内联阈值走 Vertex AI：0 次请求，直接退关键帧且带清晰说明
        const vn2Chat = repo.insertChat({ kind: 'group', title: 'vn2-chat', members: [] });
        const vn2Sess = repo.activeSession(vn2Chat.id);
        const vn2Msg = repo.appendMessage({
          chatId: vn2Chat.id,
          sessionId: vn2Sess.id,
          senderKind: 'user',
          senderId: 'user:june',
          kind: 'video',
          status: 'done',
          roundToken: 'rt_vn2',
          body: {
            text: '看这段超内联阈值的视频',
            attachments: [
              {
                blob: vidHash,
                name: 'over-threshold.mp4',
                mime: 'video/mp4',
                size: smallVidBuf.length,
                video: true,
                durationSec: 10,
                keyframes: [
                  { blob: kfHash, tsSec: 1.5, mime: 'image/png', size: PNG_1X1.length },
                  { blob: kfHash, tsSec: 5.0, mime: 'image/png', size: PNG_1X1.length },
                ],
              },
            ],
          },
        });
        const cfgSmallInline = { ...DEFAULT_VIDEO, mode: 'self', inlineMaxBytes: 16 * 1024, maxUploadBytes: 50 * 1024 * 1024 };
        const nativeDec = {
          effective: 'self',
          delivery: 'native',
          fallback: null,
          capable: true,
          nativeCapable: true,
          keyframeCapable: true,
        };

        const vvRes = await runVideoTool(
          { message_id: vn2Msg.id, action: 'inspect' },
          {
            chatId: vn2Chat.id,
            sessionId: vn2Sess.id,
            decision: nativeDec,
            cfg: cfgSmallInline,
            providerCfg: vertexProv,
            state: newViewVideoState(),
          },
        );
        assert(
          vvRes.ok &&
            vvRes.result.mode === 'keyframes' &&
            String(vvRes.result.text ?? '').includes('Vertex AI') &&
            String(vvRes.result.text ?? '').includes('Files API'),
          `view_video vertex fallback unexpected: ${JSON.stringify(vvRes.result)}`,
        );
        assert(uploadHits === 0, `view_video hit Files API ${uploadHits} times on Vertex AI`);

        const turnVideoCtx = {
          active: true,
          cfg: cfgSmallInline,
          decision: nativeDec,
          agentId: 'ag_vn2',
          roundTokens: ['rt_vn2'],
          windowVideos: [],
          outOfContext: [],
          plan: null,
          base64Bytes: 0,
          nativeInlineBase64Bytes: 0,
          injectedFileUris: [],
          injectedInlineVideos: [],
          reserveTokens: 0,
        };
        const ctxMsgs = [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '看这段超内联阈值的视频' },
        ];
        await applyTurnVideo({ picked: [vn2Msg], messages: ctxMsgs }, turnVideoCtx, 0, {
          providerCfg: vertexProv,
        });
        const userParts = Array.isArray(ctxMsgs[1].content) ? ctxMsgs[1].content : [];
        const hasImg = userParts.some((p) => p.type === 'image_url');
        const hasFileUri = userParts.some((p) => p.type === 'video_file_uri');
        const texts = userParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        assert(
          hasImg && !hasFileUri && texts.includes('Vertex AI') && texts.includes('Files API'),
          `applyTurnVideo vertex fallback unexpected: hasImg=${hasImg} hasFileUri=${hasFileUri} texts=${texts}`,
        );
        assert(uploadHits === 0, `applyTurnVideo hit Files API ${uploadHits} times on Vertex AI`);
      } finally {
        await fakeVertex.close();
      }
    });

    await runCase('V-N5', 'refreshInjectedVideoFileUris 同时覆盖挂在 role:tool mediaParts 上的 video_file_uri', async () => {
      let uploadCalls = 0;
      const fakeFilesSrv = await startLocalServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && !u.searchParams.get('upload_id')) {
          uploadCalls += 1;
          await readReqBody(req);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'x-goog-upload-url': `http://127.0.0.1:${fakeFilesSrv.port}/upload/v1beta/files?upload_id=vn5_${uploadCalls}`,
          });
          res.end('{}');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/upload/v1beta/files' && (u.searchParams.get('upload_id') ?? '').startsWith('vn5_')) {
          await readReqBody(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              file: {
                name: `files/vn5_${uploadCalls}`,
                uri: `https://generativelanguage.googleapis.com/v1beta/files/refreshed-vn5-${uploadCalls}`,
                state: 'ACTIVE',
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
      try {
        const vidBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(1024, 0x55)]);
        const vidHash = 'vn5_blob_00000000000000000000000000000000000000000000000000000001';
        const vidPath = path.join(DATA, 'vn5-sample.mp4');
        fs.writeFileSync(vidPath, vidBuf);
        const provCfg = {
          id: 'prov_vn5',
          kind: 'gemini',
          baseUrl: `${fakeFilesSrv.baseUrl}/v1beta`,
          apiKey: 'k-vn5',
        };
        const oldUri = 'https://generativelanguage.googleapis.com/v1beta/files/expired-vn5';
        const messages = [
          {
            role: 'tool',
            toolCallId: 'call_vn5',
            content: 'ok',
            mediaParts: [
              { type: 'text', text: 'note' },
              { type: 'video_file_uri', mime: 'video/mp4', fileUri: oldUri },
            ],
          },
        ];
        const uris = [
          {
            blobHash: vidHash,
            blobPath: vidPath,
            mime: 'video/mp4',
            bytes: vidBuf.length,
            displayName: 'vn5.mp4',
            fileUri: oldUri,
          },
        ];
        const refreshed = await refreshInjectedVideoFileUris({
          messages,
          uris,
          providerCfg: provCfg,
          timeoutMs: 10_000,
        });
        assert(refreshed === true, 'refreshInjectedVideoFileUris should return true');
        assert(
          messages[0].mediaParts[1].fileUri === 'https://generativelanguage.googleapis.com/v1beta/files/refreshed-vn5-1',
          `mediaParts fileUri not refreshed: ${messages[0].mediaParts[1].fileUri}`,
        );
        assert(uploadCalls === 1, `expected 1 upload call, got ${uploadCalls}`);
      } finally {
        await fakeFilesSrv.close();
      }
    });

    await runCase('V-N6', 'D3 降级闭环（413 / payload 400 剥离 video_inline 退关键帧单次重发不重跑工具 + 500/无关 400 阴性对照）', async () => {
      // 1) isPayloadTooLargeError 纯函数矩阵
      assert(isPayloadTooLargeError(413, 'Request Entity Too Large') === true, '413 must match');
      assert(isPayloadTooLargeError(400, 'Request payload size exceeds the limit: 20971520 bytes.') === true, '400 payload size must match');
      assert(isPayloadTooLargeError(400, 'context_length_exceeded: prompt too long') === false, 'context_length must NOT match');
      assert(isPayloadTooLargeError(400, 'Invalid API key provided') === false, 'unrelated 400 must NOT match');
      assert(isPayloadTooLargeError(500, 'Request payload size exceeds the limit') === false, '500 must NOT match');

      // 2) 准备真实视频 + 2 帧关键帧消息
      const vn6Chat = repo.insertChat({ kind: 'group', title: 'vn6-chat', members: [] });
      const vn6Sess = repo.activeSession(vn6Chat.id);
      const vn6VidBuf = Buffer.concat([makeMp4Header('isom', ['isom', 'mp41']), Buffer.alloc(4096, 0x66)]);
      const vn6VidHash = writeBlob(vn6VidBuf, '.mp4', 'blobs');
      const vn6Kf1 = writeBlob(PNG_1X1, '.png', 'blobs');
      const vn6Kf2 = writeBlob(Buffer.concat([PNG_1X1, Buffer.from('k2')]), '.png', 'blobs');
      const vn6Msg = repo.appendMessage({
        chatId: vn6Chat.id,
        sessionId: vn6Sess.id,
        senderKind: 'user',
        senderId: 'user:june',
        kind: 'video',
        status: 'done',
        body: {
          text: '请看这段视频',
          attachments: [
            {
              blob: vn6VidHash,
              name: 'd3-clip.mp4',
              mime: 'video/mp4',
              size: vn6VidBuf.length,
              video: true,
              durationSec: 6,
              keyframes: [
                { blob: vn6Kf1, tsSec: 1.0, mime: 'image/png', size: PNG_1X1.length },
                { blob: vn6Kf2, tsSec: 4.0, mime: 'image/png', size: PNG_1X1.length + 2 },
              ],
            },
          ],
        },
      });

      const sendSse = (res, chunks) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end();
      };

      let mode = '413';
      let reqCount = 0;
      const seenBodies = [];
      const fakeGem = await startLocalServer(async (req, res) => {
        const raw = (await readReqBody(req)).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        seenBodies.push(body);
        reqCount += 1;

        if (reqCount === 1) {
          sendSse(res, [
            {
              modelVersion: 'gemini-4-neon',
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: { id: 'fc_vn6', name: 'view_video', args: { message_id: vn6Msg.id, action: 'inspect' } },
                        thoughtSignature: 'sig_vn6',
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            },
          ]);
          return;
        }

        if (reqCount === 2) {
          if (mode === '413') {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 413, message: 'Request Entity Too Large' } }));
            return;
          }
          if (mode === '400_payload') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Request payload size exceeds the limit: 20971520 bytes.' } }));
            return;
          }
          if (mode === '500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 500, message: 'Internal Server Error' } }));
            return;
          }
          if (mode === '400_unrelated') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid parameter foo' } }));
            return;
          }
        }

        sendSse(res, [
          {
            modelVersion: 'gemini-4-neon',
            candidates: [
              {
                content: { role: 'model', parts: [{ text: `降级关键帧重试成功(${mode})` }] },
                finishReason: 'STOP',
              },
            ],
          },
        ]);
      });

      try {
        const provRow = {
          id: 'prov_vn6',
          kind: 'gemini',
          baseUrl: `http://127.0.0.1:${fakeGem.port}/v1beta`,
          apiKey: 'k-vn6',
        };
        const ag = repo.insertAgent({
          name: 'VN6Agent',
          persona: 'test',
          provider_id: null,
          model_id: 'gemini-4-neon',
        });
        const nativeDec = {
          effective: 'self',
          delivery: 'native',
          fallback: null,
          capable: true,
          nativeCapable: true,
          keyframeCapable: true,
        };

        const runOnce = async (testMode) => {
          mode = testMode;
          reqCount = 0;
          seenBodies.length = 0;
          const viewState = newViewImageState(0);
          const viewVideoState = newViewVideoState({ sharedImageState: viewState });
          const state = {
            ctx: {
              picked: [],
              messages: [{ role: 'user', content: '看这段视频' }],
              stats: { segments: [], budget: { total: 32000, used: 0, ratio: 0 } },
            },
            model: 'gemini-4-neon',
            caps: gemini.capabilities,
            requestParams: {},
            folded: false,
            latchedFlag: false,
            runtimeFallback: null,
            visionPrepareFailed: 0,
            visionRejectDetail: null,
            text: '',
            pendingToolsBeforeFirst: [],
            reasoning: '',
            thoughtAll: '',
            usage: null,
            streamDebug: null,
            toolRound: 0,
            budgetExhausted: false,
            selfHealed: false,
            spoken: [],
            spokenBreaks: [],
            toolsAfterSegment: [],
            toolEffects: [],
            hopUsages: [],
            truncations: [],
            badArgCalls: [],
            reviewed: [],
            sentFiles: [],
            generatedImages: [],
            chatLeases: [],
          };
          const deps = {
            opts: {
              chat: vn6Chat,
              agent: ag,
              sessionId: vn6Sess.id,
              roundToken: `rt_vn6_${testMode}`,
              triggerText: '看这段视频',
              msgId: `msg_vn6_${testMode}`,
              brakeEpoch: 0,
            },
            chat: vn6Chat,
            agent: ag,
            sessionId: vn6Sess.id,
            roundToken: `rt_vn6_${testMode}`,
            msgId: `msg_vn6_${testMode}`,
            adapter: gemini,
            providerRow: provRow,
            choice: { tier: 'main', providerId: provRow.id, modelId: 'gemini-4-neon' },
            altKey: '',
            params: {},
            toolMode: 'native',
            toolsForNative: VIDEO_TOOLS,
            useNativeToolRole: true,
            baseToolRounds: 4,
            fileBudget: new TurnBudget(),
            handoff: { push: () => {} },
            searchBudget: { used: 0, max: 3 },
            hasImageTurn: false,
            visionCfg: readVisionConfig(),
            visionDecision: { effective: 'self', fallback: null, capable: true },
            visionPlan: null,
            viewState,
            inContextImages: new Set(),
            videoDecision: nativeDec,
            viewVideoState,
            inContextVideos: new Set(),
            controller: new AbortController(),
            buildCtx: () => state.ctx,
            markTurn: () => {},
          };
          await runToolLoop(deps, state);
          return { state, viewVideoState, reqCount, seenBodies: [...seenBodies] };
        };

        // 正向 1：HTTP 413 触发降级退关键帧并单次重发成功，view_video 仅执行 1 次
        const r413 = await runOnce('413');
        assert(r413.reqCount === 3, `413 expected 3 HTTP calls, got ${r413.reqCount}`);
        assert(r413.viewVideoState.reviewed.length === 1, `view_video must execute only once, got ${r413.viewVideoState.reviewed.length}`);
        assert(r413.state.text.includes('降级关键帧重试成功(413)'), `413 unexpected text: ${r413.state.text}`);
        const hop2FrParts = r413.seenBodies[1]?.contents?.[2]?.parts?.[0]?.functionResponse?.parts ?? [];
        const hop3Fr = r413.seenBodies[2]?.contents?.[2]?.parts?.[0]?.functionResponse;
        const hop3FrParts = hop3Fr?.parts ?? [];
        assert(
          hop2FrParts.some((p) => p?.inlineData?.mimeType === 'video/mp4'),
          `hop 2 must contain video/mp4 inlineData: ${JSON.stringify(hop2FrParts)}`,
        );
        assert(
          !hop3FrParts.some((p) => p?.inlineData?.mimeType === 'video/mp4') &&
            hop3FrParts.filter((p) => p?.inlineData?.mimeType === 'image/png').length === 2 &&
            String(hop3Fr?.response?.mediaNote ?? '').includes('建议调小内联阈值'),
          `hop 3 must strip video_inline and send 2 keyframes + note: ${JSON.stringify(hop3Fr)}`,
        );

        // 正向 2：HTTP 400 payload size 超限同样触发降级成功
        const r400p = await runOnce('400_payload');
        assert(r400p.reqCount === 3 && r400p.viewVideoState.reviewed.length === 1, `400_payload retry mismatch: reqs=${r400p.reqCount}`);
        assert(r400p.state.text.includes('降级关键帧重试成功(400_payload)'), `400_payload unexpected text: ${r400p.state.text}`);

        // 阴性对照 1：HTTP 500 不触发降级重试
        let threw500 = false;
        try {
          await runOnce('500');
        } catch {
          threw500 = true;
        }
        assert(threw500 && reqCount === 2, `HTTP 500 must NOT trigger video_inline downgrade: threw=${threw500} reqCount=${reqCount}`);

        // 阴性对照 2：无关 HTTP 400 不触发降级重试
        let threw400 = false;
        try {
          await runOnce('400_unrelated');
        } catch {
          threw400 = true;
        }
        assert(threw400 && reqCount === 2, `unrelated 400 must NOT trigger video_inline downgrade: threw=${threw400} reqCount=${reqCount}`);

        // 直接调用 downgradeInlineVideosToKeyframes 验证无关键帧兜底文本
        const noKfMsgs = [{ role: 'user', content: [{ type: 'video_inline', mime: 'video/mp4', data: 'AAAA' }] }];
        const dRes = downgradeInlineVideosToKeyframes({ messages: noKfMsgs });
        assert(
          dRes.stripped === 1 &&
            dRes.replacedWithKeyframes === 0 &&
            noKfMsgs[0].content[0].type === 'text' &&
            noKfMsgs[0].content[0].text.includes('建议调小内联阈值'),
          `no-keyframe downgrade fallback mismatch: ${JSON.stringify({ dRes, noKfMsgs })}`,
        );
      } finally {
        await fakeGem.close();
      }
    });

    await runCase('V-N3', '视频新上限接受校验 + files.ts 复用 readVideoConfig().maxUploadBytes 动态生效', async () => {
      const putMax = await api('/api/video', {
        method: 'PUT',
        body: JSON.stringify({
          maxUploadBytes: 500 * 1024 * 1024,
          inlineMaxBytes: 100 * 1024 * 1024,
          inlineVideosPerTurn: 20,
          windowTurns: 5,
          keyframeCount: 32,
          keyframeMaxBytes: 2048 * 1024,
          maxPerTurn: 30,
          timeoutMs: 600_000,
          maxTokens: 8192,
        }),
      });
      assert(putMax.status === 200 && putMax.body?.ok === true, `max bounds PUT failed: ${putMax.status} ${putMax.raw}`);
      const g = await api('/api/video');
      assert(
        g.body.config.maxUploadBytes === 500 * 1024 * 1024 &&
          g.body.config.inlineMaxBytes === 100 * 1024 * 1024 &&
          g.body.config.inlineVideosPerTurn === 20 &&
          g.body.config.windowTurns === 5 &&
          g.body.config.keyframeCount === 32 &&
          g.body.config.keyframeMaxBytes === 2048 * 1024 &&
          g.body.config.maxPerTurn === 30 &&
          g.body.config.timeoutMs === 600_000 &&
          g.body.config.maxTokens === 8192,
        `max bounds not persisted: ${JSON.stringify(g.body.config)}`,
      );
      assert(
        g.body.limits.maxUploadBytesMax === 500 * 1024 * 1024 &&
          g.body.limits.inlineMaxBytesMax === 100 * 1024 * 1024 &&
          g.body.limits.inlineVideosPerTurnMax === 20 &&
          g.body.limits.windowTurnsAllowed.join(',') === '0,1,2,3,4,5' &&
          g.body.limits.keyframeCountMax === 32 &&
          g.body.limits.keyframeMaxBytesMax === 2048 * 1024 &&
          g.body.limits.maxPerTurnMax === 30 &&
          g.body.limits.timeoutMsMax === 600_000 &&
          g.body.limits.maxTokensMax === 8192,
        `limits mismatch: ${JSON.stringify(g.body.limits)}`,
      );

      // files.ts 源码必须复用 readVideoConfig，不得保留旧硬编码上限
      const filesSrc = fs.readFileSync(path.join(ROOT, 'apps/server/src/api/routes/files.ts'), 'utf8');
      assert(!filesSrc.includes('VIDEO_UPLOAD_MAX_BYTES') && filesSrc.includes('readVideoConfig'), 'files.ts must reuse readVideoConfig');

      // 动态阈值：设 10 MiB → 11 MiB 拒 413；设 20 MiB → 11 MiB 通过 200
      const head = makeMp4Header('isom', ['isom', 'mp42']);
      const chunk256K = Buffer.alloc(256 * 1024, 0x55);
      const chunks11M = [head, Buffer.alloc(256 * 1024 - head.length, 0x55)];
      for (let i = 1; i < 44; i++) chunks11M.push(chunk256K); // 11 MiB
      const SIZE_11M = 11 * 1024 * 1024;

      await api('/api/video', { method: 'PUT', body: JSON.stringify({ maxUploadBytes: 10 * 1024 * 1024 }) });
      const rReject = await streamUpload({ urlPath: '/api/upload/video?name=vn3-11m.mp4', contentType: 'video/mp4', chunks: chunks11M, chunked: true });
      assert(rReject.status === 413, `11MiB under 10MiB cap expected 413, got ${rReject.status}`);

      await api('/api/video', { method: 'PUT', body: JSON.stringify({ maxUploadBytes: 20 * 1024 * 1024 }) });
      const rAllow = await streamUpload({ urlPath: '/api/upload/video?name=vn3-11m.mp4', contentType: 'video/mp4', chunks: chunks11M, totalLength: SIZE_11M });
      assert(rAllow.status === 200 && rAllow.body?.ok === true, `11MiB under 20MiB cap expected 200, got ${rAllow.status} ${rAllow.raw}`);

      await api('/api/video', { method: 'PUT', body: JSON.stringify({ ...DEFAULT_VIDEO }) });
    });

    await runCase('V-N4', 'GET /api/bootstrap.videoExtract 透传 + Composer/videoExtract/VideoCard 源码联动', async () => {
      await api('/api/video', {
        method: 'PUT',
        body: JSON.stringify({ maxUploadBytes: 200 * 1024 * 1024, keyframeCount: 24, keyframeMaxBytes: 1024 * 1024 }),
      });
      const boot = await api('/api/bootstrap');
      assert(
        boot.status === 200 &&
          boot.body?.videoExtract?.maxUploadBytes === 200 * 1024 * 1024 &&
          boot.body?.videoExtract?.keyframeCount === 24 &&
          boot.body?.videoExtract?.keyframeMaxBytes === 1024 * 1024,
        `bootstrap.videoExtract mismatch: ${JSON.stringify(boot.body?.videoExtract)}`,
      );
      await api('/api/video', { method: 'PUT', body: JSON.stringify({ ...DEFAULT_VIDEO }) });

      const composerSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Composer.tsx'), 'utf8');
      const extractSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/videoExtract.ts'), 'utf8');
      const videoCardSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/VideoCard.tsx'), 'utf8');
      assert(
        composerSrc.includes('const MAX_ATTACH = 20;') &&
          composerSrc.includes('s.videoExtract') &&
          composerSrc.includes('keyframeCount: videoExtract.keyframeCount') &&
          composerSrc.includes('keyframeMaxBytes: videoExtract.keyframeMaxBytes'),
        'Composer.tsx missing MAX_ATTACH=20 or videoExtract pass-through',
      );
      assert(
        extractSrc.includes('MAX_FRAME_EDGE = 1536') &&
          extractSrc.includes('FALLBACK_FRAME_EDGE = 1024') &&
          extractSrc.includes('Math.min(32,') &&
          extractSrc.includes('Math.min(60_000, Math.max(15_000, keyframeCount * 2_500))'),
        'videoExtract.ts missing 1536/1024/32/dynamic timeout updates',
      );
      assert(videoCardSrc.includes('setVideoExtract('), 'VideoCard.tsx must sync videoExtract to store after save');
    });
  } finally {
    resetInFlightForTest();
    setVideoVlmRunnerForTest(null);
    setVideoRecordCostForTest(null);
    resetDailyBudgetStateForTest();
    keyring.lock();
    await drainInflightActivity(2000).catch(() => {});
    await app.close().catch(() => {});
    await resetOutboundAgents().catch(() => {});
    closeDb();
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore Windows transient handle */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n视频理解：${pass}/${results.length} 通过`);
  process.exitCode = pass === results.length && results.length === 34 ? 0 : 1;
}

await main();
