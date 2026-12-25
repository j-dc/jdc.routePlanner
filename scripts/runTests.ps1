#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [ValidateSet('All', 'PowerShell', 'Geometry', 'Api', 'Broker', 'Matrix', 'Vroom',
        'Routes', 'Pdf', 'Browser', 'Certificates', 'Photon', 'Https')]
    [string[]]$Suite = @('All')
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$composeFile = Join-Path $repositoryRoot 'compose.tests.yaml'
$allSuites = @('PowerShell', 'Geometry', 'Api', 'Broker', 'Matrix', 'Vroom',
    'Routes', 'Pdf', 'Browser', 'Certificates', 'Photon', 'Https')
if ($Suite -contains 'All') {
    if ($Suite.Count -ne 1) { throw 'All cannot be combined with individual suites.' }
    $Suite = $allSuites
}
$selectedSuites = @($Suite | Select-Object -Unique)

if (-not (Get-Command -Name docker -ErrorAction SilentlyContinue)) {
    throw 'Docker CLI was not found. Install Docker and ensure docker is on PATH.'
}
if (-not (Test-Path -LiteralPath $composeFile -PathType Leaf)) {
    throw 'The test Compose configuration was not found.'
}

$project = "jdc-route-planner-tests-$([guid]::NewGuid().ToString('N'))"
$composeArguments = @('compose', '-p', $project, '--project-directory', $repositoryRoot, '-f', $composeFile)
$previousImagePrefix = $env:TEST_IMAGE_PREFIX
$previousScratchVolume = $env:TEST_SCRATCH_VOLUME
$previousPesterExport = $env:TEST_PESTER_EXPORT_DIR
$pesterExport = Join-Path ([System.IO.Path]::GetTempPath()) "$project-pester"
$env:TEST_IMAGE_PREFIX = $project
$env:TEST_SCRATCH_VOLUME = 'jdc-route-planner-tests-scratch'
$env:TEST_PESTER_EXPORT_DIR = $pesterExport
$started = $false
$pesterExportCreated = $false
$failures = [System.Collections.Generic.List[string]]::new()
$cleanupFailed = $false
try {
    & docker @composeArguments config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Test Compose configuration validation failed.' }
    if (-not $PSCmdlet.ShouldProcess('Isolated test containers', "Build and run: $($selectedSuites -join ', ')")) {
        return
    }

    if ($selectedSuites -contains 'Certificates' -or $selectedSuites -contains 'Photon') {
        Write-Warning 'The certificate and Photon integration tests require privileged access to the Docker socket.'
    }
    & docker info --format '{{.ServerVersion}}' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Docker daemon is unavailable.' }

    foreach ($selectedSuite in $selectedSuites) {
        $service = $selectedSuite.ToLowerInvariant()
        Write-Information "Running test suite: $selectedSuite" -InformationAction Continue
        $started = $true
        if ($service -eq 'https') {
            & docker @composeArguments up --build --abort-on-container-exit --exit-code-from certificate-fixture certificate-fixture
            if ($LASTEXITCODE -ne 0) {
                Write-Error 'Could not create synthetic HTTPS test certificates.' -ErrorAction Continue
                $failures.Add($selectedSuite)
                continue
            }
        }
        & docker @composeArguments up --build --abort-on-container-exit --exit-code-from $service $service
        if ($LASTEXITCODE -ne 0) {
            Write-Error "Test suite '$selectedSuite' failed with exit code $LASTEXITCODE." -ErrorAction Continue
            $failures.Add($selectedSuite)
            continue
        }
        if ($service -eq 'powershell' -and $IsWindows) {
            [void](New-Item -ItemType Directory -Path $pesterExport -ErrorAction Stop)
            $pesterExportCreated = $true
            & docker @composeArguments up --build --abort-on-container-exit --exit-code-from pester-export pester-export
            if ($LASTEXITCODE -ne 0) {
                Write-Error 'Could not export Pester for the Windows-only tests.' -ErrorAction Continue
                $failures.Add($selectedSuite)
                continue
            }
            $pwsh = (Get-Process -Id $PID).Path
            $module = Join-Path $pesterExport 'Pester\5.7.1\Pester.psd1'
            & $pwsh -NoLogo -NoProfile -File (Join-Path $repositoryRoot 'tests\run-windows-pester.ps1') -PesterModule $module
            if ($LASTEXITCODE -ne 0) {
                Write-Error 'The Windows-only PowerShell tests failed.' -ErrorAction Continue
                $failures.Add($selectedSuite)
            }
        }
    }
}
finally {
    try {
        if ($started) {
            & docker @composeArguments down --remove-orphans
            $cleanupFailed = $LASTEXITCODE -ne 0
        }
        if ($pesterExportCreated) {
            Remove-Item -LiteralPath $pesterExport -Recurse -Force -ErrorAction Stop
        }
    }
    finally {
        $env:TEST_IMAGE_PREFIX = $previousImagePrefix
        $env:TEST_SCRATCH_VOLUME = $previousScratchVolume
        $env:TEST_PESTER_EXPORT_DIR = $previousPesterExport
    }
}

if ($cleanupFailed -and $failures.Count -gt 0) {
    throw "Test suites failed: $($failures -join ', '). The isolated test stack could not be cleaned up."
}
if ($cleanupFailed) {
    throw 'The isolated test stack could not be cleaned up. Its test volume was retained.'
}
if ($failures.Count -gt 0) {
    throw "Test suites failed: $($failures -join ', ')."
}
Write-Output 'All selected test suites passed.'
