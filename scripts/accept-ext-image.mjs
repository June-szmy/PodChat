import './lib/isolate.mjs';
// v1.16.1（R4b）外部 Agent 发图 · 专项验收（18 项，全契约 + 并发 + 崩溃恢复 + 视觉联动 + UI/文档接线）
//
// 依据：docs/design/20261220/DESIGN-20261220-ext-heartbeat-and-image-draft.md §B & §5.2
// 用法：node node_modules/tsx/dist/cli.mjs scripts/accept-ext-image.mjs
//
// by 知鱼
// Executive Produced by June

import { useDataDir, assertIsolated } from './lib/isolate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { freePort } from './lib/port.mjs';
import { uniqueHandle } from './lib/unique.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', `ext-image-data-${process.pid}`);
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
useDataDir(DATA);
assertIsolated();

let unhandledCount = 0;
const unhandledErrors = [];
process.on('unhandledRejection', (err) => {
  unhandledCount += 1;
  unhandledErrors.push(err instanceof Error ? err.message : String(err));
});

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${String(detail).slice(0, 360)}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred, timeoutMs = 1500, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(stepMs);
  }
  return !!(await pred());
}

async function safeImport(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return { ok: false, mod: null, error: `文件不存在: ${rel}` };
  try {
    const mod = await import(pathToFileURL(full).href);
    return { ok: true, mod, error: null };
  } catch (err) {
    return { ok: false, mod: null, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------- PNG 夹具（纯字节生成，支持附加 tEXt 块产生不同 sha256）----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePng1x1(tag = '') {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = Buffer.from([
    0x78, 0x01, 0x01, 0x05, 0x00, 0xfa, 0xff,
    0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x00, 0x01,
  ]);
  const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', idat)];
  if (tag) {
    parts.push(chunk('tEXt', Buffer.from(`Comment\0${tag}`, 'latin1')));
  }
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function localDateKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// 隔离完成后再动态导入服务端模块
const { ensureDirs } = await import('../apps/server/src/config.ts');
const { migrate, closeDb } = await import('../apps/server/src/db/index.ts');
const { buildFastify } = await import('../apps/server/src/api/app.ts');
const { registerRoutes } = await import('../apps/server/src/api/routes.ts');
const { attachWs, closeWs } = await import('../apps/server/src/api/ws.ts');
const { setPassphrase } = await import('../apps/server/src/crypto/vault.ts');
const {
  activeSession,
  appendMessage,
  insertAgent,
  insertChat,
  setSetting,
  visibleMessages,
} = await import('../apps/server/src/core/repo.ts');
const { drainExtAdminAudit, readExtAdminAudit } = await import('../apps/server/src/core/extaudit.ts');

// 先红友好：尚未实现 ext-media.ts / setVisionHookForTest 时不顶层崩溃
const extMediaRes = await safeImport('apps/server/src/core/ext-media.ts');
const extMedia = extMediaRes.mod ?? {};
const orchestratorRes = await safeImport('apps/server/src/core/orchestrator.ts');
const orchestrator = orchestratorRes.mod ?? {};

function getStagingDir() {
  if (typeof extMedia.extStagingDir === 'function') return extMedia.extStagingDir();
  return path.join(DATA, 'blobs', '.ext-staging');
}

function getTrashDir() {
  if (typeof extMedia.extTrashDir === 'function') return extMedia.extTrashDir();
  return path.join(DATA, 'blobs', '.ext-trash');
}

function listStagingMediaFiles() {
  const dir = getStagingDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(
    (f) => !f.endsWith('.json') && !f.endsWith('.tmp') && !f.includes('.corrupt.'),
  );
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** 从 quota.json 中兼容查找某 agent 的当日配额节点 { count, bytes } */
function findAgentQuotaNode(quotaObj, agentId, dayKey = localDateKey()) {
  if (!quotaObj || typeof quotaObj !== 'object') return null;
  const candidates = [
    quotaObj?.[dayKey]?.[agentId],
    quotaObj?.days?.[dayKey]?.[agentId],
    quotaObj?.agents?.[agentId],
    quotaObj?.[agentId],
  ];
  for (const c of candidates) {
    if (c && typeof c === 'object' && typeof c.count === 'number' && typeof c.bytes === 'number') {
      return c;
    }
  }
  return null;
}

/** 向 quota.json 写入某 agent 当日配额（按现有结构定位，兼容 { [day]: { [agentId] } } 与 { days: { [day]: { [agentId] } } }） */
function setAgentQuotaInFile(agentId, nextCount, nextBytes, dayKey = localDateKey()) {
  const file = path.join(getStagingDir(), 'quota.json');
  const existing = readJsonSafe(file);
  if (!existing || typeof existing !== 'object') return false;
  if (existing.days && typeof existing.days === 'object') {
    existing.days[dayKey] = existing.days[dayKey] ?? {};
    existing.days[dayKey][agentId] = { count: nextCount, bytes: nextBytes };
  } else if (existing.date && existing.agents && typeof existing.agents === 'object') {
    existing.date = dayKey;
    existing.agents[agentId] = { count: nextCount, bytes: nextBytes };
  } else {
    existing[dayKey] = existing[dayKey] ?? {};
    existing[dayKey][agentId] = { count: nextCount, bytes: nextBytes };
  }
  fs.writeFileSync(file, JSON.stringify(existing, null, 2), 'utf8');
  return true;
}

/** 从 index.json 中兼容查找某 uploadId 的条目（支持对象映射或数组或 { items }） */
function findIndexEntry(indexObj, uploadId) {
  if (!indexObj || typeof indexObj !== 'object') return null;
  if (Array.isArray(indexObj)) return indexObj.find((x) => x?.uploadId === uploadId) ?? null;
  if (indexObj.items && typeof indexObj.items === 'object') {
    if (Array.isArray(indexObj.items)) return indexObj.items.find((x) => x?.uploadId === uploadId) ?? null;
    if (indexObj.items[uploadId]) return indexObj.items[uploadId];
  }
  if (indexObj.entries && typeof indexObj.entries === 'object') {
    if (Array.isArray(indexObj.entries)) return indexObj.entries.find((x) => x?.uploadId === uploadId) ?? null;
    if (indexObj.entries[uploadId]) return indexObj.entries[uploadId];
  }
  if (indexObj[uploadId]) return indexObj[uploadId];
  return null;
}

/** 真实 HTTP 流式上传（支持显式 Content-Length 与 chunked 无 Content-Length） */
function rawHttpUpload({ port, urlPath, headers, totalBytes, chunked, bodyPrefix = Buffer.alloc(0) }) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (chunked) {
      reqHeaders['Transfer-Encoding'] = 'chunked';
    } else {
      reqHeaders['Content-Length'] = String(totalBytes);
    }

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const failReq = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            /* ignore */
          }
          finish({ status: res.statusCode ?? 0, json, raw });
        });
        res.on('error', () => {
          finish({ status: res.statusCode ?? 0, json: null, raw: '' });
        });
      },
    );

    let stopped = false;
    req.on('error', (err) => {
      stopped = true;
      // 服务器在收到超限流后可能提前回 413 并断开连接；若未拿到响应才视为错误
      if (!settled) {
        const code = err && typeof err === 'object' ? err.code : '';
        if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') {
          // 给 response 事件一个 microtask 机会落地
          setTimeout(() => {
            if (!settled) failReq(err);
          }, 80);
          return;
        }
        failReq(err);
      }
    });

    const CHUNK_SIZE = 256 * 1024;
    const zeroChunk = Buffer.alloc(CHUNK_SIZE, 0);
    let sent = 0;

    function pump() {
      if (stopped || settled) return;
      if (sent === 0 && bodyPrefix.length > 0) {
        const slice = bodyPrefix.subarray(0, Math.min(bodyPrefix.length, totalBytes));
        sent += slice.length;
        const okWrite = req.write(slice);
        if (!okWrite) {
          req.once('drain', pump);
          return;
        }
      }
      while (sent < totalBytes && !stopped && !settled) {
        const remain = totalBytes - sent;
        const piece = remain >= CHUNK_SIZE ? zeroChunk : zeroChunk.subarray(0, remain);
        sent += piece.length;
        const okWrite = req.write(piece);
        if (!okWrite) {
          req.once('drain', pump);
          return;
        }
      }
      if (sent >= totalBytes && !stopped && !settled) {
        req.end();
      }
    }

    pump();
  });
}

async function main() {
  console.log('\n=== v1.16.1（R4b）外部 Agent 发图验收（18 项）===\n');

  ensureDirs();
  migrate();
  await setPassphrase('podchat-smoke');
  setSetting('summarize.every_n_turns', { plain: '9999' });
  setSetting('reflect.enabled', { plain: '0' });

  if (typeof extMedia.initExtMedia === 'function') {
    await extMedia.initExtMedia();
  }

  const apiPort = await freePort();
  const app = buildFastify(apiPort);
  registerRoutes(app, { version: '1.16.1-test' });
  attachWs(app.server, []);
  await app.listen({ port: apiPort, host: '127.0.0.1' });
  const API_BASE = `http://127.0.0.1:${apiPort}`;

  let extraApp = null;

  async function apiJson(method, urlPath, body, extraHeaders = {}, base = API_BASE) {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* ignore */
    }
    return { status: res.status, json };
  }

  async function uploadImage(authHeaders, buf, contentType = 'image/png', queryName = '', base = API_BASE) {
    const qs = queryName ? `?name=${encodeURIComponent(queryName)}` : '';
    const res = await fetch(`${base}/api/ext/uploads/image${qs}`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': contentType,
      },
      body: buf,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* ignore */
    }
    return { status: res.status, json };
  }

  async function createExtAgent(name, prefix) {
    const aRes = await apiJson('POST', '/api/agents', {
      name,
      handle: uniqueHandle(prefix),
      kind: 'external',
    });
    if (aRes.status !== 200 && aRes.status !== 201) {
      throw new Error(`创建外部 agent 失败: status=${aRes.status}`);
    }
    const id = aRes.json.id;
    const kRes = await apiJson('POST', '/api/external/keys', { agentId: id, name: `k-${prefix}` });
    if (kRes.status !== 200 && kRes.status !== 201) {
      throw new Error(`创建外部 key 失败: status=${kRes.status}`);
    }
    return {
      id,
      secret: kRes.json.secret,
      auth: { Authorization: `Bearer ${kRes.json.secret}` },
    };
  }

  function makeGroupChat(title, memberIds) {
    return insertChat({
      kind: 'group',
      title,
      members: memberIds,
      rules: {
        speak_policy: 'pooled',
        pool_size: 1,
        max_speakers_per_round: 1,
        agent_can_pass: false,
        gate_mode: 'off',
        auto_continue: false,
        cooldown_seconds: 0,
      },
    });
  }

  const PNG_DEFAULT = makePng1x1('default');
  const PNG_DEFAULT_SHA = sha256Hex(PNG_DEFAULT);

  try {
    const hostedAgent = insertAgent({
      name: '托管参照员',
      handle: uniqueHandle('hostedimg'),
      persona: '外部发图验收托管参照成员',
    });

    const extA = await createExtAgent('发图探针A', 'extimga');
    const extB = await createExtAgent('发图探针B', 'extimgb');
    const extBad = await createExtAgent('发图拒收员', 'extimgbad');
    const extBig = await createExtAgent('发图超大员', 'extimgbig');
    const extVal = await createExtAgent('发图校验员', 'extimgval');
    const extToggle = await createExtAgent('发图止血员', 'extimgtog');
    const extQuotaMb = await createExtAgent('发图MB限额员', 'extimgqmb');
    const extQuota0Cnt = await createExtAgent('发图零限张数员', 'extimgq0c');
    const extQuota0Mb = await createExtAgent('发图零限MB员', 'extimgq0m');
    const extConc10 = await createExtAgent('发图并发十路员', 'extimgc10');
    const extDual = await createExtAgent('发图双消费员', 'extimgdual');
    const extIdem = await createExtAgent('发图幂等员', 'extimgidem');
    const extRollback = await createExtAgent('发图回滚员', 'extimgrol');
    const extRec = await createExtAgent('发图恢复员', 'extimgrec');
    const extSweep = await createExtAgent('发图清扫员', 'extimgswp');
    const extVis = await createExtAgent('发图视觉员', 'extimgvis');

    // 先调高单群外部成员上限（不改 imageEnabled / 配额默认值，供项 1 验证初始默认）
    await apiJson('PUT', '/api/external/settings', { maxPerChat: 10 });

    const chat = makeGroupChat('外部发图验收主群', [
      'user:june',
      hostedAgent.id,
      extA.id,
      extB.id,
      extVal.id,
      extToggle.id,
      extDual.id,
      extIdem.id,
      extRollback.id,
      extRec.id,
    ]);

    // ================================================================ 项 1：默认配置与开关关闭拦截
    try {
      const defRes = await apiJson('GET', '/api/external/settings');
      const defaultsOk =
        defRes.status === 200 &&
        defRes.json?.imageEnabled === false &&
        defRes.json?.imagePerDay === 50 &&
        defRes.json?.imageMbPerDay === 50;

      // 仅开启外部通道总开关，保持 imageEnabled 默认 false
      await apiJson('PUT', '/api/external/settings', { enabled: true, maxPerChat: 20 });

      const meRes = await apiJson('GET', '/api/ext/me', undefined, extA.auth);
      const ch = meRes.json?.channel;
      const meChannelOk =
        meRes.status === 200 &&
        ch?.imageEnabled === false &&
        ch?.imagePerDay === 50 &&
        ch?.imageMbPerDay === 50;

      const blockedRes = await uploadImage(extA.auth, PNG_DEFAULT, 'image/png', 'blocked.png');
      const blockedOk = blockedRes.status === 403 && blockedRes.json?.error === 'EXT_IMAGE_DISABLED';

      ok(
        '项 1 默认配置与开关关闭拦截（默认 imageEnabled=false/50/50 + /ext/me 自报 + 关闭上传 403）',
        defaultsOk && meChannelOk && blockedOk,
        `defaults=(${defRes.json?.imageEnabled},${defRes.json?.imagePerDay},${defRes.json?.imageMbPerDay}) me=(${ch?.imageEnabled},${ch?.imagePerDay},${ch?.imageMbPerDay}) upload=(${blockedRes.status},${blockedRes.json?.error})`,
      );
    } catch (err) {
      ok(
        '项 1 默认配置与开关关闭拦截（默认 imageEnabled=false/50/50 + /ext/me 自报 + 关闭上传 403）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 开启发图开关进入后续项
    await apiJson('PUT', '/api/external/settings', { imageEnabled: true, imagePerDay: 50, imageMbPerDay: 50 });

    // ================================================================ 项 2：开启开关后正常上传 + 空文本发图全链路
    try {
      const upRes = await uploadImage(extA.auth, PNG_DEFAULT, 'image/png', 'pixel.png');
      const up = upRes.json;
      const upOk =
        upRes.status === 201 &&
        up?.ok === true &&
        typeof up?.uploadId === 'string' &&
        up.uploadId.length > 0 &&
        up?.mime === 'image/png' &&
        up?.size === PNG_DEFAULT.length &&
        up?.sha256 === PNG_DEFAULT_SHA &&
        typeof up?.expiresAt === 'number' &&
        up.expiresAt > Date.now();

      const sayRes = upOk
        ? await apiJson(
            'POST',
            `/api/ext/chats/${chat.id}/messages`,
            { text: '', attachments: [{ uploadId: up.uploadId, name: 'pixel.png' }], trigger: 'none' },
            extA.auth,
          )
        : { status: 0, json: null };
      const msgId = sayRes.json?.message?.id;
      const sayOk = sayRes.status === 200 && sayRes.json?.message?.kind === 'image' && typeof msgId === 'string';

      const internalRes = sayOk ? await apiJson('GET', `/api/chats/${chat.id}/messages?limit=50`) : { status: 0, json: null };
      const internalMsg = (internalRes.json?.messages ?? []).find((m) => m.id === msgId);
      const internalBlobOk = internalMsg?.body?.attachments?.[0]?.blob === PNG_DEFAULT_SHA;

      const blobFetch = sayOk ? await fetch(`${API_BASE}/api/blobs/${PNG_DEFAULT_SHA}`) : null;
      const blobBuf = blobFetch ? Buffer.from(await blobFetch.arrayBuffer()) : Buffer.alloc(0);
      const blobReadOk = blobFetch?.status === 200 && blobBuf.equals(PNG_DEFAULT);

      const extMsgsRes = sayOk ? await apiJson('GET', `/api/ext/chats/${chat.id}/messages`, undefined, extA.auth) : { status: 0, json: null };
      const extMsg = (extMsgsRes.json?.messages ?? []).find((m) => m.id === msgId);
      const extAtt = extMsg?.attachments?.[0];
      const extAttKeys = extAtt ? Object.keys(extAtt).sort() : [];
      const extAttOk =
        extAtt != null &&
        extAtt.name === 'pixel.png' &&
        extAtt.mime === 'image/png' &&
        extAtt.size === PNG_DEFAULT.length &&
        !('blob' in extAtt) &&
        !('extUploadId' in extAtt) &&
        extAttKeys.join(',') === 'mime,name,size';

      const stagingClearedOk = upOk && !listStagingMediaFiles().some((f) => f.includes(up.uploadId));

      await drainExtAdminAudit(500);
      const auditEntries = readExtAdminAudit(100);
      const hasUploadAudit = auditEntries.some((e) => e.agentId === extA.id && e.action === 'upload_image' && e.ok === true);
      const hasSayAudit = auditEntries.some((e) => e.agentId === extA.id && e.action === 'say' && e.ok === true);
      const auditFile = path.join(DATA, 'audit', 'ext-admin.jsonl');
      const auditRaw = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8') : '';
      const noAbsPathOk = !auditRaw.includes(DATA) && !auditRaw.includes(DATA.replace(/\\/g, '/'));

      ok(
        '项 2 开启开关后正常上传 + 空文本发图全链路（201/200/blob一致/外部脱敏/staging清理/审计无绝路）',
        upOk && sayOk && internalBlobOk && blobReadOk && extAttOk && stagingClearedOk && hasUploadAudit && hasSayAudit && noAbsPathOk,
        `up=${upRes.status} say=${sayRes.status}(${sayRes.json?.message?.kind}) blob=${blobFetch?.status}/${blobReadOk} extAtt=${extAttOk}(${extAttKeys.join(',')}) stagedClr=${stagingClearedOk} audit=(up:${hasUploadAudit},say:${hasSayAudit},noAbs:${noAbsPathOk})`,
      );
    } catch (err) {
      ok(
        '项 2 开启开关后正常上传 + 空文本发图全链路（201/200/blob一致/外部脱敏/staging清理/审计无绝路）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 3：硬拒 SVG 与伪装 PNG 文本
    try {
      const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
      const fakePngBuf = Buffer.from('this is plain text pretending to be png', 'utf8');
      const stagingBefore = listStagingMediaFiles().length;
      const quotaBefore = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extBad.id)?.count ?? 0;

      const rSvg = await uploadImage(extBad.auth, svgBuf, 'image/svg+xml', 'xss.svg');
      const rSvgAsPng = await uploadImage(extBad.auth, svgBuf, 'image/png', 'xss.png');
      const rTextAsPng = await uploadImage(extBad.auth, fakePngBuf, 'image/png', 'fake.png');

      const all400 =
        rSvg.status === 400 &&
        rSvg.json?.error === 'EXT_UNSUPPORTED_IMAGE' &&
        rSvgAsPng.status === 400 &&
        rSvgAsPng.json?.error === 'EXT_UNSUPPORTED_IMAGE' &&
        rTextAsPng.status === 400 &&
        rTextAsPng.json?.error === 'EXT_UNSUPPORTED_IMAGE';

      const quotaAfter = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extBad.id)?.count ?? 0;
      const stagingAfter = listStagingMediaFiles().length;

      ok(
        '项 3 硬拒 SVG 与伪装 PNG 文本（400 EXT_UNSUPPORTED_IMAGE / 不扣配额 / staging 无残留）',
        all400 && quotaAfter === quotaBefore && stagingAfter === stagingBefore,
        `svg=(${rSvg.status},${rSvg.json?.error}) svgAsPng=(${rSvgAsPng.status},${rSvgAsPng.json?.error}) txt=(${rTextAsPng.status},${rTextAsPng.json?.error}) quota=${quotaBefore}->${quotaAfter} staging=${stagingBefore}->${stagingAfter}`,
      );
    } catch (err) {
      ok(
        '项 3 硬拒 SVG 与伪装 PNG 文本（400 EXT_UNSUPPORTED_IMAGE / 不扣配额 / staging 无残留）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 4：5 MiB+1 超大拦截（含无 Content-Length 流式截断）
    try {
      const OVER_BYTES = 5 * 1024 * 1024 + 1;
      const quotaBefore = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extBig.id)?.count ?? 0;
      const unhandledBefore = unhandledCount;

      const rLen = await rawHttpUpload({
        port: apiPort,
        urlPath: '/api/ext/uploads/image?name=over-len.png',
        headers: { ...extBig.auth, 'Content-Type': 'image/png' },
        totalBytes: OVER_BYTES,
        chunked: false,
        bodyPrefix: PNG_DEFAULT,
      });

      const rChunked = await rawHttpUpload({
        port: apiPort,
        urlPath: '/api/ext/uploads/image?name=over-chunked.png',
        headers: { ...extBig.auth, 'Content-Type': 'image/png' },
        totalBytes: OVER_BYTES,
        chunked: true,
        bodyPrefix: PNG_DEFAULT,
      });

      const quotaAfter = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extBig.id)?.count ?? 0;
      const lenOk = rLen.status === 413 && rLen.json?.error === 'EXT_IMAGE_TOO_LARGE';
      const chunkedOk = rChunked.status === 413 && rChunked.json?.error === 'EXT_IMAGE_TOO_LARGE';
      const cleanOk = unhandledCount === unhandledBefore && quotaAfter === quotaBefore;

      ok(
        '项 4 5 MiB+1 超大拦截（带 Content-Length 与 chunked 无 Content-Length 均 413 且不扣配额）',
        lenOk && chunkedOk && cleanOk,
        `len=(${rLen.status},${rLen.json?.error}) chunked=(${rChunked.status},${rChunked.json?.error}) quota=${quotaBefore}->${quotaAfter} unhandled=${unhandledCount - unhandledBefore}`,
      );
    } catch (err) {
      ok(
        '项 4 5 MiB+1 超大拦截（带 Content-Length 与 chunked 无 Content-Length 均 413 且不扣配额）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 5：跨 Agent 偷图拦截（404）
    try {
      const upA = await uploadImage(extA.auth, makePng1x1('steal-test'), 'image/png', 'mine.png');
      const uploadId = upA.json?.uploadId;
      const stealRes = uploadId
        ? await apiJson('POST', `/api/ext/chats/${chat.id}/messages`, { attachments: [{ uploadId }], trigger: 'none' }, extB.auth)
        : { status: 0, json: null };
      const ownerRes = uploadId
        ? await apiJson('POST', `/api/ext/chats/${chat.id}/messages`, { attachments: [{ uploadId }], trigger: 'none' }, extA.auth)
        : { status: 0, json: null };

      ok(
        '项 5 跨 Agent 偷图拦截（B 用 A 的 uploadId 返 404 EXT_UPLOAD_NOT_FOUND 且不消费，A 随后可正常发出）',
        upA.status === 201 &&
          stealRes.status === 404 &&
          stealRes.json?.error === 'EXT_UPLOAD_NOT_FOUND' &&
          ownerRes.status === 200,
        `upA=${upA.status} steal=(${stealRes.status},${stealRes.json?.error}) owner=${ownerRes.status}`,
      );
    } catch (err) {
      ok(
        '项 5 跨 Agent 偷图拦截（B 用 A 的 uploadId 返 404 EXT_UPLOAD_NOT_FOUND 且不消费，A 随后可正常发出）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 6：裸 hash / 超 4 张 / 重复 uploadId / 空内容拦截（400）
    try {
      const ups = [];
      for (let i = 0; i < 5; i += 1) {
        ups.push(await uploadImage(extVal.auth, makePng1x1(`val-${i}`), 'image/png', `v${i}.png`));
      }
      const allUpOk = ups.every((r) => r.status === 201 && typeof r.json?.uploadId === 'string');
      const ids = ups.map((r) => r.json?.uploadId ?? `missing-${Math.random()}`);

      const rRawBlob = await apiJson(
        'POST',
        `/api/ext/chats/${chat.id}/messages`,
        { attachments: [{ blob: PNG_DEFAULT_SHA }], trigger: 'none' },
        extVal.auth,
      );
      const rOver4 = await apiJson(
        'POST',
        `/api/ext/chats/${chat.id}/messages`,
        { attachments: ids.map((uploadId) => ({ uploadId })), trigger: 'none' },
        extVal.auth,
      );
      const rDup = await apiJson(
        'POST',
        `/api/ext/chats/${chat.id}/messages`,
        { attachments: [{ uploadId: ids[0] }, { uploadId: ids[0] }], trigger: 'none' },
        extVal.auth,
      );
      const rEmpty = await apiJson(
        'POST',
        `/api/ext/chats/${chat.id}/messages`,
        { text: '   ', trigger: 'none' },
        extVal.auth,
      );

      ok(
        '项 6 裸 hash / 超 4 张 / 重复 uploadId / 空内容拦截（全部返 400）',
        allUpOk && rRawBlob.status === 400 && rOver4.status === 400 && rDup.status === 400 && rEmpty.status === 400,
        `allUpOk=${allUpOk} rawBlob=${rRawBlob.status} over4=${rOver4.status} dup=${rDup.status} empty=${rEmpty.status}`,
      );
    } catch (err) {
      ok(
        '项 6 裸 hash / 超 4 张 / 重复 uploadId / 空内容拦截（全部返 400）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 7：上传后关闭总开关立即止血（403）
    try {
      await apiJson('PUT', '/api/external/settings', { imageEnabled: true });
      const upT = await uploadImage(extToggle.auth, makePng1x1('toggle'), 'image/png', 'tog.png');
      const uploadId = upT.json?.uploadId;

      await apiJson('PUT', '/api/external/settings', { imageEnabled: false });
      const blockedSend = uploadId
        ? await apiJson('POST', `/api/ext/chats/${chat.id}/messages`, { attachments: [{ uploadId }], trigger: 'none' }, extToggle.auth)
        : { status: 0, json: null };
      const stillStaged = Boolean(uploadId) && listStagingMediaFiles().some((f) => f.includes(uploadId));

      await apiJson('PUT', '/api/external/settings', { imageEnabled: true });
      const resumedSend = uploadId
        ? await apiJson('POST', `/api/ext/chats/${chat.id}/messages`, { attachments: [{ uploadId }], trigger: 'none' }, extToggle.auth)
        : { status: 0, json: null };

      ok(
        '项 7 上传后关闭总开关立即止血（发送返 403 EXT_IMAGE_DISABLED 且 staging 保留，重开后可发出）',
        upT.status === 201 &&
          blockedSend.status === 403 &&
          blockedSend.json?.error === 'EXT_IMAGE_DISABLED' &&
          stillStaged &&
          resumedSend.status === 200,
        `up=${upT.status} blocked=(${blockedSend.status},${blockedSend.json?.error}) stillStaged=${stillStaged} resumed=${resumedSend.status}`,
      );
    } catch (err) {
      await apiJson('PUT', '/api/external/settings', { imageEnabled: true }).catch(() => {});
      ok(
        '项 7 上传后关闭总开关立即止血（发送返 403 EXT_IMAGE_DISABLED 且 staging 保留，重开后可发出）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 8：0 = 不限制语义与 500 硬天花板校验（含正常 MB 限额）
    try {
      const hasInit = typeof extMedia.initExtMedia === 'function';
      // 8a: 正常数值 imageMbPerDay = 1 超限返 429
      await apiJson('PUT', '/api/external/settings', { imageEnabled: true, imagePerDay: 50, imageMbPerDay: 1 });
      const seedMb = await uploadImage(extQuotaMb.auth, makePng1x1('qmb-seed'), 'image/png', 'seed.png');
      const setMbOk = seedMb.status === 201 && setAgentQuotaInFile(extQuotaMb.id, 1, 1 * 1024 * 1024 - 10);
      if (hasInit) await extMedia.initExtMedia();
      const overMb1 = setMbOk ? await uploadImage(extQuotaMb.auth, makePng1x1('qmb-over'), 'image/png', 'over.png') : { status: 0, json: null };
      const normalMbOk =
        overMb1.status === 429 &&
        overMb1.json?.error === 'EXT_IMAGE_QUOTA_EXCEEDED' &&
        typeof overMb1.json?.retryAfterSec === 'number' &&
        overMb1.json.retryAfterSec > 0;

      // 8b: imagePerDay = 0, imageMbPerDay = 0 -> 放行第 500 张，第 501 张 429
      await apiJson('PUT', '/api/external/settings', { imageEnabled: true, imagePerDay: 0, imageMbPerDay: 0 });
      const seed0c = await uploadImage(extQuota0Cnt.auth, makePng1x1('q0c-seed'), 'image/png', 'seed0c.png');
      const set0cOk = seed0c.status === 201 && setAgentQuotaInFile(extQuota0Cnt.id, 499, 100);
      if (hasInit) await extMedia.initExtMedia();
      const hit500 = set0cOk ? await uploadImage(extQuota0Cnt.auth, makePng1x1('q0c-500'), 'image/png', '500.png') : { status: 0, json: null };
      const hit501 = set0cOk ? await uploadImage(extQuota0Cnt.auth, makePng1x1('q0c-501'), 'image/png', '501.png') : { status: 0, json: null };
      const countCapOk =
        hit500.status === 201 &&
        hit501.status === 429 &&
        hit501.json?.error === 'EXT_IMAGE_QUOTA_EXCEEDED' &&
        typeof hit501.json?.retryAfterSec === 'number' &&
        hit501.json.retryAfterSec > 0;

      // 8c: imageMbPerDay = 0 受 500 MiB 硬天花板约束
      const seed0m = await uploadImage(extQuota0Mb.auth, makePng1x1('q0m-seed'), 'image/png', 'seed0m.png');
      const set0mOk = seed0m.status === 201 && setAgentQuotaInFile(extQuota0Mb.id, 1, 500 * 1024 * 1024 - 10);
      if (hasInit) await extMedia.initExtMedia();
      const over500Mb = set0mOk ? await uploadImage(extQuota0Mb.auth, makePng1x1('q0m-over'), 'image/png', 'over500m.png') : { status: 0, json: null };
      const mbCapOk =
        over500Mb.status === 429 &&
        over500Mb.json?.error === 'EXT_IMAGE_QUOTA_EXCEEDED' &&
        typeof over500Mb.json?.retryAfterSec === 'number' &&
        over500Mb.json.retryAfterSec > 0;

      ok(
        '项 8 0=不限制语义与 500 硬天花板校验（imageMbPerDay=1 超限 429 + 0 放行至 500 张/500 MiB 截断 429）',
        hasInit && normalMbOk && countCapOk && mbCapOk,
        `hasInit=${hasInit} normalMb=(${overMb1.status},${overMb1.json?.error}) cap500=(500:${hit500.status},501:${hit501.status}/${hit501.json?.error}) mb500=(${over500Mb.status},${over500Mb.json?.error})`,
      );
    } catch (err) {
      ok(
        '项 8 0=不限制语义与 500 硬天花板校验（imageMbPerDay=1 超限 429 + 0 放行至 500 张/500 MiB 截断 429）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 9：并发 10 路上传配额防超卖 + 重启持久
    try {
      await apiJson('PUT', '/api/external/settings', { imageEnabled: true, imagePerDay: 3, imageMbPerDay: 50 });
      const batch = await Promise.all(
        Array.from({ length: 10 }, (_, i) => uploadImage(extConc10.auth, makePng1x1(`conc10-${i}`), 'image/png', `c${i}.png`)),
      );
      const ok201 = batch.filter((r) => r.status === 201).length;
      const err429 = batch.filter((r) => r.status === 429 && r.json?.error === 'EXT_IMAGE_QUOTA_EXCEEDED').length;
      const qNode = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extConc10.id);
      const quotaIs3 = qNode?.count === 3;

      // 重建 Fastify 实例并调用 initExtMedia() 验证配额持久化
      const port2 = await freePort();
      extraApp = buildFastify(port2);
      registerRoutes(extraApp, { version: '1.16.1-test-restart' });
      await extraApp.listen({ port: port2, host: '127.0.0.1' });
      if (typeof extMedia.initExtMedia === 'function') {
        await extMedia.initExtMedia();
      }
      const eleventh = await uploadImage(
        extConc10.auth,
        makePng1x1('conc10-11'),
        'image/png',
        'c11.png',
        `http://127.0.0.1:${port2}`,
      );
      const persistOk = eleventh.status === 429 && eleventh.json?.error === 'EXT_IMAGE_QUOTA_EXCEEDED';

      await extraApp.close();
      extraApp = null;

      ok(
        '项 9 并发 10 路上传配额防超卖 + 重启持久（精确 3 路 201 / 7 路 429 / quota=3 / 重启第 11 路仍 429）',
        ok201 === 3 && err429 === 7 && quotaIs3 && persistOk,
        `ok201=${ok201} err429=${err429} quota=${qNode?.count} eleventh=(${eleventh.status},${eleventh.json?.error})`,
      );
    } catch (err) {
      if (extraApp) {
        try {
          await extraApp.close();
        } catch {
          /* ignore */
        }
        extraApp = null;
      }
      ok(
        '项 9 并发 10 路上传配额防超卖 + 重启持久（精确 3 路 201 / 7 路 429 / quota=3 / 重启第 11 路仍 429）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 恢复宽裕配额
    await apiJson('PUT', '/api/external/settings', { imageEnabled: true, imagePerDay: 50, imageMbPerDay: 50 });

    // ================================================================ 项 10：并发双消费同一 uploadId 拦截
    try {
      const upD = await uploadImage(extDual.auth, makePng1x1('dual-consume'), 'image/png', 'dual.png');
      const uploadId = upD.json?.uploadId;
      const [r1, r2] = uploadId
        ? await Promise.all([
            apiJson(
              'POST',
              `/api/ext/chats/${chat.id}/messages`,
              { attachments: [{ uploadId }], clientMsgId: 'ext-dual-1', trigger: 'none' },
              extDual.auth,
            ),
            apiJson(
              'POST',
              `/api/ext/chats/${chat.id}/messages`,
              { attachments: [{ uploadId }], clientMsgId: 'ext-dual-2', trigger: 'none' },
              extDual.auth,
            ),
          ])
        : [{ status: 0, json: null }, { status: 0, json: null }];

      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      const statusPairOk = statuses[0] === 200 && (statuses[1] === 409 || statuses[1] === 404);
      const msgs = visibleMessages(chat.id, { limit: 200, includeUnfinished: true });
      const matching = uploadId
        ? msgs.filter((m) => (m.body?.attachments ?? []).some((a) => a.extUploadId === uploadId))
        : [];

      ok(
        '项 10 并发双消费同一 uploadId 拦截（精确 1 路 200 + 1 路 409/404，库内仅落 1 条消息）',
        upD.status === 201 && statusPairOk && matching.length === 1,
        `up=${upD.status} statuses=${JSON.stringify(statuses)} dbCount=${matching.length}`,
      );
    } catch (err) {
      ok(
        '项 10 并发双消费同一 uploadId 拦截（精确 1 路 200 + 1 路 409/404，库内仅落 1 条消息）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 11：clientMsgId 幂等不二次消费
    try {
      const upI = await uploadImage(extIdem.auth, makePng1x1('idem-1'), 'image/png', 'idem.png');
      const uploadId = upI.json?.uploadId;
      const first = uploadId
        ? await apiJson(
            'POST',
            `/api/ext/chats/${chat.id}/messages`,
            { attachments: [{ uploadId }], clientMsgId: 'ext-img-idem-1', trigger: 'none' },
            extIdem.auth,
          )
        : { status: 0, json: null };
      const replay = uploadId
        ? await apiJson(
            'POST',
            `/api/ext/chats/${chat.id}/messages`,
            { attachments: [{ uploadId }], clientMsgId: 'ext-img-idem-1', trigger: 'none' },
            extIdem.auth,
          )
        : { status: 0, json: null };

      const msgs = visibleMessages(chat.id, { limit: 200, includeUnfinished: true });
      const idemMsgs = msgs.filter((m) => m.body?.clientMsgId === 'ext-img-idem-1');

      ok(
        '项 11 clientMsgId 幂等不二次消费（重放返 200 deduped:true，无重复消息）',
        upI.status === 201 &&
          first.status === 200 &&
          replay.status === 200 &&
          replay.json?.deduped === true &&
          replay.json?.message?.id === first.json?.message?.id &&
          idemMsgs.length === 1,
        `up=${upI.status} first=${first.status} replay=(${replay.status},deduped=${replay.json?.deduped}) dbCount=${idemMsgs.length}`,
      );
    } catch (err) {
      ok(
        '项 11 clientMsgId 幂等不二次消费（重放返 200 deduped:true，无重复消息）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 12：落库失败回滚不丢图 & 不退配额
    try {
      if (typeof extMedia.setExtAppendMessageHookForTest !== 'function') {
        throw new Error(`ext-media.ts 未导出 setExtAppendMessageHookForTest（${extMediaRes.error ?? 'missing export'}）`);
      }
      const rbBuf = makePng1x1('rollback-test');
      const rbSha = sha256Hex(rbBuf);
      const upR = await uploadImage(extRollback.auth, rbBuf, 'image/png', 'rb.png');
      const uploadId = upR.json?.uploadId;
      const quotaBefore = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extRollback.id)?.count ?? -1;

      let injectedOnce = false;
      extMedia.setExtAppendMessageHookForTest((orig, input) => {
        if (!injectedOnce) {
          injectedOnce = true;
          throw new Error('simulated sqlite appendMessage error');
        }
        return orig(input);
      });

      let failedSend;
      try {
        failedSend = await apiJson(
          'POST',
          `/api/ext/chats/${chat.id}/messages`,
          { attachments: [{ uploadId }], trigger: 'none' },
          extRollback.auth,
        );
      } finally {
        extMedia.setExtAppendMessageHookForTest(null);
      }

      const idxAfterFail = findIndexEntry(readJsonSafe(path.join(getStagingDir(), 'index.json')), uploadId);
      const stagedRestored = idxAfterFail?.status === 'staged';
      const filePreserved = Boolean(uploadId) && listStagingMediaFiles().some((f) => f.includes(uploadId));
      const quotaAfterFail = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extRollback.id)?.count ?? -2;

      const retrySend = await apiJson(
        'POST',
        `/api/ext/chats/${chat.id}/messages`,
        { attachments: [{ uploadId }], trigger: 'none' },
        extRollback.auth,
      );
      const blobRes = await fetch(`${API_BASE}/api/blobs/${rbSha}`);
      const blobBytes = Buffer.from(await blobRes.arrayBuffer());

      ok(
        '项 12 落库失败回滚不丢图 & 不退配额（首次 500 回滚 staged + 文件完好 + 配额不退，重发 200 且 blob 可读）',
        upR.status === 201 &&
          injectedOnce &&
          failedSend.status === 500 &&
          stagedRestored &&
          filePreserved &&
          quotaAfterFail === quotaBefore &&
          retrySend.status === 200 &&
          blobRes.status === 200 &&
          blobBytes.equals(rbBuf),
        `fail=${failedSend.status} status=${idxAfterFail?.status} file=${filePreserved} quota=${quotaBefore}->${quotaAfterFail} retry=${retrySend.status} blob=${blobRes.status}`,
      );
    } catch (err) {
      if (typeof extMedia.setExtAppendMessageHookForTest === 'function') {
        extMedia.setExtAppendMessageHookForTest(null);
      }
      ok(
        '项 12 落库失败回滚不丢图 & 不退配额（首次 500 回滚 staged + 文件完好 + 配额不退，重发 200 且 blob 可读）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 13：崩溃重启恢复 ①：坏 quota.json 自愈
    try {
      if (typeof extMedia.initExtMedia !== 'function') {
        throw new Error(`ext-media.ts 未导出 initExtMedia（${extMediaRes.error ?? 'missing export'}）`);
      }
      const stagingDir = getStagingDir();
      fs.mkdirSync(stagingDir, { recursive: true });
      const quotaFile = path.join(stagingDir, 'quota.json');
      fs.writeFileSync(quotaFile, '{broken', 'utf8');

      await extMedia.initExtMedia();
      await drainExtAdminAudit(500);

      const corruptBackups = fs.readdirSync(stagingDir).filter((f) => f.startsWith('quota.json.corrupt.'));
      const repaired = readJsonSafe(quotaFile);
      const auditEntries = readExtAdminAudit(100);
      const hasRecoveryAudit = auditEntries.some((e) => e.action === 'media_recovery');

      ok(
        '项 13 崩溃重启恢复 ①：坏 quota.json 自愈（备份 quota.json.corrupt.* + 重建合法 JSON + 审计 media_recovery）',
        corruptBackups.length >= 1 && repaired !== null && typeof repaired === 'object' && hasRecoveryAudit,
        `backups=${corruptBackups.length} repairedValid=${repaired !== null} auditRecovery=${hasRecoveryAudit}`,
      );
    } catch (err) {
      ok(
        '项 13 崩溃重启恢复 ①：坏 quota.json 自愈（备份 quota.json.corrupt.* + 重建合法 JSON + 审计 media_recovery）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 14：崩溃重启恢复 ②：遗留 claiming 对账 SQLite + 无主孤儿清理
    try {
      if (typeof extMedia.initExtMedia !== 'function') {
        throw new Error(`ext-media.ts 未导出 initExtMedia（${extMediaRes.error ?? 'missing export'}）`);
      }
      const stagingDir = getStagingDir();
      const trashDir = getTrashDir();
      const bufCommitted = makePng1x1('rec-committed');
      const bufUncommitted = makePng1x1('rec-uncommitted');

      const upCommitted = await uploadImage(extRec.auth, bufCommitted, 'image/png', 'committed.png');
      const upUncommitted = await uploadImage(extRec.auth, bufUncommitted, 'image/png', 'uncommitted.png');
      const idCommitted = upCommitted.json?.uploadId;
      const idUncommitted = upUncommitted.json?.uploadId;
      if (upCommitted.status !== 201 || upUncommitted.status !== 201 || !idCommitted || !idUncommitted) {
        throw new Error(`预上传失败: ${upCommitted.status}/${upUncommitted.status}`);
      }

      // 为第一条真实落库含 extUploadId 的消息
      const sess = activeSession(chat.id);
      appendMessage({
        chatId: chat.id,
        sessionId: sess.id,
        senderKind: 'agent',
        senderId: extRec.id,
        kind: 'image',
        body: {
          text: '',
          attachments: [
            {
              blob: upCommitted.json.sha256,
              name: 'committed.png',
              mime: 'image/png',
              size: bufCommitted.length,
              extUploadId: idCommitted,
            },
          ],
        },
      });

      // 将两条索引人工置为 claiming
      const idxPath = path.join(stagingDir, 'index.json');
      const idxData = readJsonSafe(idxPath);
      const entryCommitted = findIndexEntry(idxData, idCommitted);
      const entryUncommitted = findIndexEntry(idxData, idUncommitted);
      if (!entryCommitted || !entryUncommitted) {
        throw new Error('index.json 未找到两条预上传记录');
      }
      entryCommitted.status = 'claiming';
      entryUncommitted.status = 'claiming';
      fs.writeFileSync(idxPath, JSON.stringify(idxData, null, 2), 'utf8');

      // 放一个 mtime 早于 16 分钟的无主孤儿文件
      const orphanName = `orphan-unindexed-${Date.now()}.png`;
      const orphanPath = path.join(stagingDir, orphanName);
      fs.writeFileSync(orphanPath, makePng1x1('orphan-file'));
      const oldTime = new Date(Date.now() - 16 * 60_000);
      fs.utimesSync(orphanPath, oldTime, oldTime);

      await extMedia.initExtMedia();

      const idxAfter = readJsonSafe(idxPath);
      const committedCleared =
        findIndexEntry(idxAfter, idCommitted) === null &&
        !listStagingMediaFiles().some((f) => f.includes(idCommitted));

      const uncommittedRestored = findIndexEntry(idxAfter, idUncommitted)?.status === 'staged';
      const sendUncommitted = await apiJson(
        'POST',
        `/api/ext/chats/${chat.id}/messages`,
        { attachments: [{ uploadId: idUncommitted }], trigger: 'none' },
        extRec.auth,
      );

      const orphanRemovedFromStaging = !fs.existsSync(orphanPath);
      const trashFiles = fs.existsSync(trashDir) ? fs.readdirSync(trashDir) : [];
      const orphanInTrash = trashFiles.some((f) => f.includes(orphanName) || f.includes('orphan-unindexed-'));

      ok(
        '项 14 崩溃重启恢复 ②：遗留 claiming 对账 SQLite + 无主孤儿清理（已落库清 staging / 未落库回 staged 可发 / 孤儿入 trash）',
        committedCleared && uncommittedRestored && sendUncommitted.status === 200 && orphanRemovedFromStaging && orphanInTrash,
        `committedClr=${committedCleared} uncommittedRestored=${uncommittedRestored} sendUncommitted=${sendUncommitted.status} orphanMoved=(gone:${orphanRemovedFromStaging},trash:${orphanInTrash})`,
      );
    } catch (err) {
      ok(
        '项 14 崩溃重启恢复 ②：遗留 claiming 对账 SQLite + 无主孤儿清理（已落库清 staging / 未落库回 staged 可发 / 孤儿入 trash）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 15：定时清扫超期 staging 移入 .ext-trash/ + 正式 blobs 零孤儿
    try {
      if (typeof extMedia.setExtMediaClockForTest !== 'function' || typeof extMedia.sweepExtMedia !== 'function') {
        throw new Error(`ext-media.ts 未导出时钟/清扫函数（${extMediaRes.error ?? 'missing export'}）`);
      }
      const uniqueBuf = makePng1x1(`expire-unique-${Date.now()}`);
      const uniqueSha = sha256Hex(uniqueBuf);
      const upExp = await uploadImage(extSweep.auth, uniqueBuf, 'image/png', 'expire.png');
      const uploadId = upExp.json?.uploadId;
      const quotaBefore = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extSweep.id)?.count ?? -1;

      const futureMs = Date.now() + 16 * 60_000;
      extMedia.setExtMediaClockForTest(() => futureMs);
      try {
        await extMedia.sweepExtMedia();
      } finally {
        extMedia.setExtMediaClockForTest(null);
      }

      await drainExtAdminAudit(500);
      const trashDir = getTrashDir();
      const trashFiles = fs.existsSync(trashDir) ? fs.readdirSync(trashDir) : [];
      const movedToTrash = Boolean(uploadId) && trashFiles.some((f) => f.includes(uploadId));
      const stagingGone = Boolean(uploadId) && !listStagingMediaFiles().some((f) => f.includes(uploadId));
      const idxGone = findIndexEntry(readJsonSafe(path.join(getStagingDir(), 'index.json')), uploadId) === null;
      const hasExpiredAudit = readExtAdminAudit(100).some((e) => e.action === 'upload_expired');

      // 正式分片目录无未引用孤儿
      const shardDir = path.join(DATA, 'blobs', uniqueSha.slice(0, 2));
      const formalOrphanExists =
        fs.existsSync(shardDir) && fs.readdirSync(shardDir).some((f) => f.startsWith(uniqueSha));
      const quotaAfter = findAgentQuotaNode(readJsonSafe(path.join(getStagingDir(), 'quota.json')), extSweep.id)?.count ?? -2;

      ok(
        '项 15 定时清扫超期 staging 移入 .ext-trash/ + 正式 data/blobs/ 零孤儿（且记 upload_expired、不退配额）',
        upExp.status === 201 &&
          movedToTrash &&
          stagingGone &&
          idxGone &&
          hasExpiredAudit &&
          !formalOrphanExists &&
          quotaAfter === quotaBefore,
        `up=${upExp.status} trash=${movedToTrash} stagingGone=${stagingGone} idxGone=${idxGone} audit=${hasExpiredAudit} formalOrphan=${formalOrphanExists} quota=${quotaBefore}->${quotaAfter}`,
      );
    } catch (err) {
      if (typeof extMedia.setExtMediaClockForTest === 'function') {
        extMedia.setExtMediaClockForTest(null);
      }
      ok(
        '项 15 定时清扫超期 staging 移入 .ext-trash/ + 正式 data/blobs/ 零孤儿（且记 upload_expired、不退配额）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 16：入场视觉联动（trigger:'round' 与 trigger:'none'）与刹车中止
    try {
      if (typeof orchestrator.setVisionHookForTest !== 'function') {
        throw new Error(`orchestrator.ts 未导出 setVisionHookForTest（${orchestratorRes.error ?? 'missing export'}）`);
      }
      if (typeof orchestrator.abortChatActivity !== 'function') {
        throw new Error('orchestrator.ts 未导出 abortChatActivity');
      }

      // 开启全局识图 mode = 'vlm'，放宽外部触发冷却以便连续测试
      await apiJson('PUT', '/api/vision', { mode: 'vlm' });
      await apiJson('PUT', '/api/external/settings', { cooldownSec: 0, quotaPer5min: 50, imageEnabled: true });

      const visionChat = makeGroupChat('外部发图视觉联动群', ['user:june', hostedAgent.id, extVis.id]);

      // 16a: trigger:'round' 正常调用 spy 且收到非 aborted signal
      const roundCalls = [];
      orchestrator.setVisionHookForTest(async (messageId, opts) => {
        roundCalls.push({ messageId, hasSignal: !!opts?.signal, aborted: opts?.signal?.aborted });
        return { ok: true };
      });
      const upV1 = await uploadImage(extVis.auth, makePng1x1('vis-round-1'), 'image/png', 'v1.png');
      const rV1 = await apiJson(
        'POST',
        `/api/ext/chats/${visionChat.id}/messages`,
        { attachments: [{ uploadId: upV1.json?.uploadId }], trigger: 'round' },
        extVis.auth,
      );
      const roundSpyOk =
        upV1.status === 201 &&
        rV1.status === 200 &&
        roundCalls.length >= 1 &&
        roundCalls[0].messageId === rV1.json?.message?.id &&
        roundCalls[0].hasSignal &&
        roundCalls[0].aborted === false;

      // 清理上一轮可能遗留的活跃状态
      orchestrator.abortChatActivity(visionChat.id);
      await sleep(50);

      // 16b: trigger:'round' 视觉执行中被 abortChatActivity 中止
      let abortSignalObserved = null;
      let spyEntered = false;
      orchestrator.setVisionHookForTest((messageId, opts) => {
        spyEntered = true;
        abortSignalObserved = opts?.signal ?? null;
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false }), 2500);
          if (opts?.signal) {
            if (opts.signal.aborted) {
              clearTimeout(timer);
              resolve({ ok: false });
              return;
            }
            opts.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve({ ok: false });
              },
              { once: true },
            );
          }
        });
      });

      const upV2 = await uploadImage(extVis.auth, makePng1x1('vis-round-2'), 'image/png', 'v2.png');
      const pendingRound = apiJson(
        'POST',
        `/api/ext/chats/${visionChat.id}/messages`,
        { attachments: [{ uploadId: upV2.json?.uploadId }], trigger: 'round' },
        extVis.auth,
      );
      const enteredRoundSpy = await waitUntil(() => spyEntered, 1500, 10);
      if (enteredRoundSpy) {
        orchestrator.abortChatActivity(visionChat.id);
      }
      const rV2 = await pendingRound;
      const roundAbortOk =
        upV2.status === 201 &&
        enteredRoundSpy &&
        abortSignalObserved?.aborted === true &&
        rV2.status === 200 &&
        rV2.json?.trigger?.started === false &&
        (rV2.json?.trigger?.reason === 'safe_mode' || (rV2.json?.trigger?.speakers ?? []).length === 0);

      // 16c: trigger:'none' 立即返 200，后台异步触发 spy 且受 abortChatActivity 管辖
      let noneSpyEntered = false;
      let noneSignalObserved = null;
      let noneMsgIdObserved = null;
      orchestrator.setVisionHookForTest((messageId, opts) => {
        noneSpyEntered = true;
        noneMsgIdObserved = messageId;
        noneSignalObserved = opts?.signal ?? null;
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false }), 2500);
          if (opts?.signal) {
            if (opts.signal.aborted) {
              clearTimeout(timer);
              resolve({ ok: false });
              return;
            }
            opts.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve({ ok: false });
              },
              { once: true },
            );
          }
        });
      });

      const upV3 = await uploadImage(extVis.auth, makePng1x1('vis-none-3'), 'image/png', 'v3.png');
      const t0 = Date.now();
      const rV3 = await apiJson(
        'POST',
        `/api/ext/chats/${visionChat.id}/messages`,
        { attachments: [{ uploadId: upV3.json?.uploadId }], trigger: 'none' },
        extVis.auth,
      );
      const noneElapsedMs = Date.now() - t0;
      const enteredNoneSpy = await waitUntil(() => noneSpyEntered, 1500, 10);
      if (enteredNoneSpy) {
        orchestrator.abortChatActivity(visionChat.id);
      }
      const noneAborted = await waitUntil(() => noneSignalObserved?.aborted === true, 1000, 10);
      const noneSpyOk =
        upV3.status === 201 &&
        rV3.status === 200 &&
        noneElapsedMs < 1500 &&
        enteredNoneSpy &&
        noneMsgIdObserved === rV3.json?.message?.id &&
        noneAborted;

      ok(
        '项 16 入场视觉联动（trigger:round 与 trigger:none 均触发 spy 且受 abortChatActivity 刹车中止）',
        roundSpyOk && roundAbortOk && noneSpyOk,
        `roundSpy=${roundSpyOk} roundAbort=${roundAbortOk}(entered:${enteredRoundSpy},aborted:${abortSignalObserved?.aborted},reason:${rV2.json?.trigger?.reason}) noneSpy=${noneSpyOk}(ms:${noneElapsedMs},entered:${enteredNoneSpy},aborted:${noneAborted})`,
      );
    } catch (err) {
      ok(
        '项 16 入场视觉联动（trigger:round 与 trigger:none 均触发 spy 且受 abortChatActivity 刹车中止）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (typeof orchestrator.setVisionHookForTest === 'function') {
        orchestrator.setVisionHookForTest(null);
      }
      await apiJson('PUT', '/api/vision', { mode: 'off' }).catch(() => {});
    }

    // ================================================================ 项 17：前端面板与 API 客户端接线静态验收
    try {
      const apiTs = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/api.ts'), 'utf8');
      const extTabTsx = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/ExternalTab.tsx'), 'utf8');

      const apiOk =
        apiTs.includes('imageEnabled') &&
        apiTs.includes('imagePerDay') &&
        apiTs.includes('imageMbPerDay');

      const tabFieldsOk =
        extTabTsx.includes('imageEnabled') &&
        extTabTsx.includes('imagePerDay') &&
        extTabTsx.includes('imageMbPerDay');

      const tabControlsOk =
        /onChange=.*imageEnabled|save\(\{\s*imageEnabled/.test(extTabTsx) &&
        /imagePerDay/.test(extTabTsx) &&
        /imageMbPerDay/.test(extTabTsx) &&
        extTabTsx.includes('export function ExternalTab') &&
        extTabTsx.includes('api.externalSettings()') &&
        extTabTsx.includes('api.setExternalSettings') &&
        extTabTsx.includes('KeyList') &&
        extTabTsx.includes('KeyConflictPanel');

      ok(
        '项 17 前端面板与 API 客户端接线静态验收（api.ts 与 ExternalTab.tsx 含 imageEnabled/imagePerDay/imageMbPerDay 且结构完整）',
        apiOk && tabFieldsOk && tabControlsOk,
        `apiOk=${apiOk} tabFields=${tabFieldsOk} tabControls=${tabControlsOk}`,
      );
    } catch (err) {
      ok(
        '项 17 前端面板与 API 客户端接线静态验收（api.ts 与 ExternalTab.tsx 含 imageEnabled/imagePerDay/imageMbPerDay 且结构完整）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ================================================================ 项 18：外部 API 文档契约静态验收
    try {
      const extDoc = fs.readFileSync(path.join(ROOT, 'docs/reference/EXTERNAL-API.md'), 'utf8');
      const requiredTokens = [
        'POST /api/ext/uploads/image',
        'EXT_IMAGE_DISABLED',
        'EXT_IMAGE_TOO_LARGE',
        'EXT_UNSUPPORTED_IMAGE',
        'EXT_IMAGE_QUOTA_EXCEEDED',
        'attachments',
        'uploadId',
      ];
      const missing = requiredTokens.filter((t) => !extDoc.includes(t));

      ok(
        '项 18 外部 API 文档契约静态验收（docs/reference/EXTERNAL-API.md 完整记录发图端点、错误码与字段）',
        missing.length === 0,
        missing.length ? `缺失: ${missing.join(', ')}` : '全部契约项齐全',
      );
    } catch (err) {
      ok(
        '项 18 外部 API 文档契约静态验收（docs/reference/EXTERNAL-API.md 完整记录发图端点、错误码与字段）',
        false,
        `异常: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } finally {
    // 清理测试钩子、时钟、重启实例、WS、Fastify、SQLite 与临时目录（零 open handle）
    if (typeof extMedia.setExtMediaClockForTest === 'function') {
      try {
        extMedia.setExtMediaClockForTest(null);
      } catch {
        /* ignore */
      }
    }
    if (typeof extMedia.setExtAppendMessageHookForTest === 'function') {
      try {
        extMedia.setExtAppendMessageHookForTest(null);
      } catch {
        /* ignore */
      }
    }
    if (typeof extMedia.resetExtMediaForTest === 'function') {
      try {
        extMedia.resetExtMediaForTest();
      } catch {
        /* ignore */
      }
    }
    if (typeof orchestrator.setVisionHookForTest === 'function') {
      try {
        orchestrator.setVisionHookForTest(null);
      } catch {
        /* ignore */
      }
    }
    if (extraApp) {
      try {
        extraApp.server.closeAllConnections?.();
        await extraApp.close();
      } catch {
        /* ignore */
      }
      extraApp = null;
    }
    try {
      closeWs();
    } catch {
      /* ignore */
    }
    try {
      app.server.closeAllConnections?.();
      await app.close();
    } catch {
      /* ignore */
    }
    try {
      closeDb();
    } catch {
      /* ignore */
    }
    if (!process.argv.includes('--keep')) {
      try {
        fs.rmSync(DATA, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  console.log(`\n摘要：${passed}/${total} 通过（unhandledRejection=${unhandledCount}）`);
  if (unhandledCount > 0) {
    console.error('未捕获拒绝详情：', unhandledErrors);
  }
  if (passed !== total || unhandledCount > 0) process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
