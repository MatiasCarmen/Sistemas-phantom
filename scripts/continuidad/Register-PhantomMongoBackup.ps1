[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9_]{1,63}\z')][string]$Database,
    [ValidatePattern('\A[A-Za-z0-9_-]{1,80}\z')][string]$TaskName = 'PhantomERP-Backup-MongoDB',
    [ValidatePattern('\A(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\z')][string]$At = '02:00',
    [string]$BackupRoot,
    [string]$ConnectionFile,
    [string]$ToolsDirectory,
    [string]$NodePath,
    [string]$RecipientCertificate,
    [ValidateRange(1, 3650)][int]$RetentionDays = 14,
    [ValidateRange(1, 10000)][int]$MaxBackups = 14,
    [switch]$RunUnattended
)

. (Join-Path $PSScriptRoot 'Common.ps1')
if ($Database -in 'admin', 'config', 'local') { throw 'Indique la base de aplicacion del ERP.' }
if (!$BackupRoot) { $BackupRoot = Get-DefaultContinuityRoot }
$root = Initialize-ContinuityRoot $BackupRoot
if (!$ConnectionFile) { $ConnectionFile = Join-Path $root 'connection-backup.dpapi' }
$ConnectionFile = [IO.Path]::GetFullPath($ConnectionFile)
[void](Get-ConnectionUri $ConnectionFile 'PHANTOM_BACKUP_URI')
$dump = Resolve-MongoTool 'mongodump' $ToolsDirectory
$node = Resolve-ContinuityNode $NodePath
$script = Join-Path $PSScriptRoot 'Backup-PhantomMongo.ps1'
$parameters = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{0}" -Database "{1}" -BackupRoot "{2}" -ConnectionFile "{3}" -ToolsDirectory "{4}" -NodePath "{5}" -RetentionDays {6} -MaxBackups {7}' -f
    $script, $Database, $root, $ConnectionFile, [IO.Path]::GetDirectoryName($dump), $node, $RetentionDays, $MaxBackups
if ($RecipientCertificate) {
    Assert-NormalItem $RecipientCertificate
    $parameters += ' -RecipientCertificate "{0}"' -f [IO.Path]::GetFullPath($RecipientCertificate)
}
$action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $parameters -WorkingDirectory $PSScriptRoot
$time = [DateTime]::Today.Add([TimeSpan]::Parse($At, [Globalization.CultureInfo]::InvariantCulture))
if ($time -le [DateTime]::Now) { $time = $time.AddDays(1) }
$trigger = New-ScheduledTaskTrigger -Daily -At $time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$description = 'Phantom ERP: respaldo MongoDB cifrado, SHA-256, logs y retencion.'

if ($RunUnattended) {
    $identity = Get-Credential -UserName $user -Message 'Cuenta de Windows que descifra la conexion de respaldo'
    if ($identity.UserName -ine $user) { throw 'Use la misma cuenta de Windows que guardo la conexion.' }
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description $description -User $user -Password ($identity.GetNetworkCredential().Password) -RunLevel Limited
} else {
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description $description -Principal $principal
}
