<#
.SYNOPSIS
采集 Windows 下 Zevan 完整进程树内存占用（主进程 + WebView2 + 托管子进程）。

.DESCRIPTION
同时采集 PrivateWorkingSet（进程独占工作集）、WorkingSet（工作集）与 PrivateBytes/Commit（提交私有字节），
用于区分真实内存释放与 EmptyWorkingSet 造成的 WorkingSet 虚降，避免假瘦身误判。
仅采样目标进程及其本机子进程树，避免跨命名空间误计入无关 Docker/WSL 进程。

.EXAMPLE
pwsh -File scripts/perf-win-mem.ps1
pwsh -File scripts/perf-win-mem.ps1 -ProcessName zevan-desktop -Samples 3 -IntervalMs 1000
pwsh -File scripts/perf-win-mem.ps1 -RootPid 12345 -Json
#>
[CmdletBinding()]
param(
    [string]$ProcessName = 'zevan-desktop',
    [int]$RootPid = 0,
    [ValidateRange(1, 300)]
    [int]$Samples = 1,
    [ValidateRange(100, 60000)]
    [int]$IntervalMs = 1000,
    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Convert-ToMiB {
    param([double]$Bytes)
    return [math]::Round($Bytes / 1MB, 2)
}

function Get-ProcessRole {
    param(
        [int]$ProcId,
        [string]$Name,
        [int[]]$RootPids
    )
    if ($RootPids -contains $ProcId) {
        return 'desktop'
    }
    $lower = if ($Name) { $Name.ToLowerInvariant() } else { '' }
    if ($lower -like 'msedgewebview2*') {
        return 'webview2'
    }
    return 'managed_child'
}

function Collect-ProcessTreeSample {
    param(
        [string]$TargetName,
        [int]$ExplicitRootPid
    )

    $allProcs = @(Get-CimInstance -ClassName Win32_Process)
    $byPid = @{}
    $childrenByParent = @{}
    foreach ($proc in $allProcs) {
        $procId = [int]$proc.ProcessId
        $parentId = [int]$proc.ParentProcessId
        $byPid[$procId] = $proc
        if (-not $childrenByParent.ContainsKey($parentId)) {
            $childrenByParent[$parentId] = [System.Collections.Generic.List[int]]::new()
        }
        $childrenByParent[$parentId].Add($procId)
    }

    $rootPids = [System.Collections.Generic.List[int]]::new()
    if ($ExplicitRootPid -gt 0) {
        if ($byPid.ContainsKey($ExplicitRootPid)) {
            $rootPids.Add($ExplicitRootPid)
        }
    } else {
        $normalized = $TargetName.Trim().ToLowerInvariant()
        $exeName = if ($normalized.EndsWith('.exe')) { $normalized } else { "$normalized.exe" }
        foreach ($proc in $allProcs) {
            if ($proc.Name -and $proc.Name.ToLowerInvariant() -eq $exeName) {
                $rootPids.Add([int]$proc.ProcessId)
            }
        }
    }

    if ($rootPids.Count -eq 0) {
        return [ordered]@{
            timestamp = (Get-Date).ToString('o')
            found = $false
            rootPids = @()
            processCount = 0
            processes = @()
            byRole = [ordered]@{}
            totals = [ordered]@{
                privateWorkingSetBytes = 0L
                workingSetBytes = 0L
                privateBytes = 0L
                privateWorkingSetMiB = 0.0
                workingSetMiB = 0.0
                privateBytesMiB = 0.0
            }
            note = '未发现匹配运行进程；请确认桌面端已启动或显式传入 -RootPid'
        }
    }

    # 按父子关系广度遍历，仅收集目标进程树内的后代进程
    $visited = [System.Collections.Generic.HashSet[int]]::new()
    $queue = [System.Collections.Generic.Queue[int]]::new()
    foreach ($rpid in $rootPids) {
        if ($visited.Add($rpid)) {
            $queue.Enqueue($rpid)
        }
    }
    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        if ($childrenByParent.ContainsKey($cur)) {
            foreach ($childPid in $childrenByParent[$cur]) {
                if ($visited.Add($childPid)) {
                    $queue.Enqueue($childPid)
                }
            }
        }
    }

    $perfByPid = @{}
    try {
        $perfRows = @(Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process)
        foreach ($row in $perfRows) {
            $rowPid = [int]$row.IDProcess
            if ($rowPid -gt 0 -and $visited.Contains($rowPid)) {
                $perfByPid[$rowPid] = $row
            }
        }
    } catch {
        # 性能计数器受限时回退为空表，PrivateWorkingSet 以 null 标记
    }

    $rows = [System.Collections.Generic.List[object]]::new()
    [long]$sumPrivateWs = 0
    [long]$sumWs = 0
    [long]$sumPrivateBytes = 0
    $roleTotals = @{}

    foreach ($treePid in ($visited | Sort-Object)) {
        $wmi = $byPid[$treePid]
        $perf = if ($perfByPid.ContainsKey($treePid)) { $perfByPid[$treePid] } else { $null }
        $dotnetProc = Get-Process -Id $treePid -ErrorAction SilentlyContinue

        [long]$wsBytes = if ($dotnetProc) { [long]$dotnetProc.WorkingSet64 } elseif ($wmi) { [long]$wmi.WorkingSetSize } else { 0L }
        [long]$commitBytes = if ($dotnetProc) {
            [long]$dotnetProc.PrivateMemorySize64
        } elseif ($perf) {
            [long]$perf.PrivateBytes
        } elseif ($wmi) {
            [long]$wmi.PageFileUsage * 1024L
        } else {
            0L
        }
        $privateWsBytes = if ($perf) { [long]$perf.WorkingSetPrivate } else { $null }

        $role = Get-ProcessRole -ProcId $treePid -Name $wmi.Name -RootPids $rootPids.ToArray()
        $sumWs += $wsBytes
        $sumPrivateBytes += $commitBytes
        if ($null -ne $privateWsBytes) {
            $sumPrivateWs += $privateWsBytes
        }

        if (-not $roleTotals.ContainsKey($role)) {
            $roleTotals[$role] = [ordered]@{
                count = 0
                privateWorkingSetBytes = 0L
                workingSetBytes = 0L
                privateBytes = 0L
            }
        }
        $roleTotals[$role].count += 1
        $roleTotals[$role].workingSetBytes += $wsBytes
        $roleTotals[$role].privateBytes += $commitBytes
        if ($null -ne $privateWsBytes) {
            $roleTotals[$role].privateWorkingSetBytes += $privateWsBytes
        }

        $rows.Add([ordered]@{
            pid = $treePid
            parentPid = [int]$wmi.ParentProcessId
            name = [string]$wmi.Name
            role = $role
            privateWorkingSetBytes = $privateWsBytes
            privateWorkingSetMiB = if ($null -ne $privateWsBytes) { Convert-ToMiB $privateWsBytes } else { $null }
            workingSetBytes = $wsBytes
            workingSetMiB = Convert-ToMiB $wsBytes
            privateBytes = $commitBytes
            privateBytesMiB = Convert-ToMiB $commitBytes
        })
    }

    $roleSummary = [ordered]@{}
    foreach ($roleKey in ($roleTotals.Keys | Sort-Object)) {
        $entry = $roleTotals[$roleKey]
        $roleSummary[$roleKey] = [ordered]@{
            count = $entry.count
            privateWorkingSetMiB = Convert-ToMiB $entry.privateWorkingSetBytes
            workingSetMiB = Convert-ToMiB $entry.workingSetBytes
            privateBytesMiB = Convert-ToMiB $entry.privateBytes
        }
    }

    return [ordered]@{
        timestamp = (Get-Date).ToString('o')
        found = $true
        rootPids = @($rootPids.ToArray() | Sort-Object)
        processCount = $rows.Count
        processes = $rows.ToArray()
        byRole = $roleSummary
        totals = [ordered]@{
            privateWorkingSetBytes = $sumPrivateWs
            workingSetBytes = $sumWs
            privateBytes = $sumPrivateBytes
            privateWorkingSetMiB = Convert-ToMiB $sumPrivateWs
            workingSetMiB = Convert-ToMiB $sumWs
            privateBytesMiB = Convert-ToMiB $sumPrivateBytes
        }
        note = '判读提示：EmptyWorkingSet 仅暂时压低 WorkingSet，必须结合 PrivateWorkingSet 与 PrivateBytes(Commit) 评估真实常驻内存'
    }
}

$results = [System.Collections.Generic.List[object]]::new()
for ($i = 0; $i -lt $Samples; $i += 1) {
    $results.Add((Collect-ProcessTreeSample -TargetName $ProcessName -ExplicitRootPid $RootPid))
    if ($i + 1 -lt $Samples) {
        Start-Sleep -Milliseconds $IntervalMs
    }
}

if ($Json) {
    $payload = if ($Samples -eq 1) { $results[0] } else { [ordered]@{ samples = $results.ToArray() } }
    $payload | ConvertTo-Json -Depth 6
    exit 0
}

for ($idx = 0; $idx -lt $results.Count; $idx += 1) {
    $sample = $results[$idx]
    Write-Output ("=== 采样 #{0} ({1}) ===" -f ($idx + 1), $sample.timestamp)
    if (-not $sample.found) {
        Write-Output $sample.note
        continue
    }
    Write-Output ("根 PID: {0} | 进程树总数: {1}" -f ($sample.rootPids -join ', '), $sample.processCount)
    $sample.processes | ForEach-Object {
        $pwsText = if ($null -ne $_.privateWorkingSetMiB) { "{0,8:N2}" -f $_.privateWorkingSetMiB } else { '     n/a' }
        Write-Output ("  PID {0,-6} [{1,-13}] {2,-24} PrivWS={3} MiB | WS={4,8:N2} MiB | Commit={5,8:N2} MiB" -f $_.pid, $_.role, $_.name, $pwsText, $_.workingSetMiB, $_.privateBytesMiB)
    }
    Write-Output ("合计: PrivateWorkingSet={0:N2} MiB | WorkingSet={1:N2} MiB | PrivateBytes(Commit)={2:N2} MiB" -f $sample.totals.privateWorkingSetMiB, $sample.totals.workingSetMiB, $sample.totals.privateBytesMiB)
    Write-Output $sample.note
}
