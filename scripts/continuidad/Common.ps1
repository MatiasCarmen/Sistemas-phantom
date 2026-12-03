$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($PSVersionTable.PSEdition -ne 'Desktop') { throw 'Ejecute este script con Windows PowerShell 5.1 (powershell.exe).' }

function Get-DefaultContinuityRoot {
    Join-Path $env:LOCALAPPDATA 'PhantomERP\Continuidad'
}

function Initialize-ContinuityRoot([string]$Path) {
    $fullPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path).TrimEnd('\')
    if ($fullPath -notmatch '\A[A-Za-z]:\\.+') { throw 'Indique una carpeta dedicada en un volumen local.' }
    $repository = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\') + '\'
    if ($fullPath.StartsWith($repository, [StringComparison]::OrdinalIgnoreCase) -and
        !$fullPath.StartsWith(($repository + '.continuidad\'), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Dentro del repositorio use una ruta bajo .continuidad, excluida de Git.'
    }
    $directory = [IO.DirectoryInfo]::new($fullPath)
    for ($parent = $directory; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Exists -and ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'El almacenamiento debe usar directorios locales sin enlaces ni puntos de montaje.'
        }
    }

    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if (!$directory.Exists) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
        ))
        [void][IO.Directory]::CreateDirectory($fullPath, $acl)
    }

    $actualAcl = $directory.GetAccessControl()
    $rules = $actualAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$actualAcl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $sid.Value -or
        $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
        $rules[0].PropagationFlags -ne 'None') {
        throw 'El directorio de continuidad requiere una ACL exclusiva para esta cuenta. Indique una ruta dedicada nueva.'
    }
    $fullPath
}

function Assert-NormalItem([string]$Path, [string]$Type = 'Leaf') {
    if (!(Test-Path -LiteralPath $Path -PathType $Type) -or
        ((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Falta un archivo esperado o se encontro un enlace.'
    }
}

function Enter-ContinuityLock([string]$Root) {
    $path = Join-Path $Root 'operation.lock'
    if (Test-Path -LiteralPath $path) { Assert-NormalItem $path }
    try {
        [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw 'Ya hay una operacion de continuidad en este directorio o el bloqueo no esta disponible.'
    }
}

function New-ContinuityId {
    [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ') + '_' + [Guid]::NewGuid().ToString('N')
}

function Write-ContinuityEvent([string]$Path, [string]$Event, [Collections.IDictionary]$Details = @{}) {
    $entry = [ordered]@{ utc = [DateTime]::UtcNow.ToString('o'); event = $Event }
    foreach ($key in $Details.Keys) { $entry[$key] = $Details[$key] }
    $entry | ConvertTo-Json -Compress -Depth 8 | Add-Content -LiteralPath $Path -Encoding UTF8
}

function Write-ContinuityJson([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 24), [Text.UTF8Encoding]::new($false))
}

function Resolve-MongoTool([string]$Name, [string]$ToolsDirectory) {
    if ($ToolsDirectory) {
        $candidate = Join-Path $ToolsDirectory "$Name.exe"
    } else {
        $command = Get-Command "$Name.exe" -CommandType Application -ErrorAction SilentlyContinue
        if ($command) { return $command.Source }
        $candidate = Join-Path $env:ProgramFiles "MongoDB\Tools\100\bin\$Name.exe"
    }
    if (!(Test-Path -LiteralPath $candidate -PathType Leaf)) {
        throw "Falta $Name en PATH o en el directorio de Database Tools indicado."
    }
    [IO.Path]::GetFullPath($candidate)
}

function Resolve-ContinuityNode([string]$NodePath) {
    if ($NodePath) { return (Get-Command $NodePath -CommandType Application).Source }
    (Get-Command node.exe -CommandType Application).Source
}

function Get-ConnectionUri([string]$ConnectionFile, [string]$Variable) {
    if ($ConnectionFile) {
        Assert-NormalItem $ConnectionFile
        $secret = [IO.File]::ReadAllText($ConnectionFile).Trim() | ConvertTo-SecureString
        $uri = [Net.NetworkCredential]::new('', $secret).Password
    } else {
        $uri = [Environment]::GetEnvironmentVariable($Variable, 'Process')
    }
    if ($uri -notmatch '\Amongodb(?:\+srv)?://[^\s]+\z') {
        throw 'Proporcione una URI MongoDB mediante el archivo cifrado o la variable de proceso indicada.'
    }
    $uri
}

function New-ToolConfig([string]$Path, [string]$Uri) {
    [IO.File]::WriteAllText($Path, ('uri: ' + (ConvertTo-Json -InputObject $Uri -Compress)), [Text.UTF8Encoding]::new($false))
}

function Invoke-MongoTool([string]$Tool, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    & $Tool @Arguments 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Database Tools termino con codigo $LASTEXITCODE." }
}

function Invoke-VerifyMongo([string]$Node, [string]$Action, [string]$Database, [string]$Uri) {
    $ErrorActionPreference = 'Continue'
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    $value = ConvertTo-Json -InputObject @{ action = $Action; database = $Database; uri = $Uri } -Compress |
        & $Node (Join-Path $PSScriptRoot 'verify-mongo.mjs') 2>$null
    if ($LASTEXITCODE -ne 0) {
        if ($Action -eq 'empty' -and $LASTEXITCODE -eq 3) { throw 'La base destino ya contiene colecciones.' }
        throw "No se pudo verificar MongoDB. Codigo $LASTEXITCODE."
    }
    $response = $value | ConvertFrom-Json
    return $response
}

function Get-FileSha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Protect-ContinuityArchive([string]$Source, [string]$Destination, $Certificate) {
    Add-Type -AssemblyName System.Security
    $bytes = [IO.File]::ReadAllBytes($Source)
    if ($Certificate) {
        $content = [Security.Cryptography.Pkcs.ContentInfo]::new($bytes)
        $algorithm = [Security.Cryptography.Pkcs.AlgorithmIdentifier]::new([Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.1.42'))
        $cms = [Security.Cryptography.Pkcs.EnvelopedCms]::new($content, $algorithm)
        $cms.Encrypt([Security.Cryptography.Pkcs.CmsRecipient]::new($Certificate))
        $protected = $cms.Encode()
    } else {
        $protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
    }
    [IO.File]::WriteAllBytes($Destination, $protected)
}

function Unprotect-ContinuityArchive([string]$Source, [string]$Destination, $Manifest) {
    Add-Type -AssemblyName System.Security
    $bytes = [IO.File]::ReadAllBytes($Source)
    switch ($Manifest.encryption) {
        'DPAPI-CurrentUser' { $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser') }
        'CMS-AES256' {
            if ($Manifest.recipientThumbprint -notmatch '\A[a-f0-9]{40}\z') { throw 'Certificado de recuperacion invalido.' }
            $certificate = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($Manifest.recipientThumbprint)"
            if (!$certificate.HasPrivateKey) { throw 'Falta la clave privada de recuperacion.' }
            $cms = [Security.Cryptography.Pkcs.EnvelopedCms]::new()
            $cms.Decode($bytes)
            $cms.Decrypt([Security.Cryptography.X509Certificates.X509Certificate2Collection]::new($certificate))
            $plain = $cms.ContentInfo.Content
        }
        default { throw 'Formato de cifrado desconocido.' }
    }
    [IO.File]::WriteAllBytes($Destination, $plain)
}
