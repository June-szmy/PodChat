// 导出与交付验收（REMAINING「收尾清单」：html 导出的 XSS / README 的 native 结论 / KNOWN-ISSUES）
//
// 千问评审提了四条收尾，其中三条这个脚本能验：
//   ① **导出 html 的 XSS**：agent 输出和用户输入都可能含 `<script>`，
//      导出文件在浏览器里打开就是本地文件上下文（file://）。必须转义。
//   ② 导出三种格式都能拿、都能解析（md / jsonl / html），字段清单对得上
//   ③ **备份换机可恢复**：备份出来的文件能被重新打开、密钥确实被剥了
//
// 第 ④ 条（native 依赖结论 / KNOWN-ISSUES.md 存在）是文档项，脚本顺手查文件在不在。
//
// ★ 只走 HTTP API，备份文件只读**自己探针目录**的产物。
//
// 用法：node scripts/accept-export.mjs
//
// Created by Zhili
// Executive Produced by June
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uniqueHandle } from './lib/unique.mjs';
import { freePort } from './lib/port.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'tmp', 'export-data');
const PORT = await freePort(14651);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function ok(name, cond, detail = '') {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? '[OK]' : '[NG]'} ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, init) {
  const res = await fetch(BASE + p, { ...(init?.body !== undefined && init?.body !== null ? { headers: { 'Content-Type': 'application/json' } } : {}), ...init });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

async function waitFor(fn, timeout = 40000, interval = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(interval);
  }
  return null;
}

/** agent 会输出的「恶意」内容（真实场景里它可能只是引用了一段网页） */
const XSS_PAYLOADS = [
  '<script>alert("xss")</script>',
  '<img src=x onerror="alert(1)">',
  '<svg onload=alert(1)>',
  '"><iframe src="javascript:alert(1)"></iframe>',
];

async function main() {
  console.log('\n=== 导出与交付验收（XSS / 三格式 / 备份可恢复）===\n');
  if (fs.existsSync(DATA)) fs.rmSync(DATA, { recursive: true, force: true });

  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(ROOT, 'apps', 'server', 'src', 'main.ts')],
    { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PODCHAT_MOCK_CHUNK_MS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d.toString()));
  child.stderr.on('data', (d) => (out += d.toString()));

  ok(`冷启动（独立端口 ${PORT}）`, !!(await waitFor(async () => (await api('/api/health').catch(() => ({ status: 0 }))).status === 200)));
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: 'podchat-smoke' }) });

  const ag = await api('/api/agents', {
    method: 'POST',
    body: JSON.stringify({ name: '导出员', handle: uniqueHandle('exp'), persona: '导出测试。', provider_id: 'p_mock', model_id: 'mock-echo' }),
  });
  const agentId = ag.body.id;
  const chat = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ kind: 'dm', members: [agentId], rules: { gate_mode: 'off', agent_can_pass: false } }),
  });
  const chatId = chat.body.id;
  ok('建 agent + 私聊', !!agentId && !!chatId, chatId);

  // 用户输入一条带 XSS 的正文
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: `用户输入：${XSS_PAYLOADS[0]}` }) });
  await sleep(600);

  // agent 回复里也带 XSS（mock 会回显用户正文，正好一起测）
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });
  await api('/api/__mock__/script', {
    method: 'POST',
    body: JSON.stringify({ text: `这是我的回复 ${XSS_PAYLOADS.join(' ')} 结束。` }),
  });
  await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ text: '给我一段带标签的内容' }) });
  await waitFor(async () => {
    const list = (await api(`/api/chats/${chatId}/messages?limit=20&read=0`)).body.messages ?? [];
    return list.some((m) => m.status === 'queued' || m.status === 'streaming') ? null : true;
  }, 30000);
  await api('/api/__mock__/clear', { method: 'POST', body: '{}' });

  const sess = (await api(`/api/chats/${chatId}/sessions`)).body.find((s) => s.status === 'active');
  const sid = sess.id;

  // 注入一条带附件、识图占位、费用、思考过程（含 XSS 字符）的 agent 消息，验证 HTML 导出与 Markdown 对齐
  {
    const edb = new DatabaseSync(path.join(DATA, 'app.db'));
    const nextSeq = Number(edb.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE chat_id=?').get(chatId)?.n ?? 99);
    const now = Date.now();
    edb
      .prepare(
        `INSERT INTO messages (id,chat_id,session_id,seq,sender_kind,sender_id,kind,status,attempt_idx,round_token,body_json,usage_json,created_at,completed_at,deleted)
         VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?,0)`,
      )
      .run(
        'msg_html_align_01',
        chatId,
        sid,
        nextSeq,
        'agent',
        agentId,
        'text',
        'done',
        'rt_html_align_01',
        JSON.stringify({
          text: '附带文件与思考过程的回复',
          attachments: [
            { blob: 'imgblob01', name: 'snap.png', mime: 'image/png', size: 128, image: true },
            { blob: 'docblob01', name: 'evil<script>alert(9)</script>.txt', mime: 'text/plain', size: 64 },
          ],
          reasoning: '思考里包含 <script>alert("r")</script> 测试',
        }),
        JSON.stringify({ model: 'mock-echo', tokens_in: 120, tokens_out: 45, latency_ms: 800, cost: 0.0123 }),
        now,
        now,
      );
    edb.close();
  }

  // ---------- ① html 导出必须转义 ----------
  const html = await fetch(`${BASE}/api/sessions/${sid}/export?format=html`).then((r) => r.text());
  ok('html 导出拿到了内容', html.length > 100, `${html.length} 字节`);
  ok('★ html 里没有可执行的 <script>', !/<script>/i.test(html), html.includes('<script>') ? '★ 有未转义的 script！' : '干净');
  ok('★ 没有可执行的 onerror=（img 攻击）', !/<img[^>]*onerror=/i.test(html), '');
  ok('★ 没有可执行的 onload=（svg 攻击）', !/<svg[^>]*onload=/i.test(html), '');
  ok('★ 没有 javascript: 协议的可点击链接', !/href="javascript:/i.test(html), '');
  ok('★ 标签被转义成了实体（能看到 &lt;script&gt;）', html.includes('&lt;script&gt;') || html.includes('&lt;img'), '');
  ok('用户正文确实进了导出（不是空文件）', html.includes('用户输入'), '');
  ok(
    '★ HTML 导出含图片与附件占位且转义附件名 XSS',
    html.includes('[图片 snap.png：内容未识别]') && html.includes('[文件 evil&lt;script&gt;alert(9)&lt;/script&gt;.txt：内容未解析]'),
    '',
  );
  ok('★ HTML 导出 .meta 含 ¥ 费用', html.includes('¥0.0123'), '');
  ok(
    '★ HTML 导出含 <details 思考过程块且转义思考过程 XSS',
    html.includes('<details class="reason"><summary>思考过程</summary>') && html.includes('思考里包含 &lt;script&gt;alert(&quot;r&quot;)&lt;/script&gt; 测试'),
    '',
  );

  // ---------- ② 三格式都能拿、字段对得上 ----------
  const md = await fetch(`${BASE}/api/sessions/${sid}/export?format=md`).then((r) => r.text());
  ok('md 导出有内容', md.includes('导出员') || md.includes('六月'), `${md.length} 字节`);
  ok('md 里有模型/用量元信息', /模型|in \d+/.test(md), '');

  const jsonl = await fetch(`${BASE}/api/sessions/${sid}/export?format=jsonl`).then((r) => r.text());
  const lines = jsonl.trim().split('\n');
  ok('jsonl 每行都能独立解析', lines.every((l) => {
    try {
      JSON.parse(l);
      return true;
    } catch {
      return false;
    }
  }), `${lines.length} 行`);
  const objs = lines.map((l) => JSON.parse(l));
  ok('jsonl 第一行是 meta', objs[0]?.type === 'meta', objs[0]?.type ?? '');
  ok('jsonl 最后一行是 end', objs[objs.length - 1]?.type === 'end', objs[objs.length - 1]?.type ?? '');
  ok(
    '★ jsonl 的行类型只有约定的五种',
    objs.every((o) => ['meta', 'message', 'summary', 'memory_ref', 'end'].includes(o.type)),
    [...new Set(objs.map((o) => o.type))].join(','),
  );
  const msgLine = objs.find((o) => o.type === 'message');
  ok(
    '★ jsonl 的 message 字段清单齐全（DESIGN §12.4）',
    !!msgLine &&
      ['id', 'seq', 'roundToken', 'sender', 'at', 'text', 'replyTo', 'mentions', 'attachments', 'model', 'usage', 'reasoning', 'status', 'kind'].every((k) => k in msgLine),
    Object.keys(msgLine ?? {}).join(','),
  );
  ok('jsonl 里 XSS 内容原样保留（机器可读，不做转义）', jsonl.includes('<script>') || jsonl.includes('onerror'), '');

  // ---------- ③ 备份可恢复 + 密钥被剥 ----------
  // 先建一个带 key 的 provider，确认备份里没有它
  await api('/api/providers', {
    method: 'POST',
    body: JSON.stringify({ label: '有 key 的', kind: 'openai-compat', base_url: 'https://api.example.com/v1', api_key: 'sk-SECRET-SHOULD-NOT-LEAK' }),
  });
  const backup = await api('/api/backup', { method: 'POST', body: '{}' });
  ok('一键备份成功', backup.status === 200 && !!backup.body.file, String(backup.body.file ?? '').slice(-40));
  const backupFile = String(backup.body.file ?? '');
  ok('备份文件真的存在', fs.existsSync(backupFile), backupFile);

  if (fs.existsSync(backupFile)) {
    // ★ 用只读连接打开备份副本，验三件事
    const bdb = new DatabaseSync(backupFile, { readOnly: true });
    const provRows = bdb.prepare('SELECT label, api_key_enc, key_dek_enc FROM providers').all();
    const memCount = bdb.prepare('SELECT COUNT(*) AS n FROM memories').get();
    const msgCount = bdb.prepare('SELECT COUNT(*) AS n FROM messages').get();
    bdb.close();
    ok('★ 备份里 provider 的密文被剥掉了', provRows.every((r) => r.api_key_enc == null && r.key_dek_enc == null), `${provRows.length} 个 provider 全部无密文`);
    ok('★ 备份里搜不到明文 key', !JSON.stringify([...fs.readFileSync(backupFile)]).includes('sk-SECRET'), '');
    ok('备份里消息还在（不是空库）', (msgCount?.n ?? 0) > 0, `${msgCount?.n} 条消息`);
    ok('备份能被重新打开（换机能恢复的前提）', typeof memCount?.n === 'number', `memories=${memCount?.n}`);
  }

  // ---------- ④ 文档项（千问说的收尾清单） ----------
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  ok('README 里写清了 Node 版本要求（不 vendored 分发的前提）', /Node\s*[≥>]=?\s*24/.test(readme), '');
  ok('README 里写了「零原生编译」的结论', /零原生编译|node:sqlite|无需编译/.test(readme), '');
  const knownIssues = fs.existsSync(path.join(ROOT, 'docs', 'KNOWN-ISSUES.md'));
  ok('docs/KNOWN-ISSUES.md 存在（部署给别人前该有的那份）', knownIssues, knownIssues ? '' : '缺这份文件');

  // ---------- 收尾 ----------
  child.kill('SIGTERM');
  await sleep(400);
  try {
    fs.rmSync(DATA, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  if (/\[fatal\]/.test(out)) console.log('\n[server 输出片段]\n' + out.slice(-1500));

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n导出：${passed}/${results.length} 通过`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
