# PodChat 便携版 {{VERSION}}

> 打包时自带 Node {{NODE}}（sha256 `{{NODE_SHA}}`），**这台电脑不用装 Node**。
> 解压 → 双击 `start.cmd` → 浏览器自己打开 → 输口令。就这三步。
> 想先确认包没被换过：看第八节，双击目录里的 `verify-release.cmd`。

## 一、第一次用

1. **解压到一个能写的地方**：桌面、D 盘、U 盘根目录都行。
   - ✗ 别放 `C:\Program Files`（程序目录不可写）
   - ✗ 别放 OneDrive / 网盘的同步目录（运行中的数据库被同步会出「冲突副本」，可能损坏）
   - ✗ 别解压到很深的一层（`node_modules` 路径长，可能撞 Windows 的 260 字符上限）
2. 双击 **`start.cmd`**。会弹一个黑窗口，等服务起来后自动开浏览器（默认 `http://127.0.0.1:2333`，端口被占会自动顺延）。
3. 第一次打开会**让你设口令**（≥4 位）。设完就能用。
   - ★ **口令丢了，API key 和数据库里的密钥部分就永远打不开。** 没有找回机制，这是设计代价。
   - 口令模式下加密钥匙只在内存里，**不落盘** —— 所以整个文件夹拷到另一台电脑，输同样的口令就能接着用。

关掉服务：在黑窗口里按 `Ctrl+C`，或者双击 **`stop.cmd`**。
★ 黑窗口直接点右上角关掉 = 服务跟着停（数据不会坏，但正在跑的那一轮会中断）。

## 二、数据在哪

全都在这一个文件夹里，跟着包走：

```
podchat\
  data\
    app.db            # 消息 / agent / 记忆 / 成本账本，全在这一个 SQLite 里
    blobs\  avatars\  # 图片
    files\            # agent 的工作区（self/）与共享区（shared/）
    audit\            # 文件操作审计
    logs\             # podchat.out.log / podchat.err.log
    .runtime.json     # 当前端口和 pid（启动器用）
```

**备份 = 关掉服务后把整个 `data\` 拷走**（或者用 设置 → 数据 → 一键备份）。
开着服务直接拷 `app.db` 可能拷到一半的 WAL，别这么干。

## 三、升级

**整包换，不要只换 `dist\`。**

1. 先 `stop.cmd` 停掉；
2. 把新包解压到新目录；
3. 把**旧目录里的 `data\` 整个拷到新目录**（覆盖）；
4. 双击新的 `start.cmd`。数据库会在启动时自动迁移到新 schema。

> ★ 只覆盖 `dist\`、留着旧的 `node_modules\` / `start.cmd` 是最容易炸的升级姿势：
> 依赖版本、启动器、Node 版本都可能对不上，而且炸得莫名其妙。

## 四、关于密钥（重要）

默认是**口令模式**：加密钥匙（KEK）由你的口令派生，只在内存里，什么都不落盘 —— 所以：
- 整个文件夹拷到别的电脑，只要知道口令就能用；
- 把文件夹发给别人，只要他不输口令，provider 的 API key 是解不开的。

如果你**只在自己电脑上用、想双击就自动解锁**，可以在 `start.cmd` 里加一行环境变量：

```bat
set PODCHAT_KEY_IN_DATA=1
```

这样会把 `master.key` 放进 `data\.keys\`，启动即自动解锁。
★ **开了之后，这个文件夹就等于「保险箱连着钥匙」—— 整个发给别人，你的 API key 也就一起发出去了。**

## 五、端口

默认 2333。被占了会自动顺延到 2334/2335…… 实际端口在黑窗口里、以及 `data\.runtime.json` 里。
浏览器地址按黑窗口里那个来，别手打。

## 六、常见问题

| 症状 | 原因 / 怎么办 |
|---|---|
| 双击 `start.cmd` 一闪就没 | 它会 `pause` 的。如果没停住，说明被杀软拦了，把整个文件夹加进白名单 |
| 「这个目录不能写」 | 挪到桌面 / D 盘 / U 盘根目录，别放 Program Files 或只读盘 |
| 浏览器打开了但页面白 / 连不上 | 看黑窗口里的实际端口；看 `data\logs\podchat.err.log` |
| agent 回一句「vault 已锁定」 | 去 设置 → 安全 输口令解锁（空闲 30 分钟会自动锁，可在设置里改成从不上锁） |
| 提示「端口 2333 被占，已顺延」 | 正常行为，不是错 |
| 第一次打开没有对话 | 会自动种一个 mock provider + 一个 agent「知理」用来验链路。接真模型：设置 → 供应商，加 `openai-compat` + Base URL + key |
| SmartScreen / 杀软提示 | 包里 `node.exe` 是 Node 官方签名二进制，但**整个 zip 没有 Windows 代码签名**，首次运行会提示「更多信息 → 仍要运行」。这是证书的问题，不是包坏了；包有没有被改过看第八节 |
| U 盘拔之前 | **先 `stop.cmd`**。运行中拔盘，SQLite 的 WAL 没 checkpoint，库可能坏 |

## 七、包里有什么

```
node.exe                 自带 Node {{NODE}}
dist\                    服务端 + 前端构建产物（改不了也不用改）
node_modules\            生产依赖（fastify / ws / zod + 传递依赖）
launcher.mjs             启动器（可写检测 / 单实例 / 起服务 / 开浏览器）
start.cmd  stop.cmd
README-便携版.md          这个文件
NODE-LICENSE.txt         Node 的许可
licenses\THIRD-PARTY.md  依赖的许可汇总
UPDATE-NOTES-{{VERSION}}.txt  这一版改了什么（更新记录）
更新日志.md              历次版本都改了什么（倒序一句话版，从这版起每包都带）
PORTABLE-MANIFEST.json   打包清单（版本、node 的 sha256、文件数）
```

★ 包里**没有** `data\`、没有 `master.key`、没有任何日志 —— 出包时终检会拦住这些东西。

## 八、包的真伪（签名校验）

从 v0.21.9 起，发布时会多给几个文件：`SHA256SUMS.txt`、`SHA256SUMS.txt.sig`、`allowed_signers`、
`verify-release.cmd`。**把 zip 和它们放同一个目录，双击 `verify-release.cmd`**：

- 显示「**结论：全部通过**」→ 签名有效（确实是发布者签的）+ 哈希一致（一个字节都没被改）
- 显示「文件完整（哈希全对），但签名没验」→ 能跑，只是没确认来源（老系统没 `ssh-keygen` 时会出现）
- 显示「有问题」→ 别用，去发布页重新下一个

它验的是 SSH 签名（ed25519），不是 Windows 的代码签名，所以：

- ✅ 能证明「这个包是发布者发的、中途没被换」
- ❌ 不能消掉 SmartScreen 首次提示（那个要买代码签名证书，且 `.cmd` / `.mjs` 本来就签不了）
- 老系统（Win10 1809 以前）没有 `ssh-keygen`，脚本会明说「签名没验」，那就拿发布页上的 SHA256 跟 `Get-FileHash 包.zip` 人工对

公钥指纹印在 `RELEASE-NOTES.txt` 里，发布页上也会贴。

