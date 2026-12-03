# Plan de recuperación ante desastres de Phantom ERP

El operador de continuidad ejecuta el respaldo y la restauración. El responsable del ERP autoriza la apertura del entorno recuperado y valida inventario, ventas y los flujos afectados. Se conserva la base original para diagnóstico y conciliación.

## Preparación

1. Instalar Node.js, las dependencias del repositorio con npm ci y MongoDB Database Tools. Usar Windows PowerShell 5.1. Para el ensayo también se requiere mongod.
2. Reservar una carpeta NTFS dedicada. El script la crea con una ACL exclusiva de la cuenta que lo ejecuta. Conservar capacidad para el paquete y el BSON comprimido temporal. El cifrado carga el archivo comprimido completo en memoria. Dimensionar con un respaldo representativo.
3. Obtener las conexiones autorizadas. Usar un usuario de origen con permisos de lectura de documentos, colecciones e índices. Dar a otro usuario permisos de lectura y restauración en el destino aislado. Usar una URI de origen sin nombre de base en su ruta e indicar authSource en la URI si corresponde.
4. Reservar una ventana sin escrituras desde la primera huella hasta la segunda. Las huellas detectan diferencias observables. La consistencia entre colecciones presupone esa ventana porque el volcado se limita a una base. [Comportamiento de mongodump con escrituras concurrentes](https://www.mongodb.com/docs/database-tools/mongodump/#std-option-mongodump.--oplog).
5. Provisionar una copia externa de los paquetes con acceso separado y retención protegida. Para pérdida del equipo, usar -RecipientCertificate con la copia pública .cer de un certificado RSA apto para cifrado de documentos. Custodiar la clave privada por separado y ensayar la recuperación en otro host antes de depender de ella. Los paquetes DPAPI requieren el perfil y las claves DPAPI de la cuenta que los cifró. [Alcances de DPAPI](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope).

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

## Declarar y recuperar

1. Registrar la hora y confirmar la interrupción con una consulta de negocio y otra de MongoDB. Si el backend no puede recuperar acceso a los datos, declarar el incidente, contener escrituras y conservar evidencia.
2. Elegir el paquete sano más reciente anterior al incidente. Si falla la verificación, tomar el siguiente y recalcular la pérdida esperada. Para una copia externa, recuperar archive.enc y manifest.json en su subcarpeta original bajo una nueva raíz protegida. Para CMS, instalar el certificado con su clave privada en Cert:\CurrentUser\My de la cuenta de recuperación por el canal de custodia. Crear una conexión para el servidor de recuperación.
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
