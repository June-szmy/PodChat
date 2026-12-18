// 版本号：**唯一真源**（服务端 / 导出头 / 启动横幅都读这里）
//
// ★ v0.21.21：以前版本号写在三个地方 —— `main.ts` 的 VERSION、`package.json` 的 version、
//   `exporter.ts` 里的 `podchat/0.1.0` 字符串字面量。前两个还好，第三个是硬编码在导出文件头里的，
//   于是「导出的 html/jsonl 说自己是谁」和「/api/health 说的是谁」可以是两个版本。
//   现在代码里只留 `APP_VERSION` 一处；`package.json` 仍需手动同步（它要给 npm/打包脚本看）。
//
// Created by Zhili
// Executive Produced by June
export const APP_VERSION = '1.12.0-remote.1';
