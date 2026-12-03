[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('\A[A-Za-z0-9_]{1,63}\z')][string]$Database,
    [string]$BackupRoot,
    [string]$ConnectionFile,
    [string]$ToolsDirectory,
    [string]$NodePath,
    [string]$RecipientCertificate,
    [ValidateRange(1, 3650)][int]$RetentionDays = 14,
    [ValidateRange(1, 10000)][int]$MaxBackups = 14
)

. (Join-Path $PSScriptRoot 'Common.ps1')
if ($Database -in 'admin', 'config', 'local') { throw 'Indique la base de aplicacion del ERP.' }
if (!$BackupRoot) { $BackupRoot = Get-DefaultContinuityRoot }
$root = Initialize-ContinuityRoot $BackupRoot
$id = New-ContinuityId
$runLog = Join-Path $root "backup_$id.jsonl"
$lock = $null
$stagePath = $null
$stage = 'preflight'
$watch = [Diagnostics.Stopwatch]::StartNew()
$started = [DateTime]::UtcNow
Write-ContinuityEvent $runLog 'backup_started' @{ database = $Database; id = $id; retentionDays = $RetentionDays; maxBackups = $MaxBackups }

try {
    $lock = Enter-ContinuityLock $root
    $tool = Resolve-MongoTool 'mongodump' $ToolsDirectory
    $node = Resolve-ContinuityNode $NodePath
    $uri = Get-ConnectionUri $ConnectionFile 'PHANTOM_BACKUP_URI'
    $certificate = $null
    $encryption = 'DPAPI-CurrentUser'
    if ($RecipientCertificate) {
        Assert-NormalItem $RecipientCertificate
        $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new([IO.Path]::GetFullPath($RecipientCertificate))
        if ($certificate.HasPrivateKey -or $certificate.NotBefore -gt [DateTime]::Now -or $certificate.NotAfter -le [DateTime]::Now) {
            throw 'Use el certificado publico vigente del destinatario.'
        }
        $encryption = 'CMS-AES256'
    }
    $backupName = "backup_${Database}_$id"
    $backupPath = Join-Path $root $backupName
    $stagePath = Join-Path $root "working_$id"
    [void][IO.Directory]::CreateDirectory($stagePath)
    $package = Join-Path $stagePath 'package'
    [void][IO.Directory]::CreateDirectory($package)
    $config = Join-Path $stagePath 'tools.yml'
    $archive = Join-Path $stagePath 'archive.gz'
    $encrypted = Join-Path $package 'archive.enc'
    New-ToolConfig $config $uri

    $stage = 'source_fingerprint_before'
    $pointUtc = [DateTime]::UtcNow
    $before = @(Invoke-VerifyMongo $node 'fingerprint' $Database $uri)
    $stage = 'mongodump'
    $dumpWatch = [Diagnostics.Stopwatch]::StartNew()
    Invoke-MongoTool $tool @('--quiet', '--config', $config, "--db=$Database", "--archive=$archive", '--gzip', '--readPreference=primary')
    $dumpWatch.Stop()
    Write-ContinuityEvent $runLog 'mongodump_completed' @{ elapsedMs = $dumpWatch.ElapsedMilliseconds }
    $stage = 'source_fingerprint_after'
    $after = @(Invoke-VerifyMongo $node 'fingerprint' $Database $uri)
    if ((ConvertTo-Json -InputObject $before -Depth 24 -Compress) -cne (ConvertTo-Json -InputObject $after -Depth 24 -Compress)) {
        throw 'El origen cambio. Repita el respaldo durante la ventana sin escrituras.'
    }

    $stage = 'encrypt_and_publish'
    $plainSha256 = Get-FileSha256 $archive
    Protect-ContinuityArchive $archive $encrypted $certificate
    $encryptedSha256 = Get-FileSha256 $encrypted
    $manifest = [ordered]@{
        format = 'phantom-mongo-backup-v1'
        id = $id
        database = $Database
        startedUtc = $started.ToString('o')
        recoveryPointUtc = $pointUtc.ToString('o')
        createdUtc = [DateTime]::UtcNow.ToString('o')
        encryption = $encryption
        recipientThumbprint = if ($certificate) { $certificate.Thumbprint.ToLowerInvariant() } else { $null }
        archiveSha256 = $plainSha256
        encryptedSha256 = $encryptedSha256
        encryptedBytes = (Get-Item -LiteralPath $encrypted).Length
        collections = $before
    }
    Write-ContinuityJson (Join-Path $package 'manifest.json') $manifest
    [IO.Directory]::Move($package, $backupPath)
    Write-ContinuityEvent $runLog 'backup_published' @{
        backup = $backupName; encryptedSha256 = $encryptedSha256; encryptedBytes = $manifest.encryptedBytes; encryption = $encryption
        collections = $before.Count; documents = ($before | Measure-Object -Property count -Sum).Sum
        indexes = ($before | ForEach-Object { $_.indexes.Count } | Measure-Object -Sum).Sum
    }

    $stage = 'retention'
    $pattern = '^backup_' + [Regex]::Escape($Database) + '_\d{8}T\d{9}Z_[a-f0-9]{32}$'
    $older = @(Get-ChildItem -LiteralPath $root -Directory | Where-Object {
        $_.Name -cmatch $pattern -and $_.Name -cne $backupName -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
    } | Sort-Object -Property Name -Descending)
    $cutoff = [DateTime]::UtcNow.AddDays(-$RetentionDays)
    $kept = 1
    foreach ($candidate in $older) {
        $candidateManifest = Join-Path $candidate.FullName 'manifest.json'
        $candidateArchive = Join-Path $candidate.FullName 'archive.enc'
        if (!(Test-Path -LiteralPath $candidateManifest -PathType Leaf) -or
            !(Test-Path -LiteralPath $candidateArchive -PathType Leaf)) { continue }
        Assert-NormalItem $candidateManifest
        Assert-NormalItem $candidateArchive
        $previous = [IO.File]::ReadAllText($candidateManifest) | ConvertFrom-Json
        if ($previous.format -ne 'phantom-mongo-backup-v1' -or $previous.database -cne $Database -or
            $candidate.Name -cne "backup_${Database}_$($previous.id)") { continue }
        $date = [DateTimeOffset]::Parse($previous.createdUtc).UtcDateTime
        if ($date -lt $cutoff -or $kept -ge $MaxBackups) {
            [IO.File]::Delete($candidateArchive)
            [IO.File]::Delete($candidateManifest)
            if (![IO.Directory]::GetFileSystemEntries($candidate.FullName).Length) {
                [IO.Directory]::Delete($candidate.FullName)
            }
            Write-ContinuityEvent $runLog 'backup_expired' @{ backup = $candidate.Name }
        } else {
            $kept++
        }
    }
    Write-ContinuityEvent $runLog 'backup_completed' @{ elapsedMs = $watch.ElapsedMilliseconds; retained = $kept }
    Write-Output $backupPath
} catch {
    Write-ContinuityEvent $runLog 'backup_failed' @{ stage = $stage; elapsedMs = $watch.ElapsedMilliseconds }
    throw "Respaldo interrumpido en '$stage'. Consulte $runLog."
} finally {
    if ($stagePath -and [IO.Directory]::Exists($stagePath)) {
        [IO.Directory]::Delete($stagePath, $true)
    }
    if ($lock) { $lock.Dispose() }
}
