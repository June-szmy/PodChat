// 给 PodChat 便携包做发布签名（不用买证书的那条路）
//
// 干的事：
//   ① 对 zip 算 SHA256，写进 SHA256SUMS.txt（UTF-8，无 BOM，coreutils 格式）
//   ② 用 ed25519 私钥给 SHA256SUMS.txt 签一个 detached signature（.sig）
//   ③ 把公钥、allowed_signers、一键校验脚本（verify-release.cmd/.ps1）和发布说明凑齐
//   ④ 全部落在 backups/release/<版本>/ 里，整目录上传就行
//
// 为什么签清单不签 zip：
//   ① 清单是 ASCII 名、几十字节，签和验都轻；以后发布多个文件也只签这一份；
//   ② sha256 已经覆盖 zip 本身，验清单时顺带就把 zip 验了；
//   ③ Windows 上 ssh-keygen 处理不了含中文的参数路径，清单能彻底避开这个雷
//      （包名从 v0.22 起也改成纯英文 podchat-portable-v…-win-x64.zip 了）。
//
// 为什么不用 signtool：
//   Authenticode 不认 .cmd / .mjs，包里咱们自己写的入口恰好就是这两种；
//   真要让 SmartScreen 认，得买代码签名证书 + 把入口改写成 exe —— 那是另一条路。
//
// 用法：
//   node scripts/release-sign.mjs                    # 找 backups 里最新的便携包
//   node scripts/release-sign.mjs --zip <路径>
//   node scripts/release-sign.mjs --key <私钥>       # 默认 %USERPROFILE%\.ssh\podchat-release
//   node scripts/release-sign.mjs --init-key         # 头一次：生成发布私钥（无口令）
//   node scripts/release-sign.mjs --out backups\release\v0.21.9
//   node scripts/release-sign.mjs --no-copy-zip      # 发布目录里不放 zip 副本
//   node scripts/release-sign.mjs --author 知鱼      # 署名（默认从 CHANGELOG 头部读取）
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const argOf = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};

/** ★ 必须叫这个名字：校验脚本里的 -I 和 -n 都写死了它 */
const IDENTITY = 'podchat-release';
const NAMESPACE = 'podchat-release';
const KEY = argOf('--key', path.join(os.homedir(), '.ssh', 'podchat-release'));

function step(msg) {
  console.log(`[sign] ${msg}`);
}
function fail(msg, hint) {
  console.error(`\n[sign] ✗ ${msg}`);
  if (hint) console.error(`       ${hint}`);
  process.exit(1);
}

/** ssh-keygen：优先 PATH，其次 Windows 自带位置 */
function findSshKeygen() {
  const probe = spawnSync('ssh-keygen', ['-V'], { encoding: 'utf8' });
  if (probe.error === undefined && probe.status !== null) {
    const which = spawnSync('where', ['ssh-keygen'], { encoding: 'utf8' });
    const first = String(which.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first) return first;
  }
  const win = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe');
  if (fs.existsSync(win)) return win;
  return null;
}

/** 参数里出现非 ASCII 路径时 ssh-keygen 会打不开文件（Windows OpenSSH 8.x 的毛病） */
function assertAscii(p, what) {
  if (/[^\x00-\x7F]/.test(p)) {
    fail(`${what}路径里有中文，ssh-keygen 处理不了`, `${p} —— 把私钥/输出目录挪到纯英文路径再跑`);
  }
}

const ssh = findSshKeygen();
if (!ssh) fail('找不到 ssh-keygen', 'Windows 10 1809+ 自带：设置 → 应用 → 可选功能 → OpenSSH 客户端');

// ---------------------------------------------------------------- 私钥

if (flag('--init-key')) {
  if (fs.existsSync(KEY)) fail(`私钥已经存在：${KEY}`, '要换新钥匙先手动删掉（删了旧签名就验不过了，慎重）');
  assertAscii(KEY, '私钥');
  fs.mkdirSync(path.dirname(KEY), { recursive: true });
  step(`生成发布私钥（ed25519，无口令）：${KEY}`);
  // ★ Node 的 spawnSync 传空字符串会变成 `""`，正好是 ssh-keygen 要的「空口令」
  const g = spawnSync(ssh, ['-t', 'ed25519', '-f', KEY, '-N', '', '-C', `${IDENTITY} (June)`], { encoding: 'utf8' });
  if (g.status !== 0) fail('私钥生成失败', String(g.stderr ?? '').slice(0, 400));
  step('私钥生成好了。★ 它在本机就是「发布者身份」，别传给别人、别丢；丢了以后新包验签都过不了。');
}

if (!fs.existsSync(KEY)) {
  fail(`没有发布私钥：${KEY}`, '头一次先跑：node scripts/release-sign.mjs --init-key');
}
assertAscii(KEY, '私钥');

// ---------------------------------------------------------------- 找 zip

function latestZip() {
  const dir = path.join(ROOT, 'backups');
  if (!fs.existsSync(dir)) return null;
  const zips = fs
    .readdirSync(dir)
    .filter((n) => /^podchat-(?:便携-|portable-)?v[0-9][^-]*-win-x64\.zip$/i.test(n))
    .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return zips[0] ? path.join(dir, zips[0].n) : null;
}

const zipPath = argOf('--zip', latestZip());
if (!zipPath) fail('找不到便携包', '先跑 node scripts/pack-portable.mjs，或用 --zip 指定');
if (!fs.existsSync(zipPath)) fail(`zip 不存在：${zipPath}`);
const zipName = path.basename(zipPath);
const m = zipName.match(/^podchat-(?:便携-|portable-)?(v[0-9][^-]*)-win-x64\.zip$/i);
if (!m) fail(`认不出包名里的版本：${zipName}`, '期望 podchat-portable-v0.21.9-win-x64.zip（旧的 podchat-便携-v… 也认）');
const ver = m[1];

// ---------------------------------------------------------------- 输出目录

const outDir = argOf('--out', path.join(ROOT, 'backups', 'release', ver));
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
step(`输出目录：${path.relative(ROOT, outDir)}`);

/** 找一个纯 ASCII 的临时目录（项目/输出目录万一在中文路径下，签名得挪出去做） */
function asciiScratch() {
  const cands = [os.tmpdir(), path.join(process.env.PUBLIC ?? 'C:\\Users\\Public', 'podchat-sign')];
  for (const c of cands) {
    if (!c || /[^\x00-\x7F]/.test(c)) continue;
    try {
      const d = path.join(c, `podchat-sign-${Date.now()}`);
      fs.mkdirSync(d, { recursive: true });
      return d;
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

// ---------------------------------------------------------------- 算哈希

step('算 SHA256…');
const hash = crypto.createHash('sha256');
hash.update(fs.readFileSync(zipPath));
const sha = hash.digest('hex');
const bytes = fs.statSync(zipPath).size;

// ★ 无 BOM：第一行第一个字符必须就是哈希，否则解析脚本和 coreutils 都会犯迷糊
const sums = `${sha}  ${zipName}\n`;
fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), sums, 'utf8');
step(`${zipName}`);
step(`  ${(bytes / 1024 / 1024).toFixed(1)} MB  sha256=${sha}`);

// ★ 把 zip 也放进发布目录：这样「一个目录 = 要传的东西」，对方解压后
//   双击目录里的 verify-release.cmd 就能验，不用自己把 zip 挪过来。
if (!flag('--no-copy-zip')) {
  fs.copyFileSync(zipPath, path.join(outDir, zipName));
  step('zip 已复制进发布目录');
}

// ---------------------------------------------------------------- 签名

step('签名 SHA256SUMS.txt…');
// ★ Windows 的 ssh-keygen 打不开含中文的参数路径：输出目录要是有中文，
//   就把清单挪到 ASCII 临时目录里签，签完把 .sig 挪回来。
const needsScratch = /[^\x00-\x7F]/.test(outDir);
let sigDir = outDir;
let scratch = null;
if (needsScratch) {
  scratch = asciiScratch();
  if (!scratch) fail('输出目录含中文，又找不到可写的 ASCII 临时目录', `把 --out 指到纯英文路径，或清理 TMP：${outDir}`);
  sigDir = scratch;
  fs.copyFileSync(path.join(outDir, 'SHA256SUMS.txt'), path.join(scratch, 'SHA256SUMS.txt'));
}

const s = spawnSync(ssh, ['-Y', 'sign', '-f', KEY, '-n', NAMESPACE, 'SHA256SUMS.txt'], {
  cwd: sigDir,
  encoding: 'utf8',
});
if (scratch) {
  const sigSrc = path.join(scratch, 'SHA256SUMS.txt.sig');
  if (fs.existsSync(sigSrc)) fs.copyFileSync(sigSrc, path.join(outDir, 'SHA256SUMS.txt.sig'));
  fs.rmSync(scratch, { recursive: true, force: true });
}
if (s.status !== 0) fail('签名失败', String(s.stderr ?? '').slice(0, 400));
if (!fs.existsSync(path.join(outDir, 'SHA256SUMS.txt.sig'))) fail('签名命令返回成功但没产出 .sig');
const sigSize = fs.statSync(path.join(outDir, 'SHA256SUMS.txt.sig')).size;
step(`.sig ${sigSize} 字节`);

// ---------------------------------------------------------------- 公钥 + 校验脚本

const pubSrc = `${KEY}.pub`;
if (!fs.existsSync(pubSrc)) fail(`找不到公钥：${pubSrc}`);
const pub = fs.readFileSync(pubSrc, 'utf8').trim();
const parts = pub.split(/\s+/);
if (parts.length < 2) fail(`公钥格式不对：${pubSrc}`);

fs.copyFileSync(pubSrc, path.join(outDir, `${IDENTITY}.pub`));
// allowed_signers：ssh-keygen -Y verify 拿它认「哪个公钥算 podchat-release」
fs.writeFileSync(path.join(outDir, 'allowed_signers'), `${IDENTITY} ${parts[0]} ${parts[1]}\n`, 'utf8');

const PORTABLE = path.join(ROOT, 'scripts', 'portable');
for (const f of ['verify-release.ps1', 'verify-release.cmd']) {
  if (!fs.existsSync(path.join(PORTABLE, f))) fail(`缺模板：scripts/portable/${f}`);
  fs.copyFileSync(path.join(PORTABLE, f), path.join(outDir, f));
}
step('公钥 / allowed_signers / 校验脚本 已就位');

// ---------------------------------------------------------------- 发布说明

const fp = spawnSync(ssh, ['-l', '-f', path.join(outDir, `${IDENTITY}.pub`)], { encoding: 'utf8' });
const fingerprint = String(fp.stdout ?? '').trim();

function resolveAuthor(versionTag) {
  const explicit = argOf('--author', '').trim();
  if (explicit) return explicit;
  const changelog = path.join(ROOT, 'docs', 'changelogs', `CHANGELOG-${versionTag}.md`);
  if (fs.existsSync(changelog)) {
    const head = fs.readFileSync(changelog, 'utf8').split(/\r?\n/).slice(0, 15).join('\n');
    const m = head.match(/\bby\s+([^\s·•（）()，,。;；]+)/i);
    if (m?.[1]) return m[1].trim();
  }
  return '';
}

const author = resolveAuthor(ver);
const notesLines = [
  /**
   * ★ 2026-12-02：日期用**本地时区**，别用 `toISOString()`。
   *   北京时间凌晨发版时 UTC 还停在前一天，发布说明会写成「12-01」。
   */
  `PodChat 便携版 ${ver}（${(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })()}）`,
  '',
  `文件：${zipName}`,
  `大小：${(bytes / 1024 / 1024).toFixed(1)} MB`,
  `SHA256：${sha}`,
  '',
  `签名：SHA256SUMS.txt.sig（SSH ed25519，identity=${IDENTITY}）`,
  `公钥指纹：${fingerprint || '（见 ' + IDENTITY + '.pub）'}`,
  '',
  '怎么验：',
  '  1. 把 zip 和这四个文件放同一个目录：',
  '     SHA256SUMS.txt / SHA256SUMS.txt.sig / allowed_signers / verify-release.cmd',
  '  2. 双击 verify-release.cmd',
  '  3. 看到「结论：全部通过」就能用；提示签名或哈希不对就别用',
  '',
  '没有 ssh-keygen 的老系统：拿发布页上的 SHA256 跟 `Get-FileHash 包.zip` 对一下，',
  '只验完整性，不验「谁发的」。',
  '',
  `这一版改了什么：见同目录 UPDATE-NOTES-${ver}.txt（包里也有一份）。`,
];
if (author) notesLines.push('', `— by ${author}`);
const notes = notesLines.join('\r\n');
fs.writeFileSync(path.join(outDir, 'RELEASE-NOTES.txt'), notes, 'utf8');

/**
 * ★ v0.21.15：发布目录里**也要**放一份更新记录（用户从发布页下载时就看这个，
 *   不用先解压）。内容仍由 `make-update-notes.mjs` 从 changelog 抽，不手抄。
 */
try {
  const noteArgs = [path.join(ROOT, 'scripts', 'make-update-notes.mjs'), '--ver', ver, '--out', outDir];
  if (author) noteArgs.push('--author', author);
  const r = spawnSync(process.execPath, noteArgs, { encoding: 'utf8' });
  if (r.status === 0) step(`更新记录：${String(r.stdout).trim()}`);
  else step(`更新记录没生成（不阻塞）：${String(r.stderr ?? '').trim().slice(0, 160)}`);
} catch {
  step('更新记录没生成（不阻塞）');
}

// ---------------------------------------------------------------- 收尾

console.log('');
console.log('='.repeat(64));
console.log(`  ✓ 发布目录：${path.relative(ROOT, outDir)}`);
for (const f of fs.readdirSync(outDir).sort()) {
  const st = fs.statSync(path.join(outDir, f));
  console.log(`    ${f.padEnd(26)} ${String(st.size).padStart(9)} B`);
}
console.log('='.repeat(64));
console.log('  接下来：整个目录传发布页就行（zip 已经在里面）；');
console.log('  对方下载后双击 verify-release.cmd 验签名 + 哈希。');
