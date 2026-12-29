# Daozai process-manager bridge: kill executor (identity verification + termination in one run).
# Protocol: one JSON object on stdin -> one compact JSON line on stdout.
#   in : { targets:[{pid,name,startedAt}], protected:[...], bridgePid, bridgePpid, allowDaozai }
#   out: { phase:'rejected', rejected:[{pid,name,reason}] }   (nothing is killed)
#        { phase:'executed', results:[{pid,name,outcome,detail}] }
# Outcome: killed | already_gone | changed | unknown | failed
#
# Identity: pid + name + startedAt (Unix milliseconds of StartTime, truncated to ms by ToUnixTimeMilliseconds
# on both the collector side and here - the same Process.StartTime source, so equality is exact; any
# difference or missing value is rejected).
# Termination: open the Process object's OS handle once (Process.Handle), verify name/StartTime from that
# same object, then TerminateProcess(handle) + WaitForSingleObject(handle, 2000) on that very handle, so a
# recycled PID cannot be hit. Process.Kill() alone is not used.
#
# ASCII only on purpose: Windows PowerShell 5.1 garbles non-BOM UTF-8 sources.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

function Write-Result($obj) {
    $json = ConvertTo-Json -InputObject $obj -Depth 6 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

if (-not ('Native.K32' -as [type])) {
    Add-Type -Namespace Native -Name K32 -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern bool TerminateProcess(System.IntPtr hProcess, uint uExitCode);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern uint WaitForSingleObject(System.IntPtr hHandle, uint dwMilliseconds);
'@
}

try {
    $raw = [Console]::In.ReadToEnd()
    $req = ConvertFrom-Json -InputObject $raw
} catch {
    Write-Result ([ordered]@{ phase = 'error'; message = 'bad request json' })
    exit 0
}

$protected = @()
foreach ($n in @($req.protected)) { $protected += ([string]$n).ToLowerInvariant() }
$bridgePid = [int]$req.bridgePid
$bridgePpid = [int]$req.bridgePpid
$allowDaozai = [bool]$req.allowDaozai
$targets = @($req.targets)

function Get-StartMs($p) {
    try { return [long](([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()) } catch { return 0L }
}

# Full process table (Get-Process is not truncated). Each record keeps the Process object; the OS handle is
# opened later, right before verification and termination, on that same object.
$map = @{}
try {
    foreach ($p in @(Get-Process)) {
        $st = Get-StartMs $p
        $map[[int]$p.Id] = @{ Id = [int]$p.Id; Name = [string]$p.ProcessName; Start = $st; Proc = $p }
    }
} catch {
    Write-Result ([ordered]@{ phase = 'error'; message = 'enumerate failed' })
    exit 0
}

$rejected = New-Object System.Collections.ArrayList
$plan = New-Object System.Collections.ArrayList

foreach ($t in $targets) {
    $pidValue = [int]$t.pid
    $wantName = (([string]$t.name).ToLowerInvariant()) -replace '\.exe$', ''
    $startedAt = [long]$t.startedAt
    $reason = ''
    if ($pidValue -le 4) { $reason = 'pid_small' }
    elseif ($pidValue -eq $bridgePid -or $pidValue -eq $bridgePpid) { $reason = 'self' }
    elseif ($protected -contains $wantName) { $reason = 'protected' }
    elseif ($wantName -eq 'daozai' -and -not $allowDaozai) { $reason = 'daozai' }
    elseif (-not $map.ContainsKey($pidValue)) { $reason = 'missing' }
    else {
        $rec = $map[$pidValue]
        $liveName = (([string]$rec.Name).ToLowerInvariant()) -replace '\.exe$', ''
        if ($liveName -ne $wantName) { $reason = 'name_mismatch' }
        elseif ($rec.Start -le 0 -or $startedAt -le 0) { $reason = 'no_start_time' }
        elseif ([long]$rec.Start -ne [long]$startedAt) { $reason = 'start_mismatch' }
    }
    if ($reason -ne '') {
        $null = $rejected.Add([ordered]@{ pid = $pidValue; name = $wantName; reason = $reason })
    } else {
        $null = $plan.Add(@{ pid = $pidValue; name = $wantName; startedAt = $startedAt; rec = $map[$pidValue] })
    }
}

# All-or-nothing: if any target fails protection or identity checks, nothing is killed.
if ($rejected.Count -gt 0) {
    Write-Result ([ordered]@{ phase = 'rejected'; rejected = $rejected })
    exit 0
}

$results = New-Object System.Collections.ArrayList
foreach ($item in $plan) {
    $rec = $item.rec
    $p = $rec.Proc
    $outcome = 'unknown'
    $detail = ''
    try {
        if ($p.HasExited) {
            $outcome = 'already_gone'
        } else {
            # Open (and keep) the OS handle of this instance, then verify identity from this same object.
            $h = $p.Handle
            $nameNow = (([string]$p.ProcessName).ToLowerInvariant()) -replace '\.exe$', ''
            $startNow = Get-StartMs $p
            if ($nameNow -ne $item.name) { $outcome = 'changed'; $detail = 'name changed' }
            elseif ($startNow -le 0 -or [long]$startNow -ne [long]$item.startedAt) { $outcome = 'changed'; $detail = 'start time changed' }
            else {
                $terminated = [Native.K32]::TerminateProcess($h, 1)
                if (-not $terminated) {
                    $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
                    if ($p.HasExited) { $outcome = 'already_gone' } else { $outcome = 'failed'; $detail = "TerminateProcess failed (win32=$code)" }
                } else {
                    $w = [Native.K32]::WaitForSingleObject($h, 2000)
                    if ($w -eq 0) { $outcome = 'killed' } else { $outcome = 'unknown'; $detail = 'wait timeout' }
                }
            }
        }
    } catch {
        $msg = $_.Exception.Message
        try { if ($p.HasExited) { $outcome = 'already_gone' } else { $outcome = 'failed'; $detail = $msg } } catch { $outcome = 'failed'; $detail = $msg }
    }
    $null = $results.Add([ordered]@{ pid = $item.pid; name = $item.name; outcome = $outcome; detail = $detail })
}

Write-Result ([ordered]@{ phase = 'executed'; results = $results })
