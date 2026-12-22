// v1.17.0 web_fetch 本地直连：HTML 有限状态机清洗器 + 纯文本规范化
//
// 为什么不用正则：网页 HTML 是任意畸形输入。正则处理注释里藏标签、属性值里的 `>`、
// 未闭合的 <script> 容易回溯爆炸或切错边界。这里用单遍字符状态机：
//   TEXT -> TAG_OPEN -> TAG_ATTR_QUOTE / COMMENT / RAW_SKIP
// 只做「取正文」需要的判断，不求完整复刻 HTML5 parser；畸形输入宁可少取，也绝不吐标签/脚本。
//
// Created by Zhili
// Executive Produced by June

export const MAX_EXTRACT_CHARS = 6000;

/** 原样吞到闭合标签的块（内容一律不当正文） */
const RAW_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe']);
/** 整块跳过、但要按标签名分别维护嵌套深度的噪音容器 */
const NOISE_TAGS = new Set(['nav', 'footer', 'aside']);
/** 块级标签：开闭都换行（li/td/th/tr 单独处理） */
const BLOCK_TAGS = new Set([
  'address',
  'blockquote',
  'br',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'ul',
]);

/** 常见命名实体（不是完整 HTML5 表；未知实体原样保留） */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  zwnj: '\u200c',
  zwj: '\u200d',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  laquo: '\u00ab',
  raquo: '\u00bb',
  ldquo: '\u201c',
  rdquo: '\u201d',
  lsquo: '\u2018',
  rsquo: '\u2019',
  bull: '\u2022',
  middot: '\u00b7',
  times: '\u00d7',
  divide: '\u00f7',
  deg: '\u00b0',
  plusmn: '\u00b1',
  sup2: '\u00b2',
  sup3: '\u00b3',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  sect: '\u00a7',
  para: '\u00b6',
  dagger: '\u2020',
  Dagger: '\u2021',
  permil: '\u2030',
  prime: '\u2032',
  Prime: '\u2033',
  larr: '\u2190',
  uarr: '\u2191',
  rarr: '\u2192',
  darr: '\u2193',
  harr: '\u2194',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  infin: '\u221e',
  ne: '\u2260',
  le: '\u2264',
  ge: '\u2265',
  asymp: '\u2248',
  equiv: '\u2261',
};

/** 解码命名实体与十进制/十六进制数字实体（单遍扫描，未知实体保留原文） */
export function decodeEntities(input: string): string {
  const s = String(input ?? '');
  if (!s.includes('&')) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf('&', i);
    if (amp < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, amp);
    const semi = s.indexOf(';', amp + 1);
    // 实体名最长 32；找不到分号或过长时不猜，原样吐 &
    if (semi < 0 || semi - amp > 40) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const body = s.slice(amp + 1, semi);
    let decoded: string | null = null;
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const digits = hex ? body.slice(2) : body.slice(1);
      if (digits.length > 0 && digits.length <= 8 && (hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) {
        const cp = parseInt(digits, hex ? 16 : 10);
        if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
          try {
            decoded = String.fromCodePoint(cp);
          } catch {
            decoded = null;
          }
        }
      }
    } else if (/^[A-Za-z][A-Za-z0-9]{1,31}$/.test(body)) {
      decoded = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? null;
    }
    if (decoded === null) {
      out += '&';
      i = amp + 1;
    } else {
      out += decoded;
      i = semi + 1;
    }
  }
  return out;
}

/**
 * 其它白名单文本（text/plain、markdown、json、xml）：规范换行 + 折叠 3 个以上连续换行，再截 6000 字。
 */
export function normalizePlainText(input: string, maxChars = MAX_EXTRACT_CHARS): string {
  const text = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.slice(0, maxChars);
}

/** 把抽取出的原始文本片段解码实体、折叠空白与空行（不做截断，先供主内容占比判断） */
function cleanExtracted(raw: string): string {
  const text = decodeEntities(raw).replace(/\r\n?/g, '\n');
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const t = line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim();
    if (t) lines.push(t);
  }
  return lines.join('\n');
}

function effectiveChars(s: string): number {
  return s.replace(/\s+/g, '').length;
}

export interface HtmlExtractResult {
  title: string;
  content: string;
}

/**
 * 单遍有限状态机从 HTML 提取标题与正文。
 *
 * 状态：TEXT / TAG_OPEN / TAG_ATTR_QUOTE / COMMENT / RAW_SKIP
 * - RAW_SKIP：script/style/noscript/template/svg/iframe 整块吞掉（未闭合则吞到 EOF）
 * - nav/footer/aside 按标签名维护嵌套深度（嵌套 nav 不会在内层 </nav> 提前恢复正文）
 * - title 单独收集；article/main 的纯文本 ≥200 字且占全文 ≥25% 时取主内容，否则取 body
 * - 块级标签换行；li → '- '；td/th 之间 ' | '；tr 换行；实体解码；折叠空行；截 6000 字
 */
export function extractHtml(input: string, maxChars = MAX_EXTRACT_CHARS): HtmlExtractResult {
  const html = String(input ?? '');
  const n = html.length;
  const fullParts: string[] = [];
  const mainParts: string[] = [];
  const titleParts: string[] = [];
  const noiseCount: Record<string, number> = { nav: 0, footer: 0, aside: 0 };

  let state: 'TEXT' | 'TAG_OPEN' | 'TAG_ATTR_QUOTE' | 'COMMENT' | 'RAW_SKIP' = 'TEXT';
  let tagName = '';
  let tagNameDone = false;
  let tagClosing = false;
  let tagSelfClosing = false;
  let quoteChar = '';
  let rawTag = '';
  let rawCollectTitle = false;
  let titleText = '';

  let articleDepth = 0;
  let mainDepth = 0;
  let lineHasText = false;

  const inNoise = (): boolean => noiseCount.nav > 0 || noiseCount.footer > 0 || noiseCount.aside > 0;
  const inMain = (): boolean => articleDepth > 0 || mainDepth > 0;

  const emit = (s: string): void => {
    if (!s || inNoise()) return;
    fullParts.push(s);
    if (inMain()) mainParts.push(s);
    const nl = s.lastIndexOf('\n');
    if (nl >= 0) lineHasText = /\S/.test(s.slice(nl + 1));
    else if (/\S/.test(s)) lineHasText = true;
  };

  const finishTag = (): void => {
    const name = tagName;
    const closing = tagClosing;
    const selfClosing = tagSelfClosing;
    tagName = '';
    tagNameDone = false;
    tagClosing = false;
    tagSelfClosing = false;
    if (!name) return;

    if (!closing && name === 'title') {
      if (selfClosing) return;
      rawTag = 'title';
      rawCollectTitle = true;
      titleParts.length = 0;
      state = 'RAW_SKIP';
      return;
    }

    if (closing) {
      if (NOISE_TAGS.has(name)) {
        if (noiseCount[name] > 0) noiseCount[name]--;
        return;
      }
      if (name === 'article') {
        if (articleDepth > 0) articleDepth--;
        emit('\n');
        return;
      }
      if (name === 'main') {
        if (mainDepth > 0) mainDepth--;
        emit('\n');
        return;
      }
      if (name === 'li' || name === 'tr') {
        emit('\n');
        return;
      }
      if (name === 'td' || name === 'th') return;
      if (BLOCK_TAGS.has(name)) emit('\n');
      return;
    }

    if (RAW_SKIP_TAGS.has(name)) {
      if (selfClosing) return;
      rawTag = name;
      rawCollectTitle = false;
      state = 'RAW_SKIP';
      return;
    }

    if (NOISE_TAGS.has(name)) {
      if (!selfClosing) noiseCount[name]++;
      return;
    }
    if (name === 'article') {
      if (selfClosing) return;
      emit('\n');
      articleDepth++;
      return;
    }
    if (name === 'main') {
      if (selfClosing) return;
      emit('\n');
      mainDepth++;
      return;
    }
    if (name === 'li') {
      emit('\n- ');
      return;
    }
    if (name === 'td' || name === 'th') {
      // 行内已有内容时补分隔符（兼容省略 </td> 的畸形表）
      if (lineHasText) emit(' | ');
      return;
    }
    if (name === 'tr') {
      emit('\n');
      return;
    }
    if (BLOCK_TAGS.has(name)) emit('\n');
  };

  let i = 0;
  while (i < n) {
    if (state === 'TEXT') {
      const lt = html.indexOf('<', i);
      if (lt < 0) {
        emit(html.slice(i));
        break;
      }
      if (lt > i) emit(html.slice(i, lt));
      if (html.startsWith('<!--', lt)) {
        state = 'COMMENT';
        i = lt + 4;
        continue;
      }
      const after = html[lt + 1];
      if (after === '!' || after === '?') {
        // doctype / processing instruction：丢到下一个 >
        const gt = html.indexOf('>', lt + 2);
        i = gt < 0 ? n : gt + 1;
        continue;
      }
      if (lt + 1 >= n) {
        emit('<');
        break;
      }
      i = lt + 1;
      tagName = '';
      tagNameDone = false;
      tagClosing = false;
      tagSelfClosing = false;
      if (html[i] === '/') {
        tagClosing = true;
        i++;
      }
      state = 'TAG_OPEN';
      continue;
    }

    if (state === 'COMMENT') {
      const end = html.indexOf('-->', i);
      if (end < 0) {
        i = n;
        break;
      }
      i = end + 3;
      state = 'TEXT';
      continue;
    }

    if (state === 'TAG_ATTR_QUOTE') {
      const end = html.indexOf(quoteChar, i);
      if (end < 0) {
        i = n;
        break;
      }
      i = end + 1;
      state = 'TAG_OPEN';
      continue;
    }

    if (state === 'TAG_OPEN') {
      const ch = html[i];
      if (!tagNameDone) {
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
          tagNameDone = true;
          i++;
          continue;
        }
        if (ch === '>') {
          i++;
          state = 'TEXT';
          finishTag();
          continue;
        }
        if (ch === '/') {
          if (html[i + 1] === '>') {
            tagSelfClosing = true;
            i += 2;
            state = 'TEXT';
            finishTag();
            continue;
          }
          tagNameDone = true;
          i++;
          continue;
        }
        if (ch === '<') {
          // 畸形：标签名里又冒出 <，把它当新的标签起点
          state = 'TEXT';
          continue;
        }
        if ((ch === '"' || ch === "'") && tagName) {
          quoteChar = ch;
          state = 'TAG_ATTR_QUOTE';
          i++;
          continue;
        }
        tagName += ch.toLowerCase();
        i++;
        continue;
      }

      // 属性区：引号内的 > 不算结束；引号外用 > 结束
      if (ch === '"' || ch === "'") {
        quoteChar = ch;
        state = 'TAG_ATTR_QUOTE';
        i++;
        continue;
      }
      if (ch === '>') {
        i++;
        state = 'TEXT';
        finishTag();
        continue;
      }
      if (ch === '/' && html[i + 1] === '>') {
        tagSelfClosing = true;
        i += 2;
        state = 'TEXT';
        finishTag();
        continue;
      }
      i++;
      continue;
    }

    // RAW_SKIP：找大小写不敏感的 </rawTag>（后面必须是空白、> 或 /）
    if (state === 'RAW_SKIP') {
      let from = i;
      let closeStart = -1;
      let afterClose = -1;
      let lt = html.indexOf('<', from);
      while (lt >= 0) {
        if (html[lt + 1] === '/') {
          let match = true;
          const nameStart = lt + 2;
          for (let k = 0; k < rawTag.length; k++) {
            const c = html[nameStart + k];
            if (c === undefined || c.toLowerCase() !== rawTag[k]) {
              match = false;
              break;
            }
          }
          if (match) {
            const boundary = html[nameStart + rawTag.length];
            if (boundary === '>' || boundary === '/' || (boundary !== undefined && /\s/.test(boundary))) {
              const gt = html.indexOf('>', nameStart + rawTag.length);
              if (gt >= 0) {
                closeStart = lt;
                afterClose = gt + 1;
                break;
              }
            }
          }
        }
        from = lt + 1;
        lt = html.indexOf('<', from);
      }

      if (closeStart < 0) {
        if (rawCollectTitle) titleParts.push(html.slice(i));
        i = n;
        break;
      }
      if (rawCollectTitle) {
        titleParts.push(html.slice(i, closeStart));
        titleText = cleanExtracted(titleParts.join(''));
        rawCollectTitle = false;
      }
      rawTag = '';
      state = 'TEXT';
      i = afterClose;
      continue;
    }
  }

  if (rawCollectTitle) titleText = cleanExtracted(titleParts.join(''));

  const full = cleanExtracted(fullParts.join(''));
  const main = cleanExtracted(mainParts.join(''));
  const mainLen = effectiveChars(main);
  const fullLen = effectiveChars(full);
  const useMain = mainLen >= 200 && fullLen > 0 && mainLen / fullLen >= 0.25;
  const content = (useMain ? main : full).slice(0, maxChars);

  return { title: cleanExtracted(titleText).slice(0, 300), content };
}
