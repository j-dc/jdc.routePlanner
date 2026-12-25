#Requires -Modules @{ ModuleName = 'Pester'; ModuleVersion = '5.0' }

BeforeAll {
    function docker { }
    $script:buildScript = Join-Path $PSScriptRoot '..\scripts\build.ps1'
}

Describe 'Uncached image builds' {
    BeforeEach {
        $script:previousDirectory = $env:DEV_CERTIFICATES_DIR
        $script:previousPesterExport = $env:TEST_PESTER_EXPORT_DIR
        $script:previousTestImagePrefix = $env:TEST_IMAGE_PREFIX
        $script:previousTestScratchVolume = $env:TEST_SCRATCH_VOLUME
        $global:buildDockerCalls = [System.Collections.Generic.List[object]]::new()
        $global:buildFailure = ''
        $global:buildCertificateDirectory = $null
        Mock docker {
            $global:buildDockerCalls.Add([string[]]$args)
            $global:LASTEXITCODE = 0
            if ($args -contains 'config') {
                if ($global:buildFailure -like 'config:*' -and
                    ($args | Where-Object { $_ -like "*$($global:buildFailure.Substring(7))*" })) {
                    $global:LASTEXITCODE = 1
                }
                elseif ($args -contains 'json') {
                    @{
                        services = @{
                            'powershell-base' = @{ build = @{} }
                            'existing-service' = @{ build = @{} }
                            'future-service' = @{ build = @{} }
                            'external-service' = @{ image = 'example' }
                        }
                    } | ConvertTo-Json -Depth 5 -Compress
                }
                if ($args | Where-Object { $_ -like '*compose.certificates.yaml' }) {
                    $global:buildCertificateDirectory = $env:DEV_CERTIFICATES_DIR
                }
            }
            elseif ($args -contains 'info' -and $global:buildFailure -eq 'daemon') {
                $global:LASTEXITCODE = 1
            }
            elseif ($args -contains 'build' -and $global:buildFailure -and
                (($args -contains $global:buildFailure) -or
                    ($args | Where-Object { $_ -like "*$($global:buildFailure)*" }))) {
                $global:LASTEXITCODE = 1
            }
        }
    }

    AfterEach {
        $env:DEV_CERTIFICATES_DIR = $script:previousDirectory
        $env:TEST_PESTER_EXPORT_DIR = $script:previousPesterExport
        $env:TEST_IMAGE_PREFIX = $script:previousTestImagePrefix
        $env:TEST_SCRATCH_VOLUME = $script:previousTestScratchVolume
    }

    AfterAll {
        Remove-Variable buildDockerCalls, buildFailure, buildCertificateDirectory -Scope Global -ErrorAction SilentlyContinue
    }

    It 'builds every configured image without cache after the shared base' {
        $env:DEV_CERTIFICATES_DIR = $null
        & $script:buildScript -Confirm:$false

        $builds = @($global:buildDockerCalls | Where-Object { $_ -contains 'build' })
        $builds.Count | Should -Be 5
        foreach ($build in $builds) {
            $build | Should -Contain '--no-cache'
            $build | Should -Contain '--profile'
            $build | Should -Contain '*'
        }
        $builds[0] | Should -Contain 'powershell-base'
        $builds[1] | Should -Contain 'existing-service'
        $builds[1] | Should -Contain 'future-service'
        $builds[1] | Should -Not -Contain 'external-service'
        $builds[1] | Should -Not -Contain 'powershell-base'
        $builds[2] | Should -Contain (Join-Path $PSScriptRoot '..\compose.setup.yaml' | Resolve-Path | Select-Object -ExpandProperty Path)
        $builds[3] | Should -Contain (Join-Path $PSScriptRoot '..\compose.certificates.yaml' | Resolve-Path | Select-Object -ExpandProperty Path)
        $builds[4] | Should -Contain (Join-Path $PSScriptRoot '..\compose.tests.yaml' | Resolve-Path | Select-Object -ExpandProperty Path)
        @($global:buildDockerCalls | Where-Object { $_ -contains 'up' -or $_ -contains 'pull' }).Count | Should -Be 0
        $global:buildCertificateDirectory | Should -Not -BeNullOrEmpty
        $env:DEV_CERTIFICATES_DIR | Should -BeNullOrEmpty
    }

    It 'does not build in WhatIf mode and preserves the certificate directory' {
        $env:DEV_CERTIFICATES_DIR = $TestDrive
        & $script:buildScript -WhatIf
        @($global:buildDockerCalls | Where-Object { $_ -contains 'build' }).Count | Should -Be 0
        $global:buildCertificateDirectory | Should -Be $TestDrive
        $env:DEV_CERTIFICATES_DIR | Should -Be $TestDrive
    }

    It 'stops before building when a Compose configuration is invalid' -ForEach @(
        @{ File = 'compose.yaml' }
        @{ File = 'compose.setup.yaml' }
        @{ File = 'compose.certificates.yaml' }
        @{ File = 'compose.tests.yaml' }
    ) {
        $global:buildFailure = "config:$File"
        { & $script:buildScript -Confirm:$false } | Should -Throw '*configuration validation failed*'
        @($global:buildDockerCalls | Where-Object { $_ -contains 'build' }).Count | Should -Be 0
    }

    It 'stops when the Docker daemon is unavailable' {
        $global:buildFailure = 'daemon'
        { & $script:buildScript -Confirm:$false } | Should -Throw '*Docker daemon is unavailable*'
        @($global:buildDockerCalls | Where-Object { $_ -contains 'build' }).Count | Should -Be 0
    }

    It 'stops after a build failure and restores the certificate directory' -ForEach @(
        @{ Failure = 'powershell-base'; Count = 1 }
        @{ Failure = 'future-service'; Count = 2 }
        @{ Failure = 'compose.setup.yaml'; Count = 3 }
        @{ Failure = 'compose.certificates.yaml'; Count = 4 }
        @{ Failure = 'compose.tests.yaml'; Count = 5 }
    ) {
        $env:DEV_CERTIFICATES_DIR = $TestDrive
        $global:buildFailure = $Failure
        { & $script:buildScript -Confirm:$false } | Should -Throw '*Could not rebuild*'
        @($global:buildDockerCalls | Where-Object { $_ -contains 'build' }).Count | Should -Be $Count
        $env:DEV_CERTIFICATES_DIR | Should -Be $TestDrive
    }

    It 'fails clearly if Docker is unavailable' {
        Mock Get-Command { $null } -ParameterFilter { $Name -eq 'docker' }
        { & $script:buildScript -Confirm:$false } | Should -Throw '*Docker CLI was not found*'
        $global:buildDockerCalls.Count | Should -Be 0
    }
}
