# podchat 启动器（Windows）
# 检测 Node 版本 → 装依赖 → 起服务；端口被占自动顺延由服务自己处理
#
# Created by Zhili
# Executive Produced by June
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

Write-Host ''
Write-Host '  podchat 启动器' -ForegroundColor Cyan
Write-Host '  ----------------' -ForegroundColor Cyan

# 1) Node 版本
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host '✗ 没找到 Node。装一个再来：' -ForegroundColor Red
  Write-Host '    winget install OpenJS.NodeJS.LTS'
  Read-Host '按回车退出'
  exit 1
}
$ver = (& node -v).Trim()
$major = [int]($ver -replace '^v(\d+)\..*$', '$1')
Write-Host "  Node $ver" -ForegroundColor Green
if ($major -lt 24) {
  Write-Host "✗ 需要 Node 24 或更高（当前 $ver）。node:sqlite 是内置模块，低于 24 没有。" -ForegroundColor Red
  Write-Host '    winget install OpenJS.NodeJS.LTS'
  Read-Host '按回车退出'
  exit 1
}

# 2) 依赖
if (-not (Test-Path (Join-Path $here 'node_modules\fastify'))) {
  Write-Host '  首次启动，装运行时依赖…' -ForegroundColor Yellow
  if (Test-Path (Join-Path $here 'package-lock.json')) {
    & npm ci --omit=dev
  } else {
    & npm install --omit=dev --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Host '✗ 依赖安装失败。' -ForegroundColor Red
    Read-Host '按回车退出'
    exit 1
  }
}

# 3) 构建产物
if (-not (Test-Path (Join-Path $here 'dist\server.js'))) {
  Write-Host '  没有 dist/，先构建（需要 dev 依赖）…' -ForegroundColor Yellow
  & npm install --no-audit --no-fund
  & npm run build
  if ($LASTEXITCODE -ne 0) {
    Write-Host '✗ 构建失败。' -ForegroundColor Red
    Read-Host '按回车退出'
    exit 1
  }
}

# 4) 起服务
Write-Host '  启动服务（Ctrl+C 停止）…' -ForegroundColor Green
Write-Host ''
& node dist/server.js

Read-Host '服务已退出，按回车关闭'
