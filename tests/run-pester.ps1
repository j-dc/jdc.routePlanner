#Requires -Version 7.2
#Requires -Modules @{ ModuleName = 'Pester'; ModuleVersion = '5.7.1' }
param()

$ErrorActionPreference = 'Stop'
$paths = switch ($env:TEST_PESTER_SUITE) {
    'PowerShell' {
        @('/workspace/tests/Build.Tests.ps1', '/workspace/tests/CheckAddresses.Geocoding.Tests.ps1', '/workspace/tests/CheckAddresses.Progress.Tests.ps1',
          '/workspace/tests/DevCertificates.Tests.ps1', '/workspace/tests/Photon.Setup.Tests.ps1',
          '/workspace/tests/RunTests.Tests.ps1')
    }
    'Geometry' { @('/workspace/tests/ExtractOsmGeometry.Tests.ps1') }
    'Certificates' { @('/workspace/tests/DevCertificates.Container.Tests.ps1') }
    default { throw "Unknown Pester test suite '$env:TEST_PESTER_SUITE'." }
}

$configuration = New-PesterConfiguration
$configuration.Run.Path = $paths
$configuration.Run.PassThru = $true
$configuration.Output.Verbosity = 'Detailed'
$result = Invoke-Pester -Configuration $configuration
if ($result.Result -ne 'Passed' -or $result.TotalCount -eq 0 -or
    ($env:TEST_PESTER_SUITE -ne 'PowerShell' -and $result.SkippedCount -gt 0)) {
    exit 1
}
