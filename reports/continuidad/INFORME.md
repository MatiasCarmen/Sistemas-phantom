# Continuidad del servicio de Phantom ERP

**Proyecto final de Integrador II · UTP**
**Rama local** final/continuidad · **Base de trabajo** fec0dac

## Auditoría de MongoDB y respaldo previo

| Componente | Hallazgo |
| --- | --- |
| Repositorio y ramas | Phantom ERP tiene frontend React, backend Express y el driver de MongoDB. Se revisaron main (fec0dac) y OWASP (707fdf2) y su historial relevante. GitHub confirmó ambas ramas remotas. Se abrió un worktree independiente para preservar el trabajo de seguridad concurrente. |
| Configuración efectiva | El backend exige MONGODB_URI para iniciar y usa MongoDB como persistencia. El backend/.env de trabajo apunta mediante SRV a Atlas y selecciona phantom_erp. Se verificaron tipo de endpoint y nombre de base sin abrir una conexión a producción. |
| Copias locales anteriores | En phantom-local-backups había tres ZIP de worktree. El inventario interno registró db.json y audit.json en los tres. Son copias del esquema de persistencia anterior. La persistencia JSON se retiró en 5d1ddfa. |
| Implementación histórica | 2a27123 contiene scripts/auth-real-backup.mjs. Usaba mongodump, DPAPI, ACL, comprobaciones de integridad y una restauración de ensayo para una migración de usuarios. Se recuperaron esas técnicas, adaptadas a la persistencia actual. El script histórico requería db.json e incluía operaciones de eliminación de su base temporal. |
| Respaldo remoto y Atlas | No se encontró evidencia de envío de respaldos a un destino externo operativo. La URI de Atlas confirma dónde están los datos, pero la política de snapshots requiere acceso a la administración del proyecto. Se mantiene como pendiente de verificación. |
| Herramientas verificadas | Windows PowerShell 5.1, Node.js 22.16.0, MongoDB Community 9.0.4 y mongodump/mongorestore 100.20.1. Database Tools estaba instalado en Program Files fuera del PATH inicial. |

[Documentación de Atlas Cloud Backup](https://www.mongodb.com/docs/atlas/backup/cloud-backup/overview/) · [Documentación de MongoDB Database Tools](https://www.mongodb.com/docs/database-tools/)

## Solución

El respaldo genera un archivo binario BSON comprimido para una base. Verifica huellas antes y después del volcado, cifra el archivo y publica el paquete con nombre UTC y manifiesto SHA-256. El Programador invoca la misma rutina que se puede ejecutar a mano. La tarea lee una conexión cifrada con DPAPI y utiliza una cuenta de Windows de privilegios limitados.

El paquete contiene el archivo cifrado y un manifiesto. La cuenta de operación tiene acceso exclusivo a la carpeta local. Para una copia portable se puede usar CMS con AES-256 y la parte pública de un certificado. La clave privada se conserva aparte. El operador verifica la procedencia del paquete. El script comprueba su integridad con SHA-256, descifra en un área temporal protegida y solo escribe en un destino aislado y vacío.

El respaldo y la restauración registran etapas y duración en JSONL. Después de restaurar, el script compara documentos BSON, opciones de colecciones y definiciones de índices. La rutina cubre las colecciones ordinarias de Phantom ERP y detiene el respaldo si encuentra un tipo de colección fuera de ese alcance.

## Objetivos operativos

| Objetivo | Meta | Condición |
| --- | --- | --- |
| RPO | Hasta 24 horas | Respaldo diario exitoso y punto recuperable con antigüedad máxima de 24 horas. Supervisar fallos y disponibilidad de la copia externa. |
| RTO | Hasta 60 minutos | Desde la detección de la caída hasta una prueba de negocio exitosa, con destino preparado, personal disponible y paquete y claves accesibles. Confirmar con volumen representativo. |

Un respaldo diario permite proponer el RPO. La fecha de la última copia verificable determina cuánto habría que recuperar o conciliar en un incidente real. El mecanismo es recuperación ante desastres y requiere una interrupción y una operación de recuperación.

## Ensayo ejecutado el 3 de diciembre de 2026

El laboratorio empezó con dos instancias MongoDB locales en 37117 y 37118 y una API en 33110. Se hizo un primer respaldo manual y el disparador diario de Windows, configurado para las 01:49:38 de Lima, generó el segundo. El Programador registró LastTaskResult igual a 0. La retención de un paquete eliminó el anterior y se restauró el paquete generado por la tarea. La tarea quedó deshabilitada al terminar porque las instancias del laboratorio son temporales.

| Medida | Resultado |
| --- | ---: |
| mongodump del paquete programado | 0,186 s |
| Respaldo completo, con verificación, cifrado, publicación y rotación | 3,757 s |
| mongorestore, con creación de índices | 0,370 s |
| Restauración completa, con descifrado y verificación | 5,183 s |
| Corte a recuperación de API y prueba de negocio | 12,516 s |
| Antigüedad del punto restaurado al iniciar el corte | 10,478 s |
| Escrituras sintéticas posteriores al respaldo y ausentes tras recuperar | 1 |

La API devolvió HTTP 200 antes y después del corte tanto en /api/health como al consultar /api/bi/dim_productos. Entre las dos comprobaciones se observó la API inaccesible y MongoDB de origen sin responder. La API recuperada devolvió el mismo producto sintético con stock 12.

Coincidieron 5 colecciones, 5 documentos y 7 índices, incluida una colección vacía, un índice único compuesto y documentos con tipos BSON Decimal128 y Long. MongoDB reportó validate exitoso en las cinco colecciones de ambos servidores. La restauración rechazó una base que ya tenía colecciones, el nombre de la base principal y una copia cuya huella SHA-256 se había alterado. El destino de la prueba de corrupción permaneció vacío. El backend también pasó la comprobación de tipos y sus 41 pruebas automatizadas.

El ensayo completo usó DPAPI. Se verificó por separado que el método CMS cifra con el certificado público y que la clave privada recupera los mismos bytes en Windows. La recuperación CMS entre dos hosts, la copia externa, la tarea con sesión cerrada y la política administrada de Atlas quedan por verificar en el entorno de operación.

## Entregables y evidencia

- [Respaldo](../../scripts/continuidad/Backup-PhantomMongo.ps1) · [Restauración](../../scripts/continuidad/Restore-PhantomMongo.ps1) · [Automatización](../../scripts/continuidad/Register-PhantomMongoBackup.ps1).
- [Resultado, ejecución del Programador y comprobaciones de negocio](evidencia/resultado.json) · [Manifiesto y SHA-256](evidencia/manifiesto.json).
- [Log del respaldo programado](evidencia/backup_20261203T064940619Z_4d376a00bf7d4048b602172678acc22e.jsonl) · [Log de restauración](evidencia/restore_20261203T064953698Z_311b3b6e9f724f61bf6e33f1c961e5a7.jsonl) · [Integridad antes y después](evidencia/integrity_20261203T064953698Z_311b3b6e9f724f61bf6e33f1c961e5a7.json) · [Prueba de cifrado CMS](evidencia/cms.json).
- [Plan de recuperación](RECUPERACION.md) · [Demostración y explicación del código](DEMOSTRACION.md).
