# Informe de Continuidad del Servicio (DRP) — Phantom ERP

**Rama:** `final/release-candidate`  
**Scripts preservados:** `scripts/continuidad/{Backup-PhantomMongo.ps1, Restore-PhantomMongo.ps1, Register-PhantomMongoBackup.ps1, Save-PhantomMongoConnection.ps1, Common.ps1, Demo-Continuidad.mjs, verify-mongo.mjs}`  
**Evidencia verificada en `final/release-candidate`:** `reports/final/continuidad/{resultado-continuidad.json, manifiesto-continuidad.json, integridad-continuidad.json}`  
**Evidencia histórica con Programador de Tareas de Windows:** `reports/continuidad/evidencia/resultado.json` y `reports/entrega-integrada/resultado-continuidad.json`

---

## 1. Alcance y Declaración Honesta de Arquitectura

El mecanismo implementado corresponde a un **Plan de Recuperación ante Desastres (DRP) basado en respaldos lógicos cifrados (`mongodump` / `mongorestore`) con verificación criptográfica SHA-256 y automatización mediante Programador de Tareas de Windows**.

> **Importante:** Este mecanismo **no** constituye alta disponibilidad (HA) sin interrupción; ante una caída del nodo de base de datos existe una ventana de indisponibilidad hasta completar la restauración o conmutación del servicio.

---

## 2. Objetivos Operativos (RPO / RTO)

| Objetivo | Meta Declarada | Resultado Medido en Laboratorio Sintético (`final/release-candidate`) | Condiciones para Producción |
|---|---|---|---|
| **RPO** | **≤ 24 horas** | `2.825 s` de antigüedad del punto restaurado (1 escritura sintética posterior al corte quedó fuera, comportamiento esperado de backup puntual) | Ejecución exitosa del respaldo diario programado y verificación de copia externa. |
| **RTO** | **≤ 60 minutos** | **`10.813 s`** (`10,813 ms`) desde el corte hasta respuesta HTTP `200` en `/api/health` y `/api/bi/dim_productos` | Volumen real de datos, ancho de banda de red, disponibilidad de destino aislado y acceso a claves de descifrado. |

El RPO fija cuánto historial se acepta perder. El RTO fija el plazo aceptado para recuperar el servicio. La auditoría de `bb18ae60b4bfe13ca28cfaa8b661c58ca121772e` repitió el ensayo con datos sintéticos. Midió **5,168 s** de recuperación y reportó **1,889 s** de antigüedad del punto recuperado. Quedó fuera una escritura sintética posterior al punto de copia. Las dos corridas validan el procedimiento para el volumen del laboratorio. El cumplimiento de las metas operativas requiere medición con volumen y condiciones representativas.

---

## 3. Resultados Reales de la Verificación en `final/release-candidate`

Ejecución de `node scripts/continuidad/Demo-Continuidad.mjs` (corrida `6b21c49bf7e5`, MongoDB Community `9.0.4`, Database Tools `100.20.1`):

- **Antes del incidente:** `/api/health` → `200`, `/api/bi/dim_productos` → `200` (`productRows: 2`, `markerFound: true`).
- **Durante la caída:** API inaccesible (`httpUnavailable: true`) y MongoDB origen detenido (`sourceMongoUnavailable: true`).
- **Después de la restauración:** `/api/health` → `200`, `/api/bi/dim_productos` → `200` (`productRows: 2`, `markerFound: true`) en **`10,813 ms`**.
- **Integridad verificada:** 5 colecciones (`bson_probe`, `empty_probe`, `products`, `store_stock`, `stores`), 5 documentos y 7 índices validados con `validate: true` en origen y destino; huella SHA-256 del paquete publicado verificada (`publishedArchiveHashMatches: true`).
- **Controles de seguridad de restauración confirmados:**
  - Destino ocupado rechazado (`occupiedDestinationRejected: true`).
  - Sobrescritura de base principal rechazada (`principalNameRejected: true`).
  - Archivo corrupto con SHA-256 alterado rechazado (`corruptArchiveRejected: true`), dejando el destino vacío (`corruptTargetRemainedEmpty: true`).
  - La restauración integral de laboratorio usó DPAPI. El descifrado CMS AES-256 se probó por separado en el mismo equipo.

---

## 4. Compatibilidad con MongoDB Atlas

La compatibilidad de `mongodb+srv://` y de las transacciones `snapshot`/`majority` se verificó en el código. La ejecución usó MongoDB Community local con datos sintéticos. En Atlas quedan por verificar acceso de red, permisos, política de snapshots y restauración en un destino aislado.

## 5. Límites operativos comprobados y pendientes

| Control | Evidencia y alcance |
| --- | --- |
| Programador de tareas | Se confirmó la ejecución histórica en Windows con disparador diario y `LastTaskResult = 0`. La tarea del laboratorio se deshabilitó al concluir. Queda pendiente comprobar la cuenta de servicio con sesión cerrada en el entorno operativo. |
| DPAPI | La recuperación depende del perfil y las claves de la cuenta de Windows original. La copia del archivo cifrado por sí sola es insuficiente ante pérdida del equipo. |
| CMS y copia externa | Se comprobó el descifrado local con la clave privada autorizada. Queda pendiente recuperar un paquete de la copia externa desde otro host, con el PFX y su contraseña custodiados por separado. |
| Atlas y disponibilidad | El ensayo comprobó recuperación por restauración tras una interrupción. La disponibilidad del servicio durante una caída y los tiempos efectivos de Atlas requieren evidencias de su propia topología y política de copias. |

[Procedimiento de recuperación, custodia CMS y Programador de tareas](../continuidad/RECUPERACION.md)
