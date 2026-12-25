#Requires -Modules @{ ModuleName = 'Pester'; ModuleVersion = '5.0' }

BeforeAll {
    function docker { }
    $script:runner = Join-Path $PSScriptRoot '..\scripts\runTests.ps1'
}

Describe 'Test suite launcher' {
    BeforeEach {
        $global:testRunnerCalls = [System.Collections.Generic.List[object]]::new()
        $global:testRunnerFailure = ''
        Mock docker {
            $global:testRunnerCalls.Add([string[]]$args)
            $global:LASTEXITCODE = 0
            if (($args -contains 'config' -and $global:testRunnerFailure -eq 'config') -or
                ($args -contains 'info' -and $global:testRunnerFailure -eq 'daemon') -or
                ($args -contains 'up' -and $args[-1] -eq $global:testRunnerFailure) -or
                ($args -contains 'down' -and $global:testRunnerFailure -eq 'cleanup')) {
                $global:LASTEXITCODE = 1
            }
        }
    }

    AfterAll {
        Remove-Variable testRunnerCalls, testRunnerFailure -Scope Global -ErrorAction SilentlyContinue
    }

    It 'runs selected suites and prepares HTTPS certificates first' {
        $beforePrefix = $env:TEST_IMAGE_PREFIX
        $beforeVolume = $env:TEST_SCRATCH_VOLUME
        $beforeExport = $env:TEST_PESTER_EXPORT_DIR
        & $script:runner -Suite Vroom,Https -Confirm:$false
        $up = @($global:testRunnerCalls | Where-Object { $_ -contains 'up' })
        @($up | ForEach-Object { $_[-1] }) | Should -Be @('vroom', 'certificate-fixture', 'https')
        foreach ($call in $up) {
            $call | Should -Contain '--build'
            $call | Should -Contain '--exit-code-from'
        }
        $down = @($global:testRunnerCalls | Where-Object { $_ -contains 'down' })
        $down.Count | Should -Be 1
        $down[0] | Should -Not -Contain '--volumes'
        $env:TEST_IMAGE_PREFIX | Should -Be $beforePrefix
        $env:TEST_SCRATCH_VOLUME | Should -Be $beforeVolume
        $env:TEST_PESTER_EXPORT_DIR | Should -Be $beforeExport
    }

    It 'runs every suite by default' {
        & $script:runner -Confirm:$false
        $up = @($global:testRunnerCalls | Where-Object { $_ -contains 'up' })
        @($up | ForEach-Object { $_[-1] }) | Should -Be @(
            'powershell', 'geometry', 'api', 'broker', 'matrix', 'vroom',
            'routes', 'pdf', 'browser', 'certificates', 'photon', 'certificate-fixture', 'https')
    }

    It 'does not start containers in WhatIf mode' {
        & $script:runner -Suite Api -WhatIf
        @($global:testRunnerCalls | Where-Object { $_ -contains 'up' -or $_ -contains 'down' }).Count | Should -Be 0
    }

    It 'continues other selected suites but reports test failures' {
        $global:testRunnerFailure = 'api'
        { & $script:runner -Suite Api,Pdf -Confirm:$false 2>$null } | Should -Throw '*Api*'
        $up = @($global:testRunnerCalls | Where-Object { $_ -contains 'up' })
        @($up | ForEach-Object { $_[-1] }) | Should -Be @('api', 'pdf')
        @($global:testRunnerCalls | Where-Object { $_ -contains 'down' }).Count | Should -Be 1
    }

    It 'does not start HTTPS when certificate preparation fails' {
        $global:testRunnerFailure = 'certificate-fixture'
        { & $script:runner -Suite Https -Confirm:$false 2>$null } | Should -Throw '*Https*'
        $up = @($global:testRunnerCalls | Where-Object { $_ -contains 'up' })
        @($up | ForEach-Object { $_[-1] }) | Should -Be @('certificate-fixture')
    }

    It 'reports invalid configuration and does not start containers' {
        $global:testRunnerFailure = 'config'
        { & $script:runner -Suite Api -Confirm:$false } | Should -Throw '*configuration validation failed*'
        @($global:testRunnerCalls | Where-Object { $_ -contains 'up' }).Count | Should -Be 0
    }

    It 'reports an unavailable Docker daemon' {
        $global:testRunnerFailure = 'daemon'
        { & $script:runner -Suite Api -Confirm:$false } | Should -Throw '*Docker daemon is unavailable*'
        @($global:testRunnerCalls | Where-Object { $_ -contains 'up' }).Count | Should -Be 0
    }

    It 'reports a missing Docker CLI' {
        Mock Get-Command { $null } -ParameterFilter { $Name -eq 'docker' }
        { & $script:runner -Suite Api -Confirm:$false } | Should -Throw '*Docker CLI was not found*'
        $global:testRunnerCalls.Count | Should -Be 0
    }

    It 'reports cleanup failure' {
        $global:testRunnerFailure = 'cleanup'
        { & $script:runner -Suite Api -Confirm:$false } | Should -Throw '*could not be cleaned up*'
    }

    It 'rejects All combined with specific suites' {
        { & $script:runner -Suite All,Api -Confirm:$false } | Should -Throw '*cannot be combined*'
        $global:testRunnerCalls.Count | Should -Be 0
    }
}
