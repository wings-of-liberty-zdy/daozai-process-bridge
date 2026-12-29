# Daozai process-manager bridge: kill executor (identity verification + termination in one run).
# Protocol: one JSON object on stdin -> one compact JSON line on stdout.
#   in : { targets:[{pid,name,startedAt}], protected:[...], bridgePid, bridgePpid, allowDaozai }
#   out: { phase:'rejected', rejected:[{pid,name,reason}] }   (nothing is killed)
#        { phase:'executed', results:[{pid,name,outcome,detail}] }
# Outcome: killed | already_gone | changed | unknown | failed
# ASCII only on purpose: Windows PowerShell 5.1 garbles non-BOM UTF-8 sources.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

function Write-Result($obj) {
    $json = ConvertTo-Json -InputObject $obj -Depth 6 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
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

# Full process table (Get-Process is not truncated). Each record keeps the Process object (an open handle)
# so the identity that was verified is the handle that later gets Kill() called on it.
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

$TOLERANCE_MS = 800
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
        elseif ([math]::Abs([long]$rec.Start - [long]$startedAt) -gt $TOLERANCE_MS) { $reason = 'start_mismatch' }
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
            $nameNow = (([string]$p.ProcessName).ToLowerInvariant()) -replace '\.exe$', ''
            $startNow = Get-StartMs $p
            if ($nameNow -ne $item.name) { $outcome = 'changed'; $detail = 'name changed' }
            elseif ($startNow -le 0 -or [math]::Abs([long]$startNow - [long]$item.startedAt) -gt $TOLERANCE_MS) { $outcome = 'changed'; $detail = 'start time changed' }
            else {
                $p.Kill()
                $exited = $false
                try { $exited = $p.WaitForExit(2000) } catch { try { $exited = $p.HasExited } catch { $exited = $false } }
                if ($exited) { $outcome = 'killed' } else { $outcome = 'unknown'; $detail = 'wait timeout' }
            }
        }
    } catch {
        $msg = $_.Exception.Message
        try { if ($p.HasExited) { $outcome = 'already_gone' } else { $outcome = 'failed'; $detail = $msg } } catch { $outcome = 'failed'; $detail = $msg }
    }
    $null = $results.Add([ordered]@{ pid = $item.pid; name = $item.name; outcome = $outcome; detail = $detail })
}

Write-Result ([ordered]@{ phase = 'executed'; results = $results })
