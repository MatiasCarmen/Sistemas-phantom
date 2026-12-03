[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\Abackup_[A-Za-z0-9_]{1,63}_\d{8}T\d{9}Z_[a-f0-9]{32}\z')][string]$BackupId,
    [Parameter(Mandatory)][ValidatePattern('\Aphantom_recovery_[a-z0-9_]{1,45}\z')][string]$TargetDatabase,
    [string]$BackupRoot,
    [string]$ConnectionFile,
    [string]$ToolsDirectory,
    [string]$NodePath
)

. (Join-Path $PSScriptRoot 'Common.ps1')
if (!$BackupRoot) { $BackupRoot = Get-DefaultContinuityRoot }
$root = Initialize-ContinuityRoot $BackupRoot
$id = New-ContinuityId
$runLog = Join-Path $root "restore_$id.jsonl"
$lock = $null
$stagePath = $null
$stage = 'preflight'
$watch = [Diagnostics.Stopwatch]::StartNew()
Write-ContinuityEvent $runLog 'restore_started' @{ backup = $BackupId; targetDatabase = $TargetDatabase }

try {
    $lock = Enter-ContinuityLock $root
    $tool = Resolve-MongoTool 'mongorestore' $ToolsDirectory
    $node = Resolve-ContinuityNode $NodePath
    $uri = Get-ConnectionUri $ConnectionFile 'PHANTOM_RESTORE_URI'
    $backupPath = Join-Path $root $BackupId
    $manifestPath = Join-Path $backupPath 'manifest.json'
    $encrypted = Join-Path $backupPath 'archive.enc'
    Assert-NormalItem $backupPath 'Container'
    Assert-NormalItem $manifestPath
    Assert-NormalItem $encrypted
    $manifest = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
    $source = $manifest.database
    if ($manifest.format -ne 'phantom-mongo-backup-v1' -or $source -notmatch '\A[A-Za-z0-9_]{1,63}\z' -or
        $source -in 'admin', 'config', 'local', $TargetDatabase -or $BackupId -cne "backup_${source}_$($manifest.id)") {
        throw 'El manifiesto o la separacion entre origen y destino es invalida.'
    }

    $stage = 'encrypted_checksum'
    if ((Get-FileSha256 $encrypted) -cne $manifest.encryptedSha256) { throw 'SHA-256 cifrado no coincide.' }
    $stage = 'decrypt_and_validate_archive'
    $stagePath = Join-Path $root "working_$id"
    [void][IO.Directory]::CreateDirectory($stagePath)
    $archive = Join-Path $stagePath 'archive.gz'
    Unprotect-ContinuityArchive $encrypted $archive $manifest
    if ((Get-FileSha256 $archive) -cne $manifest.archiveSha256) { throw 'SHA-256 del BSON comprimido no coincide.' }
    Write-ContinuityEvent $runLog 'checksums_verified' @{
        encryptedSha256 = $manifest.encryptedSha256; archiveSha256 = $manifest.archiveSha256
    }

    $stage = 'target_empty'
    [void](Invoke-VerifyMongo $node 'empty' $TargetDatabase $uri)
    $config = Join-Path $stagePath 'tools.yml'
    New-ToolConfig $config $uri
    $stage = 'mongorestore'
    $restoreWatch = [Diagnostics.Stopwatch]::StartNew()
    Invoke-MongoTool $tool @('--quiet', '--config', $config, "--archive=$archive", '--gzip',
        "--nsInclude=$source.*", "--nsFrom=$source.*", "--nsTo=$TargetDatabase.*", '--stopOnError')
    $restoreWatch.Stop()
    Write-ContinuityEvent $runLog 'mongorestore_completed' @{ elapsedMs = $restoreWatch.ElapsedMilliseconds }

    $stage = 'target_fingerprint'
    $actual = @(Invoke-VerifyMongo $node 'fingerprint' $TargetDatabase $uri)
    $expected = @($manifest.collections)
    $matches = (ConvertTo-Json -InputObject $actual -Depth 24 -Compress) -ceq (ConvertTo-Json -InputObject $expected -Depth 24 -Compress)
    $integrityPath = Join-Path $root "integrity_$id.json"
    Write-ContinuityJson $integrityPath ([ordered]@{
        backup = $BackupId; sourceDatabase = $source; targetDatabase = $TargetDatabase; matches = $matches
        collectionCount = $actual.Count
        documentCount = ($actual | Measure-Object -Property count -Sum).Sum
        indexCount = ($actual | ForEach-Object { $_.indexes.Count } | Measure-Object -Sum).Sum
        source = $expected; restored = $actual
    })
    if (!$matches) { throw 'El contenido o los metadatos restaurados difieren del origen.' }
    Write-ContinuityEvent $runLog 'restore_completed' @{ elapsedMs = $watch.ElapsedMilliseconds; integrity = [IO.Path]::GetFileName($integrityPath) }
    Write-Output $integrityPath
} catch {
    Write-ContinuityEvent $runLog 'restore_failed' @{ stage = $stage; elapsedMs = $watch.ElapsedMilliseconds }
    throw "Restauracion interrumpida en '$stage'. Consulte $runLog."
} finally {
    if ($stagePath -and [IO.Directory]::Exists($stagePath)) {
        [IO.Directory]::Delete($stagePath, $true)
    }
    if ($lock) { $lock.Dispose() }
}
