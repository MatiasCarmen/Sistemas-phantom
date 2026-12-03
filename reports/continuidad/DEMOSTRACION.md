# Guion de demostración para Integrador II

El ensayo usa Windows PowerShell 5.1, Node.js, MongoDB Database Tools y dos procesos mongod locales. Usa únicamente datos sintéticos y los puertos 37117, 37118 y 33110. El servidor de ensayo monta la aplicación real de Phantom ERP en localhost y utiliza el mismo inicializador del backend. Mantener la sesión de Windows activa para probar el Programador.

## Mostrar la configuración

Abrir Windows PowerShell 5.1 con acceso al Programador y mantener la sesión abierta. Desde la raíz del repositorio compartido, entrar al directorio de trabajo de continuidad y mostrar las herramientas. Si mongod está en otra ubicación, asignar la ruta instalada a PHANTOM_LAB_MONGOD antes de ejecutar el bloque.

~~~powershell
Set-Location -LiteralPath (Join-Path (Get-Location) '.continuidad\worktree')
git branch --show-current
Get-TimeZone
node.exe --version
$mongoServer = if ($env:PHANTOM_LAB_MONGOD) {
    $env:PHANTOM_LAB_MONGOD
} else {
    'C:\Program Files\MongoDB\Server\9.0\bin\mongod.exe'
}
& $mongoServer --version
& 'C:\Program Files\MongoDB\Tools\100\bin\mongodump.exe' --version
& 'C:\Program Files\MongoDB\Tools\100\bin\mongorestore.exe' --version
~~~

Mostrar los nombres de las variables MONGODB_URI y MONGODB_DATABASE en .env.example. Evitar abrir backend/.env y los archivos de conexión. Preparar las dependencias antes de la exposición si aún no están instaladas.

~~~powershell
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw 'Falló la instalación de dependencias.' }
~~~

## Ejecutar frente al profesor

El ensayo crea nombres nuevos, comprueba que sus tres puertos estén libres y usa conexiones de loopback. Ejecutar el bloque completo desde el worktree ya abierto. Con --scheduled se comprueba el disparador diario. El ensayo deshabilita su propia tarea al terminar y escribe una carpeta de evidencia nueva.

~~~powershell
if ((git branch --show-current) -ne 'final/continuidad') {
    throw 'Abre el worktree de final/continuidad.'
}
git merge-base --is-ancestor 5792d85 HEAD
if ($LASTEXITCODE -ne 0) { throw 'Falta el commit de continuidad.' }

$runsBefore = @(Get-ChildItem -LiteralPath '.continuidad' -Directory -Filter 'ensayo-*' -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty Name)
node.exe scripts/continuidad/Demo-Continuidad.mjs --scheduled
if ($LASTEXITCODE -ne 0) { throw 'El ensayo programado no terminó correctamente. Revisa la salida.' }

$runsAfter = @(Get-ChildItem -LiteralPath '.continuidad' -Directory -Filter 'ensayo-*' |
    Where-Object { $_.Name -notin $runsBefore })
if ($runsAfter.Count -ne 1) { throw 'No se pudo identificar una única ejecución nueva.' }
$evidence = Join-Path $runsAfter[0].FullName 'evidencia'
$result = Get-Content -LiteralPath (Join-Path $evidence 'resultado.json') -Raw | ConvertFrom-Json
if ($result.automation.launchedBy -ne 'daily_trigger' -or $result.automation.result -ne 0) {
    throw 'Falta la ejecución exitosa del disparador diario.'
}
~~~

Si solo se quiere ensayar el corte y la restauración, ejecutar node.exe scripts/continuidad/Demo-Continuidad.mjs sin --scheduled. Para mostrar la ejecución programada ya registrada en el repositorio, usar los JSON y JSONL de reports/continuidad/evidencia. Un fallo del disparador en una nueva ejecución se muestra como fallo de automatización.

## Mostrar el resultado

~~~powershell
$result.automation | Select-Object taskName, trigger, intervalDays, result, disabledAfterLab
$result.beforeHttp, $result.afterHttp | Select-Object utc, healthHttp, businessHttp, markerFound, lateMarkerFound
$result.downtime | Select-Object httpUnavailable, sourceMongoUnavailable
$result | Select-Object serviceRecoveryMs, recoveryPointAgeMs, confirmedSyntheticWritesLost

$integrity = Get-ChildItem -LiteralPath $evidence -Filter 'integrity_*.json'
Get-Content -LiteralPath $integrity.FullName -Raw | ConvertFrom-Json |
    Select-Object matches, collectionCount, documentCount, indexCount

Get-ChildItem -LiteralPath $evidence -Filter '*.jsonl' |
    ForEach-Object { Get-Content -LiteralPath $_.FullName | ConvertFrom-Json } |
    Where-Object { $_.event -in 'backup_completed', 'checksums_verified', 'restore_completed', 'restore_failed' } |
    Select-Object utc, event, elapsedMs, stage | Format-Table -AutoSize
~~~

Abrir la tarea que identifica taskName en el Programador y mostrar su disparador diario, el último resultado y su estado deshabilitado tras el ensayo. En la evidencia mostrar que el mismo producto con stock 12 aparece antes y después del corte y que la escritura posterior queda fuera. Comparar los tiempos de la corrida visible con los objetivos del informe.

## Conceptos para explicar

| Concepto | Explicación para la exposición |
| --- | --- |
| Respaldo | Es una copia de los datos en un momento determinado. Phantom ERP exporta una base a un archivo BSON que conserva documentos y metadatos para recrear índices. |
| Restauración | Es reconstruir la base desde esa copia. El ensayo importa en un destino vacío y después verifica que la API pueda consultar el dato esperado. |
| Checksum SHA-256 | Es una huella del archivo. Si alguien cambia un byte, la huella calculada deja de coincidir en la práctica. Se comprueba el paquete cifrado y el BSON descifrado. La huella por sí sola no acredita quién hizo la copia. |
| Cifrado | Protege la lectura de la copia. En el laboratorio se abrió con el perfil Windows que la cifró. En CMS la tarea cifra con el certificado público y la recuperación requiere su clave privada. |
| RPO | Es cuánto tiempo de datos estamos dispuestos a perder. Si la última copia sana es de las 02:00 y la caída ocurre a las 10:30, se pueden perder hasta 8 horas y 30 minutos de cambios. La meta de Phantom es 24 horas. |
| RTO | Es cuánto tiempo se acepta para recuperar el servicio. Si se detecta la caída a las 10:30 y el ERP vuelve a atender a las 10:55, la recuperación tomó 25 minutos. La meta de Phantom es 60 minutos. |

En el ensayo se midió desde el corte hasta la consulta exitosa de la API y se calculó la antigüedad del respaldo usando sus marcas de tiempo. Esos valores corresponden al laboratorio descrito en el informe.

## Explicación del código

| Archivo | Qué explicar |
| --- | --- |
| Backup-PhantomMongo.ps1 | Toma huellas antes y después de mongodump. Cifra el BSON comprimido, guarda el manifiesto, publica el paquete completo y aplica la retención. |
| Restore-PhantomMongo.ps1 | Comprueba SHA-256 antes y después de descifrar. Exige un destino vacío y cambia el namespace. Compara los datos y metadatos restaurados con el manifiesto. |
| Common.ps1 | Centraliza la ACL NTFS, el bloqueo, las conexiones, el cifrado y el registro. Pasa la URI por un archivo temporal protegido a las herramientas y por entrada estándar al verificador. |
| Save-PhantomMongoConnection.ps1 | Recibe la URI con entrada oculta y la guarda con DPAPI para la cuenta que ejecuta el flujo. |
| Register-PhantomMongoBackup.ps1 | Registra el disparador diario y la acción de Windows PowerShell. La tarea lee su conexión cifrada al arrancar. |
| verify-mongo.mjs | Usa el driver del repositorio. Recorre los BSON en orden de _id y calcula huellas de documentos, índices y opciones. |
| Demo-Continuidad.mjs y lab-api.ts | Siembran datos sintéticos, ejecutan el corte, comprueban la API y registran la evidencia. |

Un índice compuesto depende del orden de sus campos. Su huella conserva ese orden y detecta opciones como unique. La huella de BSON también distingue tipos de datos como Decimal128 y Long.
