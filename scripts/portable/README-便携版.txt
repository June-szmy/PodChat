{{#if desktop}}
PodChat 桌面版 {{VERSION}}
======================

自带 Node {{NODE}}，这台电脑不用装 Node。
双击 PodChat.exe 打开；已有 WebView2 Runtime 时无需浏览器。
start.cmd 可无壳兜底。

一、第一次用
-----------

1. 解压到一个能写的地方：桌面、D 盘、U 盘根目录都行。
2. 双击 PodChat.exe。需要系统 WebView2 Runtime（Windows 10/11 通常自带；
   没有就去 https://developer.microsoft.com/microsoft-edge/webview2/ 下载安装）。
   启动时先出现托盘「PodChat（启动中…）」，服务就绪后再打开主窗口。
3. 第一次打开会让你设口令（至少 4 位），设完就能用。

已有 WebView2 Runtime 时无需浏览器；不想用壳时仍可双击 start.cmd 兜底：
它会弹一个黑窗口，服务起来后自动开浏览器（默认 http://127.0.0.1:2333，
端口被占会自动顺延）。

口令模式下加密钥匙只在内存里，不落盘。整个文件夹拷到另一台电脑，
输同样的口令就能接着用。

关掉主窗口只是隐藏到托盘，服务仍在后台；要彻底停止请托盘右键 →「退出 PodChat」。
（无壳模式：在黑窗口里按 Ctrl+C，或者双击 stop.cmd。）

二、数据在哪
-----------

全都在这一个文件夹里，跟着包走。数据默认在 data/，可用同目录 portable.json
的 dataDir 或 DATA_DIR 环境变量改（壳不会偷偷换目录）：

  data\
    app.db            消息 / agent / 记忆 / 成本账本（SQLite）
    blobs\  avatars\  图片
    files\            agent 工作区与共享区
    audit\            文件操作审计
    logs\             podchat.out.log / podchat.err.log
    .runtime.json     当前端口和 pid
    .webview2\        桌面壳的 WebView2 缓存（可删，删了只丢窗口缓存）

备份：用完彻底退出，把整个 data\ 拷走，或者用 设置 → 数据 → 一键备份。

三、升级
-------

1. 先托盘右键「退出 PodChat」（无壳模式用 stop.cmd）停掉服务
2. 把新包解压到新目录
3. 把旧目录里的 data\ 整个拷到新目录（覆盖）
4. 双击新的 PodChat.exe（或 start.cmd），数据库会在启动时自动迁移

四、关于密钥
-----------

默认是口令模式：加密钥匙由你的口令派生，只在内存里。

想自动解锁，可以在 start.cmd 里加一行：

  set PODCHAT_KEY_IN_DATA=1

这样会把 master.key 放进 data\.keys\，启动即自动解锁。
此时整个文件夹等于保险箱连着钥匙。

五、端口
-------

默认 2333。被占了会自动顺延到 2334/2335…… 实际端口在 data\.runtime.json 里
（无壳模式也会打印在黑窗口里）。

六、常见问题
-----------

双击 PodChat.exe 没窗口 / 报 WebView2 相关错误
  安装系统的 WebView2 Runtime：
  https://developer.microsoft.com/microsoft-edge/webview2/
  或先用同目录的 start.cmd 无壳兜底。

窗口关掉了但进程还在
  正常：关窗只是隐藏到托盘。托盘右键 →「退出 PodChat」才会停服务。

双击 start.cmd 一闪就没
  它会 pause 的。如果没停住，把整个文件夹加进杀软白名单。

提示「这个目录不能写」
  挪到桌面 / D 盘 / U 盘根目录。

页面白 / 连不上
  看 data\logs\podchat.err.log；看是否已有另一个实例占着同一个数据目录。

agent 回一句「vault 已锁定」
  去 设置 → 安全 输口令解锁。空闲 30 分钟会自动锁，可在设置里改成从不上锁。

提示「端口 2333 被占，已顺延」
  正常行为。

第一次打开没有对话
  会自动种一个 mock provider + 一个 agent「知理」用来验链路。
  接真模型：设置 → 供应商，加 openai-compat + Base URL + key。

SmartScreen / 杀软提示
  裸 exe 未做代码签名，首次运行可能弹 SmartScreen；点「更多信息 → 仍要运行」。
  不保证没有提示。

七、包里有什么
-------------

PodChat.exe                  桌面壳（双击打开）
node.exe                     自带 Node {{NODE}}
dist\                        服务端 + 前端构建产物
node_modules\                生产依赖
launcher.mjs                 启动器（可写检测 / 单实例 / 起服务 / 开浏览器）
start.cmd  stop.cmd         无壳兜底
README-便携版.txt            这个文件
NODE-LICENSE.txt             Node 的许可
licenses\THIRD-PARTY.md      依赖的许可汇总
UPDATE-NOTES-{{VERSION}}.txt 这一版改了什么
更新日志.md                  历次版本都改了什么
PORTABLE-MANIFEST.json       打包清单（版本、node/壳的 sha256、文件数）

包里没有 data\、没有 master.key、没有 portable.json、没有日志。
{{else}}
PodChat 便携版 {{VERSION}}
=====================

自带 Node {{NODE}}，这台电脑不用装 Node。
解压 → 双击 start.cmd → 浏览器自己打开 → 输口令。

一、第一次用
-----------

1. 解压到一个能写的地方：桌面、D 盘、U 盘根目录都行。
2. 双击 start.cmd。会弹一个黑窗口，服务起来后自动开浏览器
   （默认 http://127.0.0.1:2333，端口被占会自动顺延）。
3. 第一次打开会让你设口令（至少 4 位），设完就能用。

口令模式下加密钥匙只在内存里，不落盘。整个文件夹拷到另一台电脑，
输同样的口令就能接着用。

关掉服务：在黑窗口里按 Ctrl+C，或者双击 stop.cmd。

二、数据在哪
-----------

全都在这一个文件夹里，跟着包走：

  data\
    app.db            消息 / agent / 记忆 / 成本账本（SQLite）
    blobs\  avatars\  图片
    files\            agent 工作区与共享区
    audit\            文件操作审计
    logs\             podchat.out.log / podchat.err.log
    .runtime.json     当前端口和 pid

备份：用完关掉服务，把整个 data\ 拷走，或者用 设置 → 数据 → 一键备份。

三、升级
-------

1. 先 stop.cmd 停掉服务
2. 把新包解压到新目录
3. 把旧目录里的 data\ 整个拷到新目录（覆盖）
4. 双击新的 start.cmd，数据库会在启动时自动迁移

四、关于密钥
-----------

默认是口令模式：加密钥匙由你的口令派生，只在内存里。

想双击就自动解锁，可以在 start.cmd 里加一行：

  set PODCHAT_KEY_IN_DATA=1

这样会把 master.key 放进 data\.keys\，启动即自动解锁。
此时整个文件夹等于保险箱连着钥匙。

五、端口
-------

默认 2333。被占了会自动顺延到 2334/2335…… 实际端口在黑窗口里，
以及 data\.runtime.json 里。

六、常见问题
-----------

双击 start.cmd 一闪就没
  它会 pause 的。如果没停住，把整个文件夹加进杀软白名单。

提示「这个目录不能写」
  挪到桌面 / D 盘 / U 盘根目录。

浏览器打开了但页面白 / 连不上
  看黑窗口里的实际端口；看 data\logs\podchat.err.log。

agent 回一句「vault 已锁定」
  去 设置 → 安全 输口令解锁。空闲 30 分钟会自动锁，可在设置里改成从不上锁。

提示「端口 2333 被占，已顺延」
  正常行为。

第一次打开没有对话
  会自动种一个 mock provider + 一个 agent「知理」用来验链路。
  接真模型：设置 → 供应商，加 openai-compat + Base URL + key。

SmartScreen / 杀软提示
  首次运行会弹 SmartScreen，点「更多信息 → 仍要运行」。

七、包里有什么
-------------

node.exe                     自带 Node {{NODE}}
dist\                        服务端 + 前端构建产物
node_modules\                生产依赖
launcher.mjs                 启动器（可写检测 / 单实例 / 起服务 / 开浏览器）
start.cmd  stop.cmd
README-便携版.txt            这个文件
NODE-LICENSE.txt             Node 的许可
licenses\THIRD-PARTY.md      依赖的许可汇总
UPDATE-NOTES-{{VERSION}}.txt 这一版改了什么
更新日志.md                  历次版本都改了什么
PORTABLE-MANIFEST.json       打包清单（版本、node 的 sha256、文件数）

包里没有 data\、没有 master.key、没有日志。
{{endif}}
