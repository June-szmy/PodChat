// 验收用的 PDF 夹具（v0.17.2）
//
// ★ 为什么不下载现成的 pdf：验收要**离线可跑**、可重复、体积小。
// ★ 为什么手搓而不是用 pdf 库生成：
//   ① 招牌用例是**中文合同**，需要一张带 CJK CMap 的文本层 —— 手搓可以精确钉住
//      `UniGB-UCS2-H` + `STSong-Light`，这正好验证「cMaps 没被裁掉」；
//   ② 扫描件（无文本层）、加密件、坏文件这三种**阴性用例**，现成库反而不好造。
// ★ 文件按 latin1 写：正文里的中文一律走 `<UTF-16BE 十六进制>`，整份 PDF 是纯 ASCII，
//   字节偏移和字符数一致，xref 表才算得准。
//
// Created by Zhili
// Executive Produced by June

/** 把字符串按 UTF-16BE 转成 `<...>` 的十六进制（Type0/UniGB-UCS2-H 的写法） */
export function cjkHex(text) {
  let hex = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      // 基本平面外的字符 pdfjs 的 UniGB-UCS2-H 也不认，这里直接跳过（夹具用不到）
      continue;
    }
    hex += code.toString(16).toUpperCase().padStart(4, '0');
  }
  return hex;
}

/**
 * 组装一份最小可用的 PDF（带正确 xref）。
 * @param {string[]} objects 每个元素是 `N 0 obj` 和 `endobj` 之间的正文
 * @param {string} [trailerExtra] 追加到 trailer 字典里（加密件用）
 */
function assemble(objects, trailerExtra = '') {
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefPos = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailerExtra} >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** 中文字体（Type0 + CIDFontType0 + 预定义 CMap UniGB-UCS2-H）—— pdfjs 靠 cmaps 才能解出来 */
const CJK_FONT = [
  '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>',
  '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor 6 0 R >>',
  '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -240 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -240 /CapHeight 880 /StemV 93 >>',
];

/**
 * 一段中文的 1 页 PDF。
 * 对象编号：1 catalog / 2 pages / 3 page / 4-6 字体 / 7 content
 */
export function cjkPdf(text = '中文合同') {
  const content = `BT /F1 24 Tf 50 700 Td <${cjkHex(text)}> Tj ET\n`;
  return assemble([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>',
    ...CJK_FONT,
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
  ]);
}

/**
 * N 页 PDF（每页一行 ASCII 文本），用来验「200 页上限」。
 * 对象编号：1 catalog / 2 pages / 3.. 每页 2 个对象（page + content）/ 最后是字体
 */
export function pagesPdf(n) {
  const fontIndex = 3 + n * 2;
  const kids = Array.from({ length: n }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`];
  for (let i = 0; i < n; i++) {
    const text = `Page ${i + 1}`;
    const content = `BT /F1 18 Tf 50 700 Td (${text}) Tj ET\n`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontIndex} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`);
  }
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  return assemble(objs);
}

/** 扫描件：有页面、没有任何文本层（不是加密，也不是坏文件） */
export function scannedPdf() {
  const content = 'q 0.95 g 0 0 595 842 re f Q\n';
  return assemble([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
  ]);
}

/**
 * 加密件：只要 trailer 里有 `/Encrypt`，pdfjs 在拿不到密码时会抛 PasswordException。
 * ★ 这里**不需要**真的加密内容 —— 验收的是「错误文案能区分加密和扫描件」，
 *   不是「能解开一份真实的加密 pdf」。
 */
export function encryptedPdf() {
  const content = 'BT /F1 18 Tf 50 700 Td (secret) Tj ET\n';
  return assemble(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>',
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
      `<< /Filter /Standard /V 1 /R 2 /O <${'AA'.repeat(32)}> /U <${'BB'.repeat(32)}> /P -1 >>`,
    ],
    ' /Encrypt 5 0 R',
  );
}

/** 坏文件：连 PDF 头都没有 */
export function brokenPdf() {
  return Buffer.from('this is definitely not a pdf\n', 'latin1');
}
