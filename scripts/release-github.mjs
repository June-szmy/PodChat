#!/usr/bin/env node
/**
 * 创建 GitHub Release 并仅上传便携版单个 .zip 附件（by 知鱼 · 2026-12-20）
 *
 * 用法：
 *   node scripts/release-github.mjs --body-file tmp/release-summary.md [--dry-run]
 *   node scripts/release-github.mjs --tag v1.13.1 --body "面向用户的更新摘要"
 *
 * 约定：
 *   - 默认从 apps/server/src/version.ts 读取 APP_VERSION 作为 tag（v<版本>）；
 *   - 默认上传 backups/release/<tag>/podchat-portable-<tag>-win-x64.zip（仅允许单个 .zip）；
 *   - 凭据从 ~/.git-credentials 自动读取 github.com token，绝不打印明文；
 *   - 自动读取 git config 的 https.proxy / http.proxy（若有则经 undici ProxyAgent 转发）；
 *   - 硬拒将 RELEASE-NOTES.txt 直接作为正文（防误贴本地验签说明）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ProxyAgent } from 'undici';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function usage() {
  console.log(`用法：node scripts/release-github.mjs [选项]
  --tag <vX.Y.Z>        Release tag（默认读取 version.ts → v<APP_VERSION>）
  --target <commit>     目标 commit/分支（默认当前 HEAD）
  --name <title>        Release 标题（默认 "PodChat <tag>"）
  --zip <path>          便携包路径（默认 backups/release/<tag>/podchat-portable-<tag>-win-x64.zip）
  --body <text>         面向用户的更新摘要文本（与 --body-file 二选一）
  --body-file <path>    面向用户的更新摘要 Markdown/文本文件（禁止直接传 RELEASE-NOTES.txt）
  --repo <owner/repo>   GitHub 仓库（默认自动从 origin remote 解析，兜底 June-szmy/PodChat）
  --dry-run             仅校验参数、路径、代理与凭据状态，不发起任何写请求
  -h, --help            显示帮助`);
}

function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      usage();
      process.exit(0);
    } else if (a === '--dry-run') {
      out.dryRun = true;
    } else if (['--tag', '--target', '--name', '--zip', '--body', '--body-file', '--repo'].includes(a)) {
      const val = argv[++i];
      if (val === undefined) throw new Error(`参数 ${a} 缺少值`);
      out[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return out;
}

function readAppVersion() {
  const src = fs.readFileSync(path.join(ROOT, 'apps/server/src/version.ts'), 'utf8');
  const m = /APP_VERSION\s*=\s*'([^']+)'/.exec(src);
  if (!m) throw new Error('无法从 apps/server/src/version.ts 解析 APP_VERSION');
  return m[1];
}

function detectRepo() {
  try {
    const url = execSync('git config --get remote.origin.url', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i.exec(url);
    if (m) return m[1];
  } catch {
    /* ignore */
  }
  return 'June-szmy/PodChat';
}

function detectProxy() {
  for (const key of ['https.proxy', 'http.proxy']) {
    try {
      const val = execSync(`git config --get ${key}`, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (val) return val;
    } catch {
      /* ignore */
    }
  }
  return process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
}

function readGithubToken() {
  const credPath = path.join(os.homedir(), '.git-credentials');
  if (!fs.existsSync(credPath)) return null;
  const lines = fs.readFileSync(credPath, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const line of lines) {
    try {
      const u = new URL(line);
      if (u.hostname === 'github.com' && u.password) return decodeURIComponent(u.password);
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const appVer = readAppVersion();
  const tag = opts.tag || `v${appVer}`;
  const name = opts.name || `PodChat ${tag}`;
  const repoSlug = opts.repo || detectRepo();
  const targetCommit = opts.target || execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  const zipPath = path.resolve(ROOT, opts.zip || path.join('backups', 'release', tag, `podchat-portable-${tag}-win-x64.zip`));
  const zipName = path.basename(zipPath);

  if (!zipName.toLowerCase().endsWith('.zip')) {
    throw new Error(`拒绝上传非 .zip 文件：${zipName}（GitHub Release 仅允许上传单个便携版 zip）`);
  }
  if (!fs.existsSync(zipPath)) {
    throw new Error(`找不到便携包：${zipPath}`);
  }
  const zipSize = fs.statSync(zipPath).size;

  let body = opts.body ?? '';
  if (opts.bodyFile) {
    const bf = path.resolve(ROOT, opts.bodyFile);
    if (path.basename(bf).toUpperCase() === 'RELEASE-NOTES.TXT') {
      throw new Error('禁止直接将 RELEASE-NOTES.txt 传作 GitHub Release 正文，请提供面向用户的更新摘要文件');
    }
    if (!fs.existsSync(bf)) throw new Error(`找不到摘要文件：${bf}`);
    body = fs.readFileSync(bf, 'utf8').trim();
  }
  if (!body) {
    throw new Error('必须通过 --body 或 --body-file 提供面向用户的 Release 更新摘要');
  }
  if (/verify-release\.cmd|SHA256SUMS\.txt\.sig/i.test(body)) {
    throw new Error('Release 正文疑似包含本地验签说明（verify-release.cmd / .sig），请改写为面向用户的纯更新摘要');
  }

  const token = readGithubToken();
  const proxyUrl = detectProxy();

  if (opts.dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      repo: repoSlug,
      tag,
      name,
      targetCommit,
      zipPath,
      zipName,
      zipSize,
      bodyChars: body.length,
      tokenFound: Boolean(token),
      proxy: proxyUrl || 'direct',
    }, null, 2));
    if (!token) process.exit(1);
    return;
  }

  if (!token) throw new Error('未在 ~/.git-credentials 中找到 github.com 凭据');
  // ★ 2026-12-23：经代理上传 80MB zip 时 HTTP/2 会卡成「connection unresponsive」（两次都失败）；
  //   ProxyAgent 强制 allowH2:false 走 HTTP/1.1 后上传成功（v1.17.1 实测）。
  const dispatcher = proxyUrl ? new ProxyAgent({ uri: proxyUrl, allowH2: false }) : undefined;
  const ghFetch = (url, init = {}) =>
    fetch(url, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'PodChat-Release-Script',
        ...(init.headers || {}),
      },
      ...(dispatcher ? { dispatcher } : {}),
    });

  let rel;
  const checkRes = await ghFetch(`https://api.github.com/repos/${repoSlug}/releases/tags/${encodeURIComponent(tag)}`);
  if (checkRes.status === 200) {
    rel = await checkRes.json();
    console.log(`[release] 已存在：${rel.html_url}`);
  } else {
    const createRes = await ghFetch(`https://api.github.com/repos/${repoSlug}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: targetCommit,
        name,
        body,
        draft: false,
        prerelease: false,
      }),
    });
    const txt = await createRes.text();
    if (!createRes.ok) throw new Error(`创建 Release 失败 (${createRes.status}): ${txt.slice(0, 400)}`);
    rel = JSON.parse(txt);
    console.log(`[release] 已创建：${rel.html_url}`);
  }

  const existing = (rel.assets || []).find((a) => a.name === zipName);
  if (existing) {
    console.log(`[release] 附件已存在：${existing.browser_download_url} (${existing.size} B)`);
    return;
  }

  const uploadUrl = rel.upload_url.replace(/\{[^}]*\}/, '') + `?name=${encodeURIComponent(zipName)}`;
  const zipBuf = fs.readFileSync(zipPath);
  console.log(`[release] 上传 ${zipName} (${zipBuf.length} B)...`);
  const upRes = await ghFetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(zipBuf.length),
    },
    body: zipBuf,
  });
  const upTxt = await upRes.text();
  if (!upRes.ok) throw new Error(`上传附件失败 (${upRes.status}): ${upTxt.slice(0, 400)}`);
  const asset = JSON.parse(upTxt);
  console.log(`[release] 上传成功：${asset.browser_download_url} (${asset.size} B)`);
}

main().catch((e) => {
  console.error(`[release] 错误：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
