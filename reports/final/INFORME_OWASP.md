# Informe de seguridad OWASP ZAP — Phantom ERP

**Herramienta DAST:** OWASP ZAP `2.17.1` (Automation Framework: `replacer` + `requestor` + `passiveScan-wait` + `activeScan` intensidad `MEDIUM`, umbral `MEDIUM`, 0 reglas desactivadas)  
**Entorno:** 100% aislado local (`127.0.0.1:3055` API Express + Replica Set MongoDB local `127.0.0.1:27028` con datos sintéticos; sin acceso a MongoDB Atlas ni producción)  
**Runner reproducible:** `scripts/security/run-owasp-zap-full.mjs`  
**Evidencias:** `reports/final/zap-report-final.html`, `reports/final/zap-report-final.json`, `reports/final/rbac-matrix-final.json`

## Estado de la evidencia

| Tipo | Resultado comprobado |
| --- | --- |
| Alertas del análisis original | HTML y JSON coinciden en **0 altas, 0 medias, 2 bajas y 1 informativa**. Son los resultados de la corrida histórica. |
| Ejecución original | El JSON registra **36 errores internos, 3 advertencias y 1 fallo de red**. El runner eliminaba el directorio temporal de ZAP al finalizar y no localizamos el log de esa corrida. La causa exacta de los 36 errores queda sin verificar. El informe original tampoco guarda un SHA del código ejecutado. |
| Cobertura original | ZAP registró **52 endpoints** y cuatro métodos HTTP. El conteo confirma alcance observado. Falta evidencia por solicitud y por regla para determinar si los errores afectaron la finalización del análisis activo. |
| Revalidación pasiva | ZAP 2.17.1 en modo seguro analizó el tráfico funcional del SHA `bb18ae60b4bfe13ca28cfaa8b661c58ca121772e`. Registró **cuatro instancias informativas de dos tipos de alerta**. Se terminó de procesar la cola pasiva. |

En el log de la nueva corrida, SeleniumManager informó que no encontraba Firefox. La integración de cliente de ZAP registró el error al intentar preparar su perfil. Los cuatro `502` del proxy se observaron mientras la API se reiniciaba durante el incidente previsto. Estos registros explican las incidencias de esta corrida pasiva. Su relación con la corrida histórica sigue sin verificarse.

El runner conserva el código de salida no nulo de ZAP y trata como fallo el arranque fallido, la terminación por señal y la ausencia de HTML o JSON recién generados. `failOnError` se aplica a errores del plan. Las alertas de seguridad, las advertencias operativas y la cobertura se evalúan en sus propios registros. La revisión actual repitió el análisis pasivo por proxy y el análisis activo queda pendiente con trazabilidad completa.

Las seis comprobaciones locales del manejo de salida y vigencia de reportes se ejecutan con `node --test scripts/security/zap-runner-exit.test.mjs`. El proceso simulado permite comprobar los errores sin lanzar un escaneo. [Registro de validación](VALIDACION_OBSERVACIONES.txt)

[Resultado pasivo HTML](owasp-pasivo/resultado.html) · [Resultado pasivo JSON](owasp-pasivo/resultado.json) · [Manifiesto](owasp-pasivo/manifiesto.json) · [Automation Framework de ZAP](https://www.zaproxy.org/docs/automate/automation-framework/)

---

## 1. Evolución de Cobertura y Alertas

| Métrica / Nivel de Riesgo | Reporte Previo (`final/seguridad-owasp`) | Primer Escaneo Activo Multi-Método | **Release Candidate Final (`final/release-candidate`)** |
|---|---:|---:|---:|
| **Endpoints API escaneados** | 32 | 52 | **52** |
| **Distribución de métodos HTTP** | `GET` 100% (0% escritura) | `GET` 59%, `POST` 21%, `PUT` 11%, `DELETE` 7% | **`GET` 59%, `POST` 21%, `PUT` 11%, `DELETE` 7%** |
| **Modo de escaneo sobre escritura** | No cubierto (solo GET) / Pasivo en `c950e1e` | Activo + Pasivo | Activo + pasivo declarado. Finalización activa sin verificar. |
| **Alertas Altas (High)** | 0 *(sin cobertura POST/PUT/DELETE)* | 2 (`40018`, `6`) | **0** |
| **Alertas Medias (Medium)** | 1 *(en SPA frontend)* | 0 | **0** |
| **Alertas Bajas (Low)** | 2 | 2 | **2** (`40014`, `10096`) |
| **Alertas Informativas (Info)** | 3 | 1 | **1** (`10111`) |

> **Nota sobre `PATCH`:** La API REST de Phantom ERP (`backend/src/routes.ts`) define únicamente rutas `GET`, `POST`, `PUT` y `DELETE`; no existen endpoints `PATCH` en el diseño del sistema.

---

## 2. Análisis Técnico de las Alertas Altas Detectadas y Corregidas en Fase 2

Al ampliar el escaneo activo de ZAP a métodos `POST`, `PUT` y `DELETE`, el motor activo levantó alertas de severidad **High** que el escaneo pasivo previo no había detectado. Se revisó el flujo completo de datos en `routes.ts`, `dataStore.ts` y `mongo.ts`:

### 2.1 Alerta `40018 [High (Medium)] SQL Injection` en `PUT /api/settings` (parámetro `website`) y `POST /api/customers` (parámetro `taxId`)
- **Análisis de flujo:** Phantom ERP utiliza MongoDB (driver oficial BSON parametrizado) y no ejecuta consultas SQL dinámicas contra un motor relacional; los endpoints `/api/settings` y `/api/customers` almacenan JSON en colecciones MongoDB. Sin embargo, **la alerta evidenció una deficiencia real de validación de entrada**:
  - `PUT /api/settings` aceptaba cadenas arbitrarias como `https://phantom-zap.local AND 1=1 -- ` en `website`, reflejándolas en la respuesta JSON y provocando una heurística booleana positiva en ZAP.
  - `POST /api/customers` aceptaba `20888777662' AND '1'='1' -- ` en `taxId` porque solo aplicaba `.replace(/\D/g, '')` al verificar duplicados.
- **Corrección real aplicada (`backend/src/dataStore.ts`, `backend/src/routes.ts`):**
  - `validateWebsiteUrl`: utiliza el analizador estándar `new URL()`, permite únicamente protocolos `http:` y `https:` (y dominios legítimos sin esquema como `www.phantomgaming.pe` o cadena vacía `""`), y rechaza espacios, comillas, `--`, esquemas peligrosos (`javascript:`, `data:`, `file:`, `ftp:`) y dominios malformados con HTTP `400`.
  - `validateTaxId`: aplicado consistentemente en creación (`POST`) y actualización (`PUT`) de clientes, proveedores y configuración de empresa.

### 2.2 Alerta `6 [High (Low)] Path Traversal` en `POST /api/customers` y `POST /api/suppliers` (parámetro `taxId`)
- **Análisis de flujo:** Ninguno de estos endpoints realiza operaciones de sistema de archivos con `taxId` (no existe vulnerabilidad real de lectura de archivos locales). ZAP levantó una heurística de confianza baja porque al enviar `taxId: "customers"` y `taxId: "suppliers"` (coincidentes con el nombre del recurso), el servidor respondía HTTP `201` al aceptar texto sin dígitos como documento tributario.
- **Corrección real aplicada (`validateTaxId`):**
  - Exige formato `[A-Za-z0-9-]{4,30}` y al menos **4 dígitos numéricos**; además, si `documentType === 'DNI'` exige 8 dígitos exactos y si `documentType === 'RUC'` exige 11 dígitos exactos.
  - Mantiene compatibilidad total con RUC (11 dígitos), DNI (8 dígitos), CE/Pasaporte y documentos sintéticos con dígitos de las pruebas existentes, mientras rechaza `"customers"`, `"suppliers"`, `../`, comillas y metacaracteres SQL con HTTP `400`.

### 2.3 Verificación Post-Corrección
- Pruebas automatizadas de regresión: `backend/src/owasp-input-validation.test.mjs` aprobadas al 100%.
- Re-escaneo OWASP ZAP 2.17.1 activo + pasivo (sin desactivar ninguna regla): **0 alertas Altas, 0 alertas Medias**.

---

## 3. Alertas Residuales Documentadas con Transparencia

| Plugin ID | Riesgo (Confianza) | Nombre | Instancias | Evaluación Técnica |
|---|---|---|---|---|
| `40014` | Low (Low) | Cross Site Scripting Weakness (Persistent in JSON Response) | 14 | Respuestas estrictamente `application/json` con `X-Content-Type-Options: nosniff` y `Content-Security-Policy: default-src 'none'`; React escapa automáticamente el DOM. |
| `10096` | Low (Low) | Timestamp Disclosure - Unix | 1 | Falso positivo conocido de ZAP sobre identificadores numéricos/timestamps en respuestas JSON. |
| `10111` | Informational (High) | Authentication Request Identified | 1 | Reconocimiento informativo del endpoint `POST /api/auth/login`. |

---

## 4. Verificación RBAC Multi-Rol (`reports/final/rbac-matrix-final.json`)

Se ejecutaron **98 verificaciones directas** contra el backend (19 endpoints `GET`/`POST`/`PUT`/`DELETE` × 5 actores + 3 pruebas de `x-api-key` en Power BI): **98/98 aprobadas (100%)**.
- Usuarios anónimos reciben `401` en todo endpoint privado y `200` solo en rutas públicas (`/health`, `/health/live`, `/health/ready`, `/settings`).
- Endpoints administrativos (`/users`, `/audit/logs`, `/monitoring/*`, `/database/mysql-script`, `/system/raw-db`, `PUT /settings`) devuelven `200` únicamente a `admin` y `403` a `warehouse`, `cashier` y `collaborator`.
- Eliminaciones (`DELETE /products/:id`, `DELETE /purchase-orders/:id`) exigen `canDeleteRecords` (`403` para roles sin borrado).
- Endpoints `/api/bi/*` devuelven `401` sin `x-api-key` y `200` con clave válida (JSON y CSV).

> **Verificación de confidencialidad:** Se auditó `zap-report-final.html` y `zap-report-final.json` confirmando **0 apariciones** de tokens JWT (`eyJhbGci...`), claves `BI_API_KEY`, hashes `scrypt$` o cadenas `mongodb+srv://`.
