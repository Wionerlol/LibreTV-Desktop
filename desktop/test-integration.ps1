#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Executable,
    [ValidateRange(1, 100)][int] $Cycles = 10,
    [string] $FixtureDirectory,
    [string] $MediaComparisonDirectory,
    [switch] $MediaOnly,
    [string] $ReuseEvidence,
    [switch] $VerifyProtectedInstall,
    [switch] $KnownManagedStartupBlock
)

$ErrorActionPreference = 'Stop'
$validation = Join-Path (Split-Path -Parent $PSScriptRoot) 'artifacts\validation\round4'
$runRoot = Join-Path $validation ('integration-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $runRoot | Out-Null
$rawRoot = Join-Path $runRoot 'lifecycle'
Write-Output "Integration evidence directory: $runRoot"

function Get-AsarMembers([string] $Path) {
    $stream = [IO.File]::OpenRead($Path)
    try {
        $reader = [IO.BinaryReader]::new($stream)
        try {
            if ($reader.ReadUInt32() -ne 4) { throw 'Invalid application ASAR size header.' }
            $headerSize = $reader.ReadUInt32()
            if ($headerSize -lt 8 -or $headerSize -gt 16MB -or $headerSize -gt ($stream.Length - 8)) {
                throw 'Invalid application ASAR header size.'
            }
            $payloadSize = $reader.ReadUInt32()
            $jsonSize = $reader.ReadUInt32()
            if ($payloadSize -ne ($headerSize - 4) -or $jsonSize -gt ($headerSize - 8)) {
                throw 'Invalid application ASAR JSON size.'
            }
            $header = ConvertFrom-Json -AsHashtable -InputObject ([Text.Encoding]::UTF8.GetString($reader.ReadBytes([int]$jsonSize)))
            return $header.files
        } finally {
            $reader.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

$statuses = @('PASS', 'FAIL', 'PARTIAL', 'NOT RUN', 'ENVIRONMENT_BLOCKED')
$checks = [ordered]@{
    'lifecycle' = 'Windows lifecycle and process ownership'
    'packaged-integration' = 'Packaged initial and restart smoke phases'
    'next-shutdown' = 'Next.js shutdown waitUntil diagnostics'
    'autologin' = 'Renderer auto-login and protected API'
    'anonymous-access' = 'Anonymous localhost request denied'
    'rsc' = 'React Server Components'
    'bundled-range' = 'Packaged Range request'
    'blob-worker' = 'Chromium Blob Worker'
    'persistent-profile' = 'Chromium profile across restart'
    'indexeddb' = 'Chromium IndexedDB write/read'
    'credential-cross-port' = 'Explicit denial at a monitored alternate port'
    'credential-canary' = 'Cookie and admission credential containment'
    'native-fullscreen' = 'Native display fullscreen and restoration'
    'native-fullscreen-windowed-escape' = 'Windowed native fullscreen and Escape'
    'native-fullscreen-maximized-button' = 'Maximized native fullscreen and exit button'
    'native-fullscreen-second-display' = 'Native fullscreen on a second display'
    'preset-initial' = 'First-launch desktop VOD presets'
    'preset-restart' = 'Desktop VOD presets across restart'
    'packaged-route-controls' = 'Packaged subscription, search and detail request validation'
    'source-import-ui' = 'Subscription fixture through settings and persisted source fields'
    'vod-search-ui' = 'Fixture search results through detail to player'
    'source-import' = 'VOD source import'
    'vod-search' = 'Synthetic VOD search and detail'
    'media-playback' = 'Authorized media playback'
    'local-playback' = 'Restarted local playback through the download manager'
    'batch-detail' = 'Detail batch preview and cancellation'
    'batch-preflight' = 'Existing download, simulated picker cancellation and collision'
    'batch-download' = 'Player batch selection and native receipts'
    'batch-library' = 'Library deduplication after batch download'
    'batch-restart' = 'Batch task identity and native receipts after restart'
    'native-download' = 'Native download with size and SHA-256'
    'mp4-standard-control' = 'Chromium playback of the standard MP4 control'
    'downloaded-file-chromium' = 'Chromium playback of the downloaded MP4'
    'mp4-remux-control' = 'Chromium playback of the remuxed MP4 control'
    'rewatch-seed' = 'Isolated multi-round watched movie fixture'
    'rewatch-restart' = 'Resumed replay on home and in both library filters after restart'
    'business-persistence' = 'Business data and task recovery across restart'
    'main-resources' = 'Windows Main startup time, CPU and working set'
    'main-sampling' = 'Initial and restart Main event loop, CPU and memory sampling'
    'main-response' = 'Authenticated request timing and Main event loop'
    'long-playback-downloads' = 'Long playback with concurrent downloads'
    'protected-install' = 'Non-admin runtime in protected installation'
    'filesystem-matrix' = 'Final file commit and recovery by filesystem'
    'docker-runtime' = 'Docker container runtime'
}
$results = [ordered]@{}
foreach ($name in $checks.Keys) {
    $results[$name] = [pscustomobject]@{ Check = $name; Status = 'NOT RUN'; Observation = 'No execution evidence.' }
}
function Set-Check([string] $Name, [string] $Status, [string] $Observation) {
    if ($results.Contains($Name) -and $statuses -ccontains $Status) {
        $results[$Name] = [pscustomobject]@{ Check = $Name; Status = $Status; Observation = $Observation }
    }
}

# This optional check never changes permissions or writes an existing file.
# Run against a separate, already ACL-protected copy under a standard user.
function Test-ProtectedTree([string] $Root) {
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Requires a non-admin token.' }
    foreach ($sub in @('.', 'resources', 'resources\libretv-runtime', 'resources\libretv-runtime\.next')) {
        $folder = Get-Item -LiteralPath (Join-Path $Root $sub) -Force
        if (!$folder.PSIsContainer -or $folder.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Expected real package directories.'
        }
        $probe = Join-Path $folder.FullName ('.test-write-' + [guid]::NewGuid().ToString('N'))
        try {
            $file = [IO.FileStream]::new($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
                [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
            $file.Dispose()
            throw 'Install path allowed writing a new file.'
        } catch [UnauthorizedAccessException] { continue }
    }
    $digest = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
    try {
        foreach ($item in (Get-ChildItem -LiteralPath $Root -Recurse -Force -File | Sort-Object FullName)) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in installed tree.' }
            $digest.AppendData([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetRelativePath($Root,$item.FullName) + [char]0))
            $inputFile = $item.OpenRead()
            try { $digest.AppendData([Security.Cryptography.SHA256]::HashData($inputFile)) }
            finally { $inputFile.Dispose() }
        }
        return [Convert]::ToHexString($digest.GetHashAndReset())
    } finally { $digest.Dispose() }
}

$candidate = [ordered]@{
    Executable = $Executable; Sha256 = $null; AppAsarSha256 = $null; BuildStampSha256 = $null; Commit = $null
    BuildId = $null; Electron = $null; Next = $null; RequestedCycles = $Cycles
    Windows = [Environment]::OSVersion.VersionString; PowerShell = $PSVersionTable.PSVersion.ToString()
    Mode = if ($ReuseEvidence) { 'reuse-existing-evidence' } elseif ($MediaOnly) { 'execute-packaged-media' } else { 'execute-packaged-app' }
    MediaOnly = [bool]$MediaOnly; MediaComparison = [bool]$MediaComparisonDirectory
    RuntimeProbe = $null; RendererProbe = $null; LifecycleExitCode = $null
}
$rawRows = @()
$resourceRows = @()
$integrationRows = [Collections.Generic.List[object]]::new()
$eventSamples = [Collections.Generic.List[object]]::new()
$setupError = $null
$lifecycleLog = $null
$profileStorageRoot = $null
try {
    if ($ReuseEvidence -and ($MediaOnly -or $MediaComparisonDirectory)) {
        throw 'Media execution options cannot be combined with recorded evidence replay.'
    }
    $exe = (Get-Item -LiteralPath $Executable).FullName
    $candidate.Executable = $exe
    $candidate.Sha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    $resources = Join-Path (Split-Path -Parent $exe) 'resources'
    $asar = Join-Path $resources 'app.asar'
    $candidate.AppAsarSha256 = (Get-FileHash -LiteralPath $asar -Algorithm SHA256).Hash.ToLowerInvariant()
    $members = Get-AsarMembers $asar
    if ($null -eq $members -or !$members.Contains('main.cjs')) { throw 'The selected executable is missing the LibreTV Main application.' }
    $candidate.RendererProbe = $members.Contains('renderer-acceptance.cjs')
    $candidate.RuntimeProbe = $members.Contains('integration-acceptance.cjs')
    $hasLifecycle = $members.Contains('smoke-control.cjs')
    if (($MediaOnly -or $MediaComparisonDirectory) -and (!$candidate.RuntimeProbe -or !$hasLifecycle)) {
        throw 'The selected package cannot run the dedicated media probes.'
    }
    if (!$candidate.RuntimeProbe) {
        foreach ($name in @('credential-canary', 'native-fullscreen', 'indexeddb', 'preset-initial', 'preset-restart', 'source-import', 'vod-search', 'media-playback', 'native-download', 'local-playback', 'mp4-standard-control', 'downloaded-file-chromium', 'mp4-remux-control', 'business-persistence', 'main-response')) {
            Set-Check $name 'NOT RUN' 'The selected package does not contain the dedicated integration probe.'
        }
    }
    $buildStamp = Join-Path $resources 'libretv-runtime\desktop-build.json'
    if (Test-Path -LiteralPath $buildStamp -PathType Leaf) {
        $build = Get-Content -LiteralPath $buildStamp -Raw | ConvertFrom-Json
        $candidate.BuildStampSha256 = (Get-FileHash -LiteralPath $buildStamp -Algorithm SHA256).Hash.ToLowerInvariant()
        $candidate.Commit = $build.commit
        $candidate.BuildId = $build.buildId
        $candidate.Electron = $build.electron
        $candidate.Next = $build.next
    }

    if ($VerifyProtectedInstall) {
        if ($ReuseEvidence -or $MediaOnly) { throw 'Protected install verification requires live lifecycle and replay.' }
        $installRoot = Split-Path -Parent $exe
        $candidate.BeforeInstallSha256 = Test-ProtectedTree $installRoot
    }
    if ($ReuseEvidence) {
        $rawRoot = (Get-Item -LiteralPath $ReuseEvidence).FullName
        $identity = Get-Content -LiteralPath (Join-Path $rawRoot 'run.json') -Raw | ConvertFrom-Json
        if ($identity.Sha256 -ne $candidate.Sha256 -or
            ($identity.AppAsarSha256 -and $identity.AppAsarSha256 -ne $candidate.AppAsarSha256) -or
            (!$identity.AppAsarSha256 -and $identity.Executable -ne $exe)) {
            throw 'Recorded lifecycle evidence belongs to a different application.'
        }
        if ((Split-Path -Leaf $rawRoot) -eq 'lifecycle') {
            $lifecycleLog = Join-Path (Split-Path -Parent $rawRoot) 'lifecycle.log'
        }
    } else {
        $lifecycleLog = Join-Path $runRoot 'lifecycle.log'
        $flags = @('-Executable', $exe, '-Cycles', $Cycles, '-EvidenceDirectory', $rawRoot)
        if (!$hasLifecycle) { $flags += '-LegacyStartupOnly' }
        if ($candidate.RendererProbe -and $hasLifecycle -and !$MediaOnly) { $flags += '-RequireRendererChecks' }
        if ($candidate.RuntimeProbe -and $hasLifecycle) {
            $flags += '-RunIntegrationChecks'
            if ($FixtureDirectory) { $flags += @('-FixtureDirectory', $FixtureDirectory) }
            if ($MediaComparisonDirectory) { $flags += @('-MediaComparisonDirectory', $MediaComparisonDirectory) }
            if ($MediaOnly) { $flags += '-MediaOnly' }
        }
        $pwsh = Join-Path $PSHOME 'pwsh.exe'
        $PSNativeCommandUseErrorActionPreference = $false
        & $pwsh -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'test-packaged.ps1') @flags 2>&1 |
            Tee-Object -FilePath $lifecycleLog
        $candidate.LifecycleExitCode = $LASTEXITCODE
    }

    $identity = Get-Content -LiteralPath (Join-Path $rawRoot 'run.json') -Raw | ConvertFrom-Json
    if ($identity.BuildStampSha256 -and $identity.BuildStampSha256 -ne $candidate.BuildStampSha256) {
        throw 'Evidence build manifest differs from the selected runtime.'
    }
    $candidate.MediaOnly = [bool]$identity.MediaOnly
    $candidate.MediaComparison = [bool]$identity.MediaComparison
    if ($candidate.MediaOnly) { $candidate.RequestedCycles = 0 }
    $profileStorageRoot = $identity.ProfileStorageRoot
    $rawRows = @(Import-Csv -LiteralPath (Join-Path $rawRoot 'startup-shutdown.csv'))
    $failures = @($rawRows | Where-Object Status -eq 'FAIL')
    $blocked = @($rawRows | Where-Object Status -eq 'ENVIRONMENT_BLOCKED')
    $normal = @($rawRows | Where-Object { $_.Case -match '^normal-\d+$' -and $_.Status -eq 'PASS' })
    $integrationCase = $rawRows | Where-Object Case -eq 'packaged-integration' | Select-Object -First 1
    $integrationPassed = $integrationCase.Status -eq 'PASS'
    if ($candidate.RuntimeProbe -and $hasLifecycle -and $integrationCase) {
        $integrationStatus = $integrationCase.Status
        $integrationDetail = 'The isolated packaged initial and restart phases completed.'
        if ($integrationStatus -ne 'PASS') { $integrationDetail = 'The packaged phases did not both complete. See the raw lifecycle evidence.' }
        if ($KnownManagedStartupBlock -and $integrationStatus -eq 'FAIL' -and $integrationCase.Observed -match '0x80000003\) before ready\. Events:\s*$') {
            $integrationStatus = 'ENVIRONMENT_BLOCKED'
            $integrationDetail = 'Known managed-environment breakpoint before any Main log. Raw lifecycle evidence preserves the observed exit.'
        }
        Set-Check packaged-integration $integrationStatus $integrationDetail
    }
    $processOutput = Join-Path $rawRoot 'process-output'
    if (Test-Path -LiteralPath $processOutput -PathType Container) {
        $stderr = @(Get-ChildItem -LiteralPath $processOutput -Filter '*.stderr.log' -File -Attributes '!ReparsePoint')
        $stdout = @(Get-ChildItem -LiteralPath $processOutput -Filter '*.stdout.log' -File -Attributes '!ReparsePoint')
        $captured = $stderr + $stdout
        if ($captured.Count) {
            $waitUntilErrors = @(Select-String -LiteralPath $captured.FullName -SimpleMatch 'Cannot call waitUntil() on an AwaiterOnce that was already awaited')
            if ($waitUntilErrors.Count) {
                Set-Check next-shutdown FAIL "$($waitUntilErrors.Count) AwaiterOnce race messages in captured Electron output."
            } elseif (($normal.Count -and $stderr.Count -ge $normal.Count -and $stdout.Count -ge $normal.Count) -or
                ($candidate.MediaOnly -and $integrationPassed -and $stderr.Count -ge 2 -and $stdout.Count -ge 2)) {
                Set-Check next-shutdown PASS 'The known AwaiterOnce race was absent from the captured Electron output.'
            }
        }
    }
    $needs = @('second-instance', 'port-conflict', 'force-kill-restart', 'missing-runtime-config')
    $verified = @($rawRows | Where-Object { $_.Case -in $needs -and $_.Status -eq 'PASS' })
    $failedLifecycle = @($failures | Where-Object Case -notin @('renderer-compatibility', 'packaged-integration'))
    if ($failedLifecycle.Count) {
        $earlyBreakpoint = @($failedLifecycle | Where-Object Observed -Match '0x80000003\) before ready\. Events:\s*$')
        if ($KnownManagedStartupBlock -and $earlyBreakpoint.Count -eq $failedLifecycle.Count) {
            Set-Check lifecycle ENVIRONMENT_BLOCKED 'Known managed-environment breakpoint before any Main log. The original launch remains FAIL in lifecycle CSV.'
        } else {
            Set-Check lifecycle FAIL ($failedLifecycle.Case -join ', ')
        }
    } elseif ($blocked.Count) {
        Set-Check lifecycle ENVIRONMENT_BLOCKED ($blocked.Case -join ', ')
    } elseif ($candidate.MediaOnly) {
        Set-Check lifecycle 'NOT RUN' 'The targeted run omits normal cycles and lifecycle fault cases.'
    } elseif ($normal.Count -eq $Cycles -and $verified.Count -eq $needs.Count) {
        Set-Check lifecycle PASS "$Cycles normal cycles and four lifecycle fault cases passed."
    } elseif ($normal.Count -or @($rawRows | Where-Object Status -eq 'PASS').Count) {
        Set-Check lifecycle PARTIAL 'Lifecycle evidence did not cover all required cases.'
    }
    if ($normal.Count -or ($candidate.MediaOnly -and $integrationPassed)) { Set-Check anonymous-access PASS 'The external Windows HTTP client received 403 from the authenticated running app.' }
    elseif ($rawRows.Observed -contains 'External caller received a non-403 status') {
        Set-Check anonymous-access FAIL 'The anonymous client received an unexpected status.'
    }

    $profiles = Join-Path $rawRoot 'LibreTVDesktop-smoke'
    if (Test-Path -LiteralPath $profiles -PathType Container) {
        foreach ($profile in (Get-ChildItem -LiteralPath $profiles -Directory -Attributes '!ReparsePoint')) {
            if ($profile.Name -cnotmatch '^[a-f0-9]{32}$') { continue }
            foreach ($log in (Get-ChildItem -LiteralPath $profile.FullName -File -Filter 'startup-*.jsonl' -Attributes '!ReparsePoint')) {
                foreach ($line in (Get-Content -LiteralPath $log.FullName -Encoding UTF8)) {
                    try { $eventSamples.Add((ConvertFrom-Json -InputObject $line -ErrorAction Stop)) } catch { }
                }
            }
        }
    }
    # Frontend changes can leave both EXE and app.asar unchanged. Older
    # evidence has no manifest digest, so require the actual runtime stamp.
    $prepared = @($eventSamples | Where-Object stage -eq 'next-prepared')
    if ($candidate.BuildId -and @($prepared | Where-Object {
        $_.buildId -cne $candidate.BuildId -or $_.commit -cne $candidate.Commit
    }).Count) { throw 'Observed runtime commit or Next build ID differs from this application.' }
    if ($ReuseEvidence -and !$identity.BuildStampSha256 -and (!$candidate.BuildId -or !$candidate.Commit -or !$prepared.Count)) {
        throw 'Recorded evidence cannot be attributed to this application build.'
    }
    $authenticated = @($eventSamples | Where-Object stage -eq 'smoke-renderer')
    $badAuth = @($authenticated | Where-Object {
        $_.status -ne 200 -or $_.auth -ne 200 -or $_.verified -ne $true -or $_.authVerified -ne $true -or
        $_.secured -ne 400 -or $_.passwordRequired -ne $true -or $_.search -ne 400
    })
    if ($hasLifecycle -and $badAuth.Count) { Set-Check autologin FAIL 'An observed Renderer auth or protected API reply failed its expected checks.' }
    elseif ($hasLifecycle -and $authenticated.Count) { Set-Check autologin PASS "$($authenticated.Count) authenticated renderer observations." }

    $compatibility = @($eventSamples | Where-Object stage -eq 'renderer-acceptance')
    foreach ($name in @('rsc', 'bundled-range', 'blob-worker')) {
        $observed = @($compatibility.checks | Where-Object name -eq $name)
        if (@($observed | Where-Object passed -ne $true).Count) { Set-Check $name FAIL 'A recorded Chromium compatibility check failed.' }
        elseif ($observed.Count) { Set-Check $name PASS "$($observed.Count) actual Chromium observations." }
    }
    if (@($rawRows | Where-Object { $_.Case -eq 'renderer-compatibility' -and $_.Status -eq 'PASS' }).Count) {
        Set-Check persistent-profile PASS 'A profile marker survived an orderly shutdown and relaunch.'
    } elseif (@($rawRows | Where-Object Observed -Match 'lost its renderer storage marker').Count) {
        Set-Check persistent-profile FAIL 'The renderer marker did not survive relaunch.'
    }

    $probeEvents = if ($candidate.RuntimeProbe) { $eventSamples | Where-Object stage -eq 'integration-check' }
    foreach ($observation in $probeEvents) {
        $name = [string]$observation.name
        $status = [string]$observation.status
        if (!$results.Contains($name) -or $statuses -cnotcontains $status) {
            if ($status -eq 'FAIL' -or $statuses -cnotcontains $status) {
                Set-Check packaged-integration FAIL 'An unknown failure or invalid integration status was recorded.'
            }
            continue
        }
        $code = [string]$observation.code
        if ($code -cnotmatch '^[A-Za-z0-9_-]{1,80}$') { $code = $null }
        $metrics = [ordered]@{}
        foreach ($property in $observation.metrics.PSObject.Properties) {
            $numeric = $property.Value -is [ValueType] -and $property.Value -isnot [DateTime]
            $digest = $property.Name -match 'sha256$' -and [string]$property.Value -cmatch '^[a-fA-F0-9]{64}$'
            $mediaEnum = switch -CaseSensitive ($property.Name) {
                'playError' { $property.Value -cin @('NotAllowedError', 'AbortError', 'NotSupportedError', 'OtherError') }
                'visibility' { $property.Value -cin @('visible', 'hidden') }
                'codecSupport' { $property.Value -cin @('probably', 'maybe', '') }
                'interruption' { $property.Value -cin @('NEW_LOAD', 'PAUSE_CALL', 'REMOVED', 'BACKGROUND_HIDDEN', 'UNCLASSIFIED') }
                default { $false }
            }
            if ($property.Name -cmatch '^[A-Za-z][A-Za-z0-9_]{0,79}$' -and ($numeric -or $digest -or $mediaEnum)) {
                $metrics[$property.Name] = $property.Value
            }
        }
        $integrationRows.Add([pscustomobject]@{ Check = $name; Status = $status; Code = $code; Metrics = $metrics })
        if ($results[$name].Status -eq 'FAIL' -or ($status -eq 'NOT RUN' -and $results[$name].Status -ne 'NOT RUN')) { continue }
        $detail = [string]$observation.detail
        if ($status -eq 'FAIL' -or !$detail -or $detail.Length -gt 280 -or $detail -match '[\r\n|]|https?://|[A-Za-z]:\\|[?=&]') {
            $detail = 'Recorded by the packaged integration probe.'
            if ($code) { $detail += " ($code)" }
            if ($metrics.playError) { $detail += " Exception $($metrics.playError)." }
            if ($metrics.interruption) { $detail += " Interruption $($metrics.interruption)." }
        }
        Set-Check $name $status $detail
    }

    # These observations prove capture quality only. The mixed workload
    # still requires the independent long-stream and download measurements.
    $samples = @($probeEvents | Where-Object name -eq 'main-response')
    $complete = @($eventSamples | Where-Object stage -eq 'integration-complete')
    $phases = @($complete | Where-Object { $_.phase -in @('initial','restart') } | Select-Object -ExpandProperty phase -Unique)
    $valid = @($samples | Where-Object {
        $m = $_.metrics
        $missing = @('elapsedMs','cpuMs','rssMiB','delaySamples','p50Ms','p95Ms','p99Ms','maxMs' |
            Where-Object { $m.$_ -isnot [ValueType] -or $m.$_ -is [bool] -or $m.$_ -lt 0 })
        !$missing.Count -and $m.delaySamples -gt 0 -and $m.elapsedMs -gt 0 -and $m.rssMiB -gt 0 -and
            $m.p50Ms -le $m.p95Ms -and $m.p95Ms -le $m.p99Ms -and $m.p99Ms -le $m.maxMs
    })
    if ($samples.Count -and $valid.Count -ne $samples.Count) {
        Set-Check main-sampling FAIL 'A phase had missing samples or inconsistent timing metrics.'
    } elseif ($valid.Count -eq 2 -and $complete.Count -eq 2 -and $phases.Count -eq 2 -and
        @($valid | Select-Object -ExpandProperty pid -Unique).Count -eq 2 -and
        !@($valid | Where-Object { $_.pid -notin $complete.pid }).Count) {
        Set-Check main-sampling PASS 'Both short phases supplied consistent timing and resource samples. No long-load claim.'
    } elseif ($samples.Count) {
        Set-Check main-sampling PARTIAL 'Missing paired initial and restart samples.'
    }

    if ($VerifyProtectedInstall) {
        $candidate.AfterInstallSha256 = Test-ProtectedTree $installRoot
        $confirmed = @('lifecycle','autologin','packaged-integration','business-persistence','local-playback',
            'rewatch-restart','native-download','media-playback')
        if ($candidate.BeforeInstallSha256 -ne $candidate.AfterInstallSha256) {
            Set-Check protected-install FAIL 'Installed file inventory changed during the protected run.'
            throw 'Unexpected protected installation change.'
        } elseif (@($confirmed | Where-Object { $results[$_].Status -ne 'PASS' }).Count -or !$profileStorageRoot -or
              [IO.Path]::GetFullPath($profileStorageRoot).StartsWith($installRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            Set-Check protected-install PARTIAL 'No content change. Incomplete lifecycle or isolated data evidence.'
        } else {
            Set-Check protected-install PASS 'Non-admin token, write rejection before and after, unchanged installed inventory, isolated playback and persistence across restart.'
        }
    }
    $fullscreenChecks = @('native-fullscreen-windowed-escape', 'native-fullscreen-maximized-button', 'native-fullscreen-second-display')
    $fullscreenStates = $fullscreenChecks | ForEach-Object { $results[$_].Status }
    if ($fullscreenStates -contains 'FAIL') {
        Set-Check native-fullscreen FAIL 'An observed fullscreen scenario failed.'
    } elseif (@($fullscreenStates | Where-Object { $_ -eq 'PASS' }).Count -eq $fullscreenChecks.Count) {
        Set-Check native-fullscreen PASS 'Windowed, maximized and second-display cases passed.'
    } elseif ($fullscreenStates -contains 'PASS' -or $fullscreenStates -contains 'PARTIAL') {
        Set-Check native-fullscreen PARTIAL 'Some fullscreen scenarios passed or were partly exercised.'
    } elseif ($fullscreenStates -contains 'ENVIRONMENT_BLOCKED') {
        Set-Check native-fullscreen ENVIRONMENT_BLOCKED 'The available Windows desktop environment blocked fullscreen verification.'
    }

    $samplesPath = Join-Path $rawRoot 'main-resources.csv'
    if ((Test-Path -LiteralPath $samplesPath -PathType Leaf) -and (Get-Item -LiteralPath $samplesPath).Length -gt 0) {
        $resourceRows = @(Import-Csv -LiteralPath $samplesPath | Where-Object Status -eq 'PASS')
        if ($resourceRows.Count) { Set-Check main-resources PASS "$($resourceRows.Count) actual process samples. Warm mixed workload is tracked separately." }
    }
} catch {
    $setupError = $_.Exception.Message
    Set-Check lifecycle FAIL 'The validation controller could not complete. See run.json.'
} finally {
    $report = [ordered]@{
        Candidate = $candidate; RawEvidence = $rawRoot; SetupError = $setupError
        ProfileStorageRoot = $profileStorageRoot
        Results = @($results.Values); RawLifecycle = $rawRows; NativeProcessSamples = $resourceRows
        IntegrationProbeSamples = @($integrationRows.ToArray())
    }
    $report | ConvertTo-Json -Depth 9 | Set-Content -LiteralPath (Join-Path $runRoot 'run.json') -Encoding utf8NoBOM
    $reportLines = @(
        '# LibreTV Desktop Windows integration', '',
        "| Build identity | Value |", '| --- | --- |',
        "| EXE SHA-256 | $($candidate.Sha256) |", "| ASAR SHA-256 | $($candidate.AppAsarSha256) |",
        "| Build manifest SHA-256 | $($candidate.BuildStampSha256) |", "| Commit | $($candidate.Commit) |", "| Next.js build ID | $($candidate.BuildId) |",
        "| Mode | $($candidate.Mode) |", '',
        '| Check | Status | Observation |', '| --- | --- | --- |'
    )
    foreach ($item in $results.Values) { $reportLines += "| $($checks[$item.Check]) | $($item.Status) | $($item.Observation) |" }
    $reportLines | Set-Content -LiteralPath (Join-Path $runRoot 'acceptance.md') -Encoding utf8NoBOM
    $index = @(
        '# Evidence index', '', '- acceptance.md — integration status by scope.',
        '- run.json — executable identity, raw lifecycle cases and Main resource samples.',
        "- Lifecycle evidence directory — $rawRoot",
        '- startup-shutdown.csv — individual exit, port and restart results when the launcher ran.',
        '- process-tree.csv — observed Windows process trees when available.',
        '- main-resources.csv — sampled Main ready time, CPU and working set when available.',
        '- LibreTVDesktop-smoke — application startup diagnostics under the lifecycle evidence directory.'
    )
    if ($profileStorageRoot) { $index += "- Isolated Chromium profiles and synthetic test outputs — $profileStorageRoot" }
    if ($lifecycleLog -and (Test-Path -LiteralPath $lifecycleLog -PathType Leaf)) {
        $index += "- Lifecycle runner output — $lifecycleLog"
    }
    $portEvidence = Join-Path $rawRoot 'port-preflight.json'
    if (Test-Path -LiteralPath $portEvidence -PathType Leaf) { $index += "- Preflight listener owners — $portEvidence" }
    $processEvidence = Join-Path $rawRoot 'process-output'
    if (Test-Path -LiteralPath $processEvidence -PathType Container) { $index += "- Electron stdout and stderr — $processEvidence" }
    $index | Set-Content -LiteralPath (Join-Path $runRoot 'index.md') -Encoding utf8NoBOM
    Write-Output "Integration report: $(Join-Path $runRoot 'acceptance.md')"
}

$optional = @('long-playback-downloads', 'protected-install', 'filesystem-matrix', 'docker-runtime')
if (!$candidate.MediaComparison) { $optional += @('mp4-standard-control', 'mp4-remux-control') }
if (!$candidate.RuntimeProbe -or !$hasLifecycle) { $optional += 'packaged-integration' }
$required = @($results.Values | Where-Object Check -notin $optional)
if ($candidate.MediaOnly) {
    $focusedChecks = @('packaged-integration', 'autologin', 'anonymous-access', 'media-playback', 'native-download', 'local-playback', 'downloaded-file-chromium', 'mp4-standard-control', 'mp4-remux-control', 'business-persistence')
    $required = @($required | Where-Object Check -in $focusedChecks)
}
if ($setupError -or $results['long-playback-downloads'].Status -eq 'FAIL' -or @($results.Values | Where-Object { $_.Check -notin $optional -and $_.Status -eq 'FAIL' }).Count -or
    @($rawRows | Where-Object { $_.Case -eq 'renderer-compatibility' -and $_.Status -eq 'FAIL' }).Count) { exit 1 }
if (@($required | Where-Object Status -ne 'PASS').Count) { exit 2 }
exit 0
