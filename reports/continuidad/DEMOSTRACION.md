# Guion de demostración para Integrador II

El ensayo usa Windows PowerShell 5.1, Node.js, MongoDB Database Tools y dos procesos mongod locales. Usa únicamente datos sintéticos y los puertos 37117, 37118 y 33110. El servidor de ensayo monta la aplicación real de Phantom ERP en localhost y utiliza el mismo inicializador del backend. Mantener la sesión de Windows activa para probar el Programador.

## Mostrar la configuración

~~~powershell
git branch --show-current
Get-TimeZone
& 'C:\Program Files\MongoDB\Server\9.0\bin\mongod.exe' --version
& 'C:\Program Files\MongoDB\Tools\100\bin\mongodump.exe' --version
& 'C:\Program Files\MongoDB\Tools\100\bin\mongorestore.exe' --version
~~~

Mostrar las variables MONGODB_URI y MONGODB_DATABASE en .env.example. Mencionar que la configuración de trabajo apunta a Atlas y evitar abrir backend/.env. Mostrar la acción y el disparador de la tarea sin abrir el archivo de conexión.

## Ejecutar frente al profesor

~~~powershell
npm.cmd ci
node scripts/continuidad/Demo-Continuidad.mjs --scheduled
~~~

Si mongod está en otra ruta, poner la ruta del ejecutable en PHANTOM_LAB_MONGOD. Para repetir solo el corte y la restauración, ejecutar el comando sin --scheduled. Se imprime la ruta de la evidencia creada en ese ensayo. Usar la consola con permisos sobre el Programador para la prueba del disparador.

1. Durante el ensayo, buscar la tarea PhantomERP-Continuidad-Lab- en el Programador. Verificar la periodicidad y la acción. El ensayo registra un disparador diario cercano y deshabilita la tarea de laboratorio al terminar.
2. En resultado.json, mostrar que la API devolvió HTTP 200 y el producto sintético antes del corte. Mostrar cómo se comprobaron las interrupciones HTTP y de MongoDB después de detener ambos procesos de origen.
3. En los JSONL de respaldo y restauración, leer los tiempos de mongodump, mongorestore y las operaciones completas. Mostrar el nombre fechado, la retención y los SHA-256.
4. En integrity_*.json, comprobar que coinciden las colecciones, los documentos, las huellas BSON, los índices y las opciones de colección. En resultado.json, mostrar la validación que ejecutaron los servidores MongoDB.
5. Mostrar HTTP 200 y el mismo SKU con stock 12 después de reiniciar la API contra el destino. El SKU escrito después del respaldo queda fuera. Mostrar el tiempo total y la prueba de rechazo de un archivo alterado.
6. Explicar que el mecanismo restaura el servicio después de un corte. En el laboratorio hay un periodo de indisponibilidad y una acción explícita de recuperación.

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

RPO es cuánto tiempo de datos se acepta perder. RTO es cuánto tiempo se acepta estar fuera de servicio. La antigüedad del respaldo y el tiempo entre el corte y la API funcional son observaciones del ensayo. Los objetivos del informe deben evaluarse con datos representativos.
