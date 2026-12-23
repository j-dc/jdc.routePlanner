#Requires -Version 7.2
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium', DefaultParameterSetName = 'Setup')]
param(
    [Parameter(ParameterSetName = 'Setup')]
    [switch]$InstallExisting,

    [Parameter(Mandatory, ParameterSetName = 'ElevatedInstall', DontShow)]
    [string]$ElevatedRootPath
)

$ErrorActionPreference = 'Stop'

function Get-DevRootCertificate {
    param([Parameter(Mandatory)] [string]$CertificatePath)

    return [System.Security.Cryptography.X509Certificates.X509Certificate2]::CreateFromPem(
        [System.IO.File]::ReadAllText($CertificatePath))
}

function Add-WindowsDevRoot {
    param([Parameter(Mandatory)] [string]$CertificatePath)

    $certificate = Get-DevRootCertificate -CertificatePath $CertificatePath
    $store = [System.Security.Cryptography.X509Certificates.X509Store]::new(
        [System.Security.Cryptography.X509Certificates.StoreName]::Root,
        [System.Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine)
    try {
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
        $store.Add($certificate)
    }
    finally {
        $store.Dispose()
        $certificate.Dispose()
    }
}

function Test-WindowsAdministrator {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
        return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    }
    finally {
        $identity.Dispose()
    }
}

function Install-WindowsDevRoot {
    param([Parameter(Mandatory)] [string]$CertificatePath)

    if (Test-WindowsAdministrator) {
        Add-WindowsDevRoot -CertificatePath $CertificatePath
        return
    }

    Write-Information 'Windows administrator approval is required to trust the DEV root CA.' -InformationAction Continue
    $powershellPath = (Get-Process -Id $PID).Path
    $arguments = @('-NoProfile', '-NonInteractive', '-File', "`"$PSCommandPath`"",
        '-ElevatedRootPath', "`"$CertificatePath`"")
    try {
        $process = Start-Process -FilePath $powershellPath -ArgumentList $arguments -Verb RunAs -Wait -PassThru
    }
    catch [System.ComponentModel.Win32Exception] {
        throw "Windows administrator approval failed or was cancelled. Retry with -InstallExisting. $($_.Exception.Message)"
    }
    if ($process.ExitCode -ne 0) {
        throw "Elevated certificate installation failed with exit code $($process.ExitCode). Retry with -InstallExisting from an administrator PowerShell session for details."
    }
}

function Confirm-DevRootInstallation {
    $choices = @(
        [System.Management.Automation.Host.ChoiceDescription]::new('&No', 'Do not change the system trust store.'),
        [System.Management.Automation.Host.ChoiceDescription]::new('&Yes', 'Trust the new DEV root for this computer.'))
    return $Host.UI.PromptForChoice('Install DEV root CA',
        'Trust the new Route Planner DEV root CA for all users on this computer?', $choices, 0) -eq 1
}

function Get-LinuxUserId {
    $userId = & id -u
    if ($LASTEXITCODE -ne 0 -or $userId -notmatch '^\d+$') {
        throw 'Could not determine the current Linux user ID.'
    }
    return $userId
}

function Invoke-CheckedCommand {
    param(
        [Parameter(Mandatory)] [string]$Command,
        [AllowEmptyCollection()] [string[]]$Arguments = @()
    )

    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Command '$Command' failed with exit code $LASTEXITCODE."
    }
}

function Invoke-DockerCommand {
    param([Parameter(Mandatory)] [string[]]$Arguments)

    & docker @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Docker command failed with exit code $LASTEXITCODE ($($Arguments[0]))."
    }
}

function Install-LinuxDevRoot {
    param(
        [Parameter(Mandatory)] [string]$CertificatePath,
        [Parameter(Mandatory)] [string]$Thumbprint
    )

    if (Test-Path -LiteralPath '/usr/sbin/update-ca-certificates' -PathType Leaf) {
        $anchorDirectory = '/usr/local/share/ca-certificates'
        $updateCommand = '/usr/sbin/update-ca-certificates'
        $updateArguments = @()
    }
    elseif (Test-Path -LiteralPath '/usr/bin/update-ca-trust' -PathType Leaf) {
        $anchorDirectory = '/etc/pki/ca-trust/source/anchors'
        $updateCommand = '/usr/bin/update-ca-trust'
        $updateArguments = @('extract')
    }
    else {
        throw 'Unsupported Linux trust store: install ca-certificates and its update-ca-certificates or update-ca-trust command.'
    }
    if (-not (Test-Path -LiteralPath $anchorDirectory -PathType Container)) {
        throw "Linux trust anchor directory is missing: $anchorDirectory"
    }

    $userId = Get-LinuxUserId
    $prefix = @()
    if ($userId -ne '0') {
        if (-not (Get-Command sudo -ErrorAction SilentlyContinue)) {
            throw 'Installing a system trust anchor requires root or sudo.'
        }
        $prefix = @('sudo')
    }
    $destination = "$anchorDirectory/route-planner-dev-$Thumbprint.crt"
    $installArguments = @('install', '-m', '0644', '--', $CertificatePath, $destination)
    if ($prefix.Count -gt 0) {
        Invoke-CheckedCommand -Command $prefix[0] -Arguments $installArguments
    }
    else {
        Invoke-CheckedCommand -Command $installArguments[0] -Arguments $installArguments[1..($installArguments.Count - 1)]
    }
    try {
        if ($prefix.Count -gt 0) {
            Invoke-CheckedCommand -Command $prefix[0] -Arguments (@($updateCommand) + $updateArguments)
        }
        else {
            Invoke-CheckedCommand -Command $updateCommand -Arguments $updateArguments
        }
    }
    catch {
        throw "The system trust update failed; the root certificate remains at '$destination'. $($_.Exception.Message)"
    }
}

function Invoke-DevCertificateSetup {
    [CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
    param([switch]$InstallExisting)

    $repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $composeFile = Join-Path $repositoryRoot 'compose.certificates.yaml'
    $dataDirectory = if ($env:DEV_CERTIFICATES_DIR) {
        if (-not [System.IO.Path]::IsPathFullyQualified($env:DEV_CERTIFICATES_DIR)) {
            throw 'DEV_CERTIFICATES_DIR must be an absolute path outside the repository.'
        }
        [System.IO.Path]::GetFullPath($env:DEV_CERTIFICATES_DIR)
    }
    else {
        [System.IO.Path]::GetFullPath((Join-Path $repositoryRoot '..\jdc.routePlanner-private-data\certificates'))
    }
    $relativePath = [System.IO.Path]::GetRelativePath($repositoryRoot, $dataDirectory)
    if (-not [System.IO.Path]::IsPathRooted($relativePath) -and $relativePath -notmatch '^\.\.([\\/]|$)') {
        throw 'DEV_CERTIFICATES_DIR must be outside the repository.'
    }

    if (-not $InstallExisting) {
        if (-not $PSCmdlet.ShouldProcess($dataDirectory, 'Build and run the DEV certificate generation container')) {
            return
        }
        if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
            throw 'Docker CLI was not found. Install Docker and ensure docker is on PATH.'
        }

        $previousDirectory = $env:DEV_CERTIFICATES_DIR
        try {
            $env:DEV_CERTIFICATES_DIR = $dataDirectory
            $composeArguments = @('compose', '--project-directory', $repositoryRoot, '-f', $composeFile)
            Invoke-DockerCommand -Arguments ($composeArguments + @('config', '--quiet'))
            Invoke-DockerCommand -Arguments @('info', '--format', '{{.ServerVersion}}') | Out-Null
            if (-not (Test-Path -LiteralPath $dataDirectory -PathType Container)) {
                New-Item -ItemType Directory -Path $dataDirectory -Force | Out-Null
            }
            Invoke-DockerCommand -Arguments ($composeArguments + @('up', '--build', 'dev-certificates'))
            $containerStatus = @(Invoke-DockerCommand -Arguments ($composeArguments + @(
                'ps', '--all', '--format', '{{.State}}|{{.ExitCode}}', 'dev-certificates')))
            if ($containerStatus.Count -ne 1 -or $containerStatus[0] -ne 'exited|0') {
                throw "Certificate setup did not complete successfully. Container status: $($containerStatus -join ', ')."
            }
        }
        finally {
            $env:DEV_CERTIFICATES_DIR = $previousDirectory
        }
    }
    elseif ($WhatIfPreference) {
        $PSCmdlet.ShouldProcess('System trust store', 'Prompt to install the existing DEV root CA') | Out-Null
        return
    }

    $rootPath = Join-Path $dataDirectory 'route-planner-dev\root-ca.crt'
    if (-not (Test-Path -LiteralPath $rootPath -PathType Leaf)) {
        throw 'The generation container did not produce the root certificate.'
    }
    if (-not (Confirm-DevRootInstallation)) {
        Write-Information "Root CA not installed. Certificates are in $dataDirectory." -InformationAction Continue
        return
    }
    if (-not $PSCmdlet.ShouldProcess('System trust store', 'Install the new Route Planner DEV root CA')) {
        return
    }

    if ($IsWindows) {
        Install-WindowsDevRoot -CertificatePath $rootPath
    }
    elseif ($IsLinux) {
        $certificate = Get-DevRootCertificate -CertificatePath $rootPath
        try {
            Install-LinuxDevRoot -CertificatePath $rootPath -Thumbprint $certificate.Thumbprint
        }
        finally {
            $certificate.Dispose()
        }
    }
    else {
        throw 'Installing the root CA is supported only on Windows and Linux.'
    }
    Write-Information 'The DEV root CA was installed in the system trust store.' -InformationAction Continue
}

if ($PSCmdlet.ParameterSetName -eq 'ElevatedInstall') {
    if (-not $IsWindows -or -not (Test-WindowsAdministrator)) {
        throw 'Installing the Windows DEV root requires an elevated Windows PowerShell session.'
    }
    if ($PSCmdlet.ShouldProcess('LocalMachine trusted roots', 'Install the DEV root CA')) {
        Add-WindowsDevRoot -CertificatePath $ElevatedRootPath
    }
}
else {
    Invoke-DevCertificateSetup @PSBoundParameters
}
