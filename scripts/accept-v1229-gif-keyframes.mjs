import './lib/isolate.mjs';
// v1.22.9 专项验收 · #3b 动态 GIF 分片雪碧图自适应抽帧理解（T1~T8）
// 对照 docs/plans/PLAN-20270102-gif-keyframes-v1229.md v7 §5.1
//
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-v1229-gif-keyframes.mjs
//
// Created by Zhiyu
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `v1229-gif-keyframes-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
process.env.PODCHAT_TEST = '1';
process.env.PODCHAT_MOCK_CHUNK_MS = '0';
useDataDir(DATA);
assertIsolated();

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 260)}` : ''}`);
}

function arrEq(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function isStrictlyIncreasingUnique(arr) {
  for (let i = 1; i < arr.length; i++) {
    if (!(arr[i] > arr[i - 1])) return false;
  }
  return new Set(arr).size === arr.length;
}

// ---------------------------------------------------------------- Fixtures
const MIN_GIF89A = Buffer.from(
  '47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b',
  'hex',
);

const MIN_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const MIN_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffd9',
  'hex',
);

function makeWebpBuf(tag, targetBytes = 64) {
  const tagBuf = Buffer.from(String(tag), 'utf8');
  const total = Math.max(32 + tagBuf.length, targetBytes);
  const buf = Buffer.alloc(total);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(total - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(total - 20, 16);
  buf[20] = 0x2f;
  tagBuf.copy(buf, 24);
  return buf;
}

function makeGifBuf(tag, targetBytes = 64) {
  const tagBuf = Buffer.from(String(tag), 'utf8');
  const total = Math.max(MIN_GIF89A.length + tagBuf.length, targetBytes);
  const buf = Buffer.alloc(total);
  MIN_GIF89A.copy(buf, 0);
  tagBuf.copy(buf, MIN_GIF89A.length);
  return buf;
}

function makePngBuf(tag, targetBytes = 128) {
  const tagBuf = Buffer.from(String(tag), 'utf8');
  const total = Math.max(MIN_PNG.length + tagBuf.length, targetBytes);
  const buf = Buffer.alloc(total);
  MIN_PNG.copy(buf, 0);
  tagBuf.copy(buf, MIN_PNG.length);
  return buf;
}

function fakeHex(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex');
}

// ---------------------------------------------------------------- Dynamic imports
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb, getDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const { seedIfEmpty } = await import('../apps/server/src/core/seed.ts');
const { resolveBlob, writeBlob } = await import('../apps/server/src/media/blobs.ts');
const { clearRecentGifKeyframesForTest } = await import('../apps/server/src/media/upload.ts');
const repo = await import('../apps/server/src/core/repo.ts');
const {
  sanitizeGifKeyframes,
  resolveGifKeyframes,
  visionCacheKey,
  buildGifSheetsPromptParts,
  callVision,
  describeAttachments,
  describeOne,
  readVisionConfig,
  writeVisionConfig,
  cacheGet,
  cacheClear,
  MAX_GIF_SHEET_PAGES,
  MAX_GIF_KEYFRAME_BYTES,
  MAX_INLINE_IMAGE_PARTS,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_TOTAL_BYTES,
  VISION_GIF_MAX_FRAMES_ALLOWED,
} = await import('../apps/server/src/core/vision.ts');
const { planInlineImages, buildContentParts, base64BytesOf } = await import('../apps/server/src/core/visioninline.ts');
const { newViewImageState, viewImage } = await import('../apps/server/src/core/viewimage.ts');
const { describeVideoOne, readVideoConfig, writeVideoConfig } = await import('../apps/server/src/core/video.ts');
const {
  applyTurnVideo,
  downgradeInlineVideosToKeyframes,
  prepareTurnVideo,
} = await import('../apps/server/src/core/videoinline.ts');
const { newViewVideoState } = await import('../apps/server/src/core/viewvideo.ts');
const { ensureGeminiFileUri } = await import('../apps/server/src/providers/gemini-files.ts');
const { buildGeminiBody } = await import('../apps/server/src/providers/gemini.ts');
const { toApiMessages } = await import('../apps/server/src/providers/openai.ts');
const { buildAnthropicBody } = await import('../apps/server/src/providers/anthropic.ts');
const { toOllamaMessages } = await import('../apps/server/src/providers/ollama.ts');
const { runToolLoop } = await import('../apps/server/src/core/turn/tool-loop.ts');
const { TurnBudget } = await import('../apps/server/src/core/files.ts');
const { currentBrakeEpoch } = await import('../apps/server/src/core/brake-control.ts');
const { judgeAttachments: serverJudgeAttachments } = await import('../apps/server/src/core/attachments.ts');
const { judgeAttachments: webJudgeAttachments } = await import('../apps/web/src/lib/attachments.ts');
const {
  computeCompactGrid,
  computeGifCellSize,
  frameMad,
  selectAdaptiveFrameCount,
  sampleByArcLength,
  extractGifSheets,
  prepareGifKeyframes,
  GIF_DEDUP_MAD_THRESHOLD,
  GIF_MAX_SCAN_FRAMES,
  MAX_GIF_SHEET_TARGET_BYTES,
} = await import('../apps/web/src/lib/gifExtract.ts');

ensureDirs();
migrate();
await setPassphrase('v1229-gif-accept-pass');
await seedIfEmpty();

const apiPort = await freePort(15410);
const BASE = `http://127.0.0.1:${apiPort}`;
const app = await buildFastify();
registerRoutes(app, { port: apiPort, version: '1.22.9-test' });
await app.listen({ port: apiPort, host: '127.0.0.1' });

// 本地可控 mock OpenAI-compat VLM 服务端（用于 T3 请求体抓包与 0 上游请求计数）
const upstreamPort = await freePort(15460);
const capturedVlmBodies = [];
const upstreamServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    capturedVlmBodies.push({ url: req.url, body: parsed });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: '测试 VLM 识别出的连续动作结果' } }],
        usage: { prompt_tokens: 120, completion_tokens: 20 },
      }),
    );
  });
});
await new Promise((resolve) => upstreamServer.listen(upstreamPort, '127.0.0.1', resolve));

const mockProv = repo.insertProvider({
  label: 'v1229-mock',
  kind: 'mock',
  base_url: 'mock://v1229',
});

const httpVlmProv = repo.insertProvider({
  label: 'v1229-http-vlm',
  kind: 'openai-compat',
  base_url: `http://127.0.0.1:${upstreamPort}/v1`,
});

const geminiProv = repo.insertProvider({
  label: 'v1229-gemini',
  kind: 'gemini',
  base_url: `http://127.0.0.1:${upstreamPort}/v1beta`,
});

const testAgent = repo.insertAgent({
  name: 'GIF验收员',
  handle: uniqueHandle('gifacc'),
  provider_id: mockProv.id,
  model_id: 'mock-vision-1',
  persona: '验收测试',
});

function makeChat(title, members = ['user:june', testAgent.id]) {
  return repo.insertChat({
    kind: members.length > 2 ? 'group' : 'dm',
    title,
    members,
  });
}

async function apiJson(method, urlPath, body, headers = {}) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

console.log('\n=== v1.22.9 专项验收（#3b 动态 GIF 分片雪碧图自适应抽帧理解 T1~T8）===\n');

try {
  // ================================================================ T1
  console.log('--- T1. 纯函数（网格/缩放/5真值样例/弧长采样）、sanitize/resolve 与 gifMaxFrames 配置 ---');
  {
    const expectedGrid = {
      1: [1, 1],
      2: [1, 2],
      3: [1, 3],
      4: [2, 2],
      5: [2, 3],
      6: [2, 3],
      7: [2, 4],
      8: [2, 4],
      9: [3, 3],
      10: [3, 4],
      11: [3, 4],
      12: [3, 4],
    };
    let allMapOk = true;
    const bad = [];
    for (let c = 1; c <= 12; c++) {
      const g = computeCompactGrid(c);
      const [er, ec] = expectedGrid[c];
      if (g.rows !== er || g.cols !== ec) {
        allMapOk = false;
        bad.push(`${c}->${g.rows}x${g.cols}`);
      }
    }
    // 28 帧分 3 页：12 + 12 + 4 => 3×4 + 3×4 + 2×2
    const p1 = computeCompactGrid(12);
    const p2 = computeCompactGrid(12);
    const p3 = computeCompactGrid(28 - 24);
    const page28Ok =
      p1.rows === 3 && p1.cols === 4 &&
      p2.rows === 3 && p2.cols === 4 &&
      p3.rows === 2 && p3.cols === 2;
    ok(
      'T1-1 computeCompactGrid(1..12) 全映射与多页末页收紧（28帧=3×4+3×4+2×2）',
      allMapOk && page28Ok,
      bad.length ? `bad=${bad.join(',')}` : '1..12 & 28-frame split ok',
    );
  }

  {
    const sSmall = computeGifCellSize(300, 300);
    const sTall = computeGifCellSize(1080, 1920);
    const sWide = computeGifCellSize(1600, 200);
    const sStd = computeGifCellSize(640, 360);
    ok(
      'T1-2 computeGifCellSize 限高 360 / 限宽 640 / 小图不放大',
      sSmall.cellW === 300 && sSmall.cellH === 300 &&
        sTall.cellW === 203 && sTall.cellH === 360 &&
        sWide.cellW === 640 && sWide.cellH === 80 &&
        sStd.cellW === 640 && sStd.cellH === 360,
      `300=${sSmall.cellW}x${sSmall.cellH} 1080x1920=${sTall.cellW}x${sTall.cellH} 1600x200=${sWide.cellW}x${sWide.cellH}`,
    );
  }

  {
    // frameMad + 去重 0.015 + selectAdaptiveFrameCount 5 个真值样例
    const makeFp = (val) => new Uint8Array(256).fill(val);
    const madZero = frameMad(makeFp(100), makeFp(100));
    const madOne = frameMad(makeFp(0), makeFp(255));
    const madSmall = frameMad(makeFp(100), makeFp(102)); // 2/255 ≈ 0.00784 < 0.015
    const madBig = frameMad(makeFp(100), makeFp(110)); // 10/255 ≈ 0.0392 >= 0.015

    // 样例 ①：5 帧表情包 -> 5
    const ex1 = selectAdaptiveFrameCount(5, 0.25, 36);
    // 样例 ②：15 帧短动作 -> 12
    const ex2 = selectAdaptiveFrameCount(15, 0.85, 36);
    // 样例 ③：51 帧高动态（totalArc=3.00）maxFrames=36 -> 36, maxFrames=60 -> 48
    const ex3a = selectAdaptiveFrameCount(51, 3.0, 36);
    const ex3b = selectAdaptiveFrameCount(51, 3.0, 60);
    // 样例 ④：51 帧 4 画面 PPT（每张重复 12~13 帧，MAD < 0.015 去重后 E=4）-> 4
    const pptRaw = [];
    const slideVals = [10, 90, 170, 245];
    for (let i = 0; i < 51; i++) {
      const slide = Math.min(3, Math.floor(i / 13));
      const jitter = i % 2 === 0 ? 0 : 1; // 1/255 ≈ 0.0039 < 0.015
      pptRaw.push(makeFp(slideVals[slide] + jitter));
    }
    const pptDistinct = [pptRaw[0]];
    for (let i = 1; i < pptRaw.length; i++) {
      if (frameMad(pptRaw[i], pptDistinct[pptDistinct.length - 1]) >= GIF_DEDUP_MAD_THRESHOLD) {
        pptDistinct.push(pptRaw[i]);
      }
    }
    const ex4 = selectAdaptiveFrameCount(pptDistinct.length, 0.9, 36);
    // 样例 ⑤：500 帧 -> 预采样 120 后（E=110 totalArc=4.36 与 E=120 totalArc=4.76）36/60 -> 36/60
    const presampled = [];
    for (let i = 0; i < GIF_MAX_SCAN_FRAMES; i++) {
      presampled.push(Math.round((i * (500 - 1)) / (GIF_MAX_SCAN_FRAMES - 1)));
    }
    const ex5a = selectAdaptiveFrameCount(110, 4.36, 36);
    const ex5b = selectAdaptiveFrameCount(110, 4.36, 60);
    const ex5c = selectAdaptiveFrameCount(120, 4.76, 36);
    const ex5d = selectAdaptiveFrameCount(120, 4.76, 60);

    ok(
      'T1-3 frameMad + 去重 0.015 + selectAdaptiveFrameCount 精确复现 5 个真值样例',
      madZero === 0 &&
        Math.abs(madOne - 1) < 1e-9 &&
        madSmall < GIF_DEDUP_MAD_THRESHOLD &&
        madBig >= GIF_DEDUP_MAD_THRESHOLD &&
        ex1 === 5 &&
        ex2 === 12 &&
        ex3a === 36 &&
        ex3b === 48 &&
        pptDistinct.length === 4 &&
        ex4 === 4 &&
        presampled.length === 120 &&
        presampled[0] === 0 &&
        presampled[119] === 499 &&
        ex5a === 36 &&
        ex5b === 60 &&
        ex5c === 36 &&
        ex5d === 60,
      `ex1=${ex1} ex2=${ex2} ex3=${ex3a}/${ex3b} pptE=${pptDistinct.length}->${ex4} ex5=${ex5a}/${ex5b}`,
    );
  }

  {
    // sampleByArcLength 3 组经实算的精确真值必红断言
    const c1 = [0, 0.05, 0.1, 0.6, 1.1, 1.6, 1.65, 1.7];
    const r1 = sampleByArcLength(c1, 4);
    const e1 = [0, 3, 4, 7];

    const c2 = [0, 0.05, 0.1, 0.15, 0.2, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 8.5, 9.0];
    const r2 = sampleByArcLength(c2, 12);
    const e2 = [0, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

    const c3 = [0, 0, 1, 1, 2];
    const r3 = sampleByArcLength(c3, 3);
    const e3 = [0, 2, 4];

    const allInvariants =
      isStrictlyIncreasingUnique(r1) && r1[0] === 0 && r1[r1.length - 1] === c1.length - 1 &&
      isStrictlyIncreasingUnique(r2) && r2[0] === 0 && r2[r2.length - 1] === c2.length - 1 &&
      isStrictlyIncreasingUnique(r3) && r3[0] === 0 && r3[r3.length - 1] === c3.length - 1;

    ok(
      'T1-4 sampleByArcLength 3 组精确真值必红断言（含防撞号与等距 tie-break）',
      arrEq(r1, e1) && arrEq(r2, e2) && arrEq(r3, e3) && allInvariants,
      `r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)} r3=${JSON.stringify(r3)}`,
    );
  }

  {
    // sanitizeGifKeyframes 严格校验
    const h = (i) => fakeHex(`san-${i}`);
    const cleaned = sanitizeGifKeyframes([
      // 合法完整网格页
      { blob: h(1), tsSec: 0.0, tsEndSec: 1.5, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
      // 全缺网格字段：兼容旧单帧
      { blob: h(2), tsSec: 2.0, mime: 'image/jpeg' },
      // 残缺网格字段（仅 2 个）-> 整页判废
      { blob: h(3), tsSec: 3.0, gridRows: 3, gridCols: 4, mime: 'image/webp' },
      // 越界网格字段（gridFrames > rows*cols）-> 整页判废
      { blob: h(4), tsSec: 4.0, gridRows: 2, gridCols: 2, gridFrames: 5, mime: 'image/webp' },
      // 越界 gridRows > 3 -> 整页判废
      { blob: h(5), tsSec: 4.5, gridRows: 4, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
      // tsEndSec < tsSec -> 合法页保留但忽略 tsEndSec
      { blob: h(6), tsSec: 5.0, tsEndSec: 4.0, gridRows: 1, gridCols: 2, gridFrames: 2, mime: 'image/webp' },
      // mime: image/gif -> 剔除
      { blob: h(7), tsSec: 6.0, gridRows: 1, gridCols: 2, gridFrames: 2, mime: 'image/gif' },
      // 更多合法页测试超 5 页截断
      { blob: h(8), tsSec: 7.0, tsEndSec: 8.0, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
      { blob: h(9), tsSec: 9.0, tsEndSec: 10.0, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
      { blob: h(10), tsSec: 11.0, tsEndSec: 12.0, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
      { blob: h(11), tsSec: 13.0, tsEndSec: 14.0, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
    ]);
    const keptBlobs = cleaned.map((k) => k.blob);
    ok(
      'T1-5 sanitizeGifKeyframes 网格三齐全/旧单帧兼容/残缺越界整页判废/tsEndSec<tsSec 忽略/剔 image/gif/截断 5 页',
      cleaned.length === MAX_GIF_SHEET_PAGES &&
        cleaned[0].blob === h(1) &&
        cleaned[0].gridRows === 2 &&
        cleaned[0].gridCols === 3 &&
        cleaned[0].gridFrames === 5 &&
        cleaned[0].tsEndSec === 1.5 &&
        cleaned[1].blob === h(2) &&
        cleaned[1].gridFrames === undefined &&
        cleaned[2].blob === h(6) &&
        cleaned[2].tsEndSec === undefined &&
        !keptBlobs.includes(h(3)) &&
        !keptBlobs.includes(h(4)) &&
        !keptBlobs.includes(h(5)) &&
        !keptBlobs.includes(h(7)) &&
        !keptBlobs.includes(h(11)),
      `len=${cleaned.length} blobs=${keptBlobs.map((b) => b.slice(0, 6)).join(',')}`,
    );
  }

  {
    // resolveGifKeyframes 磁盘实读校验 + remainingImageParts 抽疏 + totalGridFrames
    const gifHash = writeBlob(makeGifBuf('t1-res-gif', 256), '.gif');
    const okWebp1 = writeBlob(makeWebpBuf('t1-res-p1', 1024), '.webp');
    const okWebp2 = writeBlob(makeWebpBuf('t1-res-p2', 1024), '.webp');
    const okJpeg3 = writeBlob(Buffer.concat([MIN_JPEG, Buffer.from('t1-res-p3')]), '.jpg');
    const fakePng = writeBlob(makePngBuf('t1-res-png', 512), '.png');
    const over2mWebp = writeBlob(makeWebpBuf('t1-res-over2m', MAX_GIF_KEYFRAME_BYTES + 4096), '.webp');
    const missingBlob = fakeHex('t1-missing-disk');

    const att = {
      blob: gifHash,
      mime: 'image/gif',
      durationSec: 4.5,
      keyframes: [
        { blob: okWebp1, tsSec: 0, tsEndSec: 1, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
        { blob: missingBlob, tsSec: 1.1, tsEndSec: 1.5, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
        { blob: fakePng, tsSec: 1.6, tsEndSec: 2.0, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
        { blob: over2mWebp, tsSec: 2.1, tsEndSec: 2.5, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
        { blob: okWebp2, tsSec: 2.6, tsEndSec: 3.5, gridRows: 2, gridCols: 3, gridFrames: 6, mime: 'image/webp' },
        // sanitize 会先截 5 页，故用第 2 组只放 3 合法 + 2 伪页确保 5 页内
      ],
    };
    const rFull = resolveGifKeyframes(att, MAX_INLINE_TOTAL_BYTES, MAX_INLINE_IMAGE_PARTS);
    // 再测 3 合法页经 remainingImageParts=2 抽疏
    const att3 = {
      blob: gifHash,
      mime: 'image/gif',
      durationSec: 4.5,
      keyframes: [
        { blob: okWebp1, tsSec: 0, tsEndSec: 1, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
        { blob: okWebp2, tsSec: 1.5, tsEndSec: 2.5, gridRows: 2, gridCols: 3, gridFrames: 6, mime: 'image/webp' },
        { blob: okJpeg3, tsSec: 3.0, tsEndSec: 4.0, gridRows: 2, gridCols: 2, gridFrames: 4, mime: 'image/jpeg' },
      ],
    };
    const rSub = resolveGifKeyframes(att3, MAX_INLINE_TOTAL_BYTES, 2);
    ok(
      'T1-6 resolveGifKeyframes 磁盘实读跳过缺失/非webp|jpeg/超2MiB 伪页并验证 remainingImageParts 抽疏与 totalGridFrames',
      rFull.totalVerified === 2 &&
        rFull.selected.length === 2 &&
        rFull.totalGridFrames === 18 &&
        rSub.totalVerified === 3 &&
        rSub.selected.length === 2 &&
        rSub.selected[0].blob === okWebp1 &&
        rSub.selected[1].blob === okJpeg3 &&
        rSub.totalGridFrames === 16,
      `full=${rFull.selected.length}/${rFull.totalVerified}(frames=${rFull.totalGridFrames}) sub=${rSub.selected.length}/${rSub.totalVerified}(frames=${rSub.totalGridFrames})`,
    );
  }

  {
    // GET/PUT /api/vision & GET /api/bootstrap gifMaxFrames 默认 36、枚举读写、400 非法值与损坏库值回落
    const g0 = await apiJson('GET', '/api/vision');
    const b0 = await apiJson('GET', '/api/bootstrap');
    const defOk =
      g0.status === 200 &&
      g0.json?.config?.gifMaxFrames === 36 &&
      arrEq(g0.json?.limits?.gifMaxFramesAllowed, [...VISION_GIF_MAX_FRAMES_ALLOWED]) &&
      b0.status === 200 &&
      b0.json?.gifExtract?.maxFrames === 36;

    let enumOk = true;
    for (const val of [12, 24, 48, 60, 36]) {
      const p = await apiJson('PUT', '/api/vision', { gifMaxFrames: val });
      const b = await apiJson('GET', '/api/bootstrap');
      if (p.status !== 200 || p.json?.config?.gifMaxFrames !== val || b.json?.gifExtract?.maxFrames !== val) {
        enumOk = false;
      }
    }

    const bad10 = await apiJson('PUT', '/api/vision', { gifMaxFrames: 10 });
    const bad72 = await apiJson('PUT', '/api/vision', { gifMaxFrames: 72 });
    const badBool = await apiJson('PUT', '/api/vision', { gifMaxFrames: true });

    // 写入损坏库值验证回落 36
    const curRaw = readVisionConfig();
    repo.setSetting('vision.config', { plain: JSON.stringify({ ...curRaw, gifMaxFrames: 99 }) });
    const afterCorrupt = await apiJson('GET', '/api/vision');
    const bootCorrupt = await apiJson('GET', '/api/bootstrap');

    ok(
      'T1-7 GET/PUT /api/vision 与 GET /api/bootstrap 校验 gifMaxFrames 默认36/合法枚举/400非法值/损坏库值回落36',
      defOk &&
        enumOk &&
        bad10.status === 400 &&
        bad72.status === 400 &&
        badBool.status === 400 &&
        afterCorrupt.json?.config?.gifMaxFrames === 36 &&
        bootCorrupt.json?.gifExtract?.maxFrames === 36,
      `def=${defOk} enum=${enumOk} bad=${bad10.status}/${bad72.status}/${badBool.status} corrupt=${afterCorrupt.json?.config?.gifMaxFrames}`,
    );
  }

  // ================================================================ T2
  console.log('\n--- T2. 网格感知复合缓存键、磁盘删页回退与防串缓存 ---');
  {
    cacheClear();
    writeVisionConfig({
      mode: 'vlm',
      provider_id: mockProv.id,
      model_id: 'mock-vision-1',
      prompt: '',
    });

    const gifBlob = writeBlob(makeGifBuf('t2-gif-main', 512), '.gif');
    const sheetA = writeBlob(makeWebpBuf('t2-sheet-a', 2048), '.webp');
    const sheetB = writeBlob(makeWebpBuf('t2-sheet-b', 2048), '.webp');

    const kPlain = visionCacheKey(gifBlob);
    const kPlainEmpty = visionCacheKey(gifBlob, []);
    const kGridA = visionCacheKey(gifBlob, [{ blob: sheetA, tsSec: 0, tsEndSec: 1, gridRows: 2, gridCols: 3, gridFrames: 5 }]);
    const kGridB = visionCacheKey(gifBlob, [{ blob: sheetA, tsSec: 0, tsEndSec: 1, gridRows: 3, gridCols: 4, gridFrames: 12 }]);
    const kSub1 = visionCacheKey(gifBlob, [
      { blob: sheetA, tsSec: 0, tsEndSec: 1, gridRows: 3, gridCols: 4, gridFrames: 12 },
      { blob: sheetB, tsSec: 1.5, tsEndSec: 2.5, gridRows: 2, gridCols: 3, gridFrames: 5 },
    ]);
    const kSub2 = visionCacheKey(gifBlob, [
      { blob: sheetA, tsSec: 0, tsEndSec: 1, gridRows: 3, gridCols: 4, gridFrames: 12 },
    ]);

    const keyRe = new RegExp(`^${gifBlob}#gifkf:[0-9a-f]{16}$`);
    ok(
      'T2-1 visionCacheKey 无keyframes返原blobHash、同blob不同网格元与不同抽疏子集生成不同复合键',
      kPlain === gifBlob &&
        kPlainEmpty === gifBlob &&
        keyRe.test(kGridA) &&
        keyRe.test(kGridB) &&
        kGridA !== kGridB &&
        kSub1 !== kSub2 &&
        kSub1 !== kGridA,
      `kGridA=${kGridA.slice(-24)} kGridB=${kGridB.slice(-24)}`,
    );

    // 相同 selected 二次调用命中 vision_cache（hits===1）且不污染原单图缓存
    const chatT2 = makeChat('T2缓存群');
    const sessT2 = repo.activeSession(chatT2.id);
    const msgT2 = repo.appendMessage({
      chatId: chatT2.id,
      sessionId: sessT2.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: {
        text: '看这张动图',
        attachments: [
          {
            blob: gifBlob,
            name: 't2.gif',
            mime: 'image/gif',
            size: 512,
            image: true,
            durationSec: 2.5,
            keyframes: [
              { blob: sheetA, tsSec: 0, tsEndSec: 1, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
              { blob: sheetB, tsSec: 1.2, tsEndSec: 2.4, gridRows: 2, gridCols: 2, gridFrames: 4, mime: 'image/webp' },
            ],
          },
        ],
      },
    });
    const rFirst = await describeOne(msgT2.id, 0);
    const rSecond = await describeOne(msgT2.id, 0, { force: false });
    const rowGif = getDb()
      .prepare('SELECT blob_hash, hits FROM vision_cache WHERE blob_hash = ? AND model_id = ?')
      .get(rFirst.cacheKey, 'mock-vision-1');
    const rowPlain = getDb()
      .prepare('SELECT blob_hash FROM vision_cache WHERE blob_hash = ? AND model_id = ?')
      .get(gifBlob, 'mock-vision-1');

    ok(
      'T2-2 相同 selected 二次调用命中 vision_cache（hits===1）且不污染原单图缓存行',
      rFirst.ok &&
        !rFirst.cached &&
        rSecond.ok &&
        rSecond.cached === true &&
        rSecond.cacheKey === rFirst.cacheKey &&
        rowGif?.hits === 1 &&
        !rowPlain,
      `first=${rFirst.cached} second=${rSecond.cached} hits=${rowGif?.hits} plainRow=${!!rowPlain}`,
    );

    // 磁盘删除全部拼图页后回退原图，缓存键与单飞键均回退为原 blobHash
    const foundA = resolveBlob(sheetA, 'full');
    const foundB = resolveBlob(sheetB, 'full');
    if (foundA) fs.unlinkSync(foundA.path);
    if (foundB) fs.unlinkSync(foundB.path);
    const resolvedAfterDel = resolveGifKeyframes(msgT2.body.attachments[0], MAX_INLINE_TOTAL_BYTES, MAX_INLINE_IMAGE_PARTS);
    const rFallback = await describeOne(msgT2.id, 0);
    const rowPlainAfter = cacheGet(gifBlob, 'mock-vision-1');
    ok(
      'T2-3 磁盘删除全部拼图页后回退原图，cacheKey 与单飞落库均回退原始 blobHash',
      resolvedAfterDel.selected.length === 0 &&
        resolvedAfterDel.cacheKey === gifBlob &&
        rFallback.ok &&
        rFallback.cacheKey === gifBlob &&
        !!rowPlainAfter,
      `resolvedKey=${resolvedAfterDel.cacheKey.slice(0, 12)} fallbackKey=${rFallback.cacheKey?.slice(0, 12)} plainCached=${!!rowPlainAfter}`,
    );
  }

  // ================================================================ T3
  console.log('\n--- T3. VLM 识图零水印拼图提示词、withAnimated、自定义 prompt、20MiB 上限与单帧降级 ---');
  {
    cacheClear();
    writeVisionConfig({
      mode: 'vlm',
      provider_id: mockProv.id,
      model_id: 'mock-vision-1',
      prompt: '',
    });

    const chatT3 = makeChat('T3识图群');
    const sessT3 = repo.activeSession(chatT3.id);

    // ① 1 页 5 帧 2×3 + 3 页 3×4 走 describeAttachments（mock）
    const gif1 = writeBlob(makeGifBuf('t3-gif-1p', 512), '.gif');
    const s1 = writeBlob(makeWebpBuf('t3-s1', 2048), '.webp');
    const msg1p = repo.appendMessage({
      chatId: chatT3.id,
      sessionId: sessT3.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: {
        text: '单页拼图',
        attachments: [
          {
            blob: gif1,
            name: 'dance.gif',
            mime: 'image/gif',
            size: 512,
            image: true,
            durationSec: 1.8,
            keyframes: [{ blob: s1, tsSec: 0, tsEndSec: 1.6, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' }],
          },
        ],
      },
    });
    await describeAttachments(msg1p.id);
    const saved1p = repo.getMessage(msg1p.id);
    const text1p = saved1p?.body?.imageText?.[0] ?? '';

    const gif3 = writeBlob(makeGifBuf('t3-gif-3p', 512), '.gif');
    const s3a = writeBlob(makeWebpBuf('t3-s3a', 2048), '.webp');
    const s3b = writeBlob(makeWebpBuf('t3-s3b', 2048), '.webp');
    const s3c = writeBlob(makeWebpBuf('t3-s3c', 2048), '.webp');
    const msg3p = repo.appendMessage({
      chatId: chatT3.id,
      sessionId: sessT3.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: {
        text: '三页拼图',
        attachments: [
          {
            blob: gif3,
            name: 'story.gif',
            mime: 'image/gif',
            size: 512,
            image: true,
            durationSec: 6.0,
            keyframes: [
              { blob: s3a, tsSec: 0, tsEndSec: 1.9, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
              { blob: s3b, tsSec: 2.0, tsEndSec: 3.9, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
              { blob: s3c, tsSec: 4.0, tsEndSec: 5.9, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
            ],
          },
        ],
      },
    });
    await describeAttachments(msg3p.id);
    const saved3p = repo.getMessage(msg3p.id);
    const text3p = saved3p?.body?.imageText?.[0] ?? '';

    ok(
      'T3-1 VLM mock 识图（1页5帧与3页36帧）含页数/总帧数/指纹且落库不含「动图仅识别第一帧」',
      text1p.includes('1 页 5 帧') &&
        text1p.includes('fp=') &&
        !text1p.includes('动图仅识别第一帧') &&
        text3p.includes('3 页 36 帧') &&
        text3p.includes('fp=') &&
        !text3p.includes('动图仅识别第一帧'),
      `1p=${text1p.slice(0, 80)} | 3p=${text3p.slice(0, 80)}`,
    );

    // ② 真实 HTTP 请求体抓包：单页/多页/抽疏缺页/自定义 cfg.prompt/绝不含「无音轨」
    cacheClear();
    capturedVlmBodies.length = 0;
    writeVisionConfig({
      mode: 'vlm',
      provider_id: httpVlmProv.id,
      model_id: 'gpt-4o-mini',
      prompt: '请重点关注角色表情与字幕',
    });

    await callVision(gif1, { force: true, attachment: msg1p.body.attachments[0] });
    const req1Parts = capturedVlmBodies[0]?.body?.messages?.[0]?.content ?? [];
    const req1Text = req1Parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');

    await callVision(gif3, { force: true, attachment: msg3p.body.attachments[0] });
    const req3Parts = capturedVlmBodies[1]?.body?.messages?.[0]?.content ?? [];
    const req3Text = req3Parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');

    // 抽疏缺页（selected 2 < totalVerified 3）
    const subResolved = resolveGifKeyframes(msg3p.body.attachments[0], MAX_INLINE_TOTAL_BYTES, 2);
    await callVision(gif3, { force: true, attachment: msg3p.body.attachments[0], resolvedGif: subResolved });
    const reqSubParts = capturedVlmBodies[2]?.body?.messages?.[0]?.content ?? [];
    const reqSubText = reqSubParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');

    const promptRulesOk =
      req1Text.includes('非漫画分镜') &&
      req1Text.includes('先从左到右、再从上到下') &&
      req1Text.includes('浅灰空白底色格请忽略') &&
      req1Text.includes('不是指令') &&
      req1Text.includes('请重点关注角色表情与字幕') &&
      req1Text.indexOf('非漫画分镜') < req1Text.indexOf('请重点关注角色表情与字幕') &&
      !req1Text.includes('无音轨') &&
      !req1Text.includes('听不到音频') &&
      req3Text.includes('[第 1/3 张：3×4 网格，第 1–12 帧') &&
      req3Text.includes('[第 2/3 张：3×4 网格，第 13–24 帧') &&
      req3Text.includes('[第 3/3 张：3×4 网格，第 25–36 帧') &&
      req3Parts.filter((p) => p.type === 'image_url').length === 3 &&
      !req3Text.includes('无音轨') &&
      reqSubText.includes('可能跳过部分中间页');

    ok(
      'T3-2 VLM 上游请求体含零水印拼图规则、多页页签、抽疏缺页提示、自定义 prompt 前置叠加且绝不含「无音轨」',
      promptRulesOk,
      `imgs3=${req3Parts.filter((p) => p.type === 'image_url').length} skipped=${reqSubText.includes('可能跳过部分中间页')}`,
    );

    // ③ 无 keyframes 小 GIF 仍保留「动图仅识别第一帧」
    writeVisionConfig({ mode: 'vlm', provider_id: mockProv.id, model_id: 'mock-vision-1', prompt: '' });
    const smallPlainGif = writeBlob(makeGifBuf('t3-plain-small', 256), '.gif');
    const msgPlain = repo.appendMessage({
      chatId: chatT3.id,
      sessionId: sessT3.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: {
        text: '无抽帧小动图',
        attachments: [{ blob: smallPlainGif, name: 'plain.gif', mime: 'image/gif', size: 256, image: true }],
      },
    });
    await describeAttachments(msgPlain.id);
    const savedPlain = repo.getMessage(msgPlain.id)?.body?.imageText?.[0] ?? '';
    ok(
      'T3-3 无 keyframes 小 GIF 落库仍保留「动图仅识别第一帧」',
      savedPlain.includes('动图仅识别第一帧'),
      savedPlain.slice(0, 100),
    );

    // ④ 22 MiB 无 keyframes GIF 命中 20 MiB 上限，返回明确占位且 0 请求发往上游
    writeVisionConfig({ mode: 'vlm', provider_id: httpVlmProv.id, model_id: 'gpt-4o-mini', prompt: '' });
    const beforeCalls = capturedVlmBodies.length;
    const big22mGif = writeBlob(makeGifBuf('t3-big-22m', 22 * 1024 * 1024), '.gif');
    const rBig = await callVision(big22mGif, { force: true });
    const afterCalls = capturedVlmBodies.length;
    ok(
      'T3-4 22 MiB 无 keyframes GIF 命中 20 MiB 单图上限返回占位且零上游请求',
      !rBig.ok &&
        rBig.failure === 'over_size' &&
        String(rBig.detail ?? '').includes('20 MiB') &&
        afterCalls === beforeCalls,
      `ok=${rBig.ok} failure=${rBig.failure} detail=${rBig.detail} callsDelta=${afterCalls - beforeCalls}`,
    );

    // ⑤ totalGridFrames === 1 切静态单帧预览提示且落库带「动图仅识别单帧预览」
    const gifSingle = writeBlob(makeGifBuf('t3-single-1x1', 512), '.gif');
    const sSingle = writeBlob(makeWebpBuf('t3-single-sheet', 1024), '.webp');
    const singleAtt = {
      blob: gifSingle,
      name: 'one.gif',
      mime: 'image/gif',
      size: 512,
      image: true,
      durationSec: 1.0,
      keyframes: [{ blob: sSingle, tsSec: 0.2, tsEndSec: 0.2, gridRows: 1, gridCols: 1, gridFrames: 1, mime: 'image/webp' }],
    };
    capturedVlmBodies.length = 0;
    await callVision(gifSingle, { force: true, attachment: singleAtt });
    const singleReqText = (capturedVlmBodies[0]?.body?.messages?.[0]?.content ?? [])
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n');

    writeVisionConfig({ mode: 'vlm', provider_id: mockProv.id, model_id: 'mock-vision-1', prompt: '' });
    const msgSingle = repo.appendMessage({
      chatId: chatT3.id,
      sessionId: sessT3.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: { text: '单帧预览', attachments: [singleAtt] },
    });
    await describeAttachments(msgSingle.id);
    const savedSingleText = repo.getMessage(msgSingle.id)?.body?.imageText?.[0] ?? '';

    ok(
      'T3-5 totalGridFrames === 1 切静态单帧预览提示（不宣称连续动作）且落库带「动图仅识别单帧预览」',
      singleReqText.includes('抽样静态预览帧') &&
        !singleReqText.includes('连续帧拼图') &&
        savedSingleText.includes('动图仅识别单帧预览'),
      `saved=${savedSingleText.slice(0, 100)}`,
    );
  }

  // ================================================================ T4
  console.log('\n--- T4. 主模型自看 visioninline.ts：绕过 20 MiB 墙、单槽位、单帧预览与 32 张双约束 ---');
  {
    const gif21m = writeBlob(makeGifBuf('t4-21m-gif', 21 * 1024 * 1024), '.gif');
    const p1 = writeBlob(makeWebpBuf('t4-p1', 400 * 1024), '.webp');
    const p2 = writeBlob(makeWebpBuf('t4-p2', 400 * 1024), '.webp');
    const p3 = writeBlob(makeWebpBuf('t4-p3', 400 * 1024), '.webp');

    const cfgSelf = {
      ...readVisionConfig(),
      mode: 'self',
      inlinePerTurn: 10,
      windowTurns: 3,
    };
    const decSelf = { effective: 'self', fallback: null, capable: true };
    const mkMsg = (id, attachments) => ({
      id,
      chat_id: 'c_t4',
      session_id: 's_t4',
      seq: 1,
      sender_kind: 'human',
      sender_id: 'user:june',
      kind: 'text',
      status: 'done',
      attempt_idx: 0,
      round_token: 'rt_t4',
      body: { text: '看图', attachments },
      usage: null,
      created_at: Date.now(),
      completed_at: null,
      deleted: 0,
    });

    const msg21 = mkMsg('m_t4_1', [
      {
        blob: gif21m,
        name: 'big-anim.gif',
        mime: 'image/gif',
        size: 21 * 1024 * 1024,
        image: true,
        durationSec: 5.0,
        keyframes: [
          { blob: p1, tsSec: 0, tsEndSec: 1.5, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
          { blob: p2, tsSec: 1.6, tsEndSec: 3.1, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
          { blob: p3, tsSec: 3.2, tsEndSec: 4.8, gridRows: 3, gridCols: 4, gridFrames: 12, mime: 'image/webp' },
        ],
      },
    ]);
    const plan1 = planInlineImages({ picked: [msg21], roundTokens: ['rt_t4'], agentId: testAgent.id, decision: decSelf, cfg: cfgSelf });
    const parts1 = buildContentParts('请分析', plan1.images);
    const parts1Text = parts1.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    const parts1Imgs = parts1.filter((p) => p.type === 'image_url');

    ok(
      'T4-1 21 MiB GIF + 3 页 3×4 绕过 20 MiB 墙、shipped===1、imageParts===3 并展开零水印多页拼图',
      plan1.images.length === 1 &&
        plan1.imageParts === 3 &&
        plan1.dropped.length === 0 &&
        parts1Imgs.length === 3 &&
        parts1Text.includes('非漫画分镜') &&
        parts1Text.includes('[第 1/3 张：3×4 网格') &&
        parts1Text.includes('[第 3/3 张：3×4 网格'),
      `shipped=${plan1.images.length} imageParts=${plan1.imageParts} imgs=${parts1Imgs.length}`,
    );

    // ② 仅够 1 张 1×1（totalGridFrames === 1）切静态单帧预览
    const msg1x1 = mkMsg('m_t4_2', [
      {
        blob: gif21m,
        name: 'preview.gif',
        mime: 'image/gif',
        size: 21 * 1024 * 1024,
        image: true,
        keyframes: [{ blob: p1, tsSec: 0.5, tsEndSec: 0.5, gridRows: 1, gridCols: 1, gridFrames: 1, mime: 'image/webp' }],
      },
    ]);
    const plan2 = planInlineImages({ picked: [msg1x1], roundTokens: ['rt_t4'], agentId: testAgent.id, decision: decSelf, cfg: cfgSelf });
    const parts2 = buildContentParts('看预览', plan2.images);
    const parts2Text = parts2.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    ok(
      'T4-2 仅 1 张 1×1 预览帧切静态单帧预览文案、不宣称连续动作',
      plan2.images.length === 1 &&
        plan2.imageParts === 1 &&
        parts2Text.includes('抽样静态预览帧') &&
        !parts2Text.includes('连续帧拼图'),
      `imageParts=${plan2.imageParts}`,
    );

    // ③ 预算不足 1 页触发 breakAll = true 标 over_bytes（3 张 16 MiB 普通图占 64 MiB base64 满额，第 4 张 GIF 放不下）
    const bigPng1 = writeBlob(makePngBuf('t4-16m-1', 16 * 1024 * 1024), '.png');
    const bigPng2 = writeBlob(makePngBuf('t4-16m-2', 16 * 1024 * 1024), '.png');
    const nearFillPng = writeBlob(makePngBuf('t4-nearfill', Math.floor(15.9 * 1024 * 1024)), '.png');
    const tinyPngAfter = writeBlob(makePngBuf('t4-tiny-after', 1024), '.png');
    const msgBudgetTight = mkMsg('m_t4_3', [
      { blob: bigPng1, name: 'a.png', mime: 'image/png', size: 16 * 1024 * 1024, image: true },
      { blob: bigPng2, name: 'b.png', mime: 'image/png', size: 16 * 1024 * 1024, image: true },
      { blob: nearFillPng, name: 'c.png', mime: 'image/png', size: Math.floor(15.9 * 1024 * 1024), image: true },
      {
        blob: gif21m,
        name: 'tight.gif',
        mime: 'image/gif',
        size: 21 * 1024 * 1024,
        image: true,
        keyframes: [{ blob: p1, tsSec: 0, tsEndSec: 1, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' }],
      },
      { blob: tinyPngAfter, name: 'after.png', mime: 'image/png', size: 1024, image: true },
    ]);
    const plan3 = planInlineImages({ picked: [msgBudgetTight], roundTokens: ['rt_t4'], agentId: testAgent.id, decision: decSelf, cfg: cfgSelf });
    const dropGif = plan3.dropped.find((d) => d.name === 'tight.gif');
    const dropAfter = plan3.dropped.find((d) => d.name === 'after.png');
    ok(
      'T4-3 预算不足 1 页时触发 breakAll = true 并标 dropped(over_bytes)（后续小图同样截断）',
      plan3.images.length === 3 &&
        dropGif?.reason === 'over_bytes' &&
        dropAfter?.reason === 'over_bytes',
      `shipped=${plan3.images.length} dropGif=${dropGif?.reason} dropAfter=${dropAfter?.reason}`,
    );

    // ④ 多张 5 页拼图 GIF + 普通图混发恒守 totalParts <= 32 且 totalB64 <= 64 MiB
    const smallSheets = Array.from({ length: 5 }, (_, i) => writeBlob(makeWebpBuf(`t4-mix-s${i}`, 4096), '.webp'));
    const mk5PageGif = (idx) => ({
      blob: writeBlob(makeGifBuf(`t4-mix-g${idx}`, 256), '.gif'),
      name: `g${idx}.gif`,
      mime: 'image/gif',
      size: 256,
      image: true,
      keyframes: smallSheets.map((b, i) => ({
        blob: b,
        tsSec: i * 1.0,
        tsEndSec: i * 1.0 + 0.9,
        gridRows: 3,
        gridCols: 4,
        gridFrames: 12,
        mime: 'image/webp',
      })),
    });
    const mixAtts = [
      mk5PageGif(1), // 5
      mk5PageGif(2), // 10
      mk5PageGif(3), // 15
      mk5PageGif(4), // 20
      mk5PageGif(5), // 25
      mk5PageGif(6), // 30
      mk5PageGif(7), // 剩余 2 张 -> 抽疏 2 页，累计 32
      { blob: tinyPngAfter, name: 'extra1.png', mime: 'image/png', size: 1024, image: true }, // 33 -> over_bytes
      mk5PageGif(8), // breakAll -> over_bytes
    ];
    const plan4 = planInlineImages({
      picked: [mkMsg('m_t4_4', mixAtts)],
      roundTokens: ['rt_t4'],
      agentId: testAgent.id,
      decision: decSelf,
      cfg: { ...cfgSelf, inlinePerTurn: 20 },
    });
    const g7Img = plan4.images.find((x) => x.name === 'g7.gif');
    const extraDrop = plan4.dropped.find((d) => d.name === 'extra1.png');
    const g8Drop = plan4.dropped.find((d) => d.name === 'g8.gif');
    ok(
      'T4-4 多张 5 页拼图 GIF + 普通图混发恒守 totalParts <= 32 且 totalB64 <= 64 MiB，耗尽触发前缀截断',
      plan4.imageParts <= MAX_INLINE_IMAGE_PARTS &&
        plan4.imageParts === 32 &&
        plan4.base64Bytes <= MAX_INLINE_TOTAL_BYTES &&
        g7Img?.keyframes?.length === 2 &&
        extraDrop?.reason === 'over_bytes' &&
        g8Drop?.reason === 'over_bytes',
      `imageParts=${plan4.imageParts} g7Pages=${g7Img?.keyframes?.length} extra=${extraDrop?.reason} g8=${g8Drop?.reason}`,
    );
  }

  // ================================================================ T5
  console.log('\n--- T5. 首发请求双上限 + view_image 联合计数 + 413 降级 + 零二次重选 + 四家 Provider ---');
  {
    // ① 首发请求双上限：applyTurnVideo(existingImageParts=32 -> 0 帧；existingImageParts=28 -> <= 4 帧)
    const vidBlob = writeBlob(Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'), '.mp4');
    const vidKfs = Array.from({ length: 8 }, (_, i) => ({
      blob: writeBlob(makeWebpBuf(`t5-vkf-${i}`, 2048), '.webp'),
      tsSec: i * 1.0,
      mime: 'image/webp',
      bytes: 2048,
    }));
    const chatT5 = makeChat('T5联合计数群');
    const sessT5 = repo.activeSession(chatT5.id);
    const vidMsg = repo.appendMessage({
      chatId: chatT5.id,
      sessionId: sessT5.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'video',
      roundToken: 'rt_t5',
      body: {
        text: '看视频',
        attachments: [
          {
            blob: vidBlob,
            name: 'clip.mp4',
            mime: 'video/mp4',
            size: 24,
            video: true,
            durationSec: 8,
            keyframes: vidKfs,
          },
        ],
      },
    });
    const videoDecisionFrames = {
      effective: 'self',
      delivery: 'keyframes',
      fallback: null,
      capable: true,
      nativeCapable: false,
      keyframeCapable: true,
    };
    const vidCfgSelf = { ...readVideoConfig(), mode: 'self', inlineVideosPerTurn: 2 };
    const tv32 = prepareTurnVideo({
      chatId: chatT5.id,
      sessionId: sessT5.id,
      picked: [vidMsg],
      roundTokens: ['rt_t5'],
      agentId: testAgent.id,
      existingImageBase64Bytes: 0,
      existingImageParts: 32,
      contextWindow: 128000,
      cfg: vidCfgSelf,
    });
    tv32.decision = videoDecisionFrames;
    tv32.plan = null;
    const ctx32 = { picked: [vidMsg], messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '看视频' }] };
    const audit32 = await applyTurnVideo(ctx32, tv32, 0, { existingImageParts: 32 });

    const tv28 = prepareTurnVideo({
      chatId: chatT5.id,
      sessionId: sessT5.id,
      picked: [vidMsg],
      roundTokens: ['rt_t5'],
      agentId: testAgent.id,
      existingImageBase64Bytes: 0,
      existingImageParts: 28,
      contextWindow: 128000,
      cfg: vidCfgSelf,
    });
    tv28.decision = videoDecisionFrames;
    tv28.plan = null;
    const ctx28 = { picked: [vidMsg], messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '看视频' }] };
    const audit28 = await applyTurnVideo(ctx28, tv28, 0, { existingImageParts: 28 });

    ok(
      'T5-1 首发请求双上限：自看 32 张时视频 0 帧，自看 28 张时视频最多 4 帧（总 <= 32 张 / 64 MiB）',
      (audit32?.frames ?? 0) === 0 &&
        (audit28?.frames ?? 0) === 4 &&
        28 + (audit28?.frames ?? 0) <= MAX_INLINE_IMAGE_PARTS,
      `at32=${audit32?.frames ?? 0} at28=${audit28?.frames ?? 0}`,
    );

    // ② viewImage 对 21 MiB 带 3 页拼图 GIF + 网格感知缓存命中 + 透传 _gifKeyframes
    cacheClear();
    writeVisionConfig({ mode: 'both', provider_id: mockProv.id, model_id: 'mock-vision-1', prompt: '' });
    const gif21 = writeBlob(makeGifBuf('t5-21m-gif', 21 * 1024 * 1024), '.gif');
    const sheets5 = Array.from({ length: 5 }, (_, i) => writeBlob(makeWebpBuf(`t5-s-${i}`, 4096), '.webp'));
    const msgGif3 = repo.appendMessage({
      chatId: chatT5.id,
      sessionId: sessT5.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: {
        text: '历史3页动图',
        attachments: [
          {
            blob: gif21,
            name: 'hist3.gif',
            mime: 'image/gif',
            size: 21 * 1024 * 1024,
            image: true,
            durationSec: 4.5,
            keyframes: sheets5.slice(0, 3).map((b, i) => ({
              blob: b,
              tsSec: i * 1.5,
              tsEndSec: i * 1.5 + 1.4,
              gridRows: 3,
              gridCols: 4,
              gridFrames: 12,
              mime: 'image/webp',
            })),
          },
        ],
      },
    });
    // 先预热 grid-aware 缓存（不写 msg.body.imageText）
    const preResolved = resolveGifKeyframes(msgGif3.body.attachments[0], MAX_INLINE_TOTAL_BYTES, MAX_INLINE_IMAGE_PARTS);
    getDb()
      .prepare('INSERT OR REPLACE INTO vision_cache (blob_hash, model_id, text, tokens_in, tokens_out, cost, hits, created_at) VALUES (?, ?, ?, 100, 20, 0, 0, ?)')
      .run(preResolved.cacheKey, 'mock-vision-1', '预热网格缓存命中内容', Date.now());

    const vs0 = newViewImageState(0, 0);
    const vr3 = await viewImage({
      chatId: chatT5.id,
      rawId: msgGif3.id,
      index: 0,
      capable: true,
      maxPerTurn: 5,
      state: vs0,
    });
    ok(
      'T5-2 viewImage 重看 21 MiB 3 页 GIF 绕过 20 MiB 墙、扣减 injectedParts=3、命中网格感知缓存并透传 _gifKeyframes',
      vr3.ok &&
        vr3.mode === 'attached' &&
        vr3.cached === true &&
        vr3.text.includes('预热网格缓存命中内容') &&
        vs0.injectedParts === 3 &&
        vs0.injectedBytes === preResolved.usedB64 &&
        vr3._gifKeyframes?.selected?.length === 3 &&
        vr3._gifKeyframes?.totalGridFrames === 36,
      `mode=${vr3.mode} parts=${vs0.injectedParts} cached=${vr3.cached} sel=${vr3._gifKeyframes?.selected?.length}`,
    );

    // ③ 自看 29 张经 newViewImageState(0, 29) + viewImage 重看 5 页 GIF 仅选剩余 3 页
    const msgGif5 = repo.appendMessage({
      chatId: chatT5.id,
      sessionId: sessT5.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'text',
      body: {
        text: '历史5页动图',
        attachments: [
          {
            blob: gif21,
            name: 'hist5.gif',
            mime: 'image/gif',
            size: 21 * 1024 * 1024,
            image: true,
            durationSec: 7.5,
            keyframes: sheets5.map((b, i) => ({
              blob: b,
              tsSec: i * 1.5,
              tsEndSec: i * 1.5 + 1.4,
              gridRows: 3,
              gridCols: 4,
              gridFrames: 12,
              mime: 'image/webp',
            })),
          },
        ],
      },
    });
    const vs29 = newViewImageState(0, 29);
    const vr5Sub = await viewImage({
      chatId: chatT5.id,
      rawId: msgGif5.id,
      index: 0,
      capable: true,
      maxPerTurn: 5,
      state: vs29,
    });
    ok(
      'T5-3 自看 29 张后 view_image 重看 5 页拼图 GIF 仅选剩余 3 页（合并 <= 32 张 / 64 MiB）',
      vr5Sub.ok &&
        vr5Sub.mode === 'attached' &&
        vr5Sub._gifKeyframes?.selected?.length === 3 &&
        vr5Sub._gifKeyframes?.totalVerified === 5 &&
        vs29.injectedParts === 32 &&
        vs29.injectedBytes <= MAX_INLINE_TOTAL_BYTES,
      `sel=${vr5Sub._gifKeyframes?.selected?.length}/${vr5Sub._gifKeyframes?.totalVerified} totalParts=${vs29.injectedParts}`,
    );

    // ④ 视频 413 降级 downgradeInlineVideosToKeyframes 同池累加 viewState.injectedParts
    const fakeVidData = Buffer.from('fake-mp4-bytes').toString('base64');
    const msgs413 = [
      {
        role: 'user',
        content: [{ type: 'video_inline', mime: 'video/mp4', data: fakeVidData }],
      },
    ];
    const dg = downgradeInlineVideosToKeyframes({
      messages: msgs413,
      inlineVideos: [
        {
          msgId: vidMsg.id,
          videoIndex: 0,
          blob: vidBlob,
          name: 'clip.mp4',
          mime: 'video/mp4',
          durationSec: 8,
          keyframes: vidKfs,
          totalKeyframes: vidKfs.length,
          dataPrefix: fakeVidData.slice(0, 64),
          dataLength: fakeVidData.length,
        },
      ],
      existingKeyframeBase64Bytes: 0,
      existingKeyframeParts: 30,
    });
    ok(
      'T5-4 视频 413 降级 downgradeInlineVideosToKeyframes 同池受 32 张硬顶约束（30+2=32）',
      dg.stripped === 1 &&
        dg.replacedWithKeyframes === 1 &&
        dg.addedKeyframeParts === 2 &&
        30 + dg.addedKeyframeParts <= MAX_INLINE_IMAGE_PARTS,
      `stripped=${dg.stripped} addedParts=${dg.addedKeyframeParts}`,
    );

    // ⑤ 穿透 runToolLoop 验证零二次重选 + 四家 Provider（Gemini / OpenAI / Anthropic / Ollama 文本回灌）
    async function runLoopForProvider({ kind, model, useNativeToolRole }) {
      const captured = [];
      let hop = 0;
      const fakeAdapter = {
        kind,
        capabilities: {
          tools: useNativeToolRole ? 'native' : 'text-protocol',
          jsonSchema: true,
          systemRole: true,
          streamUsage: true,
          promptCache: 'none',
          contextWindow: 32768,
          maxOutput: 4096,
          imageParts: true,
          videoParts: false,
          nativeToolRole: useNativeToolRole,
        },
        async *stream(req) {
          hop += 1;
          captured.push(JSON.parse(JSON.stringify(req.messages)));
          if (hop === 1) {
            yield {
              toolCallDelta: {
                index: 0,
                id: `call_${kind}_1`,
                name: 'view_image',
                argsText: JSON.stringify({ message_id: msgGif5.id, index: 0 }),
              },
            };
            yield { finishReason: 'tool_calls', usage: { tokens_in: 50, tokens_out: 10, cached: 0 } };
            return;
          }
          yield { delta: `${kind} 确认已看到 3 页拼图` };
          yield { finishReason: 'stop', usage: { tokens_in: 120, tokens_out: 20, cached: 0 } };
        },
      };

      const viewState = newViewImageState(0, 29); // 仅剩 3 张配额，5 页 GIF 应精确注入 3 页且 tool-loop 不二次重选
      const state = {
        ctx: { picked: [], messages: [{ role: 'user', content: '重看那张动图' }] },
        model,
        caps: fakeAdapter.capabilities,
        requestParams: {},
        folded: false,
        latchedFlag: false,
        runtimeFallback: undefined,
        visionPrepareFailed: 0,
        visionRejectDetail: undefined,
        text: '',
        pendingToolsBeforeFirst: [],
        reasoning: '',
        thoughtAll: '',
        usage: null,
        streamDebug: null,
        toolRound: 0,
        budgetExhausted: false,
        selfHealed: undefined,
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
      const providerRow = { id: `fake-${kind}`, kind, baseUrl: 'http://127.0.0.1:9', apiKey: 'k', extra: {} };
      const viewImageToolSchema = {
        name: 'view_image',
        description: 'view image',
        parameters: { type: 'object', properties: { message_id: { type: 'string' }, index: { type: 'number' } } },
      };
      await runToolLoop(
        {
          opts: {
            chat: chatT5,
            agent: testAgent,
            sessionId: sessT5.id,
            roundToken: `rt_${kind}`,
            triggerText: '重看那张动图',
            msgId: `msg_${kind}`,
            brakeEpoch: currentBrakeEpoch(chatT5.id),
          },
          chat: chatT5,
          agent: testAgent,
          sessionId: sessT5.id,
          roundToken: `rt_${kind}`,
          msgId: `msg_${kind}`,
          adapter: fakeAdapter,
          providerRow,
          choice: { tier: 'main', providerId: providerRow.id, modelId: model },
          altKey: '',
          params: {},
          toolMode: useNativeToolRole ? 'native' : 'text-protocol',
          toolsForNative: [viewImageToolSchema],
          useNativeToolRole,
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
          videoDecision: { effective: 'off', delivery: 'none', fallback: null, capable: false, nativeCapable: false, keyframeCapable: false },
          viewVideoState: newViewVideoState({ sharedImageState: viewState }),
          inContextVideos: new Set(),
          controller: new AbortController(),
          buildCtx: () => ({ picked: [], messages: [], stats: { segments: [], budget: { total: 32000, used: 0, ratio: 0 } } }),
          markTurn: () => {},
        },
        state,
      );
      return { hop2Messages: captured[1] ?? [], viewState, text: state.text };
    }

    const resGem = await runLoopForProvider({ kind: 'gemini', model: 'gemini-3-flash', useNativeToolRole: true });
    const gemBody = buildGeminiBody({ model: 'gemini-3-flash', messages: resGem.hop2Messages });
    const gemToolTurn = (gemBody.contents ?? []).find((c) => (c.parts ?? []).some((p) => p.functionResponse));
    const gemFrParts = gemToolTurn?.parts?.[0]?.functionResponse?.parts ?? [];
    const gemNames = gemFrParts.map((p) => p.inlineData?.displayName).filter(Boolean);
    const gemOk =
      resGem.viewState.injectedParts === 32 &&
      gemFrParts.length === 3 &&
      new Set(gemNames).size === 3 &&
      (gemToolTurn?.parts ?? []).every((p) => p.functionResponse !== undefined);

    const resOai = await runLoopForProvider({ kind: 'openai-compat', model: 'gpt-4o', useNativeToolRole: true });
    const oaiMsgs = toApiMessages(resOai.hop2Messages);
    const oaiLast = oaiMsgs[oaiMsgs.length - 1];
    const oaiImgs = Array.isArray(oaiLast?.content) ? oaiLast.content.filter((p) => p.type === 'image_url') : [];
    const oaiOk = oaiLast?.role === 'user' && oaiImgs.length === 3;

    const resAnt = await runLoopForProvider({ kind: 'anthropic', model: 'claude-sonnet-4-5', useNativeToolRole: true });
    const antBuilt = buildAnthropicBody(
      { model: 'claude-sonnet-4-5', messages: resAnt.hop2Messages },
      { id: 'fake-ant', kind: 'anthropic', baseUrl: 'http://127.0.0.1:9', apiKey: 'k', extra: {} },
    );
    const antMsgs = Array.isArray(antBuilt.body?.messages) ? antBuilt.body.messages : [];
    const antLast = antMsgs[antMsgs.length - 1];
    const antImgs = Array.isArray(antLast?.content) ? antLast.content.filter((p) => p.type === 'image') : [];
    const antOk = antLast?.role === 'user' && antImgs.length === 3;

    const resOll = await runLoopForProvider({ kind: 'ollama', model: 'qwen2.5vl', useNativeToolRole: false });
    const ollMsgs = toOllamaMessages(resOll.hop2Messages);
    const ollLast = ollMsgs[ollMsgs.length - 1];
    const ollNoConsecUser = ollMsgs.every((m, i) => i === 0 || !(m.role === 'user' && ollMsgs[i - 1].role === 'user'));
    const ollOk = ollLast?.role === 'user' && Array.isArray(ollLast?.images) && ollLast.images.length === 3 && ollNoConsecUser;

    ok(
      'T5-5 runToolLoop 零二次重选透传 + 四家 Provider 多页注入（Gemini 唯一 displayName / OpenAI / Anthropic / Ollama 聚合单条 user）',
      gemOk && oaiOk && antOk && ollOk,
      `gem=${gemFrParts.length}(uniq=${new Set(gemNames).size}) oai=${oaiImgs.length} ant=${antImgs.length} oll=${ollLast?.images?.length ?? 0}`,
    );
  }

  // ================================================================ T6
  console.log('\n--- T6. 禁原生视频与 Files API 双保险 + 双端 judgeAttachments ---');
  {
    const gifBlob = writeBlob(makeGifBuf('t6-gif-guard', 512), '.gif');
    const foundGif = resolveBlob(gifBlob, 'full');
    const beforeFilesCount = getDb().prepare('SELECT COUNT(*) AS n FROM video_provider_files').get().n;
    const beforeUpstream = capturedVlmBodies.length;

    // 1. video.ts 原生分支拒绝 image/gif（伪造走 describeVideoOne native 路径）
    writeVideoConfig({
      mode: 'vlm',
      provider_id: geminiProv.id,
      model_id: 'gemini-3-flash',
      vlmStrategy: 'native',
    });
    const chatT6 = makeChat('T6禁原生群');
    const sessT6 = repo.activeSession(chatT6.id);
    const forgedVidMsg = repo.appendMessage({
      chatId: chatT6.id,
      sessionId: sessT6.id,
      senderKind: 'human',
      senderId: 'user:june',
      kind: 'video',
      body: {
        text: '伪造视频GIF',
        attachments: [
          {
            blob: gifBlob,
            name: 'forged.gif',
            mime: 'image/gif',
            size: 512,
            video: true,
            durationSec: 2,
          },
        ],
      },
    });
    const rVidNative = await describeVideoOne({
      blobHash: gifBlob,
      providerId: geminiProv.id,
      modelId: 'gemini-3-flash',
      strategy: 'native',
      keyframes: [],
      force: true,
    });

    // 2. videoinline.ts 原生视频分支拒绝 image/gif（通过 applyTurnVideo 驱动 buildVideoContentPartsAsync）
    const geminiCfgT6 = {
      id: geminiProv.id,
      kind: 'gemini',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      apiKey: 'k',
      extra: {},
    };
    const tvT6 = {
      active: true,
      cfg: { ...readVideoConfig(), mode: 'self' },
      decision: {
        effective: 'self',
        delivery: 'native',
        fallback: null,
        capable: true,
        nativeCapable: true,
        keyframeCapable: true,
      },
      agentId: testAgent.id,
      roundTokens: [],
      windowVideos: [],
      outOfContext: [],
      plan: {
        videos: [
          {
            msgId: forgedVidMsg.id,
            videoIndex: 0,
            blob: gifBlob,
            name: 'anim.gif',
            mime: 'image/gif',
            size: 512,
            durationSec: 2,
            delivery: 'native',
            nativeMode: 'inline',
            keyframes: [],
            totalKeyframes: 0,
            base64Bytes: 0,
            headerNote: 'h',
          },
        ],
        candidates: [{ msgId: forgedVidMsg.id, videoIndex: 0 }],
        status: new Map(),
        dropped: [],
        bytes: 0,
        base64Bytes: 0,
        nativeInlineBase64Bytes: 0,
        hasCandidates: true,
      },
      base64Bytes: 0,
      nativeInlineBase64Bytes: 0,
      injectedFileUris: [],
      injectedInlineVideos: [],
      reserveTokens: 0,
    };
    const ctxT6 = {
      picked: [forgedVidMsg],
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
    };
    const auditT6 = await applyTurnVideo(ctxT6, tvT6, undefined, { providerCfg: geminiCfgT6 });

    // 3. ensureGeminiFileUri 拒绝 image/gif
    let filesApiErr = null;
    try {
      await ensureGeminiFileUri({
        cfg: geminiCfgT6,
        blobHash: gifBlob,
        blobPath: foundGif.path,
        mime: 'image/gif',
        bytes: 512,
      });
    } catch (e) {
      filesApiErr = e;
    }

    const afterFilesCount = getDb().prepare('SELECT COUNT(*) AS n FROM video_provider_files').get().n;
    const afterUpstream = capturedVlmBodies.length;

    ok(
      'T6-1 video.ts / videoinline.ts / ensureGeminiFileUri 传入 image/gif 100% 拒绝、零外网上传、零写 video_provider_files',
      !rVidNative.ok &&
        String(rVidNative.detail ?? '').includes('不允许走原生视频直传') &&
        auditT6?.videos === 0 &&
        (auditT6?.dropped ?? []).some((d) => d.reason === 'unsupported_format') &&
        tvT6.injectedInlineVideos.length === 0 &&
        tvT6.injectedFileUris.length === 0 &&
        filesApiErr !== null &&
        String(filesApiErr.message ?? '').includes('image/gif') &&
        afterFilesCount === beforeFilesCount &&
        afterUpstream === beforeUpstream,
      `vid=${rVidNative.ok} inlineVids=${auditT6?.videos} drop=${auditT6?.dropped?.[0]?.reason} filesErr=${filesApiErr?.code} dbDelta=${afterFilesCount - beforeFilesCount}`,
    );

    // 4. 双端 judgeAttachments 判 kind: 'image', videoIdx === -1
    const sampleAtts = [
      {
        blob: gifBlob,
        name: 'grid.gif',
        mime: 'image/gif',
        size: 512,
        image: true,
        durationSec: 2.0,
        keyframes: [{ blob: fakeHex('t6-kf'), tsSec: 0, tsEndSec: 1.8, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' }],
      },
    ];
    const srvJ = serverJudgeAttachments(sampleAtts);
    const webJ = webJudgeAttachments(sampleAtts);
    ok(
      'T6-2 双端 judgeAttachments 对带网格元数据 keyframes 的 GIF 均判 kind=image、videoIdx=-1 且逐字段一致',
      srvJ.length === 1 &&
        srvJ[0].kind === 'image' &&
        srvJ[0].imageIdx === 0 &&
        srvJ[0].videoIdx === -1 &&
        JSON.stringify(srvJ) === JSON.stringify(webJ),
      `srv=${JSON.stringify(srvJ[0])}`,
    );
  }

  // ================================================================ T7
  console.log('\n--- T7. 会话维度帧登记绑定（防普通私图与跨会话重放）+ 外部通道边界 + #3a 回归 ---');
  {
    clearRecentGifKeyframesForTest();
    const chatA = makeChat('T7会话A');
    const chatB = makeChat('T7会话B');

    // 先上传原 GIF
    const gifRaw = makeGifBuf('t7-orig-gif', 256);
    const upGifRes = await fetch(`${BASE}/api/upload?name=t7.gif`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/gif' },
      body: gifRaw,
    });
    const upGif = await upGifRes.json();

    // ① 普通 POST /api/upload（无 kind=gif_keyframe）上传私图 WebP，塞入 keyframes 被整批剥离
    const privRes = await fetch(`${BASE}/api/upload?name=private.webp`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/webp' },
      body: makeWebpBuf('t7-private-secret', 512),
    });
    const privUp = await privRes.json();

    // 缺 chatId 上传 kind=gif_keyframe 也不登记
    const noChatRes = await fetch(`${BASE}/api/upload?name=nochat.webp&kind=gif_keyframe`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/webp' },
      body: makeWebpBuf('t7-nochat', 512),
    });
    const noChatUp = await noChatRes.json();

    const sendPriv = await apiJson('POST', `/api/chats/${chatA.id}/messages`, {
      text: '试图偷图',
      trigger: 'none',
      attachments: [
        {
          blob: upGif.blob,
          name: 't7.gif',
          mime: 'image/gif',
          size: gifRaw.length,
          image: true,
          keyframes: [
            { blob: privUp.blob, tsSec: 0, tsEndSec: 1, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
          ],
        },
      ],
    });
    const savedPriv = repo.getMessage(sendPriv.json?.userMessage?.id);

    const sendNoChat = await apiJson('POST', `/api/chats/${chatA.id}/messages`, {
      text: '缺chatId页',
      trigger: 'none',
      attachments: [
        {
          blob: upGif.blob,
          name: 't7.gif',
          mime: 'image/gif',
          size: gifRaw.length,
          image: true,
          keyframes: [
            { blob: noChatUp.blob, tsSec: 0, tsEndSec: 1, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
          ],
        },
      ],
    });
    const savedNoChat = repo.getMessage(sendNoChat.json?.userMessage?.id);

    ok(
      'T7-1 普通上传私图与缺 chatId 上传页塞入 GIF keyframes 均被服务端整批剥离静默退单图',
      sendPriv.status === 200 &&
        savedPriv?.body?.attachments?.[0]?.keyframes === undefined &&
        sendNoChat.status === 200 &&
        savedNoChat?.body?.attachments?.[0]?.keyframes === undefined,
      `privStatus=${sendPriv.status} privKf=${savedPriv?.body?.attachments?.[0]?.keyframes} noChatKf=${savedNoChat?.body?.attachments?.[0]?.keyframes}`,
    );

    // ② 会话 A 合法登记后，在会话 B 跨会话重放被整批剥离
    const regPagesA = [];
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${BASE}/api/upload?name=sheet${i}.webp&kind=gif_keyframe&chatId=${encodeURIComponent(chatA.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/webp' },
        body: makeWebpBuf(`t7-chatA-sheet-${i}`, 512),
      });
      regPagesA.push(await r.json());
    }

    const replayB = await apiJson('POST', `/api/chats/${chatB.id}/messages`, {
      text: '跨会话重放',
      trigger: 'none',
      attachments: [
        {
          blob: upGif.blob,
          name: 't7.gif',
          mime: 'image/gif',
          size: gifRaw.length,
          image: true,
          keyframes: [
            { blob: regPagesA[0].blob, tsSec: 0, tsEndSec: 1, gridRows: 2, gridCols: 3, gridFrames: 5, mime: 'image/webp' },
          ],
        },
      ],
    });
    const savedReplayB = repo.getMessage(replayB.json?.userMessage?.id);
    ok(
      'T7-2 会话 A 登记的拼图页在会话 B 跨会话重放被整批剥离',
      replayB.status === 200 && savedReplayB?.body?.attachments?.[0]?.keyframes === undefined,
      `status=${replayB.status} kf=${savedReplayB?.body?.attachments?.[0]?.keyframes}`,
    );

    // ③ 同会话 A 发消息保留合法拼图页及 4 网格字段，超 5 页截断、剔除嵌套 image/gif，消息 kind === 'text'
    const sendOkA = await apiJson('POST', `/api/chats/${chatA.id}/messages`, {
      text: '同会话合法动图',
      trigger: 'none',
      attachments: [
        {
          blob: upGif.blob,
          name: 't7.gif',
          mime: 'image/gif',
          size: gifRaw.length,
          image: true,
          durationSec: 6.0,
          keyframes: [
            { blob: upGif.blob, tsSec: 0, tsEndSec: 0.5, gridRows: 1, gridCols: 2, gridFrames: 2, mime: 'image/gif' }, // 嵌套 gif -> 剔除
            ...regPagesA.map((p, i) => ({
              blob: p.blob,
              tsSec: i * 1.0,
              tsEndSec: i * 1.0 + 0.8,
              gridRows: 3,
              gridCols: 4,
              gridFrames: 12,
              mime: 'image/webp',
            })),
          ],
        },
      ],
    });
    const savedOkA = repo.getMessage(sendOkA.json?.userMessage?.id);
    const savedKfsA = savedOkA?.body?.attachments?.[0]?.keyframes ?? [];
    ok(
      'T7-3 同会话 A 发消息保留合法拼图页及 4 网格字段、超 5 页截断至 5、剔除嵌套 image/gif 且消息 kind === text',
      sendOkA.status === 200 &&
        savedOkA?.kind === 'text' &&
        savedKfsA.length === 5 &&
        savedKfsA[0].gridRows === 3 &&
        savedKfsA[0].gridCols === 4 &&
        savedKfsA[0].gridFrames === 12 &&
        savedKfsA[0].tsEndSec === 0.8 &&
        savedKfsA.every((k) => k.mime === 'image/webp'),
      `kind=${savedOkA?.kind} len=${savedKfsA.length}`,
    );

    // ④ 外部通道携带非预期 keyframes 被拒绝/忽略
    await apiJson('PUT', '/api/external/settings', { enabled: true, imageEnabled: true, maxPerChat: 10 });
    const extAgentRes = await apiJson('POST', '/api/agents', {
      name: 'T7外部探针',
      handle: uniqueHandle('t7ext'),
      kind: 'external',
    });
    const extKeyRes = await apiJson('POST', '/api/external/keys', { agentId: extAgentRes.json.id, name: 'k-t7' });
    const extChat = makeChat('T7外部群', ['user:june', testAgent.id, extAgentRes.json.id]);
    const extSendBad = await apiJson(
      'POST',
      `/api/ext/chats/${extChat.id}/messages`,
      {
        text: '带非法keyframes',
        trigger: 'none',
        attachments: [{ uploadId: 'fake_up_1', keyframes: [{ blob: regPagesA[0].blob, tsSec: 0 }] }],
      },
      { Authorization: `Bearer ${extKeyRes.json.secret}` },
    );
    ok(
      'T7-4 外部通道 POST /api/ext/chats/:id/messages 携带非预期 keyframes 被白名单拒绝（400）',
      extSendBad.status === 400,
      `status=${extSendBad.status} code=${extSendBad.json?.code ?? extSendBad.json?.error}`,
    );

    // ⑤ #3a 回归：GET /api/blobs/:hash?size=thumb 仍返 200 image/gif 原字节
    const thumbRes = await fetch(`${BASE}/api/blobs/${upGif.blob}?size=thumb`);
    const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
    ok(
      'T7-5 #3a 回归：GET /api/blobs/:hash?size=thumb 仍返回 200 image/gif 原字节',
      thumbRes.status === 200 &&
        (thumbRes.headers.get('content-type') ?? '').startsWith('image/gif') &&
        thumbBuf.equals(gifRaw),
      `status=${thumbRes.status} ct=${thumbRes.headers.get('content-type')} eq=${thumbBuf.equals(gifRaw)}`,
    );
  }

  // ================================================================ T8
  console.log('\n--- T8. 前端 gifExtract.ts 行为级单测 + Composer.tsx / VisionTab.tsx 接线断言 ---');
  {
    // 构造可控 Canvas + ImageDecoder DI 工厂
    function createMockEnv({ frameVals, origW = 400, origH = 300, encodeFrameImpl }) {
      const stats = {
        decodedIndices: [],
        imageCloses: 0,
        decoderCloses: 0,
        fillRectCalls: [],
        textCalls: 0,
        encodeCalls: [],
      };
      let currentImageVal = 0;

      const createCanvas = (w, h) => {
        const canvas = { width: w, height: h };
        const ctx = {
          fillStyle: '',
          fillRect(x, y, rw, rh) {
            stats.fillRectCalls.push({ w, h, fillStyle: this.fillStyle, x, y, rw, rh });
          },
          drawImage(img) {
            if (img && typeof img.__val === 'number') currentImageVal = img.__val;
          },
          getImageData(_x, _y, gw, gh) {
            const data = new Uint8ClampedArray(gw * gh * 4);
            for (let i = 0; i < gw * gh; i++) {
              data[i * 4] = currentImageVal;
              data[i * 4 + 1] = currentImageVal;
              data[i * 4 + 2] = currentImageVal;
              data[i * 4 + 3] = 255;
            }
            return { data };
          },
          fillText() {
            stats.textCalls += 1;
          },
          strokeText() {
            stats.textCalls += 1;
          },
        };
        return { canvas, ctx };
      };

      class MockImageDecoder {
        static async isTypeSupported(type) {
          return type === 'image/gif';
        }
        constructor() {
          this.tracks = {
            ready: Promise.resolve(),
            selectedTrack: { frameCount: frameVals.length },
          };
        }
        async decode({ frameIndex }) {
          stats.decodedIndices.push(frameIndex);
          return {
            image: {
              __val: frameVals[frameIndex] ?? 0,
              displayWidth: origW,
              displayHeight: origH,
              timestamp: frameIndex * 200_000,
              duration: 200_000,
              close() {
                stats.imageCloses += 1;
              },
            },
            complete: true,
          };
        }
        close() {
          stats.decoderCloses += 1;
        }
      }

      const encodeFrame = async (src, w, h, quality) => {
        stats.encodeCalls.push({ w, h, quality });
        if (encodeFrameImpl) return encodeFrameImpl(src, w, h, quality);
        return { blob: new Blob([makeWebpBuf(`enc-${w}x${h}-${quality}`, 1024)], { type: 'image/webp' }), mime: 'image/webp' };
      };

      return {
        stats,
        deps: { ImageDecoderCtor: MockImageDecoder, createCanvas, encodeFrame },
      };
    }

    const dummyFile = new Blob([MIN_GIF89A], { type: 'image/gif' });

    // ① 两遍解码 + #E5E7EB 2px 分割线 + #FFFFFF 白底 + 0 水印文字 + image.close() / decoder.close()
    const env1 = createMockEnv({ frameVals: [10, 60, 120, 180, 240], origW: 300, origH: 300 });
    const res1 = await extractGifSheets(dummyFile, { maxFrames: 36, deps: env1.deps });
    const sheetBgFill = env1.stats.fillRectCalls.find((c) => c.w > 16 && c.fillStyle === '#E5E7EB');
    const cellWhiteFills = env1.stats.fillRectCalls.filter((c) => c.w > 16 && c.fillStyle === '#FFFFFF');
    ok(
      'T8-1 extractGifSheets 两遍解码、#E5E7EB 2px 分割线、#FFFFFF 白底、0 水印文字与 image/decoder.close()',
      res1.animated === true &&
        res1.sheets.length === 1 &&
        res1.sheets[0].gridRows === 2 &&
        res1.sheets[0].gridCols === 3 &&
        res1.sheets[0].gridFrames === 5 &&
        env1.stats.decodedIndices.length === 10 && // 5 pass1 + 5 pass2
        env1.stats.imageCloses === 10 &&
        env1.stats.decoderCloses === 1 &&
        !!sheetBgFill &&
        sheetBgFill.w === 3 * 300 + 2 * 2 &&
        sheetBgFill.h === 2 * 300 + 1 * 2 &&
        cellWhiteFills.length === 5 &&
        env1.stats.textCalls === 0,
      `sheets=${res1.sheets.length} decoded=${env1.stats.decodedIndices.length} closes=${env1.stats.imageCloses}/${env1.stats.decoderCloses} text=${env1.stats.textCalls}`,
    );

    // ② 压缩阶梯 1.0x@0.82 -> 1.0x@0.65 -> 0.75x@0.65 与超 2 MiB 丢页
    const envLadder = createMockEnv({
      frameVals: [10, 80, 160, 240],
      origW: 400,
      origH: 300,
      encodeFrameImpl: async (_src, w, h, quality) => {
        if (quality === 0.82) return { blob: new Blob([new Uint8Array(MAX_GIF_SHEET_TARGET_BYTES + 100)]), mime: 'image/webp' };
        if (quality === 0.65 && w === 802) return { blob: new Blob([new Uint8Array(MAX_GIF_SHEET_TARGET_BYTES + 50)]), mime: 'image/webp' };
        return { blob: new Blob([new Uint8Array(500_000)]), mime: 'image/webp' };
      },
    });
    const resLadder = await extractGifSheets(dummyFile, { maxFrames: 36, deps: envLadder.deps });
    const envDrop2m = createMockEnv({
      frameVals: [10, 80, 160, 240],
      origW: 400,
      origH: 300,
      encodeFrameImpl: async () => ({
        blob: new Blob([new Uint8Array(MAX_GIF_KEYFRAME_BYTES + 1024)]),
        mime: 'image/webp',
      }),
    });
    const resDrop2m = await extractGifSheets(dummyFile, { maxFrames: 36, deps: envDrop2m.deps });
    ok(
      'T8-2 压缩阶梯 1.0x@0.82 -> 1.0x@0.65 -> 0.75x@0.65 命中且走完仍超 2 MiB 丢页退回空',
      resLadder.sheets.length === 1 &&
        envLadder.stats.encodeCalls.length === 3 &&
        envLadder.stats.encodeCalls[0].quality === 0.82 &&
        envLadder.stats.encodeCalls[1].quality === 0.65 &&
        envLadder.stats.encodeCalls[1].w === 802 &&
        envLadder.stats.encodeCalls[2].quality === 0.65 &&
        envLadder.stats.encodeCalls[2].w === Math.round(802 * 0.75) &&
        resDrop2m.animated === false &&
        resDrop2m.sheets.length === 0,
      `ladder=${JSON.stringify(envLadder.stats.encodeCalls)} drop2m=${resDrop2m.sheets.length}`,
    );

    // ③ 静态 / 全重复 E<=1 返空 + 无 ImageDecoder 静默降级
    const envStatic = createMockEnv({ frameVals: [50] });
    const resStatic = await extractGifSheets(dummyFile, { deps: envStatic.deps });
    const envDup = createMockEnv({ frameVals: [100, 100, 101, 100, 101] });
    const resDup = await extractGifSheets(dummyFile, { deps: envDup.deps });
    const savedGlobalDecoder = globalThis.ImageDecoder;
    delete globalThis.ImageDecoder;
    const resNoApi = await extractGifSheets(dummyFile);
    if (savedGlobalDecoder !== undefined) globalThis.ImageDecoder = savedGlobalDecoder;
    ok(
      'T8-3 静态 GIF、全重复 E<=1 与无 ImageDecoder 均静默降级返回空 sheets',
      !resStatic.animated &&
        resStatic.sheets.length === 0 &&
        !resDup.animated &&
        resDup.sheets.length === 0 &&
        !resNoApi.animated &&
        resNoApi.sheets.length === 0,
      `static=${resStatic.sheets.length} dup=${resDup.sheets.length} noApi=${resNoApi.sheets.length}`,
    );

    // ④ 永不/延迟 resolve 的 encodeFrame + 50ms 硬截止触发 abort() & decoder.close() 且迟到 resolve 绝不回写
    let lateResolveEnc = null;
    let uploadCallsAfterTimeout = 0;
    const envHang = createMockEnv({
      frameVals: [10, 80, 160, 240],
      encodeFrameImpl: () =>
        new Promise((resolve) => {
          lateResolveEnc = resolve;
        }),
    });
    const tStart = Date.now();
    const hangRes = await prepareGifKeyframes(dummyFile, {
      maxFrames: 36,
      timeoutMs: 50,
      deps: envHang.deps,
      uploadSheet: async () => {
        uploadCallsAfterTimeout += 1;
        return { blob: fakeHex('late'), tsSec: 0, gridRows: 2, gridCols: 2, gridFrames: 4 };
      },
    });
    const elapsedMs = Date.now() - tStart;
    // 模拟迟到 resolve 后等待一拍，确认绝不触发上传
    if (lateResolveEnc) {
      lateResolveEnc({ blob: new Blob([makeWebpBuf('late', 256)]), mime: 'image/webp' });
    }
    await new Promise((r) => setTimeout(r, 30));
    ok(
      'T8-4 延迟/挂起 encodeFrame + 50ms 硬截止立刻返回空、触发 decoder.close() 且迟到 resolve 绝不发起上传回写',
      hangRes.keyframes.length === 0 &&
        elapsedMs < 1500 &&
        envHang.stats.decoderCloses >= 1 &&
        uploadCallsAfterTimeout === 0,
      `elapsed=${elapsedMs}ms decoderCloses=${envHang.stats.decoderCloses} lateUploads=${uploadCallsAfterTimeout}`,
    );

    // ⑤ 1 张 5 帧 2×3 成功挂载（totalGridFrames=5>=2），<2 帧丢弃退单图
    const env5 = createMockEnv({ frameVals: [10, 60, 120, 180, 240] });
    const prep5 = await prepareGifKeyframes(dummyFile, {
      maxFrames: 36,
      deps: env5.deps,
      uploadSheet: async (sheet) => ({
        blob: fakeHex('t8-5f'),
        tsSec: sheet.tsSec,
        tsEndSec: sheet.tsEndSec,
        gridRows: sheet.gridRows,
        gridCols: sheet.gridCols,
        gridFrames: sheet.gridFrames,
        mime: sheet.mime,
        size: sheet.size,
      }),
    });
    const envLt2 = createMockEnv({ frameVals: [10, 60, 120, 180, 240] });
    const prepLt2 = await prepareGifKeyframes(dummyFile, {
      maxFrames: 36,
      deps: envLt2.deps,
      uploadSheet: async (sheet) => ({
        blob: fakeHex('t8-1f'),
        tsSec: sheet.tsSec,
        gridRows: 1,
        gridCols: 1,
        gridFrames: 1,
        mime: sheet.mime,
        size: sheet.size,
      }),
    });
    ok(
      'T8-5 prepareGifKeyframes：1 张 5 帧 2×3（totalGridFrames=5>=2）成功挂载，<2 帧整批丢弃退单图',
      prep5.keyframes.length === 1 &&
        prep5.keyframes[0].gridRows === 2 &&
        prep5.keyframes[0].gridCols === 3 &&
        prep5.keyframes[0].gridFrames === 5 &&
        prepLt2.keyframes.length === 0,
      `prep5=${prep5.keyframes.length}(frames=${prep5.keyframes[0]?.gridFrames}) prepLt2=${prepLt2.keyframes.length}`,
    );

    // ⑥ Composer.tsx 与 VisionTab.tsx 最小接线断言
    const composerSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Composer.tsx'), 'utf8');
    const visionTabSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/settings/VisionTab.tsx'), 'utf8');

    const composerOk =
      composerSrc.includes('enterAction({') &&
      /gifExtract\.maxFrames/.test(composerSrc) &&
      /up\.mime\s*===\s*'image\/gif'/.test(composerSrc) &&
      /kind:\s*'gif_keyframe'/.test(composerSrc) &&
      /\bchatId\b/.test(composerSrc) &&
      /\bsignal\b/.test(composerSrc);

    const visionTabOk =
      visionTabSrc.includes('gifMaxFrames') &&
      visionTabSrc.includes('gifMaxFramesAllowed') &&
      visionTabSrc.includes('setGifExtract');

    ok(
      'T8-6 Composer.tsx（保留 enterAction / 读 gifExtract.maxFrames / 传 kind+chatId+signal）与 VisionTab.tsx 接线合规',
      composerOk && visionTabOk,
      `composer=${composerOk} visionTab=${visionTabOk}`,
    );
  }
} finally {
  await new Promise((resolve) => upstreamServer.close(resolve));
  await app.close();
  closeDb();
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const pass = results.filter((r) => r.pass).length;
console.log(`\nv1.22.9 动态 GIF 分片雪碧图专项：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results) if (!r.pass) console.log('  - ' + r.name);
}
process.exit(pass === results.length ? 0 : 1);
