import { useDataDir, assertIsolated } from './lib/isolate.mjs';
// v1.21.0（六月拍板 1A / 2A / 3A / 4A / 5B）一期验收套件：16 项硬断言
//
// 覆盖范围（DESIGN §5 一期：批 1 + 批 2）：
//   A-01~A-05：Schema v16、模型元数据与 4 档模式引擎
//   B-01~B-05：流式上传、显式魔数状态机与 Range 206 / 416
//   D-02~D-05：关键帧共享 12 MiB 预算墙、四列缓存、原子日预算与纯异步后台 VLM 队列
//   F-02 / F-03：全仓静态守卫回归联动与双端 attachments.ts 防漂
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-video.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
import { keyring } from '../apps/server/src/crypto/envelope.ts';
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
import { planInlineVideos, subsampleKeyframes } from '../apps/server/src/core/videoinline.ts';
import {
  resetDailyBudgetStateForTest,
  saveDailyBudgetConfig,
} from '../apps/server/src/core/daily-budget.ts';
import { feedVideoSniff, writeBlob } from '../apps/server/src/media/upload.ts';
import { buildFastify } from '../apps/server/src/api/app.ts';
import { registerCostRoutes } from '../apps/server/src/api/routes/cost.ts';
import { registerFilesRoutes } from '../apps/server/src/api/routes/files.ts';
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
  console.log('\n=== PodChat v1.21.0 视频理解一期验收（16 项）===\n');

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
        { maxUploadBytes: 500 * 1024 * 1024, mode: 'vlm' },
        { inlineVideosPerTurn: 5, mode: 'both' },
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

    await runCase('A-05', 'GET /api/video/precheck 三类托管 Agent 与一期 gemini 平滑降级', async () => {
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
      const agGem = repo.insertAgent({ name: 'GemPhase1', handle: 'gem_p1_a05', persona: 'test', provider_id: 'prov_a05_gem', model_id: 'gemini-2.5-flash' });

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
      // 一期真实 gemini adapter（videoParts=false）在 self 档平滑降级为 keyframes 不崩溃
      assert(
        byIdSelf.get(agGem.id)?.adapterSupportsVideo === false &&
          byIdSelf.get(agGem.id)?.effective === 'self' &&
          byIdSelf.get(agGem.id)?.delivery === 'keyframes' &&
          byIdSelf.get(agGem.id)?.fallback === 'native_to_keyframes',
        `gemini phase1 self downgrade mismatch: ${JSON.stringify(byIdSelf.get(agGem.id))}`,
      );

      const pBoth = await api('/api/video/precheck?mode=both');
      assert(pBoth.status === 200, `precheck both failed: ${pBoth.status}`);
      const byIdBoth = new Map(pBoth.body.agents.map((a) => [a.id, a]));
      assert(byIdBoth.get(agMock.id)?.effective === 'both' && byIdBoth.get(agMock.id)?.delivery === 'native', `mock both mismatch`);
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

    // ================================================================ D 组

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

      // ② 同轮已占 11 MiB 图片 base64（余 1,048,576 B；3 * 349,528 = 1,048,584 超墙 8 B）→ 严格抽疏 M = 2 帧 [1.5, 16.5]
      const IMG_11M = 11 * 1024 * 1024;
      const REM_1M = 12 * 1024 * 1024 - IMG_11M; // 1,048,576 B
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
        existingImageBase64Bytes: IMG_11M,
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
      assert(IMG_11M + planTight.base64Bytes <= 12 * 1024 * 1024, 'exceeded shared 12 MiB wall');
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

    // ================================================================ F 组

    await runCase('F-02', '静态守卫回归联动（21 工具基线 + 163 路由快照含 5 视频路由 + CONFIG.md 15 键）', async () => {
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

      // 2) routes-snapshot.json 精确 163 条且包含新增 5 条视频路由，且与源码一致
      const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/routes-snapshot.json'), 'utf8'));
      const snapFlat = snap.order.flatMap((d) => snap.domains[d].map(([m, p]) => `${m} ${p}`));
      assert(snap.total === 163 && snapFlat.length === 163, `routes-snapshot expected 163, got total=${snap.total} flat=${snapFlat.length}`);
      const requiredVideoRoutes = [
        'POST /api/upload/video',
        'GET /api/video',
        'PUT /api/video',
        'GET /api/video/precheck',
        'POST /api/video/cache/clear',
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
      assert(extracted.length === 163, `extracted routes expected 163, got ${extracted.length}`);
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
  } finally {
    setVideoVlmRunnerForTest(null);
    setVideoRecordCostForTest(null);
    resetDailyBudgetStateForTest();
    keyring.lock();
    await drainInflightActivity(2000).catch(() => {});
    await app.close().catch(() => {});
    closeDb();
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore Windows transient handle */
    }
  }

  const pass = results.filter((r) => r.pass).length;
  console.log(`\n视频理解一期：${pass}/${results.length} 通过`);
  process.exitCode = pass === results.length && results.length === 16 ? 0 : 1;
}

await main();
