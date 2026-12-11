// v1.4.0 验收 · 新建 agent 的默认值前后端必须同口径（`max_tokens` 兜底）
//
// 起因（todo/TODO.md「新建 agent 的 max_tokens 没改到底」）：
//   后端 repo.ts:197 在 v0.21.13 就把默认值改成 65536 了（六月 11-25 拍），
//   但前端 Settings.tsx 的 `toAgentDraft()` 还写着 `?? 1024`。
//   结果：设置页「新建 agent」表单显示 1024，用户改完别的字段点保存，
//   1024 就被当成「用户选的值」写进库 —— 新 agent 第一轮工具调用就撞上限。
//
// ★ 名字踩过的坑（2026-12-05）：这套一开始被我写成了 `accept-max-tokens.mjs`，
//   而那个文件**早已存在**（v0.21.2 的「供应商 400 自动降档」）—— 覆盖别人的套件
//   会让那 12 项凭空消失，而 `suites.mjs` 里还是老名字，全量照跑照绿。
//   所以这套叫 `accept-agent-defaults`，不再和「max_tokens 运行时行为」抢名字。
//
// 验什么（源码断言，不启动服务）：
//   ① 前端常量存在、是 65536、不再是 1024
//   ② `toAgentDraft` 真的用它，且函数体里不再有 `?? 1024`
//   ③ 与后端 `repo.ts` 的默认值逐字相同
//   ④ 阴性用例：把常量改回 1024 / 把兜底改回 `?? 1024`，①② 必须红
//
// 用法：node node_modules\tsx\dist\cli.mjs scripts\accept-agent-defaults.mjs
//
// Created by Zhili
// Executive Produced by June
import fs from 'node:fs';
import { settingsTabs } from './lib/source.mjs'; // ★ v1.9.2：拆文件后读目录树
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const WEB = settingsTabs();
const SERVER = path.join(ROOT, 'apps', 'server', 'src', 'core', 'repo.ts');

const results = [];
const ok = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail && !cond ? `  —— ${detail}` : ''}`);
};

const webSrc = WEB; // ★ v1.9.2：WEB 已是目录树拼接后的源码文本
const serverSrc = fs.readFileSync(SERVER, 'utf8');

console.log('\n--- ① 前端常量 ---');
{
  const m = webSrc.match(/const DEFAULT_AGENT_MAX_TOKENS\s*=\s*(\d+)\s*;/);
  ok('Settings.tsx 有 DEFAULT_AGENT_MAX_TOKENS 常量', !!m, m ? '' : '找不到 `const DEFAULT_AGENT_MAX_TOKENS = <数字>;`');
  ok('★ 该常量是 65536', m && Number(m[1]) === 65536, m ? `实际 ${m[1]}` : '');
  ok('该常量不再是 1024', m && Number(m[1]) !== 1024, m ? `实际 ${m[1]}` : '');
}

console.log('\n--- ② toAgentDraft 真的用它 ---');
{
  const i = webSrc.indexOf('function toAgentDraft');
  ok('找得到 toAgentDraft', i >= 0);
  const body = i >= 0 ? webSrc.slice(i, i + 1400) : '';
  ok(
    'toAgentDraft 里 max_tokens 用 ?? DEFAULT_AGENT_MAX_TOKENS',
    /max_tokens:\s*[^,\n]*\?\?\s*DEFAULT_AGENT_MAX_TOKENS/.test(body),
    '兜底没接上常量',
  );
  ok('★ toAgentDraft 里不再有 `?? 1024`', !/\?\?\s*1024/.test(body), '还有一处硬编码 1024');
}

console.log('\n--- ③ 与后端同一口径 ---');
{
  const mm = serverSrc.match(/max_tokens:\s*(\d+)\s*\}/);
  ok('后端 repo.ts 里能找到默认 max_tokens', !!mm, mm ? '' : '正则没匹配到');
  const backend = mm ? Number(mm[1]) : null;
  const front = Number((webSrc.match(/const DEFAULT_AGENT_MAX_TOKENS\s*=\s*(\d+)/) ?? [])[1] ?? NaN);
  ok('★★ 前后端默认值相同', backend !== null && front === backend, `前端 ${front} / 后端 ${backend}`);
  ok('★ 后端默认是 65536（v0.21.13 定下的值没被改回去）', backend === 65536, `实际 ${backend}`);
}

console.log('\n--- ④ 存量订正工具在位 ---');
{
  /**
   * ★★ 为什么必须有这一段（千问 / 小咪第 3 轮各自独立提出，同一轮命中）：
   *   前端兜底只对**新建**生效 —— 存量 agent 的 `params.max_tokens` 已经有值，
   *   `a?.params?.max_tokens ?? DEFAULT` 里的 `??` 根本不会触发。
   *   修兜底之前，活库里小黑的 max_tokens 就是 1024，改完前端他照旧是 1024。
   *   所以「存量怎么订正」必须是这版交付物的一部分，不能算下一版。
   */
  const bumpPath = path.join(ROOT, 'scripts', 'bump-max-tokens.mjs');
  ok('scripts/bump-max-tokens.mjs 存在（存量订正工具）', fs.existsSync(bumpPath));
  const bumpSrc = fs.existsSync(bumpPath) ? fs.readFileSync(bumpPath, 'utf8') : '';
  ok('★ 工具默认 dry-run（不加 --apply 不写库）', /APPLY|--apply/.test(bumpSrc) && /dry-run|只列候选/.test(bumpSrc), '');
  ok('★ 工具只动 1024（不碰用户自己配的 2048 之类）', /1024/.test(bumpSrc) && /不碰|只动/.test(bumpSrc), '');
  ok('★★ 工具带 --revert（按审计行整行还原）', /--revert|REVERT/.test(bumpSrc), '');
  ok('★★ 工具写库前先备份（VACUUM INTO 或整库拷贝）', /VACUUM INTO|backups/.test(bumpSrc), '');
  // 源码层：只抬 1024 那一条判据必须真的在代码里，不能只在注释里
  ok('★ 判据是「等于 1024 或键不存在」', /===\s*1024|==\s*1024|!==\s*1024/.test(bumpSrc), '没找到 1024 的比较');
}

console.log('\n--- ⑤ 阴性用例 ---');
{
  const mutated = webSrc.replace(/const DEFAULT_AGENT_MAX_TOKENS\s*=\s*\d+\s*;/, 'const DEFAULT_AGENT_MAX_TOKENS = 1024;');
  ok('变异 1 确实改动了源码', mutated !== webSrc);
  const mutM = mutated.match(/const DEFAULT_AGENT_MAX_TOKENS\s*=\s*(\d+)\s*;/);
  ok('★ 变异 1 后「该常量是 65536」会红', mutM && Number(mutM[1]) !== 65536, '断言没能失败 → 这条是废的');

  const mut2 = webSrc.replace(
    /max_tokens:\s*a\?\.params\?\.max_tokens\s*\?\?\s*DEFAULT_AGENT_MAX_TOKENS/,
    'max_tokens: a?.params?.max_tokens ?? 1024',
  );
  ok('变异 2 确实改动了兜底那一行', mut2 !== webSrc);
  const i2 = mut2.indexOf('function toAgentDraft');
  const body2 = i2 >= 0 ? mut2.slice(i2, i2 + 1400) : '';
  ok('★ 变异 2 后「不再有 ?? 1024」会红', /\?\?\s*1024/.test(body2), '断言没能失败');

  // 变异 3：把存量工具的 --revert 删掉，④ 那条必须红
  const bumpPath = path.join(ROOT, 'scripts', 'bump-max-tokens.mjs');
  if (fs.existsSync(bumpPath)) {
    const bumpSrc = fs.readFileSync(bumpPath, 'utf8');
    const mut3 = bumpSrc.replace(/--revert/g, '--nope').replace(/REVERT/g, 'NOPE');
    ok('★ 变异 3 后「工具带 --revert」会红', mut3 !== bumpSrc && !/--revert|REVERT/.test(mut3), '断言没能失败');
  }
}

const pass = results.filter((r) => r.ok).length;
const total = results.length;
// ★ 汇总行格式：runner 用 /([\u4e00-\u9fa5A-Za-z]+)：(\d+)\/(\d+) 通过/ 抓，全角冒号不能换成别的
console.log(`\n新建 agent 默认值：${pass}/${total} 通过`);
if (pass !== total) {
  console.log(JSON.stringify(results.filter((r) => !r.ok), null, 1));
  process.exit(1);
}
