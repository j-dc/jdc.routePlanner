#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param()

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runtimeCompose = @('compose', '--profile', '*', '--project-directory', $repositoryRoot, '-f', (Join-Path $repositoryRoot 'compose.yaml'))
$setupCompose = @('compose', '--profile', '*', '--project-directory', $repositoryRoot, '-f', (Join-Path $repositoryRoot 'compose.setup.yaml'))
$certificateCompose = @('compose', '--profile', '*', '--project-directory', $repositoryRoot, '-f', (Join-Path $repositoryRoot 'compose.certificates.yaml'))
$testCompose = @('compose', '--profile', '*', '--project-directory', $repositoryRoot, '-f', (Join-Path $repositoryRoot 'compose.tests.yaml'))

if (-not (Get-Command -Name docker -ErrorAction SilentlyContinue)) {
    throw 'Docker CLI was not found. Install Docker and ensure docker is on PATH.'
}

$previousCertificateDirectory = $env:DEV_CERTIFICATES_DIR
$previousPesterExport = $env:TEST_PESTER_EXPORT_DIR
$previousTestImagePrefix = $env:TEST_IMAGE_PREFIX
$previousTestScratchVolume = $env:TEST_SCRATCH_VOLUME
try {
    if (-not $env:DEV_CERTIFICATES_DIR) {
        $env:DEV_CERTIFICATES_DIR = [System.IO.Path]::GetFullPath(
            (Join-Path $repositoryRoot '..\jdc.routePlanner-private-data\certificates'))
    }
    $env:TEST_PESTER_EXPORT_DIR = [System.IO.Path]::GetTempPath()
    $env:TEST_IMAGE_PREFIX = 'jdc-route-planner-tests-build'
    $env:TEST_SCRATCH_VOLUME = 'jdc-route-planner-tests-scratch'

    $runtimeConfiguration = & docker @runtimeCompose config --format json
    if ($LASTEXITCODE -ne 0) { throw 'Runtime Compose configuration validation failed.' }
    $runtimeConfiguration = ($runtimeConfiguration -join "`n") | ConvertFrom-Json -AsHashtable
    $runtimeServices = @($runtimeConfiguration.services.GetEnumerator() |
        Where-Object { $_.Value.ContainsKey('build') -and $_.Key -ne 'powershell-base' } |
        ForEach-Object { $_.Key })
    if (-not $runtimeConfiguration.services.ContainsKey('powershell-base') -or
        -not $runtimeConfiguration.services['powershell-base'].ContainsKey('build')) {
        throw 'The shared PowerShell base image is not configured for building.'
    }

    & docker @setupCompose config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Setup Compose configuration validation failed.' }
    & docker @certificateCompose config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Certificate Compose configuration validation failed.' }
    & docker @testCompose config --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Test Compose configuration validation failed.' }

    if (-not $PSCmdlet.ShouldProcess('All Compose images', 'Rebuild without using the build cache')) {
        return
    }

    & docker info --format '{{.ServerVersion}}' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Docker daemon is unavailable.' }

    & docker @runtimeCompose build --no-cache powershell-base
    if ($LASTEXITCODE -ne 0) { throw 'Could not rebuild the shared PowerShell base image.' }

    if ($runtimeServices.Count -gt 0) {
        & docker @runtimeCompose build --no-cache @runtimeServices
        if ($LASTEXITCODE -ne 0) { throw 'Could not rebuild the runtime application images.' }
    }

    & docker @setupCompose build --no-cache
    if ($LASTEXITCODE -ne 0) { throw 'Could not rebuild the setup workflow images.' }

    & docker @certificateCompose build --no-cache
    if ($LASTEXITCODE -ne 0) { throw 'Could not rebuild the DEV certificate image.' }

    & docker @testCompose build --no-cache
    if ($LASTEXITCODE -ne 0) { throw 'Could not rebuild the test images.' }

    Write-Output 'All buildable Compose images were rebuilt. Run .\scripts\start.ps1 to apply them.'
}
finally {
    $env:DEV_CERTIFICATES_DIR = $previousCertificateDirectory
    $env:TEST_PESTER_EXPORT_DIR = $previousPesterExport
    $env:TEST_IMAGE_PREFIX = $previousTestImagePrefix
    $env:TEST_SCRATCH_VOLUME = $previousTestScratchVolume
}
