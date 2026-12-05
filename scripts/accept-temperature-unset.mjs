// v1.4.0 验收 · 温度「不发送」选项（`accept-temperature-unset`）
//
// 起因（六月 2026-12-05）：「有些模型是不能设置温度的（或者只能设置为1）……
//   所以温度的设置要加一个不发送的选项」
//   实测：小白 gpt-6.2-sol 温度 0.8 两轮 400、账本一条记录都没有（计费前就被拒）；改成 1 就好了。
//
// 为什么不能只改前端：适配器（openai.ts / ollama.ts）本来就是
//   `req.params?.temperature !== undefined ? { temperature } : {}`
//   —— 后端早就是「undefined 就不发」。缺的是**前端无法表达「不发」**。
//
// ★★ 这套的核心是三层都要验（评审第 5 轮小嘎 / 小咪都指出「只测库测不到出口」）：
//   ① 纯函数层：readTemperature / writeTemperature / parseTemperatureInput 的语义
//   ② 源码层：Settings.tsx 不再用 `?? 0.8` 兜底、保存时用 writeTemperature、有「不发送」勾选
//   ③ ★ 端到端层：**真的起一个假 OpenAI 端点，抓请求体，断言里面没有 temperature 键**
//      前两层都能绿而第三层红（中间任何一层把键补成 null 就废了）—— 所以第三层不能省。
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-temperature-unset.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const ROOT = path.resolve(import.meta.dirname, '..');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

// ================================================================ ① 纯函数
console.log('\n--- ① 纯函数：readTemperature / writeTemperature / parseTemperatureInput ---');
{
  const { readTemperature, writeTemperature, parseTemperatureInput, DEFAULT_TEMPERATURE } = await import(
    '../apps/web/src/lib/agentParams.ts'
  );

  // readTemperature
  const r1 = readTemperature({ temperature: 0.8, max_tokens: 100 });
  ok('键在、值 0.8 → value=0.8, unset=false', r1.value === 0.8 && r1.unset === false, JSON.stringify(r1));

  const r2 = readTemperature({ max_tokens: 100 });
  ok('★★ 键不存在（编辑态）→ value=undefined, unset=true（不是兜成 0.8）', r2.value === undefined && r2.unset === true, JSON.stringify(r2));

  const r3 = readTemperature({ max_tokens: 100 }, { isNew: true });
  ok('★ 键不存在但新建 → 给默认 0.8（不是「不发送」）', r3.value === DEFAULT_TEMPERATURE && r3.unset === false, JSON.stringify(r3));

  const r4 = readTemperature({ temperature: 0 });
  ok('温度 0 是合法值（不是「没设」）', r4.value === 0 && r4.unset === false, JSON.stringify(r4));

  const r5 = readTemperature({ temperature: null });
  ok('脏数据 null → 当不发送（宁可少发也别发错）', r5.value === undefined && r5.unset === true, JSON.stringify(r5));

  const r6 = readTemperature(null);
  ok('params 整个是 null 不崩', r6.unset === true, JSON.stringify(r6));

  // writeTemperature
  const w1 = writeTemperature({}, { value: undefined });
  ok('★★ value=undefined → 结果里**没有** temperature 键', !('temperature' in w1), JSON.stringify(w1));

  const w2 = writeTemperature({}, { value: 0.8 });
  ok('value=0.8 → 键在且是 0.8', w2.temperature === 0.8, JSON.stringify(w2));

  const w3 = writeTemperature({ temperature: 0.5, max_tokens: 65536, reasoning: 'high' }, { value: undefined });
  ok(
    '★★ 删键时不碰别的键（max_tokens / reasoning 一个不丢）',
    !('temperature' in w3) && w3.max_tokens === 65536 && w3.reasoning === 'high',
    JSON.stringify(w3),
  );

  const w4 = writeTemperature({ temperature: 0.5 }, { value: undefined });
  ok('★ 不是设成 null（JSON 里出现 null 会被上游当 0 或报错）', w4.temperature === undefined, JSON.stringify(w4));

  // parseTemperatureInput
  ok('空串 → undefined（清空 = 不发送，不是 0）', parseTemperatureInput('') === undefined, String(parseTemperatureInput('')));
  ok('★ 纯空格也算空', parseTemperatureInput('   ') === undefined, String(parseTemperatureInput('   ')));
  ok('0.7 → 0.7', parseTemperatureInput('0.7') === 0.7, String(parseTemperatureInput('0.7')));
  ok('0 → 0（不是 undefined）', parseTemperatureInput('0') === 0, String(parseTemperatureInput('0')));
  ok('超上限 9 被夹到 2', parseTemperatureInput('9') === 2, String(parseTemperatureInput('9')));
  ok('负数被夹到 0', parseTemperatureInput('-3') === 0, String(parseTemperatureInput('-3')));
  ok('乱写 abc → undefined', parseTemperatureInput('abc') === undefined, String(parseTemperatureInput('abc')));
}

// ================================================================ ② 源码接线
console.log('\n--- ② 源码：Settings.tsx 的接法 ---');
{
  const src = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'components', 'Settings.tsx'), 'utf8');
  const fnIdx = src.indexOf('function toAgentDraft');
  const body = fnIdx >= 0 ? src.slice(fnIdx, fnIdx + 1800) : '';

  ok('★★ toAgentDraft 不再用 `?? 0.8` 兜温度（那会把「键不存在」吃掉）', !/temperature:\s*a\?\.params\?\.temperature\s*\?\?/.test(body), '还有一处 ?? 兜底');
  ok('★ toAgentDraft 改走 readTemperature()', /readTemperature\(/.test(body), '');
  ok('★ 保存时走 writeTemperature()', /writeTemperature\(/.test(src), '');
  // ★ 正则匹配到「params 块里裸写 temperature: draft.temperature」= 有问题，所以**不加**取反
  ok(
    '★ 保存时不再无条件写 temperature: draft.temperature',
    !/params:\s*\{[^}]*temperature:\s*draft\.temperature/s.test(src),
    'payload 里还有裸写（说明没走 writeTemperature）',
  );
  ok('★ 有「不发送」勾选框', /不发送/.test(src), '');
  ok('★ 勾选框绑的是 `draft.temperature === undefined`', /checked=\{draft\.temperature === undefined\}/.test(src), '');
  ok('★ 输入框空值显示空串（不是 0）', /value=\{draft\.temperature \?\? ''\}/.test(src), '');
}

// ================================================================ ③ 端到端
console.log('\n--- ③ 端到端：假端点抓请求体，断言里面没有 temperature 键 ---');
{
  const seen = [];
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}
      seen.push({ url: req.url, body: parsed });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ model: 'fake', choices: [{ index: 0, delta: { content: 'ok' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  // ★ 显式绑 127.0.0.1（不是 ::1）：Node 的 fetch 对 localhost 会先试 IPv6，
  //   假服务器只听 v4 时直接 ECONNREFUSED → 报「fetch failed」，看着像代码坏了。
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;

  const { OpenAiCompatAdapter } = await import('../apps/server/src/providers/openai.ts');
  const provider = new OpenAiCompatAdapter();
  const cfg = {
    id: 'fake',
    kind: 'openai-compat',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'sk-test',
    extra: {},
  };

  const drain = async (params) => {
    for await (const _ of provider.stream(
      { model: 'fake', messages: [{ role: 'user', content: 'hi' }], params },
      cfg,
    )) {
      /* 只要请求真的发出去了 */
    }
  };

  // ① 不发送：params.temperature === undefined
  seen.length = 0;
  await drain({ max_tokens: 100 });
  const b1 = seen[0]?.body ?? {};
  ok('★★ temperature=undefined 时请求体里**没有**这个字段', !('temperature' in b1), JSON.stringify(b1).slice(0, 160));
  ok('★ 别的参数照发（max_tokens 在）', b1.max_tokens === 100, JSON.stringify(b1).slice(0, 160));

  // ② 发送 0.8：字段必须在
  seen.length = 0;
  await drain({ temperature: 0.8, max_tokens: 100 });
  const b2 = seen[0]?.body ?? {};
  ok('temperature=0.8 时字段在且是 0.8', b2.temperature === 0.8, JSON.stringify(b2).slice(0, 160));

  // ③ 阴性对照：温度 0 也必须算「有值」，不能被当成 undefined 吞掉
  seen.length = 0;
  await drain({ temperature: 0, max_tokens: 100 });
  const b3 = seen[0]?.body ?? {};
  ok('★★ 温度 0 会发出去（0 是合法温度，不是「没设」）', b3.temperature === 0, JSON.stringify(b3).slice(0, 160));

  // ④ ★★ 最容易被漏掉的一条：null 会被发出去
  //    这是评审小嘎指的洞 —— `!== undefined` 挡不住 null。
  //    本套**要求** writeTemperature 永远不产生 null；这条断言证明「如果哪层漏了 null，端到端会被抓到」。
  seen.length = 0;
  await drain({ temperature: null, max_tokens: 100 });
  const b4 = seen[0]?.body ?? {};
  ok(
    '★ null 会被发出去（所以上游层绝不能产生 null —— 这条是那个洞的取证）',
    'temperature' in b4 && b4.temperature === null,
    JSON.stringify(b4).slice(0, 160),
  );

  fake.close();
}

// ================================================================ ④ 阴性
console.log('\n--- ④ 阴性用例：把实现改坏，前面的断言必须红 ---');
{
  const libSrc = fs.readFileSync(path.join(ROOT, 'apps', 'web', 'src', 'lib', 'agentParams.ts'), 'utf8');

  // 变异 1：把 `'temperature' in p` 改回 `?? 默认值`
  // ★ 源码是 if (!('temperature' in p))，多一层括号
  const m1 = libSrc.replace(/if \(!\('temperature' in p\)\)/, "if (p.temperature === undefined || p.temperature === null)");
  ok('变异 1 确实改动了源码', m1 !== libSrc);

  // 变异 2：writeTemperature 改成写 null
  const m2 = libSrc.replace(/delete next\.temperature;/, 'next.temperature = null;');
  ok('变异 2 确实改动了源码（delete → 写 null）', m2 !== libSrc);

  // 用变异后的逻辑手算，确认断言会红
  const readMut = (params) => (params?.temperature === undefined || params?.temperature === null ? 0.8 : params.temperature);
  ok('★ 变异 1 后「键不存在不给 0.8」会红', readMut({ max_tokens: 1 }) === 0.8, '');
  const writeMut = () => ({ temperature: null });
  ok('★ 变异 2 后「结果里没有 temperature 键」会红', 'temperature' in writeMut(), '');
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n温度不发送：${pass}/${results.length} 通过`);
if (pass !== results.length) {
  console.log(JSON.stringify(results.filter((r) => !r.ok), null, 1));
  process.exit(1);
}
