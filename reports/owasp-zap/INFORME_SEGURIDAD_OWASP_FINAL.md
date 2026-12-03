# Informe Final de Seguridad OWASP ZAP y DevSecOps — Phantom ERP

**Proyecto:** Phantom ERP (Sistema de Inventario, Cotizaciones y Ventas) — Integrador II, Ingeniería de Sistemas (UTP)  
**Repositorio:** `MatiasCarmen/Sistemas-phantom`  
**Rama de trabajo:** `final/seguridad-owasp` (creada desde `main` en commit `fec0dac`, preservando cambios locales en `backend/src/mongo.ts` y `backend/src/server.ts`)  
**Herramienta DAST:** OWASP ZAP `2.17.1` (Automation Framework: `replacer` + `requestor` + `spider` + `passiveScan-wait` + `activeScan` + reportes `traditional-html` y `traditional-json`)  
**Entorno de prueba:** 100% local y aislado (`127.0.0.1:5175` SPA React + `127.0.0.1:3050` API Express + MongoDB local `127.0.0.1:27017` con bases temporales `phantom_erp_owasp_zap_initial` y `phantom_erp_owasp_zap_final`, eliminadas al finalizar). No se tocó MongoDB Atlas ni datos de producción.

---

## 1. Resumen Ejecutivo: OWASP ZAP Inicial vs. Final

**Dictamen:** **0 vulnerabilidades de nivel Alto (High)** en el reporte final de OWASP ZAP, sin ocultar alertas ni desactivar reglas de escaneo.

| Nivel de Riesgo (OWASP ZAP) | Inicial (Alertas / Instancias) | Final (Alertas / Instancias) | Evolución |
|---|---:|---:|---|
| **Alto (High)** | **0 / 0** | **0 / 0** | Cumple exigencia (0 Altas) |
| **Medio (Medium)** | **3 / 12** (`10038` x4, `10020` x4, `90003` x4) | **1 / 4** (`10055`: `CSP: style-src unsafe-inline`) | **-67% alertas / -67% instancias** |
| **Bajo (Low)** | **5 / 21** (`10037` x5, `10021` x10, `10096` x6) | **2 / 6** (`10096`: `Timestamp Disclosure` en JSON/JS) | **-60% alertas / -71% instancias** |
| **Informativo (Info)** | **3 / 8** (`10104` x3, `10027` x1, `10109` x4) | **3 / 8** (`10104` x3, `10027` x1, `10109` x4) | Sin cambio |
| **Total** | **11 alertas / 41 instancias** | **6 alertas / 18 instancias** | **-45% alertas / -56% instancias** |

> **Verificación de confidencialidad de reportes:** Se inspeccionaron todos los archivos HTML y JSON de `reports/owasp-zap/` confirmando ausencia total de tokens JWT (`Bearer` / `eyJ...`), contraseñas, hashes `scrypt$`, `BI_API_KEY` y cadenas `mongodb+srv`.

### Dependencias (`npm audit --omit=dev`)

| Severidad | Antes (`main`) | Después (`npm audit fix`) |
|---|---:|---:|
| **Crítica** | 1 (`proxy-addr`) | **0** |
| **Alta** | 4 (`body-parser`, `source-map-js`, `vite`, `ws`) | **0** |
| **Moderada** | 1 (`qs`) | 2 (`qs` transitiva en `express` 4.x) |
| **Baja** | 1 (`dompurify`) | **0** |

#### Riesgo residual de las 2 vulnerabilidades moderadas (`qs`)
- **Advisories pendientes:** `qs` (`2.2.5 - 6.16.0`), dependencia transitiva de `express@4.x`:
  1. `GHSA-4mjr-xmp4-gh2g` (*Denial of Service via Attacker Controlled `isBuffer`*, Moderada).
  2. `GHSA-6pq8-jhm2-2vcw` (*`qs.stringify` con `arrayFormat: 'comma'` lanza `TypeError` no capturado*, Moderada).
- **Evaluación de riesgo residual:** Impacto únicamente de disponibilidad (DoS), sin ejecución remota de código, fuga de datos ni evasión de autenticación. Phantom ERP **no** invoca `qs.stringify` con `arrayFormat: 'comma'`; todos los endpoints privados exigen JWT válido o `x-api-key`, el login cuenta con *rate limiting* y los cuerpos están limitados. Su remediación definitiva requiere migrar a `express@5.x` en una iteración separada con pruebas de compatibilidad.

---

## 2. Evidencias de Reportes Generados

- **Reporte Inicial ZAP (HTML):** `reports/owasp-zap/initial/zap-report-initial.html`
- **Reporte Inicial ZAP (JSON):** `reports/owasp-zap/initial/zap-report-initial.json`
- **Reporte Final ZAP (HTML):** `reports/owasp-zap/final/zap-report-final.html`
- **Reporte Final ZAP (JSON):** `reports/owasp-zap/final/zap-report-final.json`
- **Evidencia RBAC y Cobertura Inicial:** `reports/owasp-zap/initial/rbac-coverage-initial.json`
- **Evidencia RBAC y Cobertura Final:** `reports/owasp-zap/final/rbac-coverage-final.json`

---

## 3. Matriz de Vulnerabilidades (Inicial → Corrección → Evidencia)

| ID | Vulnerabilidad | Categoría OWASP | Severidad | Archivo Afectado | Causa Raíz | Solución Aplicada | Evidencia de Corrección |
|---|---|---|---|---|---|---|---|
| **V-01** | Exposición de dump SQL completo a usuarios no administradores (`GET /api/database/mysql-script`) | A01: Broken Access Control | **Alta** | `backend/src/routes.ts` | Ruta montada fuera de `/system` sin middleware `requireAdmin` | Se agregó `requireAdmin` al endpoint | `rbac-coverage-final.json`: `warehouse`, `cashier`, `collaborator` pasaron de `200` a `403`; `admin` mantiene `200`. Validado en `api-security.test.mjs`. |
| **V-02** | Carga de archivos sin permiso de inventario ni validación binaria (`POST /api/uploads/product-image`) | A01 / A04: Access Control & Insecure Upload | **Alta** | `backend/src/routes.ts` | Endpoint declarado antes del middleware global de autenticación/auditoría, sin `requirePermission('canManageInventory')` ni validación de *magic bytes* | Se reubicó tras middlewares globales, se exigió `canManageInventory`, se validaron *magic bytes* (JPEG/PNG/WEBP/GIF) y contención de ruta (`assetsDir`) | `rbac-coverage-final.json`: `cashier`/`collaborator` reciben `403`. `api-security.test.mjs`: payload falso con cabecera PNG rechazado con `400`. |
| **V-03** | Dependencias con CVEs Críticos y Altos (`proxy-addr`, `body-parser`, `vite`, `ws`, `source-map-js`, `dompurify`) | A06: Vulnerable & Outdated Components | **Crítica / Alta** | `package-lock.json` | Árbol de dependencias desactualizado en `main` | Ejecución controlada de `npm audit fix` y validación de build/lint/tests | `npm audit`: **0 críticas, 0 altas**; `vite` actualizado a `6.4.6`; `npm run build` y `43/43` tests pasan. |
| **V-04** | Eliminación de órdenes de compra sin permiso de borrado (`DELETE /api/purchase-orders/:id`) | A01: Broken Access Control | **Media / Alta** | `backend/src/routes.ts` | Solo exigía `canManageInventory`, omitiendo `canDeleteRecords` | Se agregó `requirePermission('canDeleteRecords')` | `rbac-coverage-final.json`: `warehouse` (`canDeleteRecords: false`) pasó de `400` a `403`. |
| **V-05** | Consulta de estado de BD accesible a cualquier usuario autenticado (`GET /api/database/status`) | A01: Broken Access Control | **Media** | `backend/src/routes.ts` | Sin verificación de permiso administrativo/configuración | Se agregó `requirePermission('canManageSettings')` | `rbac-coverage-final.json`: `warehouse`/`cashier`/`collaborator` reciben `403`; `admin` recibe `200`. |
| **V-06** | Ausencia de `Content-Security-Policy` (ZAP `10038`) y `X-Frame-Options` (ZAP `10020`) | A05: Security Misconfiguration | **Media** | `backend/src/app.ts`, `frontend/vite.config.ts` | Ni Express ni Vite emitían cabeceras defensivas CSP/Anti-Clickjacking | Se añadieron CSP, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, COOP, CORP y `Cache-Control: no-store` en `/api` | Reporte final ZAP: alertas `10038` y `10020` **eliminadas** en backend y frontend. |
| **V-07** | Recurso externo sin Subresource Integrity (ZAP `90003`) | A08: Software & Data Integrity | **Media** | `frontend/index.html` | Hoja CSS dinámica de Google Fonts cargada externamente sin atributo `integrity` | Se retiraron las referencias externas dinámicas de Google Fonts usando pila tipográfica local/sistema | Reporte final ZAP: alerta `90003` **eliminada** (0 instancias). |
| **V-08** | Fuga de tecnología vía `X-Powered-By: Express` (ZAP `10037`) y ausencia de `X-Content-Type-Options` (ZAP `10021`) | A05: Security Misconfiguration | **Baja** | `backend/src/app.ts`, `frontend/vite.config.ts` | Express habilita `X-Powered-By` por defecto y faltaba `nosniff` | Se aplicó `app.disable('x-powered-by')` y `X-Content-Type-Options: nosniff` | Reporte final ZAP: alertas `10037` y `10021` **eliminadas** en ambos sitios. |
| **V-09** | Riesgo de Mass Assignment y validación numérica insuficiente en `POST/PUT` | A04: Insecure Design | **Media** | `backend/src/routes.ts` | `PUT` pasaba `req.body` directo a `DataStore` y `POST /products` aceptaba negativos/NaN; `PUT /quotes/:id` no recalculaba totales si cambiaban `items` | Se aplicó lista blanca `pickAllowedFields`, validación numérica finita no negativa y recálculo server-side en `PUT /quotes/:id` | `api-security.test.mjs`: `POST /products` con `costPrice: -10` devuelve `400`. |
| **V-10** | Escape incompleto en exportaciones SQL y falta de mitigación CSV Formula Injection | A03: Injection | **Media** | `backend/src/routes.ts`, `backend/src/biRoutes.ts` | Interpolación parcial en dumps SQL y celdas CSV que inician con `=`, `+`, `-`, `@` sin neutralizar | Se implementaron `escapeSqlLiteral`, `escapeMySqlLiteral`, retiro de `DEFAULT '123456'` en DDL y prefijo defensivo en `escapeCsvCell` | Revisión de código + `bi-routes.test.mjs` (todos los tests CSV/JSON pasan). |
| **V-11** | Manejo de errores con posible fuga interna y CORS sin `Vary: Origin` | A05: Security Misconfiguration | **Baja / Media** | `backend/src/middlewares/errorHandler.ts`, `backend/src/app.ts`, `backend/src/biRoutes.ts` | Errores 500 devolvían `err.message`, 404 reflejaba `req.originalUrl`, CORS emitía `Access-Control-Allow-Origin` sin `Origin` | Mensajes genéricos en 500/404, manejo explícito de JSON malformado (400), `Vary: Origin` y emisión CORS estricta | `api-security.test.mjs` y ZAP final sin fugas de error ni alertas CORS. |

### Alertas Residuales en ZAP Final (Documentadas con Transparencia)

- **`CSP: style-src unsafe-inline` (Media, ZAP `10055`, Frontend):** Requerida por los estilos en línea generados dinámicamente por React, Tailwind y Framer Motion/Motion en la SPA. No se desactivó la regla de ZAP.
- **`Timestamp Disclosure - Unix` (Baja, ZAP `10096`):** Falsos positivos conocidos de ZAP sobre números/IDs en respuestas JSON (`/api/products`) y en el bundle minificado JS.
- **`User Agent Fuzzer`, `Modern Web Application`, `Suspicious Comments` (Informativas):** Notas informativas estándar de reconocimiento pasivo en aplicaciones React/Express.

---

## 4. Cobertura del Escaneo y Verificación RBAC desde Backend

- **URLs escaneadas por OWASP ZAP:** 64 URLs en fase inicial y 61 URLs en fase final.
  - **Justificación exacta de la diferencia (`64 → 61`, `-3 URLs`):** Ambos planes (`initial` y `final`) ejecutaron exactamente los mismos **23 endpoints semilla** en `requestor` (SPA raíz + 19 endpoints `/api/*` + 3 endpoints `/api/bi/*`). La diferencia de exactamente 3 URLs corresponde exclusivamente a las **3 etiquetas `<link>` externas de Google Fonts** (`https://fonts.googleapis.com`, `https://fonts.gstatic.com` y `https://fonts.googleapis.com/css2?...`) eliminadas de `frontend/index.html` para corregir la alerta Media `90003` (*Sub Resource Integrity Attribute Missing*). **No se perdió cobertura de ningún endpoint de la API, Power BI ni recurso propio de la SPA.**
  - SPA React (`http://127.0.0.1:5175/` y sus assets compilados).
  - Rutas públicas (`/api/health`, `/api/settings`).
  - Rutas autenticadas vía JWT Bearer inyectado con ZAP `replacer` (`/api/auth/me`, `/api/dashboard/stats`, `/api/products`, `/api/categories`, `/api/stores`, `/api/store-stock`, `/api/inventory/movements`, `/api/stock-transfers/suggestions`, `/api/purchase-orders`, `/api/purchase-orders/suggestions`, `/api/suppliers`, `/api/customers`, `/api/quotes`, `/api/sales`, `/api/users`, `/api/audit/logs`, `/api/database/status`).
  - Rutas Power BI autenticadas vía `x-api-key` (`/api/bi/fact_ventas`, `/api/bi/dim_productos`, `/api/bi/fact_kardex`).
- **Control de acceso por roles verificado directamente contra el backend (25 endpoints × 5 actores: `anonymous`, `admin`, `warehouse`, `cashier`, `collaborator`):**
  - Todo endpoint privado devuelve `401` a usuarios anónimos.
  - Endpoints administrativos (`/api/users`, `/api/audit/logs`, `/api/system/raw-db`, `/api/system/sql-export`, `/api/database/mysql-script`, `/api/database/status`) devuelven `200` solo a `admin` y `403` a `warehouse`, `cashier` y `collaborator`.
  - Endpoints de inventario (`/api/inventory/movements`, `/api/uploads/product-image`) permiten `admin` y `warehouse`, y bloquean con `403` a `cashier` y `collaborator`.
  - Endpoints comerciales (`/api/quotes`, `/api/sales`) permiten `admin`, `cashier` y `collaborator`, y bloquean con `403` a `warehouse`.
  - Eliminaciones (`DELETE /api/products/:id`, `DELETE /api/purchase-orders/:id`) exigen explícitamente `canDeleteRecords` (`403` para roles sin permiso de borrado).
  - Endpoints Power BI (`/api/bi/*`) exigen `x-api-key` válido (`401` sin clave, `200` con clave válida).

---

## 5. Resultados de Pruebas Automatizadas, Lint y Build

Ejecutadas tras las correcciones contra MongoDB local aislado (`mongodb://127.0.0.1:27017`):

- **`npm test`:** **43/43 pruebas aprobadas (0 fallos, 0 omitidas)** en `9.66 s` (incluye las 41 pruebas existentes + 2 nuevas pruebas de cabeceras HTTP de seguridad, CORS estricto, RBAC y validación de carga/productos).
- **`npm run lint`:** `frontend` (`tsc --noEmit`) y `backend` (`tsc --noEmit`) **aprobados sin errores**.
- **`npm run build`:** `backend` (`esbuild`) y `frontend` (`tsc && vite build` con `vite v6.4.6`) **aprobados sin errores**.

---

## 6. Guion Breve para Sustentación Universitaria (2–3 minutos)

1. **Contexto y aislamiento (20 s):**  
   *"Para garantizar seguridad real en Phantom ERP sin comprometer datos de producción, creamos la rama independiente `final/seguridad-owasp` y levantamos un entorno de pruebas 100% aislado con MongoDB local temporal, backend Express/TypeScript y el frontend React compilado."*
2. **Metodología DAST + Auditoría de Código (30 s):**  
   *"Ejecutamos OWASP ZAP 2.17.1 mediante Automation Framework cubriendo tanto la SPA React como los endpoints REST autenticados con JWT y los endpoints de Power BI con `x-api-key`. En paralelo, probamos una matriz RBAC directa contra el backend con 4 roles distintos (`admin`, `warehouse`, `cashier`, `collaborator`) y auditamos dependencias con `npm audit`."*
3. **Hallazgos reales corregidos (50 s):**  
   *"Detectamos y corregimos brechas concretas: primero, control de acceso en backend (`GET /api/database/mysql-script`, `GET /api/database/status`, `POST /api/uploads/product-image` y `DELETE /api/purchase-orders/:id`), asegurando respuestas HTTP 403 cuando falta el permiso; segundo, validación de archivos por magic bytes y prevención de mass assignment; tercero, endurecimiento HTTP con CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, eliminación de `X-Powered-By`, CORS estricto con `Vary: Origin` y mitigación de CSV Formula Injection en Power BI; y cuarto, actualización de dependencias con `npm audit fix` eliminando todas las vulnerabilidades críticas y altas."*
4. **Resultados verificables (30 s):**  
   *"Al repetir el escaneo con OWASP ZAP sin desactivar ninguna regla, obtuvimos **0 vulnerabilidades de nivel Alto**, reduciendo las alertas medias de 3 a 1 (solo `style-src unsafe-inline` propia de React/Tailwind) y eliminando las fugas de cabeceras en backend. Además, las **43 pruebas automatizadas**, el `lint` y el `build` pasan al 100%, demostrando seguridad verificable sin romper ninguna funcionalidad."*
