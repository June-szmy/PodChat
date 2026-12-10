// FTS5 查询串转义（v1.9.0）
//
// Created by Zhili
// Executive Produced by June

/**
 * 把用户/模型给的查询串转成 FTS5 的**字面量**短语串：
 * 按空白切词，逐词包成 `"…"`，词内的 `"` 双写成 `""`。
 *
 * 为什么不是整串包一对引号：那样 `foo AND bar` 会变成一个短语、召回直接掉；
 * 而裸绑原始串又会让 `AND` / `(` / 未闭合引号变成**语法错误**——
 * 语法错会被 catch 吞掉、退化成「只扫最近 N 条」的静默降级。
 */
export function ftsLiteral(q: string): string {
  return q
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => `"${w.replace(/"/g, '""')}"`)
    .join(' ');
}
