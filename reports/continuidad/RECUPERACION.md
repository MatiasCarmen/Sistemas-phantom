# Plan de recuperación ante desastres de Phantom ERP

El operador de continuidad ejecuta el respaldo y la restauración. El responsable del ERP autoriza la apertura del entorno recuperado y valida inventario, ventas y los flujos afectados. Se conserva la base original para diagnóstico y conciliación.

## Preparación

1. Instalar Node.js, las dependencias del repositorio con npm ci y MongoDB Database Tools. Usar Windows PowerShell 5.1. Para el ensayo también se requiere mongod.
2. Reservar una carpeta NTFS dedicada. El script la crea con una ACL exclusiva de la cuenta que lo ejecuta. Conservar capacidad para el paquete y el BSON comprimido temporal. El cifrado carga el archivo comprimido completo en memoria. Dimensionar con un respaldo representativo.
3. Obtener las conexiones autorizadas. Usar un usuario de origen con permisos de lectura de documentos, colecciones e índices. Dar a otro usuario permisos de lectura y restauración en el destino aislado. Usar una URI de origen sin nombre de base en su ruta e indicar authSource en la URI si corresponde.
4. Reservar una ventana sin escrituras desde la primera huella hasta la segunda. Las huellas detectan diferencias observables. La consistencia entre colecciones presupone esa ventana porque el volcado se limita a una base. [Comportamiento de mongodump con escrituras concurrentes](https://www.mongodb.com/docs/database-tools/mongodump/#std-option-mongodump.--oplog).
5. Provisionar una copia externa de los paquetes con acceso separado y retención protegida. Para pérdida del equipo, usar -RecipientCertificate con la copia pública .cer de un certificado RSA apto para cifrado de documentos. Custodiar la clave privada por separado y ensayar la recuperación en otro host antes de depender de ella. Los paquetes DPAPI requieren el perfil y las claves DPAPI de la cuenta que los cifró. [Alcances de DPAPI](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope).

## Recuperación si se pierde el equipo

| Formato del paquete | Material que permite recuperar |
| --- | --- |
| DPAPI-CurrentUser | Perfil de Windows y claves DPAPI del usuario que cifró el paquete. Conservar solo el archivo cifrado, la contraseña de Windows o una cuenta con el mismo nombre en otro equipo es insuficiente. Si existe una imagen recuperable del entorno, restaurarla de forma aislada y probar el acceso con la cuenta original. Si las claves se perdieron, buscar una copia CMS o un snapshot disponible de Atlas. |
| CMS-AES256 | Paquete externo intacto y el certificado exacto con su clave privada. Un Windows de reemplazo puede importar ese certificado en el perfil de la cuenta de recuperación. El archivo .cer entregado al servidor de backup contiene únicamente la parte pública. |

### Preparar y custodiar la clave CMS

1. Usar un certificado RSA apto para cifrado de documentos, provisionado por la custodia de claves. Registrar su huella y fechas. Conservar el certificado y la clave privada en un PFX protegido con contraseña, emitido por la PKI o exportado bajo custodia si la clave es exportable. El siguiente bloque se ejecuta desde la cuenta de custodia. Las carpetas de ejemplo deben estar aprovisionadas fuera del repositorio.

~~~powershell
$thumb = Read-Host 'Huella del certificado emitido para recuperación'
if ($thumb -notmatch '\A[a-fA-F0-9]{40}\z') { throw 'Huella inválida.' }
$cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$thumb"
if (!$cert.HasPrivateKey) { throw 'Falta la clave privada bajo custodia.' }
$pfxPassword = Read-Host 'Contraseña del PFX de custodia' -AsSecureString
try {
    Export-PfxCertificate -Cert $cert -FilePath 'E:\Custodia\phantom-dr.pfx' -Password $pfxPassword -ChainOption EndEntityCertOnly -NoClobber
} finally {
    Remove-Variable pfxPassword
}
Export-Certificate -Cert $cert -FilePath 'C:\PhantomERP\certificados\phantom-dr.cer'
~~~

2. Guardar el PFX y su contraseña por canales separados con acceso autorizado independiente del equipo de backup. Distribuir al servidor de backup solo el .cer y pasar su ruta mediante -RecipientCertificate. Copiar a custodia externa la pareja archive.enc y manifest.json de cada paquete terminado, conservando su nombre de carpeta y la procedencia verificable.
3. Verificar en un segundo Windows que el PFX abre un paquete copiado desde el almacenamiento externo y que la restauración coincide con el manifiesto. La prueba registrada en este proyecto comprobó el cifrado con el certificado público y el descifrado en el mismo equipo. La prueba entre equipos queda pendiente. Para rotar el certificado, actualizar el .cer de la tarea y conservar las claves antiguas hasta que venzan todos los respaldos que las requieren.

[Exportación de PFX](https://learn.microsoft.com/en-us/powershell/module/pki/export-pfxcertificate) · [Alcance de DPAPI](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope).

### Importar la clave en Windows de reemplazo

La cuenta de recuperación solicita el PFX y su contraseña por separado. Inicializa la raíz protegida con Save-PhantomMongoConnection.ps1 -Purpose restore y la URI del destino aislado entregada por el almacén de secretos. Después copia el paquete externo a esa raíz y selecciona su manifiesto.

~~~powershell
$manifestPath = Read-Host 'Ruta local de manifest.json del paquete CMS autorizado'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.encryption -ne 'CMS-AES256' -or $manifest.recipientThumbprint -notmatch '\A[a-f0-9]{40}\z') {
    throw 'El paquete no identifica un certificado CMS válido.'
}
$pfx = Read-Host 'Ruta del PFX autorizado entregado por custodia'
$pfxPassword = Read-Host 'Contraseña del PFX' -AsSecureString
try {
    Import-PfxCertificate -FilePath $pfx -CertStoreLocation 'Cert:\CurrentUser\My' -Password $pfxPassword | Out-Null
} finally {
    Remove-Variable pfxPassword
}
$cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($manifest.recipientThumbprint)"
if (!$cert.HasPrivateKey) { throw 'La clave privada no corresponde al manifiesto.' }
~~~

Continuar con el flujo de restauración con la misma cuenta y comprobar los dos SHA-256, matches y una consulta de negocio antes de habilitar el acceso. Registrar qué paquete y certificado se recuperaron. [Importación de certificado y clave privada](https://learn.microsoft.com/en-us/powershell/module/pki/import-pfxcertificate).

## Programar el respaldo

Ejecutar desde Windows PowerShell con la cuenta de la tarea. Reemplazar la base del ejemplo por la base autorizada. La entrada de la URI es oculta y se conserva con DPAPI.

~~~powershell
$ops = Join-Path (Get-Location) 'scripts\continuidad'
$root = Join-Path $env:LOCALAPPDATA 'PhantomERP\Continuidad'
$taskName = 'PhantomERP-Backup-MongoDB'
& "$ops\Save-PhantomMongoConnection.ps1" -Purpose backup -BackupRoot $root
& "$ops\Register-PhantomMongoBackup.ps1" -Database phantom_erp_demo -BackupRoot $root -TaskName $taskName -At '02:00' -RetentionDays 14 -MaxBackups 14
Get-TimeZone
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName, State, Triggers, Principal
~~~

La hora usa la zona local de Windows. El modo predeterminado necesita la sesión abierta. Para operar con la sesión cerrada, registrar con -RunUnattended desde la misma cuenta y comprobar el disparador con la sesión cerrada. Windows solicita la contraseña de esa cuenta durante el registro.

Probar bajo demanda con Start-ScheduledTask -TaskName $taskName. Esperar a que cambie LastRunTime, comprobar LastTaskResult igual a 0 con Get-ScheduledTaskInfo -TaskName $taskName y buscar backup_completed en el JSONL nuevo. Investigar una ejecución fallida o la ausencia de un paquete válido antes de que su antigüedad supere 24 horas. Verificar que la copia externa también llegó.

Para ejecutar un respaldo manual con el mismo perfil y la conexión ya guardada, usar el mismo directorio, la base autorizada y los límites de retención.

~~~powershell
& "$ops\Backup-PhantomMongo.ps1" -Database phantom_erp_demo -BackupRoot $root -ConnectionFile (Join-Path $root 'connection-backup.dpapi') -RetentionDays 14 -MaxBackups 14
~~~

En una sesión con secretos inyectados también se pueden usar PHANTOM_BACKUP_URI y PHANTOM_RESTORE_URI en el entorno del proceso. El flujo programado usa el archivo cifrado de la cuenta.

## Habilitar la tarea en producción

1. Preparar un host Windows estable, con Node.js, dependencias y Database Tools compatibles. Desplegar el código aprobado en una ruta estable. Usar una cuenta de servicio con perfil propio y permiso de inicio de sesión por lotes. La misma cuenta debe guardar la conexión y registrar la tarea.
2. Autorizar la ruta de red hacia Atlas. Usar una cuenta MongoDB dedicada al backup con lectura de la base, sus colecciones e índices. Preparar otra conexión con permisos de importación y verificación en un despliegue aislado. Confirmar la versión principal o la misma versión de compatibilidad de funcionalidades entre origen y destino según el procedimiento de Database Tools. [Acceso para mongodump y compatibilidad](https://www.mongodb.com/docs/database-tools/mongodump/mongodump-behavior/) · [Acceso para mongorestore](https://www.mongodb.com/docs/database-tools/mongorestore/mongorestore-behavior-access-usage/).
3. Acordar con el operador del ERP la ventana sin escrituras que cubra ambas huellas y el volcado. Aprovisionar almacenamiento externo y el .cer público. El script publica en disco local. El responsable del almacenamiento externo debe copiar el paquete completo y comprobar que esté accesible para recuperación. El paso de copia externa requiere su propia configuración.
4. Ejecutar el bloque siguiente en Windows PowerShell 5.1, desde la cuenta de la tarea. Las rutas son ejemplos que se ajustan al host aprobado. Confirmar con Get-TimeZone que las 02:00 corresponden a la ventana acordada en Lima. El registro crea una tarea habilitada. Realizar el alta durante la ventana autorizada.

~~~powershell
Set-Location -LiteralPath 'C:\PhantomERP\continuidad-release'
$ops = Join-Path (Get-Location) 'scripts\continuidad'
$root = 'D:\PhantomContinuidad\Backups'
$taskName = 'PhantomERP-Backup-MongoDB'
$publicCert = 'C:\PhantomERP\certificados\phantom-dr.cer'
Get-TimeZone
& "$ops\Save-PhantomMongoConnection.ps1" -Purpose backup -BackupRoot $root
$params = @{
    Database = 'phantom_erp'
    TaskName = $taskName
    BackupRoot = $root
    RecipientCertificate = $publicCert
    At = '02:00'
    RetentionDays = 14
    MaxBackups = 14
    RunUnattended = $true
}
& "$ops\Register-PhantomMongoBackup.ps1" @params
~~~

Windows solicita la contraseña de la cuenta de servicio durante el registro. La URI de Atlas se solicita con entrada oculta al guardar la conexión y queda protegida por DPAPI en el perfil de la cuenta. El PFX está bajo custodia separada. [Registro de tareas programadas](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/register-scheduledtask).

5. Para reanudar una tarea ya registrada y pausada, ejecutar Enable-ScheduledTask durante la ventana aprobada. Para una prueba bajo demanda, tomar la hora de la última ejecución y comparar al terminar. Verificar que aparecieron backup_completed en un JSONL nuevo y un paquete CMS en el almacenamiento planificado.

~~~powershell
Enable-ScheduledTask -TaskName $taskName | Out-Null
$previousRun = (Get-ScheduledTaskInfo -TaskName $taskName).LastRunTime
Start-ScheduledTask -TaskName $taskName
~~~

~~~powershell
$task = Get-ScheduledTask -TaskName $taskName
$info = $task | Get-ScheduledTaskInfo
$task | Select-Object TaskName, State
$info | Select-Object LastRunTime, LastTaskResult, NextRunTime
if ($task.State -in 'Running', 'Queued' -or $info.LastRunTime -le $previousRun -or $info.LastTaskResult -ne 0) {
    throw 'Todavía falta una ejecución nueva completada con código 0.'
}
~~~

6. Probar el disparo con la sesión de la cuenta cerrada y confirmar el acceso al paquete desde un segundo host. Como control operativo, revisar la antigüedad del último punto recuperable, LastTaskResult, el log y la copia externa. La tarea validada en el laboratorio se ejecutó en modo interactivo.

## Declarar y recuperar

1. Registrar la hora y confirmar la interrupción con una consulta de negocio y otra de MongoDB. Si el backend no puede recuperar acceso a los datos, declarar el incidente, contener escrituras y conservar evidencia.
2. Elegir el paquete sano más reciente anterior al incidente. Si falla la verificación, tomar el siguiente y recalcular la pérdida esperada. Para una copia externa, recuperar archive.enc y manifest.json en su subcarpeta original bajo una nueva raíz protegida. Para CMS, ejecutar la sección Importar la clave en Windows de reemplazo antes de invocar la restauración. Crear una conexión para el servidor de recuperación.
3. Preparar una instancia MongoDB compatible y una base vacía con prefijo phantom_recovery_. Mantener el backend detenido para que no se inicialice con datos de ejemplo. Reservar un nombre por intento y por operación.

~~~powershell
& "$ops\Save-PhantomMongoConnection.ps1" -Purpose restore -BackupRoot $root
Get-ChildItem -LiteralPath $root -Directory -Filter 'backup_*' |
    Sort-Object Name -Descending | Select-Object -ExpandProperty Name
$backupId = Read-Host 'Nombre exacto del paquete sano'
$target = 'phantom_recovery_' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
$integrity = & "$ops\Restore-PhantomMongo.ps1" -BackupRoot $root -BackupId $backupId -TargetDatabase $target -ConnectionFile (Join-Path $root 'connection-restore.dpapi')
Get-Content -LiteralPath $integrity -Raw | ConvertFrom-Json |
    Select-Object matches, collectionCount, documentCount, indexCount
~~~

4. Si falla la importación, conservar su log y la base parcial para revisión. Reintentar usando otra base vacía. Exigir restore_completed, checksums_verified y matches igual a true antes de promover.
5. Configurar MONGODB_URI y MONGODB_DATABASE en el servicio de recuperación con la conexión y la base nuevas desde su almacén de secretos. Arrancar con la configuración habitual del backend y PHANTOM_DEMO_MODE desactivado para permitir el namespace nuevo. Confirmar HTTP 200 en /api/health y recuperar un dato conocido por un flujo autorizado de negocio. Habilitar el acceso tras el visto bueno del responsable.
6. Registrar la hora de recuperación, la antigüedad del punto y las operaciones a conciliar. Cualquier retorno al entorno principal requiere un cambio autorizado posterior. Informar a los usuarios que vuelvan a iniciar sesión tras el reinicio.

## Operación

- Retener por defecto hasta 14 días y 14 paquetes por base. La rotación conserva el paquete recién publicado. Los JSONL se conservan para auditoría.
- Copiar cada paquete satisfactorio a almacenamiento externo. Conservar la clave privada por separado mientras existan paquetes creados para ella.
- Un cierre abrupto puede dejar temporales en una carpeta working_ bajo la ACL exclusiva. Verificar que el proceso terminó antes de retirarla. Usar un volumen cifrado al procesar datos reales.
- Ensayar trimestralmente con un volumen comparable y después de cambios de versión, permisos, certificados o almacenamiento.
