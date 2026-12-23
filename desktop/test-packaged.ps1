#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Executable,
    [ValidateRange(1, 100)][int] $Cycles = 10,
    [switch] $LegacyStartupOnly,
    [switch] $RequireRendererChecks,
    [string] $EvidenceDirectory,
    [switch] $RunIntegrationChecks,
    [string] $FixtureDirectory,
    [string] $MediaComparisonDirectory,
    [switch] $MediaOnly
)

if ($LegacyStartupOnly -and ($RequireRendererChecks -or $RunIntegrationChecks)) { throw 'Renderer checks require a current lifecycle build.' }
if (($MediaOnly -or $MediaComparisonDirectory) -and !$RunIntegrationChecks) { throw 'Media options require -RunIntegrationChecks.' }
if ($MediaOnly -and $RequireRendererChecks) { throw 'Media-only runs omit the independent renderer compatibility lifecycle.' }

$ErrorActionPreference = 'Stop'
$exe = (Get-Item -LiteralPath $Executable).FullName
$artifacts = Join-Path (Split-Path -Parent $PSScriptRoot) 'artifacts'
$validation = Join-Path $artifacts 'validation'
$runKind = if ($LegacyStartupOnly) { 'p1-legacy-startup-' } elseif ($MediaOnly) { 'desktop-media-' } else { 'desktop-lifecycle-' }
$runRoot = if ($EvidenceDirectory) { [IO.Path]::GetFullPath($EvidenceDirectory) } else {
    Join-Path $validation ($runKind + [guid]::NewGuid().ToString('N'))
}
New-Item -ItemType Directory -Path $runRoot | Out-Null
$processOutput = Join-Path $runRoot 'process-output'
New-Item -ItemType Directory -Path $processOutput | Out-Null
# Keep Chromium's deeper IndexedDB and CacheStorage paths clear of MAX_PATH.
$runtimeTemp = Join-Path $artifacts ('smoke\' + [guid]::NewGuid().ToString('N').Substring(0, 12))
$profileStorageRoot = Join-Path $runtimeTemp 'LibreTVDesktop-smoke'
New-Item -ItemType Directory -Path $profileStorageRoot | Out-Null
Write-Output "Smoke evidence directory: $runRoot"
Write-Output "Smoke profile data directory: $profileStorageRoot"
$buildStamp = Join-Path (Split-Path -Parent $exe) 'resources\libretv-runtime\desktop-build.json'
([pscustomobject]@{
    BuildStampSha256 = if (Test-Path -LiteralPath $buildStamp -PathType Leaf) {
        (Get-FileHash -LiteralPath $buildStamp -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    Executable = $exe
    Sha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    Windows = [Environment]::OSVersion.VersionString
    PowerShell = $PSVersionTable.PSVersion.ToString()
    Mode = if ($LegacyStartupOnly) { 'legacy-startup-only' } elseif ($MediaOnly) { 'file-v1-media' } else { 'file-v1-lifecycle' }
    RequireRendererChecks = [bool]$RequireRendererChecks
    RunIntegrationChecks = [bool]$RunIntegrationChecks
    MediaOnly = [bool]$MediaOnly
    MediaComparison = [bool]$MediaComparisonDirectory
    ProfileStorageRoot = $profileStorageRoot
    AppAsarSha256 = (Get-FileHash -LiteralPath (Join-Path (Split-Path -Parent $exe) 'resources\app.asar') -Algorithm SHA256).Hash.ToLowerInvariant()
}) | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runRoot 'run.json') -Encoding UTF8

$processes = [Collections.Generic.List[System.Diagnostics.Process]]::new()
$results = [Collections.Generic.List[object]]::new()
$snapshots = [Collections.Generic.List[object]]::new()
$resourceSamples = [Collections.Generic.List[object]]::new()
$planned = @()
if ($LegacyStartupOnly) { $planned += 'legacy-startup' }
elseif (!$MediaOnly) {
    $planned += @(1..$Cycles | ForEach-Object { "normal-$_" }) +
        @('second-instance', 'port-conflict', 'force-kill-restart', 'missing-runtime-config')
}
if ($RunIntegrationChecks) { $planned += 'packaged-integration' }
if ($RequireRendererChecks) { $planned += 'renderer-compatibility' }
$case = 'setup'
$main = $null

function Assert-Observed([bool] $Passed, [string] $Message) {
    if (!$Passed) { throw $Message }
}

function Get-Listeners {
    foreach ($line in (& "$env:SystemRoot\System32\netstat.exe" -ano -p tcp)) {
        if ($line -match '^\s*TCP\s+(\S+):17888\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$') {
            [pscustomobject]@{ Address = $Matches[1]; Owner = [int]$Matches[2] }
        }
    }
}

function Get-Tree([int] $RootId) {
    try {
        $records = Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, Name
    } catch [Microsoft.Management.Infrastructure.CimException] {
        if ($_.Exception.NativeErrorCode -eq 'AccessDenied') {
            throw [InvalidOperationException]::new('ENVIRONMENT_BLOCKED: Windows denied CIM process-tree enumeration.', $_.Exception)
        }
        throw
    }
    $members = [Collections.Generic.HashSet[int]]::new()
    $queue = [Collections.Generic.Queue[int]]::new()
    [void]$members.Add($RootId)
    $queue.Enqueue($RootId)
    while ($queue.Count) {
        $parent = $queue.Dequeue()
        foreach ($record in $records) {
            if ($record.ParentProcessId -eq $parent -and $members.Add([int]$record.ProcessId)) {
                $queue.Enqueue([int]$record.ProcessId)
            }
        }
    }
    $records | Where-Object { $members.Contains([int]$_.ProcessId) }
}

function Get-ProfilePath([string] $ProfileId) {
    Join-Path $profileStorageRoot $ProfileId
}

function Copy-SmokeStartupLogs {
    $archive = Join-Path $runRoot 'LibreTVDesktop-smoke'
    foreach ($profile in (Get-ChildItem -LiteralPath $profileStorageRoot -Directory -Attributes '!ReparsePoint')) {
        if ($profile.Name -cnotmatch '^[a-f0-9]{32}$') { continue }
        $logs = @(Get-ChildItem -LiteralPath $profile.FullName -Filter 'startup-*.jsonl' -File -Attributes '!ReparsePoint')
        if (!$logs.Count) { continue }
        $destination = Join-Path $archive $profile.Name
        New-Item -ItemType Directory -Path $destination | Out-Null
        foreach ($log in $logs) { Copy-Item -LiteralPath $log.FullName -Destination $destination }
    }
}

function Get-Events([string] $ProfileId, [int] $RootId) {
    $profilePath = Get-ProfilePath $ProfileId
    if (!(Test-Path -LiteralPath $profilePath)) { return }
    $files = Get-ChildItem -LiteralPath $profilePath -Filter "startup-*-$RootId.jsonl" -File
    foreach ($file in $files) {
        foreach ($line in (Get-Content -LiteralPath $file.FullName -Encoding UTF8)) {
            try { ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch {
                # The last line may still be in the process of being appended.
            }
        }
    }
}

function Copy-MediaComparisonFixtures([string] $Destination) {
    if (!$MediaComparisonDirectory) { return }
    if (![IO.Path]::IsPathFullyQualified($MediaComparisonDirectory)) { throw 'The media comparison directory must be an absolute path.' }
    $directory = Get-Item -LiteralPath $MediaComparisonDirectory
    if ($directory -isnot [IO.DirectoryInfo]) { throw 'The media comparison path must be a file system directory.' }
    for ($parent = $directory; $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The media comparison directory cannot traverse a reparse point.' }
    }

    $controls = Join-Path $Destination 'mp4-controls'
    New-Item -ItemType Directory -Path $controls | Out-Null
    foreach ($name in @('control-standard.mp4', 'app-download.mp4', 'app-remux.mp4')) {
        $file = Get-Item -LiteralPath (Join-Path $directory.FullName $name)
        if ($file -isnot [IO.FileInfo] -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Invalid MP4 comparison fixture: $name"
        }
        $inputStream = [IO.File]::Open($file.FullName, 'Open', 'Read', 'Read')
        try {
            if ($inputStream.Length -lt 1024 -or $inputStream.Length -gt 1MB -or
                ([IO.File]::GetAttributes($file.FullName) -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Invalid MP4 comparison fixture: $name"
            }
            $output = [IO.File]::Open((Join-Path $controls $name), 'CreateNew', 'Write', 'None')
            try { $inputStream.CopyTo($output) } finally { $output.Dispose() }
        } finally {
            $inputStream.Dispose()
        }
    }
}

function Add-IntegrationFixtures([string] $ProfileId) {
    $workspace = Split-Path -Parent $PSScriptRoot
    $destination = Join-Path (Get-ProfilePath $ProfileId) 'acceptance-fixtures'
    New-Item -ItemType Directory -Path $destination | Out-Null
    Copy-MediaComparisonFixtures $destination
    $historical = Join-Path $workspace 'artifacts\fixtures\libretv-historical-sources.json'
    if (Test-Path -LiteralPath $historical -PathType Leaf) {
        Copy-Item -LiteralPath $historical -Destination (Join-Path $destination 'sources.json')
    }
    $mediaRoot = $FixtureDirectory
    if (!$mediaRoot) {
        $previous = Join-Path $workspace 'artifacts\validation\round3\synthetic-media.json'
        if (Test-Path -LiteralPath $previous -PathType Leaf) {
            $mediaRoot = (Get-Content -LiteralPath $previous -Raw | ConvertFrom-Json).folder
        }
    }
    if (!$mediaRoot) { return }
    foreach ($name in @('clip.mp4', 'clip.m3u8', 'clip-000.ts', 'clip-001.ts', 'clip-002.ts')) {
        $inputFile = Join-Path $mediaRoot $name
        if (!(Test-Path -LiteralPath $inputFile -PathType Leaf)) { continue }
        $file = Get-Item -LiteralPath $inputFile
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint -or $file.Length -gt 16MB) {
            throw "Invalid acceptance fixture: $name"
        }
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $destination $name)
    }
}

function Start-Smoke([string] $ProfileId, [string] $Binary = $exe, [string] $IntegrationPhase) {
    $arguments = @("--libretv-smoke=$ProfileId")
    if ($IntegrationPhase -in @('initial', 'restart')) { $arguments += "--libretv-integration=$IntegrationPhase" }
    $capture = Join-Path $processOutput ([guid]::NewGuid().ToString('N'))
    $options = @{
        FilePath = $Binary; ArgumentList = $arguments; WorkingDirectory = $runRoot; WindowStyle = 'Hidden'; PassThru = $true
        RedirectStandardOutput = $capture + '.stdout.log'
        RedirectStandardError = $capture + '.stderr.log'
    }
    $process = Start-Process @options
    $processes.Add($process)
    return $process
}

function Wait-Smoke([System.Diagnostics.Process] $Process, [string] $ProfileId, [int] $TimeoutSeconds = 30) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $events = @(Get-Events $ProfileId $Process.Id)
        $ready = $events | Where-Object stage -eq 'smoke-ready' | Select-Object -Last 1
        if ($ready) {
            if ($LegacyStartupOnly) {
                Assert-Observed (!$ready.control) 'Use lifecycle mode for an executable implementing file-v1.'
            } else {
                Assert-Observed ($ready.control -eq 'file-v1') 'Executable did not report lifecycle control file-v1. Use -LegacyStartupOnly for the immutable baseline.'
                Assert-Observed (!$Process.HasExited) 'Smoke process already exited after signaling ready.'
            }
            return $events
        }
        if ($Process.HasExited) {
            $code = '0x{0:X8}' -f [int]$Process.ExitCode
            throw "Smoke process $($Process.Id) exited with $($Process.ExitCode) ($code) before ready. Events: $($events.stage -join ', ')"
        }
        Start-Sleep -Milliseconds 100
    }
    throw "Smoke process $($Process.Id) did not report ready within $TimeoutSeconds seconds."
}

function Assert-Running([System.Diagnostics.Process] $Process, [object[]] $Events) {
    try {
        $Process.Refresh()
        $ready = $Events | Where-Object stage -eq 'smoke-ready' | Select-Object -Last 1
        $elapsed = (([DateTimeOffset]$ready.time).UtcDateTime - $Process.StartTime.ToUniversalTime()).TotalMilliseconds
        $resourceSamples.Add([pscustomobject]@{
            Case = $case; Pid = $Process.Id; Status = 'PASS'
            ReadyMs = [math]::Round($elapsed, 1)
            MainWorkingSetMiB = [math]::Round($Process.WorkingSet64 / 1MB, 2)
            MainCpuMs = [math]::Round($Process.TotalProcessorTime.TotalMilliseconds, 1)
        })
    } catch {
        $resourceSamples.Add([pscustomobject]@{
            Case = $case; Pid = $Process.Id; Status = 'NOT RUN'
            ReadyMs = $null; MainWorkingSetMiB = $null; MainCpuMs = $null
        })
    }
    $listeners = @(Get-Listeners)
    Assert-Observed ($listeners.Count -eq 1 -and $listeners[0].Owner -eq $Process.Id -and $listeners[0].Address -eq '127.0.0.1') 'Fixed loopback listener is not owned solely by the Electron Main PID'
    $tree = @(Get-Tree $Process.Id)
    Assert-Observed ($tree.ProcessId -contains $Process.Id) 'Electron Main missing from Windows process tree'
    Assert-Observed (!($tree.Name -contains 'node.exe')) 'Unexpected external Node process'
    foreach ($item in $tree) {
        $snapshots.Add([pscustomobject]@{
            Case = $case; Main = $Process.Id; Pid = $item.ProcessId; Parent = $item.ParentProcessId; Name = $item.Name
        })
    }
    Assert-Observed ((@($Events | Where-Object stage -eq 'renderer-loaded').route -join ',') -eq '/,/live') 'Both packaged pages must load'
    $renderer = @($Events | Where-Object stage -eq 'smoke-renderer')
    Assert-Observed ($renderer.Count -eq 2 -and @($renderer | Where-Object {
        $_.status -eq 200 -and $_.auth -eq 200 -and $_.secured -eq 400 -and $_.search -eq 400 -and
        $_.passwordRequired -eq $true -and $_.verified -eq $true -and $_.authVerified -eq $true -and
        $_.isolated -eq $true -and $_.scripts -gt 0 -and $_.stylesheets -gt 0
    }).Count -eq 2) 'Renderer API, auth or static asset check did not pass'
    try {
        $anonymous = Invoke-WebRequest -Uri 'http://127.0.0.1:17888/api/status' -NoProxy -TimeoutSec 2 -SkipHttpErrorCheck
    } catch {
        for ($cause = $_.Exception; $cause; $cause = $cause.InnerException) {
            if ($cause -is [Net.Sockets.SocketException] -and $cause.SocketErrorCode -eq [Net.Sockets.SocketError]::AccessDenied) {
                throw [InvalidOperationException]::new('ENVIRONMENT_BLOCKED: Windows denied the loopback validation client.', $_.Exception)
            }
        }
        throw
    }
    Assert-Observed ([int]$anonymous.StatusCode -eq 403) 'External caller received a non-403 status'
}

function Assert-Released([int] $MainId) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (@(Get-Listeners).Count -eq 0 -and @(Get-Tree $MainId).Count -eq 0) { return }
        Start-Sleep -Milliseconds 150
    } while ($clock.Elapsed.TotalSeconds -lt 10)
    throw "Listener or descendants of smoke process $MainId remained after exit."
}

function Assert-NormalExit([System.Diagnostics.Process] $Process, [string] $ProfileId) {
    Assert-Observed (!$Process.HasExited) 'Smoke process exited before the close request'
    $signal = Join-Path (Get-ProfilePath $ProfileId) "smoke-close-$($Process.Id).signal"
    $marker = [IO.File]::Open($signal, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    $marker.Dispose()
    Assert-Observed ($Process.WaitForExit(15000) -and $Process.ExitCode -eq 0) 'Normal close did not return exit 0'
    $events = @(Get-Events $ProfileId $Process.Id)
    Assert-Observed ($events.stage -contains 'smoke-close-requested') 'Application did not acknowledge the controller close request'
    $shutdown = $events | Where-Object stage -eq 'shutdown' | Select-Object -Last 1
    $deadline = $events | Where-Object stage -eq 'shutdown-deadline' | Select-Object -Last 1
    $terminal = if ($deadline) { $deadline } else { $shutdown }
    $trace = if ($null -ne $terminal.elapsedMs) {
        " elapsed=$($terminal.elapsedMs)ms pending=[$($terminal.pendingStages -join ',')] failed=[$($terminal.failedStages -join ',')]" +
        " sockets=$($terminal.sockets) handlers=$($terminal.handlers) app=$($terminal.appRequests) media=$($terminal.mediaRequests) downloads=$($terminal.downloads)"
    } else { '' }
    Assert-Observed (!$deadline -and $shutdown.listenerClosed -eq $true -and !$shutdown.failedStages.Count) "Application did not report a graceful listener close.$trace"
    Assert-Released $Process.Id
    if ($trace -and $case -eq 'renderer-compatibility') { Write-Host "Renderer compatibility shutdown (PID $($Process.Id)):$trace" }
}

function Record-Pass([int] $MainId, [string] $Observation) {
    $results.Add([pscustomobject]@{ Case = $case; MainPid = $MainId; Status = 'PASS'; Observed = $Observation })
    Write-Output "$case PASS ($Observation)"
}

$oldPath = $env:Path
$oldTemp = $env:TEMP
$oldTmp = $env:TMP
try {
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
    $env:TEMP = $runtimeTemp
    $env:TMP = $runtimeTemp
    Assert-Observed (!(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)) 'System Node still appears on the test PATH'
    $listenersAtStart = @(Get-Listeners)
    if ($listenersAtStart.Count) {
        $holders = foreach ($listener in $listenersAtStart) {
            $owner = Get-Process -Id $listener.Owner -ErrorAction SilentlyContinue
            [pscustomobject]@{ Address = $listener.Address; Port = 17888; Pid = $listener.Owner; ProcessName = $owner.ProcessName }
        }
        $holders | ConvertTo-Json -AsArray | Set-Content -LiteralPath (Join-Path $runRoot 'port-preflight.json') -Encoding utf8NoBOM
        $pids = ($listenersAtStart.Owner | Sort-Object -Unique) -join ', '
        throw "ENVIRONMENT_BLOCKED: Port 17888 was already occupied before testing (PID $pids)."
    }

    if ($LegacyStartupOnly) {
        $case = 'legacy-startup'
        $id = [guid]::NewGuid().ToString('N')
        $main = Start-Smoke $id
        $events = Wait-Smoke $main $id
        $renderer = @($events | Where-Object stage -eq 'smoke-renderer')
        Assert-Observed ($renderer.Count -eq 2 -and @($renderer | Where-Object {
            $_.status -eq 200 -and $_.auth -eq 200 -and $_.secured -eq 401 -and
            $_.passwordRequired -eq $true -and $_.verified -eq $false -and $_.isolated -eq $true -and
            $_.scripts -gt 0 -and $_.stylesheets -gt 0
        }).Count -eq 2) 'Legacy renderer startup observations did not match the baseline'
        Record-Pass $main.Id 'Legacy renderer startup only. Lifecycle and authenticated business checks were not run.'
        [void]$main.WaitForExit(10000)
        return
    }

    if (!$MediaOnly) {
        foreach ($index in 1..$Cycles) {
            $case = "normal-$index"
            $main = $null
            $id = [guid]::NewGuid().ToString('N')
            $main = Start-Smoke $id
            $events = Wait-Smoke $main $id
            Assert-Running $main $events
            Assert-NormalExit $main $id
            Record-Pass $main.Id 'Main owns 17888, renderer and API checks pass, port and children released'
        }

        $case = 'second-instance'
        $main = $null
        $id = [guid]::NewGuid().ToString('N')
        $main = Start-Smoke $id
        $events = Wait-Smoke $main $id
        $second = Start-Smoke $id
        Assert-Observed ($second.WaitForExit(5000) -and $second.ExitCode -eq 0) 'Second launch did not exit cleanly'
        Assert-Running $main $events
        Assert-Observed ((@(Get-Events $id $main.Id).stage) -contains 'second-instance') 'Main did not receive second launch'
        Assert-NormalExit $main $id
        Record-Pass $main.Id 'Second launch signaled the existing app and never owned the listener'

        $case = 'port-conflict'
        $main = $null
        $holder = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 17888)
        $holder.ExclusiveAddressUse = $true
        $holder.Start()
        try {
            $id = [guid]::NewGuid().ToString('N')
            $main = Start-Smoke $id
            Assert-Observed ($main.WaitForExit(12000) -and $main.ExitCode -eq 1) 'Occupied port did not fail startup'
            $events = @(Get-Events $id $main.Id)
            Assert-Observed (($events | Where-Object stage -eq 'boot-failed').code -eq 'EADDRINUSE') 'Expected the native port-conflict diagnostic'
            Assert-Observed ($events.stage -notcontains 'renderer-loaded' -and $events.stage -notcontains 'owned-listener') 'Startup proceeded without owning the listener'
            Assert-Observed (!$holder.Pending() -and @(Get-Listeners).Owner -eq $PID) 'The occupied listener received a connection or changed owners'
            Record-Pass $main.Id 'EADDRINUSE, zero connections to test listener, holder remains active'
        } finally {
            $holder.Stop()
        }

        $case = 'force-kill-restart'
        $main = $null
        $id = [guid]::NewGuid().ToString('N')
        $main = Start-Smoke $id
        $events = Wait-Smoke $main $id
        Assert-Running $main $events
        $crashed = $main.Id
        # Count unexpected reconnects only. Never accept or read a request.
        $guard = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 17888)
        $guard.ExclusiveAddressUse = $true
        $crashClock = [Diagnostics.Stopwatch]::StartNew()
        $main.Kill()
        Assert-Observed ($main.WaitForExit(8000)) 'Force-killed Main did not exit'
        try {
            $guard.Start()
            $boundMs = $crashClock.ElapsedMilliseconds
            do {
                Assert-Observed (!$guard.Pending()) 'Unexpected loopback reconnect after forced exit'
                Start-Sleep -Milliseconds 50
            } while ($crashClock.ElapsedMilliseconds - $boundMs -lt 2000)
            Assert-Observed (!$guard.Pending()) 'Unexpected late reconnect after forced exit'
            Write-Host "Post-crash loopback guard bound after ${boundMs}ms, zero pending connections over 2s"
        } finally {
            $guard.Stop()
        }
        Assert-Released $crashed
        $main = Start-Smoke $id
        $events = Wait-Smoke $main $id
        Assert-Running $main $events
        Assert-NormalExit $main $id
        Record-Pass $main.Id "Force-stopped PID $crashed, released port/tree and relaunched with the same test profile"

        $case = 'missing-runtime-config'
        $main = $null
        $broken = Join-Path $runRoot 'missing-config-fixture'
        Copy-Item -LiteralPath (Split-Path -Parent $exe) -Destination $broken -Recurse
        $copiedConfig = Join-Path $broken 'resources\libretv-runtime\next.config.js'
        Rename-Item -LiteralPath $copiedConfig -NewName 'next.config.js.omitted'
        $id = [guid]::NewGuid().ToString('N')
        $main = Start-Smoke $id -Binary (Join-Path $broken (Split-Path -Leaf $exe))
        Assert-Observed ($main.WaitForExit(10000) -and $main.ExitCode -eq 1) 'Missing runtime config did not fail startup'
        $events = @(Get-Events $id $main.Id)
        Assert-Observed (($events | Where-Object stage -eq 'boot-failed').code -eq 'RUNTIME_ASSETS' -and $events.stage -notcontains 'owned-listener') 'Missing configuration was not detected before serving'
        Assert-Released $main.Id
        Record-Pass $main.Id 'Missing JavaScript config detected before binding'
    }

    if ($RunIntegrationChecks) {
        $case = 'packaged-integration'
        $id = [guid]::NewGuid().ToString('N')
        Add-IntegrationFixtures $id
        foreach ($phase in @('initial', 'restart')) {
            $main = Start-Smoke $id -IntegrationPhase $phase
            $events = Wait-Smoke $main $id -TimeoutSeconds 120
            Assert-Running $main $events
            $completed = @($events | Where-Object { $_.stage -eq 'integration-complete' -and $_.phase -eq $phase })
            Assert-Observed ($completed.Count -eq 1) "Packaged integration did not complete phase $phase."
            Assert-NormalExit $main $id
        }
        Record-Pass $main.Id 'Both packaged integration phases finished and the smoke profile restarted. Individual outcomes are in application evidence.'
    }

    if ($RequireRendererChecks) {
        $case = 'renderer-compatibility'
        $main = $null
        $id = [guid]::NewGuid().ToString('N')
        $main = Start-Smoke $id
        $events = Wait-Smoke $main $id
        $observations = @($events | Where-Object stage -eq 'renderer-acceptance')
        Assert-Observed ($observations.Count -eq 1) 'Expected one renderer acceptance report'
        foreach ($check in @('rsc', 'bundled-range', 'blob-worker', 'persistent-profile')) {
            $matches = @($observations[0].checks | Where-Object name -eq $check)
            Assert-Observed ($matches.Count -eq 1 -and $matches[0].passed -eq $true) "Renderer check failed: $check"
        }
        Assert-Observed (!(($observations[0].checks | Where-Object name -eq 'persistent-profile').existing)) 'Unique smoke profile already contained marker'
        Assert-NormalExit $main $id
        $main = Start-Smoke $id
        $events = Wait-Smoke $main $id
        $marker = ($events | Where-Object stage -eq 'renderer-acceptance').checks | Where-Object name -eq 'persistent-profile'
        Assert-Observed ($marker.passed -eq $true -and $marker.existing -eq $true) 'Same profile lost its renderer storage marker after restart'
        Assert-NormalExit $main $id
        Record-Pass $main.Id 'RSC, bundled Range, blob Worker and persistent renderer profile verified'
    }
} catch {
    $observed = $_.Exception.Message
    $status = if ($observed.StartsWith('ENVIRONMENT_BLOCKED:')) { 'ENVIRONMENT_BLOCKED' } else { 'FAIL' }
    $results.Add([pscustomobject]@{ Case = $case; MainPid = if ($main) { $main.Id }; Status = $status; Observed = $observed })
    foreach ($pending in $planned) {
        if ($results.Case -notcontains $pending) {
            $results.Add([pscustomobject]@{ Case = $pending; MainPid = $null; Status = 'NOT RUN'; Observed = "Stopped at $case ($status)" })
        }
    }
    throw
} finally {
    $processesExited = $true
    foreach ($process in $processes) {
        try {
            if (!$process.HasExited) {
                $process.Kill()
                if (!$process.WaitForExit(5000)) {
                    $processesExited = $false
                    Write-Warning "Smoke process $($process.Id) did not exit during cleanup."
                }
            }
        } catch {
            $processesExited = $false
            Write-Warning "Unable to stop smoke process $($process.Id) during cleanup."
        } finally {
            $process.Dispose()
        }
    }
    if ($processesExited) {
        try { Copy-SmokeStartupLogs } catch {
            Write-Warning "Startup logs could not be archived. Original logs remain under $profileStorageRoot."
            $results.Add([pscustomobject]@{ Case = 'startup-log-archive'; MainPid = $null; Status = 'FAIL'; Observed = 'Startup log archive failed' })
        }
    }
    $results | Export-Csv -LiteralPath (Join-Path $runRoot 'startup-shutdown.csv') -NoTypeInformation -Encoding UTF8
    $snapshots | Export-Csv -LiteralPath (Join-Path $runRoot 'process-tree.csv') -NoTypeInformation -Encoding UTF8
    $resourceSamples | Export-Csv -LiteralPath (Join-Path $runRoot 'main-resources.csv') -NoTypeInformation -Encoding UTF8
    $env:Path = $oldPath
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
}
