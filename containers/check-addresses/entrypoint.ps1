[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$inputPath = $env:CHECK_ADDRESSES_INPUT
$reportPath = $env:CHECK_ADDRESSES_REPORT
$geocoderBaseUrl = $env:GEOCODER_BASE_URL
$version = $env:CHECK_ADDRESSES_VERSION
$geocodingModulePath = Join-Path -Path $PSScriptRoot -ChildPath 'Geocoding.psm1'
$expectedHeaders = [string[]]@(
    'naam', 'straat', 'huisnummer', 'postcode', 'plaats',
    'product1', 'aantal1', 'product2', 'aantal2',
    'product3', 'aantal3', 'product4', 'aantal4'
)
$legacyHeaders = [string[]]@(
    'rit', 'naam', 'straat', 'nr.', 'postcode', 'gemeente',
    'aantal', 'bellen', 'Opmerking', 'opmerking', 'klas'
)
$parser = $null
$runId = $null

function Write-CheckProgress {
    param([string]$Path, [string]$RunId, [int]$Completed, [int]$Total)
    if ([string]::IsNullOrEmpty($RunId)) { return }
    $temporaryPath = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        $json = [ordered]@{ RunId = $RunId; Completed = $Completed; Total = $Total } | ConvertTo-Json -Compress
        [System.IO.File]::WriteAllText($temporaryPath, $json, [System.Text.UTF8Encoding]::new($false))
        [System.IO.File]::Move($temporaryPath, $Path, $true)
    }
    finally {
        if ([System.IO.File]::Exists($temporaryPath)) { [System.IO.File]::Delete($temporaryPath) }
    }
}

try {
    Import-Module (Join-Path $PSScriptRoot 'VersionName.psm1') -Force
    if ([string]::IsNullOrWhiteSpace($inputPath) -or [string]::IsNullOrWhiteSpace($reportPath)) {
        throw 'Input and report paths must be configured.'
    }
    $brokerJob = [string]::IsNullOrEmpty($version) -and -not [string]::IsNullOrWhiteSpace($env:CHECK_ADDRESSES_VERSION_FILE)
    if ($brokerJob) {
        $version = [System.IO.File]::ReadAllText($env:CHECK_ADDRESSES_VERSION_FILE).Trim()
        if ([string]::IsNullOrWhiteSpace($version)) {
            throw 'The address-check version file is empty.'
        }
    }
    if ([string]::IsNullOrEmpty($version)) {
        $version = 'legacy'
    }
    if (-not (Test-VersionName $version)) {
        throw 'The input version name is invalid.'
    }
    if ($brokerJob -and -not [string]::IsNullOrWhiteSpace($env:CHECK_ADDRESSES_JOB_FILE)) {
        $job = [System.IO.File]::ReadAllText($env:CHECK_ADDRESSES_JOB_FILE) | ConvertFrom-Json
        if ($job.Version -cne $version -or $job.RunId -cnotmatch '^[0-9a-f]{32}$') {
            throw 'The address-check job is invalid.'
        }
        $runId = $job.RunId
    }
    if ($version -cne 'legacy') {
        $inputPath = Join-Path ([System.IO.Path]::GetDirectoryName($inputPath)) "ritten-$version.csv"
    }
    $reportDirectory = Join-Path ([System.IO.Path]::GetDirectoryName($reportPath)) $version
    $reportPath = Join-Path $reportDirectory 'address-check.json'
    if ([string]::IsNullOrWhiteSpace($geocoderBaseUrl)) {
        throw 'GEOCODER_BASE_URL must point to an approved internal Photon-compatible endpoint.'
    }
    if (-not (Test-Path -LiteralPath $inputPath -PathType Leaf)) {
        tree /private
        throw "The mounted input CSV was not found. ($inputPath)"
    }

    $geocoderUri = [uri]::new($geocoderBaseUrl, [System.UriKind]::Absolute)
    if ($geocoderUri.Scheme -notin @('http', 'https')) {
        throw 'GEOCODER_BASE_URL must use HTTP or HTTPS.'
    }
    Import-Module -Name $geocodingModulePath -Force -ErrorAction Stop

    Add-Type -AssemblyName Microsoft.VisualBasic
    $inputSha256 = (Get-FileHash -LiteralPath $inputPath -Algorithm SHA256).Hash
    $parser = [Microsoft.VisualBasic.FileIO.TextFieldParser]::new($inputPath)
    $parser.TextFieldType = [Microsoft.VisualBasic.FileIO.FieldType]::Delimited
    $parser.SetDelimiters(';')
    $parser.HasFieldsEnclosedInQuotes = $true
    $parser.TrimWhiteSpace = $false

    if ($parser.EndOfData) {
        throw 'The input CSV is empty.'
    }

    $headers = $parser.ReadFields()
    $isLegacySchema = $headers.Count -eq $legacyHeaders.Count
    if ($isLegacySchema) {
        for ($headerIndex = 0; $headerIndex -lt $legacyHeaders.Count; $headerIndex++) {
            if (-not [string]::Equals($headers[$headerIndex], $legacyHeaders[$headerIndex], [System.StringComparison]::Ordinal)) {
                $isLegacySchema = $false
                break
            }
        }
    }
    $isCurrentSchema = $headers.Count -ge $expectedHeaders.Count -and (($headers.Count - 5) % 2 -eq 0)
    if ($isCurrentSchema) {
        for ($headerIndex = 0; $headerIndex -lt $headers.Count; $headerIndex++) {
            $expected = if ($headerIndex -lt 5) { $expectedHeaders[$headerIndex] }
                elseif (($headerIndex - 5) % 2 -eq 0) { "product$([int](($headerIndex - 5) / 2) + 1)" }
                else { "aantal$([int](($headerIndex - 6) / 2) + 1)" }
            if (-not [string]::Equals($headers[$headerIndex], $expected, [System.StringComparison]::Ordinal)) {
                $isCurrentSchema = $false
                break
            }
        }
    }
    if (-not $isLegacySchema -and -not $isCurrentSchema) {
        throw 'The input CSV header does not match the required schema.'
    }
    $expectedColumnCount = if ($isLegacySchema) { $legacyHeaders.Count } else { $headers.Count }
    $addressIndexes = if ($isLegacySchema) { @(2, 3, 4, 5) } else { @(1, 2, 3, 4) }

    $rows = [System.Collections.Generic.List[object]]::new()
    while (-not $parser.EndOfData) {
        $rows.Add($parser.ReadFields())
    }
    $parser.Close()
    $parser = $null

    $reusable = @{}
    $previousReviewFingerprint = $null
    $reusePath = Join-Path $reportDirectory 'address-check-reuse.json'
    if (Test-Path -LiteralPath $reportPath -PathType Leaf) {
        $sourceReportBytes = [System.IO.File]::ReadAllBytes($reportPath)
        $sourceReport = [System.Text.Encoding]::UTF8.GetString($sourceReportBytes) | ConvertFrom-Json
        $sourceReportHash = (Get-FileHash -LiteralPath $reportPath -Algorithm SHA256).Hash
        $reuse = $null
        if ($sourceReport.InputSha256 -eq $inputSha256) {
            $hasher = [System.Security.Cryptography.IncrementalHash]::CreateHash([System.Security.Cryptography.HashAlgorithmName]::SHA256)
            try {
                $hasher.AppendData($sourceReportBytes)
                $hasher.AppendData([System.IO.File]::ReadAllBytes($inputPath))
                $fingerprint = [Convert]::ToHexString($hasher.GetHashAndReset())
            }
            finally { $hasher.Dispose() }
            $identity = [ordered]@{}
            foreach ($sourceResult in $sourceReport.Results) {
                $identity["$($sourceResult.CsvRecordNumber)"] = [int]$sourceResult.CsvRecordNumber
            }
            $reuse = [pscustomobject]@{
                InputSha256 = $inputSha256
                SourceInputSha256 = $inputSha256
                SourceReportSha256 = $sourceReportHash
                PreviousReviewFingerprint = $fingerprint
                Records = [pscustomobject]$identity
            }
        }
        elseif (Test-Path -LiteralPath $reusePath -PathType Leaf) {
            $reuse = [System.IO.File]::ReadAllText($reusePath) | ConvertFrom-Json
        }
        if ($reuse.InputSha256 -eq $inputSha256 -and $reuse.SourceReportSha256 -eq $sourceReportHash) {
            if ($sourceReport.InputSha256 -ne $reuse.SourceInputSha256 -or
                $reuse.PreviousReviewFingerprint -notmatch '^[0-9a-fA-F]{64}$') {
                throw 'The address-check reuse metadata is invalid.'
            }
            $sourceResults = @{}
            foreach ($sourceResult in $sourceReport.Results) {
                if ($sourceResults.ContainsKey([int]$sourceResult.CsvRecordNumber)) {
                    throw 'The previous address-check report contains duplicate records.'
                }
                $sourceResults[[int]$sourceResult.CsvRecordNumber] = $sourceResult
            }
            $previousReviewFingerprint = $reuse.PreviousReviewFingerprint
            foreach ($entry in $reuse.Records.PSObject.Properties) {
                $number = 0
                if (-not [int]::TryParse($entry.Name, [ref]$number) -or $number -lt 2 -or $number -gt ($rows.Count + 1)) {
                    throw 'The address-check reuse metadata contains an invalid record number.'
                }
                $sourceNumber = [int]$entry.Value
                if (-not $sourceResults.ContainsKey($sourceNumber)) { continue }
                $candidate = $sourceResults[$sourceNumber]
                $fields = $rows[$number - 2]
                if ($fields.Count -ne $expectedColumnCount -or $null -eq $candidate.Address -or
                    [string]::IsNullOrWhiteSpace($candidate.Status) -or
                    $candidate.Status -in @('unchecked', 'geocoder_error')) { continue }
                $parts = @($addressIndexes | ForEach-Object { $fields[$_].Trim() })
                if ($parts[0] -cne $candidate.Address.Street -or $parts[1] -cne $candidate.Address.HouseNumber -or
                    $parts[2] -cne $candidate.Address.Postcode -or $parts[3] -cne $candidate.Address.Municipality) { continue }
                $copy = $candidate.PSObject.Copy()
                $copy.CsvRecordNumber = $number
                $copy | Add-Member -NotePropertyName PreviousCsvRecordNumber -NotePropertyValue $sourceNumber -Force
                $reusable[$number] = $copy
            }
        }
    }

    $progressPath = Join-Path $reportDirectory 'address-check-progress.json'
    if ($runId) { [void][System.IO.Directory]::CreateDirectory($reportDirectory) }
    $checkTotal = $rows.Count - $reusable.Count
    $checkedCount = 0
    Write-CheckProgress -Path $progressPath -RunId $runId -Completed 0 -Total $checkTotal

    $results = [System.Collections.Generic.List[object]]::new()
    $addressCache = @{}
    $csvRecordNumber = 1
    $consecutiveTransientFailures = 0
    $geocoderCircuitOpen = $false
    foreach ($fields in $rows) {
        $csvRecordNumber++
        if ($reusable.ContainsKey($csvRecordNumber)) {
            $results.Add($reusable[$csvRecordNumber])
            continue
        }
        Write-CheckProgress -Path $progressPath -RunId $runId -Completed $checkedCount -Total $checkTotal
        $checkedCount++

        $result = [ordered]@{
            CsvRecordNumber = $csvRecordNumber
            Rit = ''
            Address = $null
            Status = ''
            Reason = ''
            CandidateCount = 0
            Candidates = @()
            Latitude = $null
            Longitude = $null
            GeocoderAttempts = 0
            FromCache = $false
        }

        if ($null -eq $fields -or $fields.Count -ne $expectedColumnCount) {
            $result.Status = 'malformed_row'
            $result.Reason = 'field_count_mismatch'
            $results.Add([pscustomobject]$result)
            continue
        }

        $result.Rit = ''
        $addressParts = @($addressIndexes | ForEach-Object { $fields[$_].Trim() })
        $result.Address = [ordered]@{
            Street = $addressParts[0]
            HouseNumber = $addressParts[1]
            Postcode = $addressParts[2]
            Municipality = $addressParts[3]
        }
        if (@($addressParts | Where-Object { [string]::IsNullOrWhiteSpace($_) }).Count -gt 0) {
            $result.Status = 'invalid_address'
            $result.Reason = 'required_address_field_missing'
            $results.Add([pscustomobject]$result)
            continue
        }

        if ($geocoderCircuitOpen) {
            $result.Status = 'geocoder_error'
            $result.Reason = 'circuit_open_after_consecutive_transient_failures'
            $results.Add([pscustomobject]$result)
            continue
        }

        $address = @{
            Street = $addressParts[0]
            HouseNumber = $addressParts[1]
            Postcode = $addressParts[2]
            Municipality = $addressParts[3]
        }
        $resolution = Resolve-PhotonAddress -GeocoderUri $geocoderUri -Address $address -Cache $addressCache
        $result.Status = $resolution.Status
        $result.Reason = $resolution.Reason
        $result.CandidateCount = $resolution.CandidateCount
        $result.Candidates = $resolution.Candidates
        $result.GeocoderAttempts = $resolution.GeocoderAttempts
        $result.FromCache = $resolution.FromCache
        $result.Latitude = $resolution.Latitude
        $result.Longitude = $resolution.Longitude

        if (-not $resolution.FromCache -and $resolution.GeocoderAttempts -gt 0) {
            if ($resolution.IsTransientFailure) {
                $consecutiveTransientFailures++
                if ($consecutiveTransientFailures -ge 3) {
                    $geocoderCircuitOpen = $true
                }
            }
            else {
                $consecutiveTransientFailures = 0
            }
        }

        $results.Add([pscustomobject]$result)
    }

    Write-CheckProgress -Path $progressPath -RunId $runId -Completed $checkedCount -Total $checkTotal

    $validCount = @($results | Where-Object Status -eq 'valid').Count
    $geocoderErrorCount = @($results | Where-Object Status -eq 'geocoder_error').Count
    $problemCount = $results.Count - $validCount - $geocoderErrorCount
    $statusCounts = [ordered]@{}
    foreach ($statusGroup in ($results | Group-Object -Property Status)) {
        $statusCounts[$statusGroup.Name] = $statusGroup.Count
    }
    $report = [ordered]@{
        CreatedAtUtc = [DateTime]::UtcNow.ToString('o')
        InputSha256 = $inputSha256
        PreviousReviewFingerprint = $previousReviewFingerprint
        TotalRecords = $results.Count
        Valid = $validCount
        Problems = $problemCount
        GeocoderErrors = $geocoderErrorCount
        StatusCounts = $statusCounts
        Results = $results.ToArray()
    }

    [void][System.IO.Directory]::CreateDirectory($reportDirectory)
    $reportJson = $report | ConvertTo-Json -Depth 6
    $temporaryReportPath = "$reportPath.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [System.IO.File]::WriteAllText($temporaryReportPath, $reportJson, [System.Text.UTF8Encoding]::new($false))
        [System.IO.File]::Move($temporaryReportPath, $reportPath, $true)
    }
    finally {
        if ([System.IO.File]::Exists($temporaryReportPath)) { [System.IO.File]::Delete($temporaryReportPath) }
    }
    [Console]::Out.WriteLine('Address check completed: {0} records, {1} valid, {2} problems, {3} geocoder errors.', $results.Count, $validCount, $problemCount, $geocoderErrorCount)

    if ($geocoderErrorCount -gt 0) {
        exit 3
    }
    if ($problemCount -gt 0) {
        exit 2
    }
    exit 0
}
catch {
    [Console]::Error.WriteLine('CheckAddresses failed: {0}', $_.Exception.Message)
    exit 1
}
finally {
    if ($null -ne $parser) {
        $parser.Close()
    }
}