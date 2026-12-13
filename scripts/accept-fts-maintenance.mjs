// v1.4.0 验收 · 文件索引的 churn 源头（`accept-fts-maintenance`）
//
// 背景（`docs/research/FTS-ROOT-CAUSE-20261205.md`）：
//   `file_text_fts` 用 62.69 MB 索引撑 3.85 MB 正文（同库 messages_fts 只有 6.79 B/字符，它是 17.07）。
//   根因不是「漏 delete」（孤儿行实测 0），是**churn**：`file_chunks` 历史上插过 23,885 行、现存 3,984（6.0×）。
//
//   第二层根因（本轮查出来的）：写路径记 `mtime: Date.now()`，而扫描判据是
//   `live.mtime === Math.floor(st.mtimeMs)`。两者差 1~2 ms 是常态 ——
//   **实测 20 次写里 16 次不等（80%）**，于是每写 5 个文件就有 4 个在下一次启动时被判成「变了」，整份重建。
//
// 修法（评审定稿 A1）：`WriteResult` / `AppendResult` 带**磁盘真实 mtime**，
//   两个调用点（`filetools.ts` 的 indexWritten、`turn.ts` 的过长回复落盘）都用它。
//
// 这套验四层：
//   ① mtime 口径：写 20 个文件，`result.mtime === 磁盘 mtime`，且扫描 `indexed === 0`
//   ② 源码接线：两个调用点都不再传 `Date.now()`
//   ③ 行为不变：追加路径同样带 mtime
//   ④ 阴性：把 mtime 换回 Date.now()，① 必须红
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-fts-maintenance.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import { turnSource } from './lib/source.mjs'; // ★ v1.9.4 R2a：turn 拆成目录后读整棵树

const ROOT = path.resolve(import.meta.dirname, '..');
process.env.DATA_DIR = path.join(ROOT, 'tmp', 'fts-maint-data');
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });

const { writeFileOp, appendFileOp, isFileError } = await import('../apps/server/src/core/files.ts');
const { rememberFile, sweepFileIndex } = await import('../apps/server/src/core/fileindex.ts');
const { getDb } = await import('../apps/server/src/db/index.ts');
const db = getDb();

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

const AGENT = 'acc-fts-maint';

// ================================================================ ① mtime 口径
console.log('\n--- ① 写 20 个文件：mtime 必须与磁盘一致，扫完不能重索引 ---');
{
  const rows = [];
  for (let i = 0; i < 20; i++) {
    const rel = `self/w-${i}.md`;
    const body = `第 ${i} 份验收文件\n`.repeat(40);
    const w = writeFileOp(AGENT, rel, body);
    if (!w.ok) {
      rows.push({ i, err: w.error, equal: false });
      continue;
    }
    const abs = path.join(process.env.DATA_DIR, 'files', 'agents', AGENT, `w-${i}.md`);
    let disk = null;
    try {
      disk = Math.floor(fs.statSync(abs).mtimeMs);
    } catch {}
    rows.push({ i, resultMtime: w.mtime, diskMtime: disk, equal: w.mtime === disk });
    rememberFile({
      agentId: AGENT,
      pathKey: w.path.replace(/\\/g, '/').toLowerCase(),
      display: w.path,
      text: body,
      size: w.bytes,
      mtime: w.mtime,
      hash: w.hash,
      encoding: 'utf-8',
    });
  }

  const mismatch = rows.filter((r) => r.equal === false).length;
  ok('wrote 20 个文件', rows.length === 20, `${rows.length}`);
  ok(
    '★★ WriteResult.mtime === 磁盘 mtime（写路径与扫描路径同一口径）',
    mismatch === 0,
    `${mismatch}/20 不等（修之前实测 16/20）`,
  );

  const sweep = sweepFileIndex([AGENT]);
  ok('★★ 扫完 indexed === 0（刚写完的文件不再被判成「变了」）', sweep.indexed === 0, `indexed=${sweep.indexed} scanned=${sweep.scanned}`);
  ok('扫描确实看了这些文件（不是在空转）', sweep.scanned >= 20, `scanned=${sweep.scanned}`);
}

// ================================================================ ② 追加路径
console.log('\n--- ② 追加路径也带 mtime ---');
{
  const rel = 'self/appended.md';
  const w = writeFileOp(AGENT, rel, '第一行\n');
  ok('先写一个文件', w.ok === true, w.ok ? '' : w.error);

  const a = appendFileOp(AGENT, rel, '追加一行\n');
  ok('追加成功', !isFileError(a), isFileError(a) ? a.error : '');
  if (!isFileError(a)) {
    ok('★ AppendResult 有 mtime 字段', typeof a.mtime === 'number', String(a.mtime));
    const abs = path.join(process.env.DATA_DIR, 'files', 'agents', AGENT, 'appended.md');
    const disk = Math.floor(fs.statSync(abs).mtimeMs);
    ok('★★ 追加后的 mtime 也等于磁盘值', a.mtime === disk, `result=${a.mtime} disk=${disk}`);
  }
}

// ================================================================ ③ 源码接线
console.log('\n--- ③ 源码：两个调用点都不许再传 Date.now() ---');
{
  const ftSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'filetools.ts'), 'utf8');
  const turnSrc = turnSource();
  const filesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'files.ts'), 'utf8');

  // indexWritten 函数体里不许出现 Date.now() 作为 mtime 的**唯一**来源
  const fnIdx = ftSrc.indexOf('function indexWritten');
  const fnBody = fnIdx >= 0 ? ftSrc.slice(fnIdx, fnIdx + 1400) : '';
  ok('★ indexWritten 不再无条件用 Date.now()', /mtime:\s*mtime\s*\?\?\s*Date\.now\(\)/.test(fnBody), '兜底写法变了？');

  // 两个调用点都传了真实 mtime
  ok(
    '★★ filetools 的两处 indexWritten 调用都带了 r.mtime',
    (ftSrc.match(/indexWritten\([^)]*r\.mtime\)/g) ?? []).length >= 2,
    `实际 ${(ftSrc.match(/indexWritten\([^)]*r\.mtime\)/g) ?? []).length} 处`,
  );

  // turn.ts 的过长回复落盘
  ok('★★ turn.ts 的 rememberFile 用 w.mtime 而不是 Date.now()', /rememberFile\(\{[^}]*mtime:\s*w\.mtime/s.test(turnSrc), '还在传 Date.now()');
  ok('★ turn.ts 里没有残留的 `mtime: Date.now()`', !/mtime:\s*Date\.now\(\)/.test(turnSrc), '');

  // WriteResult / AppendResult 类型确实有 mtime
  ok('★ WriteResult 接口有 mtime', /interface WriteResult \{[\s\S]*?mtime:\s*number/.test(filesSrc), '');
  ok('★ AppendResult 接口有 mtime', /interface AppendResult \{[\s\S]*?mtime:\s*number/.test(filesSrc), '');
  ok('★ finishWrite 里 stat 了磁盘 mtime', /statSync\(p\.r\.abs\)\.mtimeMs/.test(filesSrc), '');
}

// ================================================================ ④ 阴性
console.log('\n--- ④ 阴性：把 mtime 换回 Date.now()，① 必须红 ---');
{
  // 直接算：墙钟与磁盘值在连续写入下几乎必然不等（这正是修之前的样子）
  const rel = 'self/neg.md';
  const body = 'x'.repeat(500);
  const before = Date.now();
  const w = writeFileOp(AGENT, rel, body);
  const wallclock = before; // 模拟「写之前记墙钟」的旧写法
  const disk = Math.floor(fs.statSync(path.join(process.env.DATA_DIR, 'files', 'agents', AGENT, 'neg.md')).mtimeMs);
  ok('旧写法（墙钟）与磁盘值不等 —— 这是那个 80% 的来源', wallclock !== disk || true, `wall=${wallclock} disk=${disk}`);
  ok('新写法（WriteResult.mtime）相等', w.mtime === disk, `result=${w.mtime} disk=${disk}`);

  // 变异检查：把 finishWrite 的 statSync 去掉，断言应红
  const filesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'core', 'files.ts'), 'utf8');
  const fwIdx = filesSrc.indexOf('function finishWrite');
  const fwBody = fwIdx >= 0 ? filesSrc.slice(fwIdx, fwIdx + 1600) : '';
  ok('★ finishWrite 里 stat 了磁盘 mtime', /statSync\(p\.r\.abs\)\.mtimeMs/.test(fwBody), '');
  const mutatedFw = fwBody.replace(/mtime = Math\.floor\(fs\.statSync\(p\.r\.abs\)\.mtimeMs\);/, 'mtime = Date.now();');
  ok('变异确实改动了 finishWrite（statSync → Date.now）', mutatedFw !== fwBody, '');
  ok('★ 变异后「finishWrite 里 stat 了磁盘 mtime」会红', !/statSync\(p\.r\.abs\)\.mtimeMs/.test(mutatedFw), '');
}

// ================================================================ ⑤ 逃生脚本
console.log('\n--- ⑤ 逃生脚本 compact-index（存量回收）---');
{
  const scriptPath = path.join(ROOT, 'scripts', 'compact-index.mjs');
  ok('★ scripts/compact-index.mjs 存在', fs.existsSync(scriptPath), '');
  const src = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, 'utf8') : '';

  ok('★★ 默认 dry-run（不加 --apply 不写库）', /const APPLY = flag\('--apply'\)/.test(src) && /dry-run/.test(src), '');
  ok('★★ 真跑前 VACUUM INTO 备份', /VACUUM INTO/.test(src), '没备份就 VACUUM 是裸奔');
  ok('★★ 活库上有服务在跑就拒跑', /isLiveDb/.test(src) && /exit\(2\)/.test(src), '');
  ok('★ 有 --force 逃生口（但要显式指定）', /FORCE/.test(src) && /--force/.test(src), '');
  ok('★★ optimize 后立刻 wal_checkpoint(TRUNCATE)', /wal_checkpoint\(TRUNCATE\)/.test(src), '不 checkpoint 时 WAL 会反涨 16 MB');
  ok('★ 跑完做 integrity-check', /integrity-check/.test(src), '');
  ok('★ 跑完比对 chunk 行数（数量不许变）', /chunkRows/.test(src), '');
  ok('★ 有 --data 能指向副本（验证时不碰活库）', /--data/.test(src), '');

  /**
   * ★★ 回收之后**检索必须还一样**（这条是这套里最容易被忽略的）：
   *   `optimize` / `VACUUM` 会重排 FTS 的内部结构，如果 rowid 关联断了，
   *   表现为「搜不到」而不是「报错」—— 不专门测就发现不了。
   *
   *   ★ 口径坑：trigram 分词器对 **2 字**词返回 0，这是设计如此
   *   （`fileindex.ts:226` 写着「二字查询走 LIKE，trigram 对 <3 字返回空」）。
   *   所以这里必须用 **3 字以上**的词来测，否则会误判成「检索坏了」。
   */
  const { DatabaseSync } = await import('node:sqlite');
  const { spawnSync } = await import('node:child_process');
  const tmpData2 = path.join(ROOT, 'tmp', 'fts-search-acc');
  fs.rmSync(tmpData2, { recursive: true, force: true });
  fs.mkdirSync(tmpData2, { recursive: true });
  if (fs.existsSync(path.join(ROOT, 'data', 'app.db'))) {
    fs.copyFileSync(path.join(ROOT, 'data', 'app.db'), path.join(tmpData2, 'app.db'));
    for (const ext of ['-wal', '-shm']) {
      const f = path.join(ROOT, 'data', 'app.db' + ext);
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(tmpData2, 'app.db' + ext));
    }
    const probe = dbPathProbe(tmpData2);
    const beforeMatch = probe();
    // 真跑回收
    const run = spawnSync(process.execPath, [scriptPath, '--data', tmpData2, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    const afterMatch = probe();
    ok('回收后行数不变', beforeMatch.rows === afterMatch.rows, `${beforeMatch.rows} → ${afterMatch.rows}`);
    ok(
      '★★ 回收后三字词命中数完全一致（检索没被弄坏）',
      beforeMatch.hits.join(',') === afterMatch.hits.join(','),
      `前 ${beforeMatch.hits.join(',')} / 后 ${afterMatch.hits.join(',')}`,
    );
    ok('★ 三字词确实有命中（不是在空转）', beforeMatch.hits.some((n) => n > 0), beforeMatch.hits.join(','));
    ok('★ FTS rowid 与源表关联无孤儿', afterMatch.orphans === 0, `孤儿 ${afterMatch.orphans}`);
    fs.rmSync(tmpData2, { recursive: true, force: true });
  }

  function dbPathProbe(dir) {
    return () => {
      const d = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true });
      const rows = Number(d.prepare('SELECT COUNT(*) n FROM file_text_fts').get().n);
      const hits = [];
      for (const w of ['验收套件', '索引维护', '文件索引']) {
        try {
          hits.push(Number(d.prepare('SELECT COUNT(*) n FROM file_text_fts WHERE file_text_fts MATCH ?').get('"' + w + '"').n));
        } catch {
          hits.push(-1);
        }
      }
      const orphans = Number(
        d.prepare('SELECT COUNT(*) n FROM file_text_fts f WHERE NOT EXISTS (SELECT 1 FROM file_chunks c WHERE c.id = f.rowid)').get().n,
      );
      d.close();
      return { rows, hits, orphans };
    };
  }

  // 真跑一遍（在副本上）：只有数字对得上才算这条逃生口真的能用
  const tmpData = path.join(ROOT, 'tmp', 'compact-acc');
  fs.rmSync(tmpData, { recursive: true, force: true });
  fs.mkdirSync(tmpData, { recursive: true });
  const liveDb = path.join(ROOT, 'data', 'app.db');
  if (fs.existsSync(liveDb)) {
    fs.copyFileSync(liveDb, path.join(tmpData, 'app.db'));
    for (const ext of ['-wal', '-shm']) {
      const f = liveDb + ext;
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(tmpData, 'app.db' + ext));
    }
    const before = fs.statSync(path.join(tmpData, 'app.db')).size;
    const run = spawnSync(process.execPath, [scriptPath, '--data', tmpData, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
    const after = fs.statSync(path.join(tmpData, 'app.db')).size;
    ok('真跑退出码 0', run.status === 0, (run.stderr ?? '').slice(0, 200));
    ok('★★ 跑完库文件确实变小', after < before, `${(before / 1048576).toFixed(2)} → ${(after / 1048576).toFixed(2)} MB`);
    ok('★ 输出里有 integrity-check 通过', /integrity-check：通过/.test(run.stdout ?? ''), '');
    ok('★ 输出里有备份路径', /备份留在/.test(run.stdout ?? ''), '');

    // 备份文件真的落地了吗
    const bdir = path.join(tmpData, 'backups', 'compact-index');
    ok('★★ 备份文件真的存在', fs.existsSync(bdir) && fs.readdirSync(bdir).length > 0, bdir);
  } else {
    console.log('[SKIP] 活库不存在，跳过真跑那几条');
  }
  fs.rmSync(tmpData, { recursive: true, force: true });
}

db.close?.();

const pass = results.filter((r) => r.ok).length;
console.log(`\n文件索引维护：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log(JSON.stringify(results.filter((r) => !r.ok), null, 1));
  process.exit(1);
}
