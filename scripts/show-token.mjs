#!/usr/bin/env node
// 在控制台显示本机 / 远程的带令牌入口（不会打开浏览器）。
// 用法：node scripts/show-token.mjs
//
// 令牌从本机 data 目录的 settings 表读（与运行中的服务同一份库）；
// 不经过 HTTP，所以远程模式的令牌门不会挡它。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(import.meta.dirname, '..');
const rawDataDir = process.env.DATA_DIR || '';
const dataDir = rawDataDir ? (path.isAbsolute(rawDataDir) ? rawDataDir : path.resolve(root, rawDataDir)) : path.join(root, 'data');
const dbPath = path.join(dataDir, 'app.db');

if (!fs.existsSync(dbPath)) {
  console.error(`找不到本机数据库：${dbPath}`);
  process.exit(1);
}

// remote 分支默认 22303（主线 main 是 2333）。data/.runtime.json 是两个 worktree 共用的：
// 只有它写的是 remote 版本时才信它的端口（普通 main 开发跑在 2333，会覆盖这个文件）。
let port = 22303;
try {
  const rt = JSON.parse(fs.readFileSync(path.join(dataDir, '.runtime.json'), 'utf8'));
  if (Number.isInteger(rt?.port) && rt.port > 0 && String(rt?.version ?? '').includes('-remote.')) port = rt.port;
} catch {
  /* 没在跑或运行文件损坏：仍用默认端口 */
}

let token = '';
let remoteOrigin = '';
const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  token = String(db.prepare("SELECT value_plain FROM settings WHERE key = 'lan.token'").get()?.value_plain ?? '');
  const rawRemote = db.prepare("SELECT value_plain FROM settings WHERE key = 'remote.access'").get()?.value_plain;
  if (rawRemote) {
    try {
      const r = JSON.parse(String(rawRemote));
      if (r?.v === 1 && r.enabled === true && typeof r.origin === 'string' && r.origin.startsWith('https://')) remoteOrigin = r.origin;
    } catch {
      /* 坏配置不打印远程入口 */
    }
  }
} finally {
  db.close();
}

if (!token) {
  console.error('settings 里还没有 lan.token（服务还没初始化过？）');
  process.exit(1);
}

console.log('PodChat 访问令牌：');
console.log(token);
console.log('');
console.log('本机入口（带令牌）：');
console.log(`http://127.0.0.1:${port}/#token=${token}`);
if (remoteOrigin) {
  console.log('');
  console.log('远程入口（带令牌）：');
  console.log(`${remoteOrigin}/#token=${token}`);
}
console.log('');
console.log('打开带 #token= 的地址一次，浏览器会把令牌存到 localStorage 并换成 cookie；之后不必再填。');
