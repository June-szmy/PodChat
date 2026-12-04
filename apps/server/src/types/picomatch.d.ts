// picomatch 的最小类型声明（v0.17.1）
//
// 为什么要自己写：`@types/picomatch` 没装，而构建是 `tsc --noEmit` 严格模式，
// 没有声明就会红。我们只用到「一个 glob → 一个判断函数」这一个能力，
// 声明大了反而容易和真实实现漂。
//
// Created by Zhili
// Executive Produced by June

declare module 'picomatch' {
  export interface PicomatchOptions {
    /** 不区分大小写 */
    nocase?: boolean;
    /** 允许匹配点开头的文件 */
    dot?: boolean;
    /** 名字里没有斜杠的 pattern 只匹配 basename */
    basename?: boolean;
  }
  function picomatch(glob: string, options?: PicomatchOptions): (input: string) => boolean;
  export default picomatch;
}
