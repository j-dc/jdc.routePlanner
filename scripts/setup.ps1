[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
    [Alias('--force')]
    [switch]$Force,

    [ValidateNotNullOrEmpty()]
    [string]$ComposeFile = 'compose.yaml',

    [ValidateNotNullOrEmpty()]
    [string]$SetupComposeFile = 'compose.setup.yaml'
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path -Path $PSScriptRoot -ChildPath '..'))

if ($ComposeFile -eq '--force') {
    $ComposeFile = 'compose.yaml'
    $Force = $true
}

if ([System.IO.Path]::IsPathRooted($ComposeFile)) {
    throw 'ComposeFile must be a path relative to the repository root.'
}

$composeFilePath = [System.IO.Path]::GetFullPath((Join-Path -Path $repositoryRoot -ChildPath $ComposeFile))
$relativeComposePath = [System.IO.Path]::GetRelativePath($repositoryRoot, $composeFilePath)
if ($relativeComposePath -match '^\.\.(?:[\\/]|$)') {
    throw 'ComposeFile must remain inside the repository.'
}
if (-not (Test-Path -LiteralPath $composeFilePath -PathType Leaf)) {
    throw "Compose file not found: $ComposeFile"
}

if ([System.IO.Path]::IsPathRooted($SetupComposeFile)) {
    throw 'SetupComposeFile must be a path relative to the repository root.'
}
$setupComposeFilePath = [System.IO.Path]::GetFullPath((Join-Path -Path $repositoryRoot -ChildPath $SetupComposeFile))
$relativeSetupComposePath = [System.IO.Path]::GetRelativePath($repositoryRoot, $setupComposeFilePath)
if ($relativeSetupComposePath -match '^\.\.(?:[\\/]|$)') {
    throw 'SetupComposeFile must remain inside the repository.'
}
if (-not (Test-Path -LiteralPath $setupComposeFilePath -PathType Leaf)) {
    throw "Compose file not found: $SetupComposeFile"
}

if (-not (Get-Command -Name docker -ErrorAction SilentlyContinue)) {
    throw 'Docker CLI was not found. Install Docker and ensure docker is on PATH.'
}

$composeArguments = @('compose', '--project-directory', $repositoryRoot, '-f', $composeFilePath)
& docker @composeArguments config --quiet
if ($LASTEXITCODE -ne 0) {
    throw "Docker Compose configuration validation failed for '$ComposeFile'."
}
$setupComposeArguments = @('compose', '--project-directory', $repositoryRoot, '-f', $setupComposeFilePath)
& docker @setupComposeArguments config --quiet
if ($LASTEXITCODE -ne 0) {
    throw "Docker Compose configuration validation failed for '$SetupComposeFile'."
}
if (-not $PSCmdlet.ShouldProcess('Route planner setup', "Build all Compose images and update missing datasets")) {
    return
}

& docker info --format '{{.ServerVersion}}' | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw 'Docker daemon is unavailable.'
}

$maintenanceComposeArguments = @('compose', '--profile', 'maintenance', '--project-directory', $repositoryRoot, '-f', $setupComposeFilePath)
& docker @maintenanceComposeArguments config --quiet
if ($LASTEXITCODE -ne 0) {
    throw "Docker Compose maintenance configuration validation failed for '$SetupComposeFile'."
}

& docker @composeArguments build powershell-base
if ($LASTEXITCODE -ne 0) {
    throw 'Could not build the shared PowerShell base image.'
}

& docker @composeArguments build photon check-addresses extract-osm-geometry routeplanner-ui routeplanner-api vroom-worker driver-pdf render-route-maps
if ($LASTEXITCODE -ne 0) {
    throw 'Could not build the runtime application images.'
}

& docker @composeArguments pull traefik
if ($LASTEXITCODE -ne 0) {
    throw 'Could not pull the Traefik image.'
}

& docker @maintenanceComposeArguments build fetch-osm update-geocode-database
if ($LASTEXITCODE -ne 0) {
    throw 'Could not build the setup workflow images.'
}

& docker @maintenanceComposeArguments up --no-build --force-recreate --exit-code-from prepare-geocoder-storage prepare-geocoder-storage
if ($LASTEXITCODE -ne 0) {
    throw 'Could not prepare Photon geocoder storage permissions.'
}

$osmInspectionOutput = @(& docker @setupComposeArguments run --rm --no-deps fetch-osm inspect)
if ($LASTEXITCODE -ne 0) {
    throw 'Could not inspect the OSM extract.'
}
$osmStateLines = @($osmInspectionOutput | Where-Object { $_ -match '^OSM_(?:MISSING|PRESENT\|)' })
if ($osmStateLines.Count -ne 1) {
    throw 'The OSM inspection returned an unexpected result.'
}

$shouldUpdateOsm = $false
if ($osmStateLines[0] -eq 'OSM_MISSING') {
    Write-Output 'OSM-extract niet gevonden. De nieuwste extract wordt nu gedownload.'
    $shouldUpdateOsm = $true
}
elseif ($osmStateLines[0] -match '^OSM_PRESENT\|(?<UpdatedAt>.+)$') {
    $osmUpdatedAt = [DateTimeOffset]::Parse($Matches.UpdatedAt).ToLocalTime()
    Write-Output ('OSM-extract gevonden; laatst opgehaald: {0}.' -f $osmUpdatedAt.ToString('yyyy-MM-dd HH:mm:ss zzz'))
    $shouldUpdateOsm = $Force.IsPresent
    if (-not $shouldUpdateOsm) {
        Write-Output 'Bestaande OSM-extract behouden. Gebruik --force om te verversen.'
    }
}
else {
    throw 'The OSM inspection returned an invalid state.'
}

if ($shouldUpdateOsm) {
    & (Join-Path -Path $PSScriptRoot -ChildPath 'fetchOsm.ps1') -ComposeFile $SetupComposeFile -Confirm:$false
}
else {
    Write-Output 'De bestaande OSM-extract blijft behouden.'
}

$valhallaDataDirectory = if ($env:VALHALLA_DATA_DIR -and [System.IO.Path]::IsPathRooted($env:VALHALLA_DATA_DIR)) {
    [System.IO.Path]::GetFullPath($env:VALHALLA_DATA_DIR)
}
elseif ($env:VALHALLA_DATA_DIR) {
    [System.IO.Path]::GetFullPath((Join-Path -Path $repositoryRoot -ChildPath $env:VALHALLA_DATA_DIR))
}
else {
    [System.IO.Path]::GetFullPath((Join-Path -Path $repositoryRoot -ChildPath '..\jdc.routePlanner-private-data\valhalla'))
}
$valhallaTileDirectory = Join-Path -Path $valhallaDataDirectory -ChildPath 'valhalla_tiles'
$hasValhallaTiles = (Test-Path -LiteralPath (Join-Path -Path $valhallaDataDirectory -ChildPath 'valhalla.json') -PathType Leaf) -and
    (Test-Path -LiteralPath $valhallaTileDirectory -PathType Container) -and
    $null -ne (Get-ChildItem -LiteralPath $valhallaTileDirectory -Filter '*.gph' -File -Recurse |
        Where-Object { $_.Length -gt 0 } | Select-Object -First 1)

if ($Force.IsPresent -or -not $hasValhallaTiles) {
    if (-not $hasValhallaTiles) {
        Write-Output 'Valhalla-tegels niet gevonden. Deze worden nu gebouwd.'
    }
    else {
        Write-Output 'Bestaande Valhalla-tegels worden opnieuw gebouwd.'
    }
    & (Join-Path -Path $PSScriptRoot -ChildPath 'buildValhallaTiles.ps1') -ComposeFile $SetupComposeFile -Confirm:$false
}
else {
    Write-Output 'De bestaande Valhalla-tegels blijven behouden. Gebruik --force om ze opnieuw te bouwen.'
}

$inspectionOutput = @(& docker @composeArguments run --rm --no-deps photon inspect-database)
if ($LASTEXITCODE -ne 0) {
    throw 'Could not inspect the Photon geocoder database.'
}

$databaseStateLines = @($inspectionOutput | Where-Object { $_ -match '^DATABASE_(?:MISSING|PRESENT\|)' })
if ($databaseStateLines.Count -ne 1) {
    throw 'The Photon database inspection returned an unexpected result.'
}

$shouldUpdateDatabase = $false
if ($databaseStateLines[0] -eq 'DATABASE_MISSING') {
    Write-Output 'Photon-database niet gevonden. Deze wordt nu bijgewerkt.'
    $shouldUpdateDatabase = $true
}
elseif ($databaseStateLines[0] -match '^DATABASE_PRESENT\|(?<UpdatedAt>.+)$') {
    $updatedAt = [DateTimeOffset]::Parse($Matches.UpdatedAt).ToLocalTime()
    Write-Output ('Photon-database gevonden; laatst bijgewerkt: {0}.' -f $updatedAt.ToString('yyyy-MM-dd HH:mm:ss zzz'))
    $shouldUpdateDatabase = $Force.IsPresent
    if (-not $shouldUpdateDatabase) {
        Write-Output 'Bestaande Photon-database behouden. Gebruik --force om te verversen.'
    }
}
else {
    throw 'The Photon database inspection returned an invalid state.'
}

if ($shouldUpdateDatabase) {
    & (Join-Path -Path $PSScriptRoot -ChildPath 'updateGeocodeDatabase.ps1') -ComposeFile $SetupComposeFile -PhotonComposeFile $ComposeFile -Confirm:$false
}
else {
    Write-Output 'De bestaande Photon-database blijft behouden.'
}

Write-Output 'Container images are ready. Start the long-running services with .\scripts\start.ps1.'