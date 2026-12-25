<#
.SYNOPSIS
  直接下载官方 Microsoft Visual Studio 2022 Build Tools 并安装至指定目录。
  编译 Folio 的 Tauri v2 Rust 后端（rusqlite + WebView2）需要 MSVC 与 Windows SDK。
#>
param(
  [string]$InstallPath = $(if ($env:VS_BUILDTOOLS_DIR) { $env:VS_BUILDTOOLS_DIR } else { Join-Path $env:LOCALAPPDATA 'VSBuildTools' })
)

$ErrorActionPreference = 'Stop'
$installerDir = Join-Path $env:TEMP 'folio-msvc-setup'
$installer    = Join-Path $installerDir 'vs_buildtools.exe'

New-Item -ItemType Directory -Force -Path $installerDir | Out-Null

if (-not (Test-Path $installer)) {
  Write-Host "正在下载官方 Visual Studio 2022 Build Tools 引导程序..." -ForegroundColor Cyan
  curl.exe -fSL --max-time 60 -o $installer 'https://aka.ms/vs/17/release/vs_buildtools.exe'
  if ($LASTEXITCODE -ne 0) { throw "下载 vs_buildtools.exe 失败" }
}

$sig = Get-AuthenticodeSignature $installer
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notlike '*Microsoft Corporation*') {
  throw "安装包签名校验未通过: $($sig.Status)"
}

$argsList = @(
  '--passive',
  '--wait',
  '--norestart',
  '--nocache',
  '--installPath', $InstallPath,
  '--add', 'Microsoft.VisualStudio.Workload.VCTools',
  '--includeRecommended'
)

Write-Host "正在拉起管理员安装程序，目标目录: $InstallPath" -ForegroundColor Cyan
$proc = Start-Process -FilePath $installer -ArgumentList $argsList -Verb RunAs -PassThru -Wait
Write-Host "Visual Studio Build Tools 安装退出码: $($proc.ExitCode)"

$cl = Get-ChildItem -Path $InstallPath -Filter 'cl.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if ($cl) {
  Write-Host "安装成功，已核验 MSVC 编译器位于: $($cl.FullName)" -ForegroundColor Green
} else {
  throw "未在 $InstallPath 下找到 cl.exe（退出码 $($proc.ExitCode)）"
}
