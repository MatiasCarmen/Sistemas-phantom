[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('backup', 'restore')][string]$Purpose,
    [string]$BackupRoot,
    [switch]$FromProcessEnvironment
)

. (Join-Path $PSScriptRoot 'Common.ps1')
if (!$BackupRoot) { $BackupRoot = Get-DefaultContinuityRoot }
$root = Initialize-ContinuityRoot $BackupRoot
$lock = Enter-ContinuityLock $root
$temporary = Join-Path $root ("connection_tmp_" + (New-ContinuityId))
try {
    if ($FromProcessEnvironment) {
        $uri = Get-ConnectionUri '' "PHANTOM_$($Purpose.ToUpperInvariant())_URI"
        $secret = ConvertTo-SecureString -String $uri -AsPlainText -Force
    } else {
        $secret = Read-Host -Prompt "URI de MongoDB para $Purpose" -AsSecureString
        if ([Net.NetworkCredential]::new('', $secret).Password -notmatch '\Amongodb(?:\+srv)?://[^\s]+\z') {
            throw 'La URI de MongoDB no es valida.'
        }
    }
    $destination = Join-Path $root "connection-$Purpose.dpapi"
    [IO.File]::WriteAllText($temporary, (ConvertFrom-SecureString -SecureString $secret), [Text.Encoding]::ASCII)
    if (Test-Path -LiteralPath $destination) {
        Assert-NormalItem $destination
        [IO.File]::Replace($temporary, $destination, $null)
    } else {
        [IO.File]::Move($temporary, $destination)
    }
    Write-Output $destination
} finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    $lock.Dispose()
}
