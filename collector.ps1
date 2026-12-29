# Daozai process-manager bridge: snapshot collector.
# Protocol: the parent process writes one "snap" line to stdin per request;
# this script answers with exactly one compact JSON line on stdout.
# ASCII only on purpose: Windows PowerShell 5.1 garbles non-BOM UTF-8 sources.

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

$script:cores = [Environment]::ProcessorCount
$script:prevCpu = @{}
$script:ppidAt = [DateTime]::MinValue
$script:ppid = @{}
$script:created = @{}
$script:prevAt = [DateTime]::UtcNow
$script:memTotalMB = 0
$script:memFreeMB = 0
$script:memAt = [DateTime]::MinValue
$script:samples = 0

$protectedNames = @(
    'idle', 'system', 'system idle process', 'registry', 'memory compression',
    'secure system', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'smss',
    'sihost', 'fontdrvhost', 'audiodg', 'dwm', 'wudfhost', 'spoolsv', 'msmpeng',
    'svchost', 'explorer', 'lsaiso', 'lsm', 'samss', 'sppsvc',
    'securityhealthservice', 'msmpsvc', 'mpdefendercoreservice', 'nissrv'
)

function Read-Memory {
    $os = Get-CimInstance Win32_OperatingSystem
    if ($null -ne $os) {
        $script:memTotalMB = [int]([double]$os.TotalVisibleMemorySize / 1024.0)
        $script:memFreeMB = [int]([double]$os.FreePhysicalMemory / 1024.0)
        $script:memAt = [DateTime]::UtcNow
    }
}

function Get-Snapshot {
    $now = [DateTime]::UtcNow
    $dt = ($now - $script:prevAt).TotalMilliseconds
    if ($dt -lt 200) { $dt = 200 }
    if ($script:memTotalMB -le 0 -or ($now - $script:memAt).TotalSeconds -ge 10) { Read-Memory }
    if (($now - $script:ppidAt).TotalSeconds -ge 5) {
        $script:ppid = @{}
        $script:created = @{}
        try {
            foreach ($c in (Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate)) {
                $script:ppid[[int]$c.ProcessId] = [int]$c.ParentProcessId
                try { $script:created[[int]$c.ProcessId] = [long](([DateTimeOffset]$c.CreationDate).ToUnixTimeMilliseconds()) } catch { }
            }
        } catch { }
        $script:ppidAt = $now
    }

    $rows = New-Object System.Collections.ArrayList
    $nextCpu = @{}
    $sumCpu = 0.0

    foreach ($p in (Get-Process)) {
        if ($p.Id -eq 0) { continue }
        $cpuMs = -1.0
        try { $cpuMs = $p.TotalProcessorTime.TotalMilliseconds } catch { }
        $mem = 0.0
        try { $mem = [math]::Round($p.WorkingSet64 / 1MB, 1) } catch { }
        $pct = -1.0
        if ($cpuMs -ge 0) {
            $nextCpu[$p.Id] = $cpuMs
            if ($script:prevCpu.ContainsKey($p.Id)) {
                $delta = $cpuMs - $script:prevCpu[$p.Id]
                if ($delta -lt 0) { $delta = 0 }
                $pct = [math]::Round(($delta / $dt / $script:cores) * 100.0, 1)
                $sumCpu += $pct
            }
        }
        $name = $p.ProcessName
        $key = $name.ToLowerInvariant()
        $isProtected = ($p.Id -le 4) -or ($protectedNames -contains $key)
        $ppid = 0
        if ($script:ppid.ContainsKey($p.Id)) { $ppid = $script:ppid[$p.Id] }
        # startedAt: 进程创建时间（Unix 毫秒），用来核对「是不是同一个实例」；读不到为 0
        $startedAt = 0L
        try { $startedAt = [long](([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()) } catch { }
        if ($startedAt -le 0 -and $script:created.ContainsKey($p.Id)) { $startedAt = [long]$script:created[$p.Id] }
        $null = $rows.Add([ordered]@{
            pid       = $p.Id
            ppid      = $ppid
            name      = $name
            memMB     = $mem
            cpuPct    = $pct
            protected = $isProtected
            startedAt = $startedAt
        })
    }

    $script:prevCpu = $nextCpu
    $script:prevAt = $now

    $usedMB = $script:memTotalMB - $script:memFreeMB
    if ($usedMB -lt 0) { $usedMB = 0 }
    $memPct = 0.0
    if ($script:memTotalMB -gt 0) {
        $memPct = [math]::Round(($usedMB / $script:memTotalMB) * 100.0, 1)
    }
    $cpuPct = [math]::Round($sumCpu, 1)
    if ($cpuPct -gt 100.0) { $cpuPct = 100.0 }
    # 第一次采样没有上一次的 CPU 时间做差，不能把 0% 当成真实读数
    $cpuReady = ($script:samples -gt 0)
    $script:samples = $script:samples + 1

    return [ordered]@{
        at       = [long](([DateTimeOffset]$now).ToUnixTimeMilliseconds())
        cores    = $script:cores
        cpuReady = $cpuReady
        cpu      = $(if ($cpuReady) { $cpuPct } else { $null })
        mem   = [ordered]@{
            usedPct = $memPct
            usedMB  = $usedMB
            totalMB = $script:memTotalMB
        }
        count    = $rows.Count
        procs    = $rows
    }
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim() -eq 'quit') { break }
    if ($line.Trim() -ne 'snap') { continue }
    $snapshot = Get-Snapshot
    $json = ConvertTo-Json -InputObject $snapshot -Depth 4 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}
