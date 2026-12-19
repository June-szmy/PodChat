#!/usr/bin/env node
// 取本机 PodChat 外部通道的 key（v1.5.1）
//
// 为什么要有它：`pk_ext_…` 的明文只在「创建钥匙」那一刻的响应里出现过一次，库里只有 sha256。
// 换个会话 / 换台机器就找不到它，于是又发一把 —— 2026-12-06 的活库里 9 把钥匙就是这么堆起来的
// （2 把活的 + 7 把已撤销，全挂在同一个 agent 上）。
//
// 用法：
//   node scripts/podchat-ext-key.mjs            → 只打前缀与来源（默认，不打明文）
//   node scripts/podchat-ext-key.mjs --print    → 打完整明文
//   node scripts/podchat-ext-key.mjs --json     → { key, prefix, source }
//   node scripts/podchat-ext-key.mjs --check    → 带它调 GET /api/ext/me，验身份
//
// 取值顺序：环境变量 PODCHAT_EXT_KEY（显式覆盖，换机器/换集成用）
//        → <homedir>/.dsh/.credentials.yaml 的 refs.PODCHAT_EXT_KEY
//
// ★ <homedir> 走 os.homedir()：Windows 下它读 USERPROFILE，不读 HOME。
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);

const CRED = path.join(os.homedir(), '.dsh', '.credentials.yaml');
const BASE = (process.env.PODCHAT_BASE || 'http://127.0.0.1:22303').replace(/\/$/, '');

const HELP = `用法：node scripts/podchat-ext-key.mjs [--print | --json | --check]

取本机 PodChat 外部通道的 key。

取值顺序
  1. 环境变量 PODCHAT_EXT_KEY（显式覆盖）
  2. ${CRED} 里的 refs.PODCHAT_EXT_KEY

选项
  （默认）   只打 13 位前缀与来源，不打明文
  --print    打完整明文，供粘贴到 curl / 别的机器的配置里
  --json     输出 { key, prefix, source }
  --check    带这把 key 调 GET /api/ext/me，验身份与通道状态
  --help     这一页

注意
  · 明文不要写进仓库、文档、聊天记录；要新钥匙走设置页「发一把新钥匙」。
  · 同一个 agent 已经有活钥匙时，接口会回 409 EXT_KEY_EXISTS；确实要再发一把得带 force:true。
`;

if (has('--help') || has('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}

function fail(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

function resolveKey() {
  const fromEnv = (process.env.PODCHAT_EXT_KEY || '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env:PODCHAT_EXT_KEY' };

  if (!fs.existsSync(CRED)) {
    fail(
      `没有 PODCHAT_EXT_KEY 环境变量，也找不到 ${CRED}。\n` +
        `先在这个文件里配 refs.PODCHAT_EXT_KEY（或设同名环境变量），值形如 pk_ext_…`,
    );
  }
  const text = fs.readFileSync(CRED, 'utf8');
  const m = text.match(/^\s*PODCHAT_EXT_KEY\s*:\s*(.+?)\s*$/m);
  if (!m) {
    fail(`${CRED} 里没有 refs.PODCHAT_EXT_KEY。先补上，值形如 pk_ext_…`);
  }
  let v = m[1].trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1).trim();
  if (!v.startsWith('pk_ext_')) {
    fail(`${CRED} 里的 PODCHAT_EXT_KEY 不像外部通道 key（应当以 pk_ext_ 开头）。`);
  }
  return { key: v, source: CRED };
}

const { key, source } = resolveKey();
const prefix = key.slice(0, 13);

if (has('--json')) {
  process.stdout.write(`${JSON.stringify({ key, prefix, source }, null, 2)}\n`);
} else if (has('--print')) {
  process.stdout.write(`${key}\n`);
} else {
  process.stdout.write(`前缀：${prefix}…（共 ${key.length} 位）\n来源：${source}\n`);
  process.stdout.write(`要看明文：加 --print（别写进仓库或聊天记录）\n`);
}

if (has('--check')) {
  const res = await fetch(`${BASE}/api/ext/me`, { headers: { Authorization: `Bearer ${key}` } });
  const text = await res.text();
  if (!res.ok) {
    process.stderr.write(`检查失败：HTTP ${res.status} ${text.slice(0, 200)}\n`);
    process.exit(1);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  process.stdout.write(`身份：${JSON.stringify(body?.agent ?? body)}\n`);
  process.stdout.write(`通道：${JSON.stringify(body?.channel ?? {})}\n`);
}