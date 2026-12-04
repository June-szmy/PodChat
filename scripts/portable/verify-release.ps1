# PodChat 发布包校验器
#
# 干两件事：
#   1) 验签：SHA256SUMS.txt 是发布者私钥签的（SSH 签名），改一个字节就验不过
#   2) 验哈希：按 SHA256SUMS.txt 逐个比对目录里的文件
#
# 用法：
#   双击 verify-release.cmd
#   或 powershell -NoProfile -ExecutionPolicy Bypass -File verify-release.ps1
#
# 依赖：Windows 10 1809+ 自带的 ssh-keygen（C:\Windows\System32\OpenSSH\）。
# 没有 ssh-keygen 时只做哈希比对，并在结果里明确说「签名没验」。
#
# Created by Zhili
# Executive Produced by June
[CmdletBinding()]
param(
  [string]$Dir = '',
  [string]$Identity = 'podchat-release'
)

# ★ $PSScriptRoot 在 PS 5.1 的 -File 场景下偶尔是空的（advanced script 的 param
#   默认值求值早于它落地），退回 $MyInvocation 拿脚本目录。
if (-not $Dir) {
  $Dir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
}

$ErrorActionPreference = 'Stop'
$script:ok = $true        # 硬失败（哈希对不上 / 签名验不过）
$script:sigNote = $false  # 签名没验（缺工具或缺文件）—— 不算失败，但要明说

function Good($msg) { Write-Host "  [OK] $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "  [??] $msg" -ForegroundColor Yellow; $script:sigNote = $true }
function Fail($msg) { Write-Host "  [!!] $msg" -ForegroundColor Red; $script:ok = $false }
function Info($msg) { Write-Host "  $msg" -ForegroundColor Gray }

Write-Host ''
Write-Host '  PodChat 发布包校验' -ForegroundColor Cyan
Write-Host '  ------------------' -ForegroundColor Cyan
Info "目录：$Dir"
Write-Host ''

# ---------------------------------------------------------------- 前置文件

$sumsPath = Join-Path $Dir 'SHA256SUMS.txt'
$sigPath = Join-Path $Dir 'SHA256SUMS.txt.sig'
$signersPath = Join-Path $Dir 'allowed_signers'

if (-not (Test-Path -LiteralPath $sumsPath)) {
  Fail "找不到 SHA256SUMS.txt"
  Write-Host ''
  exit 1
}

# ---------------------------------------------------------------- 找 ssh-keygen

$ssh = $null
$cand = @()
$cmdSsh = Get-Command ssh-keygen -ErrorAction SilentlyContinue
if ($cmdSsh) { $cand += $cmdSsh.Source }
$cand += (Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe')
foreach ($c in $cand) {
  if ($c -and (Test-Path -LiteralPath $c)) { $ssh = $c; break }
}

# ---------------------------------------------------------------- 验签

if (-not $ssh) {
  Warn '这台机器上没有 ssh-keygen，签名没验（只比哈希）'
} elseif (-not (Test-Path -LiteralPath $sigPath) -or -not (Test-Path -LiteralPath $signersPath)) {
  Warn '缺少 SHA256SUMS.txt.sig 或 allowed_signers，签名没验（只比哈希）'
} else {
  # ssh-keygen 在 Windows 上处理不了含中文的参数路径，所以把要签的三个文件
  # 复制到一个纯 ASCII 的临时目录再验。
  $scratch = $null
  foreach ($base in @($env:TEMP, (Join-Path $env:PUBLIC 'podchat-verify'), "$env:SystemDrive\podchat-verify")) {
    if (-not $base) { continue }
    if ($base -match '[^\x00-\x7F]') { continue }
    try {
      $d = Join-Path $base ('podchat-verify-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
      New-Item -ItemType Directory -Path $d -Force | Out-Null
      $scratch = $d
      break
    } catch { }
  }

  if (-not $scratch) {
    Warn '找不到可写的纯 ASCII 临时目录，签名没验（只比哈希）'
  } else {
    try {
      foreach ($f in @('SHA256SUMS.txt', 'SHA256SUMS.txt.sig', 'allowed_signers')) {
        Copy-Item -LiteralPath (Join-Path $Dir $f) -Destination (Join-Path $scratch $f) -Force
      }
      $outFile = Join-Path $scratch 'verify.out'
      $errFile = Join-Path $scratch 'verify.err'
      $p = Start-Process -FilePath $ssh `
        -ArgumentList @('-Y', 'verify', '-f', (Join-Path $scratch 'allowed_signers'), '-I', $Identity, '-n', 'podchat-release', '-s', (Join-Path $scratch 'SHA256SUMS.txt.sig')) `
        -RedirectStandardInput (Join-Path $scratch 'SHA256SUMS.txt') `
        -RedirectStandardOutput $outFile `
        -RedirectStandardError $errFile `
        -NoNewWindow -Wait -PassThru

      # ★ [string] 兜底：空文件时 Get-Content -Raw 返回 $null，直接 .Trim() 会炸
      $outText = if (Test-Path -LiteralPath $outFile) { [string](Get-Content -LiteralPath $outFile -Raw) } else { '' }
      $errText = if (Test-Path -LiteralPath $errFile) { [string](Get-Content -LiteralPath $errFile -Raw) } else { '' }

      if ($p.ExitCode -eq 0 -and $outText -match 'Good') {
        Good "签名有效：SHA256SUMS.txt 确实是 $Identity 签的"
        Info ($outText.Trim())
      } else {
        Fail '签名验证失败 —— 这个包不是原发布者发的，或者被改过'
        if ($outText.Trim()) { Info $outText.Trim() }
        if ($errText.Trim()) { Info $errText.Trim() }
      }
    } finally {
      Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

# ---------------------------------------------------------------- 验哈希

Write-Host ''
$lines = @(Get-Content -LiteralPath $sumsPath -Encoding UTF8)
$checked = 0
foreach ($line in $lines) {
  $t = $line.Trim()
  if (-not $t) { continue }
  if ($t -match '^([0-9a-fA-F]{64})\s+(.+)$') {
    $want = $Matches[1].ToLower()
    $name = $Matches[2].Trim()
    $checked++
    $target = Join-Path $Dir $name
    if (-not (Test-Path -LiteralPath $target)) {
      Fail "缺文件：$name"
      continue
    }
    $actual = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLower()
    if ($actual -eq $want) {
      Good "$name"
      Info "    SHA256 $actual"
    } else {
      Fail "$name 的 SHA256 对不上"
      Info "    清单 $want"
      Info "    实际 $actual"
    }
  }
}

if ($checked -eq 0) {
  Fail 'SHA256SUMS.txt 里没有可识别的条目'
}

# ---------------------------------------------------------------- 结论

Write-Host ''
Write-Host ('  ' + ('-' * 34)) -ForegroundColor Cyan
if (-not $script:ok) {
  Write-Host '  结论：有问题，别用这个包' -ForegroundColor Red
  Write-Host '        先去发布页重新下一个；还不行就把上面输出发给发布者' -ForegroundColor Red
  Write-Host ''
  exit 1
} elseif ($script:sigNote) {
  Write-Host '  结论：文件完整（哈希全对），但签名没验' -ForegroundColor Yellow
  Write-Host '        能跑；只是没法确认「是谁发的」——要确认就问发布者要公钥指纹' -ForegroundColor Yellow
  Write-Host ''
  exit 0
} else {
  Write-Host '  结论：全部通过，这个包可以放心用' -ForegroundColor Green
  Write-Host ''
  exit 0
}
