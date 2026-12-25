function Test-VersionName {
    param([string]$Version)

    return $Version -ceq 'legacy' -or (
        $Version -cmatch '\A[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9])?\z' -and
        $Version -notmatch '\A(?:new|legacy|con|prn|aux|nul|com[1-9]|lpt[1-9])\z'
    )
}

Export-ModuleMember -Function Test-VersionName
