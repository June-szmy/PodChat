// podchat 打包备份脚本
// 用法：
//   node scripts/backup.mjs                 # 源码快照（排除 node_modules/.npm-cache/tmp/dist）+ 数据（剥密钥）
//   node scripts/backup.mjs --with-deps     # 连 node_modules 一起打（可离线还原）
//   node scripts/backup.mjs --with-data     # 连 data/*.db 一起打（含密文密钥，慎用）
//   node scripts/backup.mjs --out <dir>     # 指定输出目录，默认 <project>/backups
//   node scripts/backup.mjs --keep 5        # 只保留最近 N 个（默认 10）
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const WITH_DEPS = has('--with-deps');
const WITH_DATA = has('--with-data');
const OUT_DIR = path.resolve(val('--out', path.join(ROOT, 'backups')));
const KEEP = Number(val('--keep', '10')) || 10;

// 一律排除的目录（可重生成 / 体积大 / 是缓存）
const ALWAYS_SKIP_DIRS = new Set(['.git', '.npm-cache', 'backups']);
const SKIP_DIRS = WITH_DEPS
  ? new Set([...ALWAYS_SKIP_DIRS, 'tmp', '.vite', '.turbo'])
  : new Set([...ALWAYS_SKIP_DIRS, 'node_modules', 'tmp', 'dist', '.vite', '.turbo']);

// data/ 默认只带走非 sqlite 的资产（avatars / blobs / exports 里的头像原图等），库文件剥掉
const DATA_SKIP_EXT = new Set(['.db', '.db-wal', '.db-shm', '.db-journal', '.key', '.masterkey']);

function isSkipped(relPath) {
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => SKIP_DIRS.has(p))) return true;
  const base = parts[parts.length - 1];
  const ext = path.extname(base).toLowerCase();
  if (!WITH_DATA && parts[0] === 'data' && DATA_SKIP_EXT.has(ext)) return true;
  if (!WITH_DATA && ext === '.key') return true;
  return false;
}

async function* walk(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full);
    if (isSkipped(rel)) continue;
    if (e.isDirectory()) {
      yield* walk(full, base);
    } else if (e.isFile()) {
      yield { full, rel };
    }
  }
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

// 极简 zip（store 无压缩即可？这里是 deflate），用 node 内置 zlib
const zlib = await import('node:zlib');

function crc32(buf) {
  if (!crc32.table) {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    crc32.table = t;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crc32.table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function dosTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

async function addEntry(out, name, buf, mtime) {
  const nameBuf = Buffer.from(name, 'utf8');
  const crc = crc32(buf);
  const deflated = zlib.deflateRawSync(buf, { level: 9 });
  const useDeflate = deflated.length < buf.length;
  const data = useDeflate ? deflated : buf;
  const method = useDeflate ? 8 : 0;

  const { time, date } = dosTime(mtime);
  const offset = out.offset;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(buf.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  out.stream.write(local);
  out.stream.write(nameBuf);
  out.stream.write(data);
  out.offset += local.length + nameBuf.length + data.length;

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(buf.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(offset, 42);

  out.central.push(Buffer.concat([central, nameBuf]));
  out.count += 1;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const prefix = path.basename(ROOT);
  const zipPath = path.join(OUT_DIR, `${prefix}-${stamp()}.zip`);
  const rootName = `${prefix}/`;
  const stream = createWriteStream(zipPath);
  const out = { stream, central: [], offset: 0, count: 0 };

  let files = 0;
  let bytes = 0;
  const skipped = [];
  for await (const f of walk(ROOT)) {
    const st = await stat(f.full);
    if (st.size > 200 * 1024 * 1024) {
      skipped.push(`${f.rel} (>200MB)`);
      continue;
    }
    const buf = await (await import('node:fs/promises')).readFile(f.full);
    await addEntry(out, rootName + f.rel.split(path.sep).join('/'), buf, st.mtime);
    files += 1;
    bytes += st.size;
  }

  // manifest
  const manifest = [
    `# podchat backup`,
    `project: ${prefix}`,
    `created: ${new Date().toISOString()}`,
    `host: ${process.env.COMPUTERNAME || 'unknown'} / node ${process.version}`,
    `withDeps: ${WITH_DEPS}`,
    `withData: ${WITH_DATA}`,
    `files: ${files}`,
    `sourceBytes: ${bytes}`,
    `skipped: ${skipped.length ? skipped.join(', ') : '(none)'}`,
    ``,
  ].join('\n');
  await addEntry(out, `${rootName}BACKUP-MANIFEST.txt`, Buffer.from(manifest, 'utf8'), new Date());

  const centralBuf = Buffer.concat(out.central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(out.count, 8);
  end.writeUInt16LE(out.count, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(out.offset, 16);
  end.writeUInt16LE(0, 20);

  await new Promise((res, rej) => {
    out.stream.end(Buffer.concat([centralBuf, end]), (e) => (e ? rej(e) : res()));
  });
  await new Promise((r) => out.stream.on('close', r));

  const size = (await stat(zipPath)).size;
  console.log(JSON.stringify({ zipPath, files: out.count, sourceBytes: bytes, zipBytes: size, withDeps: WITH_DEPS, withData: WITH_DATA }, null, 2));

  // 轮转
  const list = (await readdir(OUT_DIR))
    .filter((n) => n.startsWith(`${prefix}-`) && n.endsWith('.zip'))
    .sort()
    .reverse();
  for (const old of list.slice(KEEP)) {
    await rm(path.join(OUT_DIR, old), { force: true });
    console.log(`rotated: ${old}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
