# 岛仔进程桥接器 · 国内镜像一键安装（v2.1.4）
# 用法（Windows PowerShell，普通用户权限即可）：
#   irm https://cdn.jsdelivr.net/gh/wings-of-liberty-zdy/daozai-process-bridge@v2.1.4/install.ps1 | iex
# 它从 jsDelivr（GitHub 的 CDN 镜像）取桥接器文件；没有可用的 Node.js 18+ 时从 npmmirror 国内镜像下载官方 Node.js v26.15.1
# 运行时（SHA-256 校验；失败才回退 nodejs.org），都不访问 github.com。安装到 %LOCALAPPDATA%\DaozaiProcessBridge，不用管理员权限。
# 可用环境变量（测试/高级）：DAOZAI_INSTALL_DIR、DAOZAI_PORT、DAOZAI_FORCE_RUNTIME=1、DAOZAI_NO_START=1、DAOZAI_MIRROR_BASE。

$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

$base = $env:DAOZAI_MIRROR_BASE
if (-not $base) { $base = 'https://cdn.jsdelivr.net/gh/wings-of-liberty-zdy/daozai-process-bridge@v2.1.4' }
$base = $base.TrimEnd('/')
$dir = $env:DAOZAI_INSTALL_DIR
if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'DaozaiProcessBridge' }
$port = 39778
if ($env:DAOZAI_PORT -and $env:DAOZAI_PORT -match '^\d+$') { $port = [int]$env:DAOZAI_PORT }
$forceRuntime = ($env:DAOZAI_FORCE_RUNTIME -eq '1')
$noStart = ($env:DAOZAI_NO_START -eq '1')

$nodeVersion = 'v26.15.1'
$nodeZipUrl = 'https://npmmirror.com/mirrors/node/v26.15.1/node-v26.15.1-win-x64.zip'
$nodeZipUrl2 = 'https://nodejs.org/dist/v26.15.1/node-v26.15.1-win-x64.zip'
$nodeZipSha = 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e'
$nodePrefix = 'node-v26.15.1-win-x64/'

# 桥接器文件（关键代码文件钉 SHA-256：CDN 返回错误内容或被篡改就停止；.cmd/.vbs 从 mirror/*.txt 副本取）
$files = @(
  @{ p = 'proc-bridge.mjs'; h = '559e2bce5bebc8c5f3c9ff6bb6ed183514f5e43385caeba11671bf0a39dab619' },
  @{ p = 'collector.ps1'; h = '1af63e8b46fedc94f6ea8d6f26e1f9af42e49b6efa85734acf812a243cf31545' },
  @{ p = 'kill-executor.ps1'; h = '39fd515f9ea049c463bee99b0abe247c46d419e36b019afcdda7f50aceded838' },
  @{ p = 'quick-start.mjs'; h = 'c935faad29ca78ddd8a0216a77731eb5f09f54dfc7114e2f068bdf4abc8636ed' },
  @{ p = 'quick-start.cmd'; u = 'mirror/quick-start.cmd.txt'; h = '22d7efc203ba903ed1d84e7ba514c1c2230d233d7e4fa647818cbb60aef23b3e'; crlf = $true },
  @{ p = 'stop-bridge.cmd'; u = 'mirror/stop-bridge.cmd.txt'; h = ''; crlf = $true },
  @{ p = 'start-bridge.cmd'; u = 'mirror/start-bridge.cmd.txt'; h = ''; crlf = $true },
  @{ p = 'start-bridge.vbs'; u = 'mirror/start-bridge.vbs.txt'; h = '' },
  @{ p = 'install-autostart.vbs'; u = 'mirror/install-autostart.vbs.txt'; h = '' },
  @{ p = 'LICENSE'; h = '' },
  @{ p = 'README.md'; h = '' },
  @{ p = 'USAGE.md'; h = '' },
  @{ p = 'GUIDE-WITH-NODE.md'; h = '' },
  @{ p = 'GUIDE-WITHOUT-NODE.md'; h = '' }
)

function Test-NodeOk([string]$exe) {
  try {
    if (-not (Test-Path $exe)) { return $false }
    $v = & $exe -e "process.stdout.write(process.versions.node)" 2>$null
    if ($LASTEXITCODE -ne 0) { return $false }
    $major = [int]([string]$v).Trim().Split('.')[0]
    return ($major -ge 18)
  } catch { return $false }
}

Write-Host ""
Write-Host "== 岛仔进程管理器（控制版）· 桥接器安装（国内镜像） =="
Write-Host ""

Write-Host "[1/3] 下载桥接器文件（jsDelivr 国内可达镜像）到：$dir"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
foreach ($f in $files) {
  # jsDelivr 对 .cmd / .vbs 扩展名返回 403：这几个文件在仓库 mirror/ 下以同名 .txt 副本存放，下载后按原文件名保存
  $rel = $f.p
  if ($f.u) { $rel = $f.u }
  $u = $base + '/' + $rel
  $dest = Join-Path $dir $f.p
  $tmp = $dest + '.download'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $tmp -TimeoutSec 120
  } catch {
    throw "下载 $($f.p) 失败：$u （网络问题请稍后重试）"
  }
  if ($f.h) {
    $got = (Get-FileHash -Path $tmp -Algorithm SHA256).Hash.ToLower()
    if ($got -ne $f.h) {
      Remove-Item $tmp -Force -ErrorAction SilentlyContinue
      throw "下载的 $($f.p) 校验不一致（镜像可能返回了错误内容），已停止安装。请稍后重试。"
    }
  }
  if ($f.crlf) {
    # git/jsDelivr 给的是 LF；.cmd 存回 Windows 习惯的 CRLF（校验用下载到的原始字节）
    $txt = [IO.File]::ReadAllText($tmp, [Text.Encoding]::UTF8)
    $txt = $txt -replace "`r?`n", "`r`n"
    [IO.File]::WriteAllText($tmp, $txt, (New-Object System.Text.UTF8Encoding($false)))
  }
  Move-Item -Path $tmp -Destination $dest -Force
  Write-Host "   ok  $($f.p)"
}

$cfg = Join-Path $dir 'config.json'
if (-not (Test-Path $cfg)) {
  $json = '{"port":' + $port + ',"maxProcs":600,"refreshMs":1500,"requireToken":true,"allowKillDaozai":false}'
  [IO.File]::WriteAllText($cfg, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "   ok  config.json（端口 $port）"
} elseif ($env:DAOZAI_PORT) {
  try {
    $j = Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json
    $j.port = $port
    [IO.File]::WriteAllText($cfg, ($j | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "   ok  config.json（端口改为 $port）"
  } catch { Write-Host "   ! config.json 更新端口失败，保留原文件" }
} else {
  Write-Host "   ok  保留已有 config.json"
}

$nodeExe = $null
if (-not $forceRuntime) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    if (Test-NodeOk $cmd.Source) { $nodeExe = $cmd.Source }
  }
}

if ($nodeExe) {
  Write-Host "[2/3] 使用系统已装的 Node.js：$nodeExe"
} else {
  $runtimeExe = Join-Path $dir 'runtime\node.exe'
  if ((-not (Test-Path $runtimeExe)) -or $forceRuntime -or (-not (Test-NodeOk $runtimeExe))) {
    Write-Host "[2/3] 没有可用的 Node.js 18+：从 npmmirror 国内镜像下载官方 Node.js $nodeVersion 运行时（约 39 MB，免安装、不改系统）..."
    $zip = Join-Path $env:TEMP ('daozai-node-' + $nodeVersion + '-win-x64.zip')
    $ok = $false
    foreach ($u in @($nodeZipUrl, $nodeZipUrl2)) {
      try {
        if (Test-Path $zip) { Remove-Item $zip -Force }
        Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $zip -TimeoutSec 600
        $h = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()
        if ($h -eq $nodeZipSha) { $ok = $true; break }
        Write-Host "   ! 这个源校验不一致，换下一个..."
      } catch {
        Write-Host "   ! 这个源下载失败，换下一个..."
      }
    }
    if (-not $ok) {
      throw "Node.js 运行时下载失败（npmmirror 与 nodejs.org 都没成功）。可以稍后重试这条命令，或改用 GitHub 发布页的带运行时完整包。"
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'runtime') | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $z = [System.IO.Compression.ZipFile]::OpenRead($zip)
    try {
      $e1 = $z.GetEntry($nodePrefix + 'node.exe')
      if (-not $e1) { throw "下载的 Node 压缩包里找不到 node.exe" }
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e1, $runtimeExe, $true)
      $e2 = $z.GetEntry($nodePrefix + 'LICENSE')
      if ($e2) { [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e2, (Join-Path $dir 'runtime\LICENSE-node.txt'), $true) }
    } finally { $z.Dispose() }
    try { Remove-Item $zip -Force -ErrorAction SilentlyContinue } catch {}
    $info = "Node.js $nodeVersion (LTS) win-x64 official build; source zip sha256 $nodeZipSha; downloaded from npmmirror/nodejs.org mirror and verified." + [Environment]::NewLine
    [IO.File]::WriteAllText((Join-Path $dir 'runtime\NODE-VERSION.txt'), $info, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "   ok  runtime\node.exe 已放好（只给桥接器用）"
  } else {
    Write-Host "[2/3] 使用已装好的包内 Node.js 运行时：$runtimeExe"
  }
  $nodeExe = $runtimeExe
}

if ($noStart) {
  Write-Host "[3/3] 已跳过启动（DAOZAI_NO_START=1）"
} else {
  Write-Host "[3/3] 启动桥接器并确认就绪..."
  Write-Host ""
  $env:DAOZAI_ASK_COPY = '1'
  & $nodeExe (Join-Path $dir 'quick-start.mjs')
  Write-Host ""
  Write-Host "=============================================================="
  Write-Host " 安装完成：桥接器已在后台运行（关掉本窗口不影响它）。"
  Write-Host " 回到岛仔 -> 设置 -> 插件 -> 已安装 -> 进程管理器（控制版）-> 授权数据源："
  Write-Host ("   地址（默认已填）：http://127.0.0.1:" + $port + "/procs")
  Write-Host "   配对令牌：Ctrl+V 粘贴刚才复制的 dz2-... 令牌，然后保存。"
  Write-Host (" 没复制到剪贴板？令牌在这个文件里：" + $dir + "\token.txt")
  Write-Host (" 以后重启电脑：再运行一次这条命令，或双击 " + $dir + "\quick-start.cmd")
  Write-Host "=============================================================="
}
