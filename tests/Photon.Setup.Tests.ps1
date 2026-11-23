BeforeAll {
    function docker { }
    $script:repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
}

Describe 'Photon storage preparation' {
    BeforeEach {
        $global:photonSetupDockerCalls = [System.Collections.Generic.List[string]]::new()
        $global:photonSetupFailPreparation = $false
        Mock docker {
            $call = $args -join ' '
            $global:photonSetupDockerCalls.Add($call)
            $global:LASTEXITCODE = 0
            if ($call -match 'up .*prepare-geocoder-storage') {
                if ($global:photonSetupFailPreparation) { $global:LASTEXITCODE = 1 }
            }
            elseif ($call -match 'fetch-osm inspect$') {
                'OSM_PRESENT|2026-01-01T00:00:00Z'
            }
            elseif ($call -match 'photon inspect-database$') {
                'DATABASE_PRESENT|2026-01-01T00:00:00Z'
            }
        }
    }

    It 'prepares storage before setup inspects Photon, including when a database exists' {
        $oldValhallaDataDirectory = $env:VALHALLA_DATA_DIR
        try {
            $env:VALHALLA_DATA_DIR = Join-Path $TestDrive 'valhalla'
            $tileDirectory = Join-Path $env:VALHALLA_DATA_DIR 'valhalla_tiles'
            New-Item -ItemType Directory -Path $tileDirectory -Force | Out-Null
            Set-Content -LiteralPath (Join-Path $env:VALHALLA_DATA_DIR 'valhalla.json') -Value '{}'
            Set-Content -LiteralPath (Join-Path $tileDirectory 'tile.gph') -Value 'tile'

            & (Join-Path $script:repositoryRoot 'scripts/setup.ps1') -Confirm:$false
            $prepare = @($global:photonSetupDockerCalls | Where-Object { $_ -match 'up .*prepare-geocoder-storage' })
            $inspect = @($global:photonSetupDockerCalls | Where-Object { $_ -match 'photon inspect-database$' })
            $prepare.Count | Should -Be 1
            $inspect.Count | Should -Be 1
            $global:photonSetupDockerCalls.IndexOf($prepare[0]) | Should -BeLessThan $global:photonSetupDockerCalls.IndexOf($inspect[0])
        }
        finally {
            $env:VALHALLA_DATA_DIR = $oldValhallaDataDirectory
        }
    }

    It 'does not update the database if preparation fails' {
        $global:photonSetupFailPreparation = $true
        { & (Join-Path $script:repositoryRoot 'scripts/updateGeocodeDatabase.ps1') -Confirm:$false } |
            Should -Throw '*Could not prepare Photon geocoder storage permissions*'
        @($global:photonSetupDockerCalls | Where-Object { $_ -match 'up .*update-geocode-database' }).Count | Should -Be 0
    }

    It 'stops setup when storage preparation fails' {
        $global:photonSetupFailPreparation = $true
        { & (Join-Path $script:repositoryRoot 'scripts/setup.ps1') -Confirm:$false } |
            Should -Throw '*Could not prepare Photon geocoder storage permissions*'
        @($global:photonSetupDockerCalls | Where-Object { $_ -match 'photon inspect-database$' }).Count | Should -Be 0
    }

    It 'prepares storage before a direct database update' {
        & (Join-Path $script:repositoryRoot 'scripts/updateGeocodeDatabase.ps1') -Confirm:$false
        $prepare = @($global:photonSetupDockerCalls | Where-Object { $_ -match 'up .*prepare-geocoder-storage' })
        $update = @($global:photonSetupDockerCalls | Where-Object { $_ -match 'up .*update-geocode-database' })
        $prepare.Count | Should -Be 1
        $update.Count | Should -Be 1
        $global:photonSetupDockerCalls.IndexOf($prepare[0]) | Should -BeLessThan $global:photonSetupDockerCalls.IndexOf($update[0])
    }

    AfterAll {
        Remove-Variable photonSetupDockerCalls, photonSetupFailPreparation -Scope Global -ErrorAction SilentlyContinue
    }
}
