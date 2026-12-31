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
    $isCurrentSchema = $headers.Count -eq $expectedHeaders.Count
    if ($isCurrentSchema) {
        for ($headerIndex = 0; $headerIndex -lt $expectedHeaders.Count; $headerIndex++) {
            if (-not [string]::Equals($headers[$headerIndex], $expectedHeaders[$headerIndex], [System.StringComparison]::Ordinal)) {
                $isCurrentSchema = $false
                break
            }
        }
    }
    if (-not $isLegacySchema -and -not $isCurrentSchema) {
        throw 'The input CSV header does not match the required schema.'
    }
    $expectedColumnCount = if ($isLegacySchema) { $legacyHeaders.Count } else { $expectedHeaders.Count }
    $addressIndexes = if ($isLegacySchema) { @(2, 3, 4, 5) } else { @(1, 2, 3, 4) }

    $rows = [System.Collections.Generic.List[object]]::new()
    while (-not $parser.EndOfData) {
        $rows.Add($parser.ReadFields())
    }
    $parser.Close()
    $parser = $null
    $progressPath = Join-Path $reportDirectory 'address-check-progress.json'
    if ($runId) { [void][System.IO.Directory]::CreateDirectory($reportDirectory) }
    Write-CheckProgress -Path $progressPath -RunId $runId -Completed 0 -Total $rows.Count

    $results = [System.Collections.Generic.List[object]]::new()
    $addressCache = @{}
    $csvRecordNumber = 1
    $consecutiveTransientFailures = 0
    $geocoderCircuitOpen = $false
    foreach ($fields in $rows) {
        if ($results.Count -gt 0) {
            Write-CheckProgress -Path $progressPath -RunId $runId -Completed $results.Count -Total $rows.Count
        }
        $csvRecordNumber++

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

    Write-CheckProgress -Path $progressPath -RunId $runId -Completed $results.Count -Total $rows.Count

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
        TotalRecords = $results.Count
        Valid = $validCount
        Problems = $problemCount
        GeocoderErrors = $geocoderErrorCount
        StatusCounts = $statusCounts
        Results = $results.ToArray()
    }

    [void][System.IO.Directory]::CreateDirectory($reportDirectory)
    $reportJson = $report | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($reportPath, $reportJson, [System.Text.UTF8Encoding]::new($false))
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