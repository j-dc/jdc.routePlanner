#Requires -Version 7.2
param(
    [Parameter(Mandatory)] [string]$PesterModule
)

$ErrorActionPreference = 'Stop'
Import-Module -Name $PesterModule -MinimumVersion 5.7.1 -Force
$configuration = New-PesterConfiguration
$configuration.Run.Path = Join-Path $PSScriptRoot 'DevCertificates.Tests.ps1'
$configuration.Run.PassThru = $true
$configuration.Filter.FullName = @('*Windows trust installation*', '*installs only after explicit approval on Windows*')
$configuration.Output.Verbosity = 'Detailed'
$result = Invoke-Pester -Configuration $configuration
if ($result.FailedCount -gt 0 -or $result.PassedCount -ne 5 -or $result.SkippedCount -gt 0) {
    exit 1
}
