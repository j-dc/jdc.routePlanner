#Requires -Modules Pester
# Requires DEV_CERT_TEST_IMAGE to name a built development-certificate image.

BeforeAll {
    function Invoke-CertificateContainer {
        param([string]$Directory)

        $mount = if ($env:TEST_SCRATCH_VOLUME) {
            $relative = [System.IO.Path]::GetRelativePath('/scratch', $Directory).Replace('\', '/')
            if ([System.IO.Path]::IsPathRooted($relative) -or $relative -match '^\.\.(?:/|$)') {
                throw 'The certificate test directory must be inside the test scratch volume.'
            }
            "type=volume,source=$($env:TEST_SCRATCH_VOLUME),target=/certificates,volume-subpath=$relative"
        }
        else {
            "type=bind,source=$Directory,target=/certificates"
        }
        $arguments = @('run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp',
            '--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID',
            '--security-opt', 'no-new-privileges:true', '--mount', $mount, $env:DEV_CERT_TEST_IMAGE)
        $output = @(& docker @arguments 2>&1)
        [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = ($output -join "`n") }
    }

    function Get-TestCertificateHashes {
        param([string]$Directory)

        @(Get-ChildItem -LiteralPath (Join-Path $Directory 'route-planner-dev') -File |
            Sort-Object Name | ForEach-Object { "$($_.Name):$((Get-FileHash -LiteralPath $_.FullName).Hash)" })
    }
}

Describe 'DEV certificate container reuse' -Skip:(-not $env:DEV_CERT_TEST_IMAGE) {
    BeforeEach {
        $directory = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $directory | Out-Null
        $firstRun = Invoke-CertificateContainer -Directory $directory
        $firstRun.ExitCode | Should -Be 0 -Because $firstRun.Output
    }

    It 'reuses a complete valid set without changing any files' {
        $before = Get-TestCertificateHashes -Directory $directory
        $result = Invoke-CertificateContainer -Directory $directory
        $result.ExitCode | Should -Be 0 -Because $result.Output
        $result.Output | Should -Match 'Existing DEV certificates verified and retained'
        (Get-TestCertificateHashes -Directory $directory) | Should -Be $before
    }

    It 'rejects a missing key without changing the existing certificates' {
        $certificateDirectory = Join-Path $directory 'route-planner-dev'
        Remove-Item -LiteralPath (Join-Path $certificateDirectory 'routing.localtest.me.key')
        $before = Get-TestCertificateHashes -Directory $directory
        $result = Invoke-CertificateContainer -Directory $directory
        $result.ExitCode | Should -Not -Be 0
        $result.Output | Should -Match 'incomplete'
        (Get-TestCertificateHashes -Directory $directory) | Should -Be $before
    }

    It 'rejects a key that does not match its certificate' {
        $certificateDirectory = Join-Path $directory 'route-planner-dev'
        Copy-Item -LiteralPath (Join-Path $certificateDirectory 'routing-api.localtest.me.key') `
            -Destination (Join-Path $certificateDirectory 'routing.localtest.me.key') -Force
        $before = Get-TestCertificateHashes -Directory $directory
        $result = Invoke-CertificateContainer -Directory $directory
        $result.ExitCode | Should -Not -Be 0
        $result.Output | Should -Match 'certificate and private key do not match'
        (Get-TestCertificateHashes -Directory $directory) | Should -Be $before
    }

    It 'rejects a certificate for the wrong hostname' {
        $certificateDirectory = Join-Path $directory 'route-planner-dev'
        Copy-Item -LiteralPath (Join-Path $certificateDirectory 'routing-api.localtest.me.crt') `
            -Destination (Join-Path $certificateDirectory 'routing.localtest.me.crt') -Force
        Copy-Item -LiteralPath (Join-Path $certificateDirectory 'routing-api.localtest.me.key') `
            -Destination (Join-Path $certificateDirectory 'routing.localtest.me.key') -Force
        $before = Get-TestCertificateHashes -Directory $directory
        $result = Invoke-CertificateContainer -Directory $directory
        $result.ExitCode | Should -Not -Be 0
        $result.Output | Should -Match 'wrong hostname'
        (Get-TestCertificateHashes -Directory $directory) | Should -Be $before
    }

    It 'rejects a different root that did not sign the server certificates' {
        $otherDirectory = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $otherDirectory | Out-Null
        $otherRun = Invoke-CertificateContainer -Directory $otherDirectory
        $otherRun.ExitCode | Should -Be 0 -Because $otherRun.Output
        $certificateDirectory = Join-Path $directory 'route-planner-dev'
        $otherCertificates = Join-Path $otherDirectory 'route-planner-dev'
        foreach ($file in @('root-ca.crt', 'root-ca.key')) {
            Copy-Item -LiteralPath (Join-Path $otherCertificates $file) `
                -Destination (Join-Path $certificateDirectory $file) -Force
        }
        $before = Get-TestCertificateHashes -Directory $directory
        $result = Invoke-CertificateContainer -Directory $directory
        $result.ExitCode | Should -Not -Be 0
        $result.Output | Should -Match 'server certificate is invalid'
        (Get-TestCertificateHashes -Directory $directory) | Should -Be $before
    }
}
