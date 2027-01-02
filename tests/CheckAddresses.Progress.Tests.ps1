#Requires -Modules Pester

BeforeAll {
    $script:SourceRoot = Join-Path $PSScriptRoot '..'
    $script:Stub = @'
function Resolve-PhotonAddress {
    param($GeocoderUri, $Address, $Cache)
    if ([System.IO.File]::Exists($env:TEST_PROGRESS_PATH)) {
        $snapshot = [System.IO.File]::ReadAllText($env:TEST_PROGRESS_PATH)
        [System.IO.File]::AppendAllText($env:TEST_PROGRESS_PROBE, "$snapshot`n")
    }
    return [pscustomobject]@{
        Status = 'valid'; Reason = ''; CandidateCount = 0; Candidates = @()
        GeocoderAttempts = 1; FromCache = $false; Latitude = 50; Longitude = 3; IsTransientFailure = $false
    }
}
Export-ModuleMember -Function Resolve-PhotonAddress
'@
    function Invoke-ProgressCheck {
        param([string]$Directory, [switch]$Manual)
        $names = @('CHECK_ADDRESSES_INPUT', 'CHECK_ADDRESSES_REPORT', 'CHECK_ADDRESSES_VERSION',
            'CHECK_ADDRESSES_VERSION_FILE', 'CHECK_ADDRESSES_JOB_FILE', 'GEOCODER_BASE_URL',
            'TEST_PROGRESS_PATH', 'TEST_PROGRESS_PROBE')
        $previous = @{}
        foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name) }
        try {
            $env:CHECK_ADDRESSES_INPUT = Join-Path $Directory 'ritten.csv'
            $env:CHECK_ADDRESSES_REPORT = Join-Path $Directory 'address-check.json'
            $env:CHECK_ADDRESSES_VERSION = if ($Manual) { 'Planning' } else { '' }
            $env:CHECK_ADDRESSES_VERSION_FILE = Join-Path $Directory 'version'
            $env:CHECK_ADDRESSES_JOB_FILE = Join-Path $Directory 'job.json'
            $env:GEOCODER_BASE_URL = 'http://localhost:2322/api/'
            $env:TEST_PROGRESS_PATH = Join-Path $Directory 'Planning/address-check-progress.json'
            $env:TEST_PROGRESS_PROBE = Join-Path $Directory 'observed.jsonl'
            & pwsh -NoLogo -NoProfile -File (Join-Path $Directory 'entrypoint.ps1') *> $null
            return $LASTEXITCODE
        }
        finally {
            foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
        }
    }
}

Describe 'Address-check progress' {
    BeforeEach {
        $script:Directory = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
        [void](New-Item -ItemType Directory -Path $script:Directory)
        Copy-Item (Join-Path $script:SourceRoot 'containers/check-addresses/entrypoint.ps1') $script:Directory
        Copy-Item (Join-Path $script:SourceRoot 'containers/powershell/VersionName.psm1') $script:Directory
        Set-Content -LiteralPath (Join-Path $script:Directory 'Geocoding.psm1') -Value $script:Stub
        Set-Content -LiteralPath (Join-Path $script:Directory 'version') -Value 'Planning'
        Set-Content -LiteralPath (Join-Path $script:Directory 'job.json') -Value '{"Version":"Planning","RunId":"0123456789abcdef0123456789abcdef"}'
        $csv = @'
rit;naam;straat;nr.;postcode;gemeente;aantal;bellen;Opmerking;opmerking;klas
A;N;Teststraat;1;1000;Teststad;1;;;;
fout;teweinig
A;N;;1;1000;Teststad;1;;;;
A;N;"Test
straat";2;1000;Teststad;1;;;;
'@
        [System.IO.File]::WriteAllText((Join-Path $script:Directory 'ritten-Planning.csv'), $csv)
    }

    It 'counts parsed records including malformed and multiline rows and publishes only counts and run ID' {
        Invoke-ProgressCheck $script:Directory | Should -Be 2
        $observed = @(Get-Content -LiteralPath (Join-Path $script:Directory 'observed.jsonl') | ConvertFrom-Json)
        $observed.Count | Should -Be 2
        $observed[0].Completed | Should -Be 0
        $observed[0].Total | Should -Be 4
        $observed[1].Completed | Should -Be 3
        $observed[1].Total | Should -Be 4
        $progress = Get-Content -LiteralPath (Join-Path $script:Directory 'Planning/address-check-progress.json') -Raw | ConvertFrom-Json
        $progress.RunId | Should -Be '0123456789abcdef0123456789abcdef'
        $progress.Completed | Should -Be 4
        $progress.Total | Should -Be 4
        @($progress.PSObject.Properties.Name | Sort-Object) | Should -Be @('Completed', 'RunId', 'Total')
    }

    It 'rejects a job for another version before geocoding' {
        Set-Content -LiteralPath (Join-Path $script:Directory 'job.json') -Value '{"Version":"Anders","RunId":"0123456789abcdef0123456789abcdef"}'
        Invoke-ProgressCheck $script:Directory | Should -Be 1
        Test-Path -LiteralPath (Join-Path $script:Directory 'observed.jsonl') | Should -BeFalse
    }

    It 'keeps manual runs independent of broker job metadata' {
        Set-Content -LiteralPath (Join-Path $script:Directory 'job.json') -Value 'invalid'
        Invoke-ProgressCheck $script:Directory -Manual | Should -Be 2
        Test-Path -LiteralPath (Join-Path $script:Directory 'Planning/address-check.json') | Should -BeTrue
        Test-Path -LiteralPath (Join-Path $script:Directory 'Planning/address-check-progress.json') | Should -BeFalse
    }

    It 'reads addresses from the canonical product CSV schema' {
        $csv = @'
naam;straat;huisnummer;postcode;plaats;product1;aantal1;product2;aantal2;product3;aantal3;product4;aantal4
Bewoner;Teststraat;1;1000;Teststad;Brood;2;;;;;;
'@
        [System.IO.File]::WriteAllText((Join-Path $script:Directory 'ritten-Planning.csv'), $csv)

        Invoke-ProgressCheck $script:Directory -Manual | Should -Be 0
        $report = Get-Content -LiteralPath (Join-Path $script:Directory 'Planning/address-check.json') -Raw | ConvertFrom-Json
        $report.TotalRecords | Should -Be 1
        $report.Results[0].Address.Street | Should -Be 'Teststraat'
        $report.Results[0].Address.HouseNumber | Should -Be '1'
        $report.Results[0].Address.Municipality | Should -Be 'Teststad'
    }

    It 'reads a CSV with more than four products and rejects incorrect extended headers' {
        $csv = @'
naam;straat;huisnummer;postcode;plaats;product1;aantal1;product2;aantal2;product3;aantal3;product4;aantal4;product5;aantal5
Bewoner;Teststraat;1;1000;Teststad;Brood;2;;;;;;;Kaas;1
'@
        [System.IO.File]::WriteAllText((Join-Path $script:Directory 'ritten-Planning.csv'), $csv)
        Invoke-ProgressCheck $script:Directory -Manual | Should -Be 0
        $report = Get-Content -LiteralPath (Join-Path $script:Directory 'Planning/address-check.json') -Raw | ConvertFrom-Json
        $report.Results[0].Address.Street | Should -Be 'Teststraat'
        [System.IO.File]::WriteAllText((Join-Path $script:Directory 'ritten-Planning.csv'), $csv.Replace('aantal5', 'aantal6'))
        Invoke-ProgressCheck $script:Directory -Manual | Should -Be 1
    }

    It 'checks only new or changed addresses while preserving unchanged results after rows move' {
        $header = 'naam;straat;huisnummer;postcode;plaats;product1;aantal1;product2;aantal2;product3;aantal3;product4;aantal4'
        $first = 'Een;Straat A;1;1000;Teststad;;1;;;;;;'
        $second = 'Twee;Straat B;2;1000;Teststad;;1;;;;;;'
        $third = 'Drie;Straat C;3;1000;Teststad;;1;;;;;;'
        $csvPath = Join-Path $script:Directory 'ritten-Planning.csv'
        [System.IO.File]::WriteAllText($csvPath, "$header`n$first`n$second`n$third`n")
        Invoke-ProgressCheck $script:Directory | Should -Be 0
        $reportPath = Join-Path $script:Directory 'Planning/address-check.json'
        $oldReport = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
        $reportHash = (Get-FileHash -LiteralPath $reportPath -Algorithm SHA256).Hash
        Remove-Item -LiteralPath (Join-Path $script:Directory 'observed.jsonl')

        $changed = $third.Replace('Straat C', 'Straat A')
        $added = 'Vier;Straat D;4;1000;Teststad;;1;;;;;;'
        [System.IO.File]::WriteAllText($csvPath, "$header`n$second`n$changed`n$added`n")
        $reuse = @{
            inputSha256 = (Get-FileHash -LiteralPath $csvPath -Algorithm SHA256).Hash
            sourceInputSha256 = $oldReport.InputSha256
            sourceReportSha256 = $reportHash
            previousReviewFingerprint = 'a' * 64
            records = @{ '2' = 3; '3' = 4 }
        }
        $reuse | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $script:Directory 'Planning/address-check-reuse.json')

        Invoke-ProgressCheck $script:Directory | Should -Be 0
        $observed = @(Get-Content -LiteralPath (Join-Path $script:Directory 'observed.jsonl') | ConvertFrom-Json)
        $observed.Count | Should -Be 2
        $observed[0].Completed | Should -Be 0
        $observed[0].Total | Should -Be 2
        $report = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
        $report.Results.Count | Should -Be 3
        $report.Results[0].PreviousCsvRecordNumber | Should -Be 3
        $report.Results[1].Address.Street | Should -Be 'Straat A'
        $report.Results[1].PSObject.Properties.Name | Should -Not -Contain 'PreviousCsvRecordNumber'
        $report.PreviousReviewFingerprint | Should -Be ('a' * 64)

        Remove-Item -LiteralPath (Join-Path $script:Directory 'observed.jsonl')
        $reuse.sourceInputSha256 = $report.InputSha256
        $reuse.sourceReportSha256 = (Get-FileHash -LiteralPath $reportPath -Algorithm SHA256).Hash
        $reuse.records = @{ '2' = 2; '3' = 3; '4' = 4 }
        $reuse | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $script:Directory 'Planning/address-check-reuse.json')
        Invoke-ProgressCheck $script:Directory | Should -Be 0
        Test-Path -LiteralPath (Join-Path $script:Directory 'observed.jsonl') | Should -BeFalse
        $progress = Get-Content -LiteralPath (Join-Path $script:Directory 'Planning/address-check-progress.json') -Raw | ConvertFrom-Json
        $progress.Completed | Should -Be 0
        $progress.Total | Should -Be 0
    }
}
