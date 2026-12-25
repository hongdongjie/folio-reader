<#
.SYNOPSIS
  将已编译并校验的 Folio 正式版部署到指定安装目录，
  创建桌面与开始菜单快捷方式，并注册 .epub 双击关联与隔离启动验证。
#>
param(
  [string]$InstallDir = '',
  [switch]$SkipLaunchCheck
)

$ErrorActionPreference = 'Stop'
if (-not $InstallDir -or -not $InstallDir.Trim()) {
  if ($env:FOLIO_INSTALL_DIR -and $env:FOLIO_INSTALL_DIR.Trim()) {
    $InstallDir = $env:FOLIO_INSTALL_DIR.Trim()
  } else {
    $existingCli = Get-Command 'folio-cli' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($existingCli -and $existingCli.Source -and (Test-Path (Join-Path (Split-Path -Parent $existingCli.Source) 'Folio.exe'))) {
      $InstallDir = Split-Path -Parent $existingCli.Source
    } else {
      $InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\Folio'
    }
  }
}
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SourceExe = Join-Path $RepoRoot 'src-tauri\target\release\folio-reader.exe'
$SourceCliExe = Join-Path $RepoRoot 'src-tauri\target\release\folio-cli.exe'
$SourceIcon = Join-Path $RepoRoot 'src-tauri\icons\icon.ico'

if (-not (Test-Path $SourceExe)) {
  throw "未找到已编译的发行版程序: $SourceExe，请先运行 npm run build:desktop。"
}
if (-not (Test-Path $SourceCliExe)) {
  throw "未找到已编译的 CLI 程序: $SourceCliExe，请先运行 npm run build:desktop。"
}
$DistIndex = Join-Path $RepoRoot 'dist\index.html'
if (-not (Test-Path $DistIndex)) {
  throw "未找到前端构建产物 $DistIndex，请先运行 npm run build:desktop。"
}
$distHtml = Get-Content $DistIndex -Raw
$assetMatch = [regex]::Match($distHtml, 'assets/(index-[A-Za-z0-9_-]+\.js)')
if (-not $assetMatch.Success) {
  throw "无法从 $DistIndex 解析前端主包文件名，请重新运行 npm run build:desktop。"
}
$expectedAsset = $assetMatch.Groups[1].Value
$exeBytes = [System.IO.File]::ReadAllBytes($SourceExe)
$exeAscii = [System.Text.Encoding]::ASCII.GetString($exeBytes)
if (-not $exeAscii.Contains($expectedAsset)) {
  throw "检测到 $SourceExe 未内嵌最新前端产物 $expectedAsset（可能误用了裸 cargo build --release），请运行 npm run build:desktop 重新构建。"
}

# Verify write access to target directory (works without elevation once the user grants Modify on $InstallDir)
function Test-DirectoryWritable([string]$DirPath) {
  $probeDir = $DirPath
  while (-not (Test-Path $probeDir)) {
    $parent = Split-Path -Parent $probeDir
    if (-not $parent -or $parent -eq $probeDir) { return $false }
    $probeDir = $parent
  }
  $probeFile = Join-Path $probeDir (".folio-write-probe-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  try {
    [System.IO.File]::WriteAllText($probeFile, '')
    Remove-Item $probeFile -Force -ErrorAction SilentlyContinue
    return $true
  } catch {
    return $false
  }
}

if (-not (Test-DirectoryWritable $InstallDir)) {
  Write-Host "当前账户对目标目录 $InstallDir 没有写入权限，请以管理员身份运行本脚本，或先对该目录授予当前用户修改权限。" -ForegroundColor Yellow
  throw "Write permission required for $InstallDir"
}

Write-Host "[1/5] 检查并结束运行中的 Folio 进程..." -ForegroundColor Cyan
Get-Process -Name 'Folio', 'folio-reader', 'folio-cli' -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Host "  正在关闭进程 $($_.Name) (PID $($_.Id))"
  Stop-Process -Id $_.Id -Force
}
Start-Sleep -Milliseconds 300

Write-Host "[2/5] 部署可执行文件到 $InstallDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$TargetExe = Join-Path $InstallDir 'Folio.exe'
$TargetCliExe = Join-Path $InstallDir 'folio-cli.exe'
$TargetIcon = Join-Path $InstallDir 'icon.ico'

if ((Test-Path $TargetExe) -or (Test-Path $TargetCliExe)) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupDir = Join-Path $InstallDir "previous\$stamp"
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  if (Test-Path $TargetExe) {
    Copy-Item $TargetExe (Join-Path $backupDir 'Folio.exe') -Force
  }
  if (Test-Path $TargetCliExe) {
    Copy-Item $TargetCliExe (Join-Path $backupDir 'folio-cli.exe') -Force
  }
  Write-Host "  已保留旧版回退备份: $backupDir"
}

Copy-Item $SourceExe $TargetExe -Force
Copy-Item $SourceCliExe $TargetCliExe -Force
if (Test-Path $SourceIcon) {
  Copy-Item $SourceIcon $TargetIcon -Force
}

$hash = (Get-FileHash -Algorithm SHA256 $TargetExe).Hash
$cliHash = (Get-FileHash -Algorithm SHA256 $TargetCliExe).Hash
$gitSha = try { (git -C $RepoRoot rev-parse --short HEAD 2>$null).Trim() } catch { 'unknown' }
$appVersion = try { ((Get-Content (Join-Path $RepoRoot 'package.json') -Raw) | ConvertFrom-Json).version } catch { '0.2.0' }
$manifest = [ordered]@{
  productName = 'Folio'
  version     = $appVersion
  gitCommit   = $gitSha
  installedAt = (Get-Date).ToString('o')
  installDir  = $InstallDir
  exePath     = $TargetExe
  sha256      = $hash
  cliExePath  = $TargetCliExe
  cliSha256   = $cliHash
}
$manifest | ConvertTo-Json -Depth 3 | Set-Content -Path (Join-Path $InstallDir 'release-info.json') -Encoding UTF8

# Ensure InstallDir is present in User PATH so `folio-cli` is directly callable from any shell.
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$normalizedInstallDir = $InstallDir.TrimEnd('\')
$pathEntries = @()
if ($userPath) {
  $pathEntries = $userPath -split ';' | Where-Object { $_.Trim() -ne '' }
}
$alreadyInPath = $pathEntries | Where-Object { $_.Trim().TrimEnd('\') -ieq $normalizedInstallDir }
if (-not $alreadyInPath) {
  $newUserPath = if ($userPath -and $userPath.Trim() -ne '') { "$($userPath.TrimEnd(';'));$normalizedInstallDir" } else { $normalizedInstallDir }
  [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
  Write-Host "  已将 $normalizedInstallDir 加入当前用户 PATH（新终端生效）" -ForegroundColor Green
}

Write-Host "[3/5] 创建开始菜单与桌面快捷方式..." -ForegroundColor Cyan
$wsh = New-Object -ComObject WScript.Shell
$desktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Folio.lnk'
$startMenuDir = Join-Path ([Environment]::GetFolderPath('Programs')) ''
$startMenuLink = Join-Path $startMenuDir 'Folio.lnk'

foreach ($lnkPath in @($desktopLink, $startMenuLink)) {
  $sc = $wsh.CreateShortcut($lnkPath)
  $sc.TargetPath = $TargetExe
  $sc.WorkingDirectory = $InstallDir
  $sc.Description = 'Folio — 纯 EPUB 与 AI 伴读原生轻量阅读器'
  if (Test-Path $TargetIcon) { $sc.IconLocation = "$TargetIcon,0" }
  $sc.Save()
  Write-Host "  已创建快捷方式: $lnkPath"
}

Write-Host "[4/5] 注册 .epub 双击关联与系统应用信息..." -ForegroundColor Cyan
$progId = 'Folio.EPUB'
$iconRef = if (Test-Path $TargetIcon) { "`"$TargetIcon`",0" } else { "`"$TargetExe`",0" }
$openCmd = "`"$TargetExe`" `"%1`""

# Register ProgId + OpenWith + Default Apps Capabilities under HKCU (clean per-user registration)
$regOps = @(
  @{ Path = "HKCU:\Software\Classes\$progId"; Name = '(default)'; Value = 'EPUB 电子书 (Folio)' },
  @{ Path = "HKCU:\Software\Classes\$progId"; Name = 'FriendlyTypeName'; Value = 'EPUB 电子书' },
  @{ Path = "HKCU:\Software\Classes\$progId\DefaultIcon"; Name = '(default)'; Value = $iconRef },
  @{ Path = "HKCU:\Software\Classes\$progId\shell\open\command"; Name = '(default)'; Value = $openCmd },
  @{ Path = 'HKCU:\Software\Classes\.epub'; Name = '(default)'; Value = $progId },
  @{ Path = 'HKCU:\Software\Classes\.epub'; Name = 'Content Type'; Value = 'application/epub+zip' },
  @{ Path = 'HKCU:\Software\Classes\.epub\OpenWithProgids'; Name = $progId; Value = '' },
  @{ Path = 'HKCU:\Software\Classes\Applications\Folio.exe'; Name = 'FriendlyAppName'; Value = 'Folio' },
  @{ Path = 'HKCU:\Software\Classes\Applications\Folio.exe\DefaultIcon'; Name = '(default)'; Value = $iconRef },
  @{ Path = 'HKCU:\Software\Classes\Applications\Folio.exe\shell\open\command'; Name = '(default)'; Value = $openCmd },
  @{ Path = 'HKCU:\Software\Classes\Applications\Folio.exe\SupportedTypes'; Name = '.epub'; Value = '' },
  @{ Path = 'HKCU:\Software\Folio\Capabilities'; Name = 'ApplicationName'; Value = 'Folio' },
  @{ Path = 'HKCU:\Software\Folio\Capabilities'; Name = 'ApplicationDescription'; Value = 'Folio — 纯 EPUB 与 AI 伴读原生轻量阅读器' },
  @{ Path = 'HKCU:\Software\Folio\Capabilities\FileAssociations'; Name = '.epub'; Value = $progId },
  @{ Path = 'HKCU:\Software\RegisteredApplications'; Name = 'Folio'; Value = 'Software\Folio\Capabilities' }
)

foreach ($op in $regOps) {
  New-Item -Path $op.Path -Force | Out-Null
  New-ItemProperty -Path $op.Path -Name $op.Name -Value $op.Value -PropertyType String -Force | Out-Null
}

# Notify Windows Explorer of file association changes
Add-Type -Namespace Win32 -Name ShellNotify -MemberDefinition @"
  [System.Runtime.InteropServices.DllImport("shell32.dll")]
  public static extern void SHChangeNotify(int wEventId, int uFlags, System.IntPtr dwItem1, System.IntPtr dwItem2);
"@ -ErrorAction SilentlyContinue
[Win32.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)

Write-Host "[5/5] 核验安装结果与隔离启动..." -ForegroundColor Cyan
if (-not (Test-Path $TargetExe)) { throw "未找到部署后的 $TargetExe" }
if (-not (Test-Path $TargetCliExe)) { throw "未找到部署后的 $TargetCliExe" }
$sizeMB = [math]::Round((Get-Item $TargetExe).Length / 1MB, 2)
$cliSizeMB = [math]::Round((Get-Item $TargetCliExe).Length / 1MB, 2)
Write-Host "  安装目录: $InstallDir" -ForegroundColor Green
Write-Host "  主程序大小: $sizeMB MB | SHA-256: $hash" -ForegroundColor Green
Write-Host "  CLI 大小:   $cliSizeMB MB | SHA-256: $cliHash" -ForegroundColor Green

if (-not $SkipLaunchCheck) {
  $isoDir = Join-Path $env:TEMP ("folio-deploy-smoke-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $isoDir | Out-Null
  $prevEnv = $env:FOLIO_DATA_DIR
  try {
    $env:FOLIO_DATA_DIR = $isoDir
    $p = Start-Process -FilePath $TargetExe -WorkingDirectory $InstallDir -PassThru
    Start-Sleep -Seconds 2
    if ($p.HasExited) {
      throw "隔离启动校验失败，进程异常退出（退出码 $($p.ExitCode)）"
    }
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path (Join-Path $isoDir 'folio.db'))) {
      throw "隔离启动未生成 folio.db"
    }
    $cliVerRaw = & $TargetCliExe version --json --data-dir $isoDir
    if ($LASTEXITCODE -ne 0) {
      throw "folio-cli version 校验失败（退出码 $LASTEXITCODE）"
    }
    $cliVer = $cliVerRaw | ConvertFrom-Json
    if (-not $cliVer.db_exists) {
      throw "folio-cli 未检测到隔离库 folio.db"
    }
    $cliListRaw = & $TargetCliExe list --json --data-dir $isoDir
    if ($LASTEXITCODE -ne 0) {
      throw "folio-cli list 校验失败（退出码 $LASTEXITCODE）"
    }
    $null = $cliListRaw | ConvertFrom-Json
    Write-Host "  隔离启动校验通过（Folio.exe + folio-cli.exe 均正常）" -ForegroundColor Green
  } finally {
    if ($null -eq $prevEnv) { Remove-Item Env:FOLIO_DATA_DIR -ErrorAction SilentlyContinue } else { $env:FOLIO_DATA_DIR = $prevEnv }
    Remove-Item $isoDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$userChoice = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.epub\UserChoice' -ErrorAction SilentlyContinue).ProgId
if ($userChoice -and $userChoice -ne $progId) {
  Write-Host "`n提示：Windows 当前将 .epub 默认关联锁定为 $userChoice。" -ForegroundColor Yellow
  Write-Host "Folio 已注册为系统 .epub 应用：请右键任意 .epub 文件 →「打开方式」→ 选择「Folio」→ 点「始终」即可切换生效。" -ForegroundColor Yellow
} else {
  Write-Host "`n.epub 文件关联已就绪。" -ForegroundColor Green
}
Write-Host "`nFolio 部署完成！" -ForegroundColor Green
