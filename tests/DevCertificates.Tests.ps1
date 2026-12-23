#Requires -Modules Pester

BeforeAll {
    . (Join-Path $PSScriptRoot '..\scripts\devCertificates.ps1') -WhatIf
}

Describe 'DEV certificate setup' {
    BeforeEach {
        $script:oldDirectory = $env:DEV_CERTIFICATES_DIR
        $env:DEV_CERTIFICATES_DIR = $TestDrive
        Mock Invoke-DockerCommand {
            if ($Arguments -contains 'ps') { 'exited|0' }
        }
        Mock Test-Path { $true }
        Mock Confirm-DevRootInstallation { $false }
        Mock Install-WindowsDevRoot { throw 'Trust store must not be changed.' }
        Mock Install-LinuxDevRoot { throw 'Trust store must not be changed.' }
    }

    AfterEach {
        $env:DEV_CERTIFICATES_DIR = $script:oldDirectory
    }

    It 'validates Compose and generates certificates without installing trust when declined' {
        Invoke-DevCertificateSetup -Confirm:$false
        Assert-MockCalled Invoke-DockerCommand -Times 1 -Exactly -ParameterFilter { $Arguments -contains 'config' }
        Assert-MockCalled Invoke-DockerCommand -Times 1 -Exactly -ParameterFilter {
            $Arguments -contains 'up' -and $Arguments -contains 'dev-certificates' -and
            $Arguments -notcontains '--abort-on-container-exit' -and $Arguments -notcontains '--exit-code-from'
        }
        Assert-MockCalled Invoke-DockerCommand -Times 1 -Exactly -ParameterFilter { $Arguments -contains 'ps' }
        Assert-MockCalled Confirm-DevRootInstallation -Times 1 -Exactly
        Assert-MockCalled Install-WindowsDevRoot -Times 0 -Exactly
        Assert-MockCalled Install-LinuxDevRoot -Times 0 -Exactly
    }

    It 'does not run Docker or prompt for trust in WhatIf mode' {
        Invoke-DevCertificateSetup -WhatIf
        Assert-MockCalled Invoke-DockerCommand -Times 0 -Exactly
        Assert-MockCalled Confirm-DevRootInstallation -Times 0 -Exactly
    }

    It 'allows a later installation prompt without regenerating certificates' {
        Invoke-DevCertificateSetup -InstallExisting -Confirm:$false
        Assert-MockCalled Invoke-DockerCommand -Times 0 -Exactly
        Assert-MockCalled Confirm-DevRootInstallation -Times 1 -Exactly
    }

    It 'installs only after explicit approval on Windows' -Skip:(-not $IsWindows) {
        Mock Confirm-DevRootInstallation { $true }
        Mock Install-WindowsDevRoot { }
        Invoke-DevCertificateSetup -InstallExisting -Confirm:$false
        Assert-MockCalled Install-WindowsDevRoot -Times 1 -Exactly -ParameterFilter {
            $CertificatePath -like '*route-planner-dev*root-ca.crt'
        }
    }

    It 'stops after a Compose failure' {
        Mock Invoke-DockerCommand { throw 'Docker command failed' }
        { Invoke-DevCertificateSetup -Confirm:$false } | Should -Throw '*Docker command failed*'
        Assert-MockCalled Confirm-DevRootInstallation -Times 0 -Exactly
    }

    It 'does not prompt for trust if generation fails' {
        Mock Invoke-DockerCommand {
            if ($Arguments -contains 'up') { throw 'Generation failed' }
        }
        { Invoke-DevCertificateSetup -Confirm:$false } | Should -Throw '*Generation failed*'
        Assert-MockCalled Confirm-DevRootInstallation -Times 0 -Exactly
    }

    It 'rejects a container that exited unsuccessfully' {
        Mock Invoke-DockerCommand {
            if ($Arguments -contains 'ps') { 'exited|1' }
        }
        { Invoke-DevCertificateSetup -Confirm:$false } | Should -Throw '*exited|1*'
        Assert-MockCalled Confirm-DevRootInstallation -Times 0 -Exactly
    }

    It 'rejects missing or still-running container status' -ForEach @(
        @{ Status = @() }
        @{ Status = @('running|0') }
    ) {
        Mock Invoke-DockerCommand {
            if ($Arguments -contains 'ps') { $Status }
        }
        { Invoke-DevCertificateSetup -Confirm:$false } | Should -Throw '*did not complete successfully*'
        Assert-MockCalled Confirm-DevRootInstallation -Times 0 -Exactly
    }

    It 'fails clearly if Docker is unavailable' {
        Mock Get-Command { $null } -ParameterFilter { $Name -eq 'docker' }
        { Invoke-DevCertificateSetup -Confirm:$false } | Should -Throw '*Docker CLI was not found*'
        Assert-MockCalled Invoke-DockerCommand -Times 0 -Exactly
    }

    It 'rejects a certificate directory inside the repository' {
        $env:DEV_CERTIFICATES_DIR = Join-Path $PSScriptRoot '..\certificates'
        { Invoke-DevCertificateSetup -Confirm:$false } | Should -Throw '*outside the repository*'
        Assert-MockCalled Invoke-DockerCommand -Times 0 -Exactly
    }

    It 'loads a public PEM certificate without requiring its private key' {
        $rsa = [System.Security.Cryptography.RSA]::Create(2048)
        try {
            $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
                'CN=Test DEV Root', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
                [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
            $original = $request.CreateSelfSigned([DateTimeOffset]::Now.AddMinutes(-1), [DateTimeOffset]::Now.AddDays(1))
            try {
                $path = Join-Path $TestDrive 'root-ca.crt'
                [System.IO.File]::WriteAllText($path, $original.ExportCertificatePem())
                $loaded = Get-DevRootCertificate -CertificatePath $path
                try {
                    $loaded.Thumbprint | Should -Be $original.Thumbprint
                    $loaded.HasPrivateKey | Should -BeFalse
                }
                finally { $loaded.Dispose() }
            }
            finally { $original.Dispose() }
        }
        finally { $rsa.Dispose() }
    }
}

Describe 'Windows trust installation' -Skip:(-not $IsWindows) {
    BeforeEach {
        Mock Test-WindowsAdministrator { $false }
        Mock Add-WindowsDevRoot { throw 'Trust store must not be changed.' }
        Mock Start-Process { [pscustomobject]@{ ExitCode = 0 } }
    }

    It 'requests elevation for a non-administrator and preserves paths with spaces' {
        Mock Start-Process {
            $script:elevationArguments = $ArgumentList
            $script:elevationVerb = $Verb
            $script:elevationWait = $Wait
            $script:elevationPassThru = $PassThru
            [pscustomobject]@{ ExitCode = 0 }
        }
        $path = 'C:\certificate folder\root-ca.crt'
        Install-WindowsDevRoot -CertificatePath $path
        Assert-MockCalled Start-Process -Times 1 -Exactly
        $script:elevationVerb | Should -Be 'RunAs'
        $script:elevationWait | Should -BeTrue
        $script:elevationPassThru | Should -BeTrue
        $script:elevationArguments | Should -Contain '-ElevatedRootPath'
        $script:elevationArguments | Should -Contain "`"$path`""
        $scriptPath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\scripts\devCertificates.ps1'))
        $script:elevationArguments | Should -Contain "`"$scriptPath`""
        Assert-MockCalled Add-WindowsDevRoot -Times 0 -Exactly
    }

    It 'installs directly when already elevated' {
        Mock Test-WindowsAdministrator { $true }
        Mock Add-WindowsDevRoot { }
        Install-WindowsDevRoot -CertificatePath 'C:\certificates\root-ca.crt'
        Assert-MockCalled Add-WindowsDevRoot -Times 1 -Exactly
        Assert-MockCalled Start-Process -Times 0 -Exactly
    }

    It 'reports when elevation is cancelled' {
        Mock Start-Process { throw [System.ComponentModel.Win32Exception]::new(1223) }
        { Install-WindowsDevRoot -CertificatePath 'C:\certificates\root-ca.crt' } |
            Should -Throw '*approval failed or was cancelled*'
        Assert-MockCalled Add-WindowsDevRoot -Times 0 -Exactly
    }

    It 'reports failure from the elevated process' {
        Mock Start-Process { [pscustomobject]@{ ExitCode = 1 } }
        { Install-WindowsDevRoot -CertificatePath 'C:\certificates\root-ca.crt' } |
            Should -Throw '*installation failed with exit code 1*'
    }
}

Describe 'Linux trust installation' {
    BeforeEach {
        Mock Test-Path { $true }
        Mock Get-LinuxUserId { '0' }
        Mock Invoke-CheckedCommand { }
    }

    It 'installs only the public CA and refreshes the Debian trust store' {
        Install-LinuxDevRoot -CertificatePath '/private/root-ca.crt' -Thumbprint 'ABC123'
        Assert-MockCalled Invoke-CheckedCommand -Times 1 -Exactly -ParameterFilter {
            $Command -eq 'install' -and $Arguments -contains '/private/root-ca.crt' -and
            $Arguments -contains '/usr/local/share/ca-certificates/route-planner-dev-ABC123.crt'
        }
        Assert-MockCalled Invoke-CheckedCommand -Times 1 -Exactly -ParameterFilter {
            $Command -eq '/usr/sbin/update-ca-certificates'
        }
    }

    It 'uses the Red Hat trust store when Debian tools are absent' {
        Mock Test-Path { $LiteralPath -ne '/usr/sbin/update-ca-certificates' }
        Install-LinuxDevRoot -CertificatePath '/private/root-ca.crt' -Thumbprint 'ABC123'
        Assert-MockCalled Invoke-CheckedCommand -Times 1 -Exactly -ParameterFilter {
            $Command -eq '/usr/bin/update-ca-trust' -and $Arguments -contains 'extract'
        }
    }

    It 'uses sudo when not running as root' {
        Mock Get-LinuxUserId { '1000' }
        Mock Get-Command { [pscustomobject]@{ Name = 'sudo' } } -ParameterFilter { $Name -eq 'sudo' }
        Install-LinuxDevRoot -CertificatePath '/private/root-ca.crt' -Thumbprint 'ABC123'
        Assert-MockCalled Invoke-CheckedCommand -Times 1 -Exactly -ParameterFilter {
            $Command -eq 'sudo' -and $Arguments -contains 'install'
        }
        Assert-MockCalled Invoke-CheckedCommand -Times 1 -Exactly -ParameterFilter {
            $Command -eq 'sudo' -and $Arguments -contains '/usr/sbin/update-ca-certificates'
        }
    }

    It 'reports the installed anchor when refreshing trust fails' {
        Mock Invoke-CheckedCommand {
            if ($Command -eq '/usr/sbin/update-ca-certificates') { throw 'refresh failed' }
        }
        { Install-LinuxDevRoot -CertificatePath '/private/root-ca.crt' -Thumbprint 'ABC123' } |
            Should -Throw '*remains at*route-planner-dev-ABC123.crt*refresh failed*'
    }

    It 'fails explicitly on an unsupported Linux trust store' {
        Mock Test-Path { $false }
        { Install-LinuxDevRoot -CertificatePath '/private/root-ca.crt' -Thumbprint 'ABC123' } |
            Should -Throw '*Unsupported Linux trust store*'
        Assert-MockCalled Invoke-CheckedCommand -Times 0 -Exactly
    }
}
