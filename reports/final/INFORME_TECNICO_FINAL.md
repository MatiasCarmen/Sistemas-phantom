# Informe Técnico Final — Phantom ERP (Release Candidate)

**Proyecto:** Phantom ERP — Sistema de Inventario, Cotizaciones y Ventas (Integrador II, UTP)  
**Repositorio:** `https://github.com/MatiasCarmen/Sistemas-phantom`  
**Rama candidata definitiva:** `final/release-candidate` (creada desde `final/entrega-integrada` commit `c950e1e380969b8f1842d8c77d9f6c30050fd5dd`, preservando intactas `final/entrega-integrada` y `work/entrega-en-curso-preservada` `3c64d47ad76b510dc324c694279798976efd3c6b`)  
**Fecha de consolidación:** 3 de diciembre de 2026

---

## 1. Resumen Ejecutivo

La versión candidata definitiva (`final/release-candidate`) consolida sobre la base transaccional de Codex (`c950e1e`) las mejoras selectivas de seguridad DAST, observabilidad, validación de dominio y cobertura de pruebas automatizadas. Todas las pruebas se ejecutaron en entornos locales 100% aislados con MongoDB Community 9.0.4 (Replica Set local de un miembro) y datos sintéticos, sin modificar MongoDB Atlas ni exponer credenciales.

### Resultados Clave Verificados

La [matriz oficial de trazabilidad](TRAZABILIDAD_FINAL.md) conserva la numeración del Product Backlog APF3 y registra las comprobaciones pendientes.

La [validación del cierre de observaciones](VALIDACION_OBSERVACIONES.txt) conserva las **59/59 pruebas aprobadas**, lint y build con salida `0`, más seis comprobaciones del runner de ZAP con un proceso simulado.

| Dimensión | Resultado Verificado | Evidencia |
|---|---|---|
| **Pruebas automatizadas (`npm test`)** | **58/58 aprobadas (0 fallos)** en `26.49 s` sobre Replica Set local | `reports/final/test-results.txt` |
| **Lint TypeScript (`npm run lint`)** | **0 errores** (`frontend` + `backend`) | Ejecución `tsc --noEmit` |
| **Build de producción (`npm run build`)** | **0 errores** (`backend` esbuild `248.6 kB`, `frontend` Vite `6.4.6`) | Ejecución `npm run build` |
| **OWASP ZAP 2.17.1** | El original muestra **0 altas, 0 medias**, 2 bajas, 1 informativa y **52 endpoints**. El análisis activo conserva una observación sobre los errores de ejecución y el SHA. | [Informe OWASP y revalidación pasiva](INFORME_OWASP.md) |
| **Control de acceso RBAC + Power BI** | **98/98 verificaciones aprobadas** (5 actores: `anonymous`, `admin`, `warehouse`, `cashier`, `collaborator` + `x-api-key`) | `reports/final/rbac-matrix-final.json` |
| **Gestión de incidentes (7 etapas)** | Ciclo completo (`INC-2026-001`) ejecutado y recuperado en **`22.12 s`** en Replica Set aislado | `reports/final/incident-demo-evidence.json`, `REGISTRO_INCIDENTES.md` |
| **Continuidad (Respaldo y Restauración)** | Recuperación verificada en **`10.81 s`**, 5 colecciones / 5 documentos / 7 índices íntegros (SHA-256) | `reports/final/continuidad/resultado-continuidad.json` |

---

## 2. Consolidación Selectiva Realizada

1. **Preservación de la persistencia transaccional de Codex (`c950e1e`):**
   - Se mantiene íntegro el motor transaccional en `backend/src/mongo.ts` (`session.withTransaction`, `readConcern: 'snapshot'`, `writeConcern: 'majority'`, control de concurrencia optimista por `writeRevision` y registro atómico de `audit_logs` dentro de la misma transacción) y el aislamiento por solicitud mediante `AsyncLocalStorage` en `backend/src/dataStore.ts` y `backend/src/routes.ts`.
   - No se reemplazaron las transacciones MongoDB por rollback manual en standalone; se prioriza Replica Set / MongoDB Atlas.
2. **Diferenciación Liveness vs. Readiness (`backend/src/routes.ts`, `backend/src/mongo.ts`):**
   - `GET /api/health/live` devuelve HTTP `200` mientras el proceso API está activo.
   - `GET /api/health/ready` ejecuta `ping` real a MongoDB y devuelve HTTP `200` (`ready`) o HTTP `503` (`not_ready`).
   - `GET /api/health` expone `liveness`, `readiness`, `availabilityStatus`, latencia de BD y uso de memoria, devolviendo HTTP `503` cuando MongoDB no está disponible.
   - `pingMongoDatabase()` detecta reconexiones reales de MongoDB inmediatamente cuando el cliente sigue abierto y mantiene `manuallyClosed` para cierres explícitos.
3. **Validación de dominio en Ventas, Inventario y Órdenes de Compra:**
   - Soporte de unidades de medida discretas (`UND`, `PZA`, `CAJA`, etc., solo enteros) y fraccionarias (`KG`, `G`, `L`, `M`, etc., hasta 3 decimales) con límites finitos (`1..1,000,000`) mediante `validateQuantityForUnit`.
   - Agrupación de cantidades por producto y almacén (`validateSaleStock`) antes de descontar inventario, tanto en ventas directas como en conversión de cotizaciones.
   - Endurecimiento de `POST/PUT /api/purchase-orders` y `POST /api/purchase-orders/:id/receive`: validación estricta de fechas ISO, cantidades, costos, impuestos, rechazo de transición directa a `RECEIVED` vía `PUT`, rechazo de edición/doble recepción de órdenes cerradas y validación de ítems de recepción (`sellingPrice`, `minStock`).
4. **Corrección real de alertas OWASP ZAP en escaneo activo (`PUT /api/settings`, `POST/PUT /api/customers`, `POST/PUT /api/suppliers`):**
   - `validateWebsiteUrl`: valida URLs con el parser nativo `new URL()`, permitiendo solo `http:` y `https:` (y dominios sin esquema como `www.phantomgaming.pe` o cadena vacía) y rechazando espacios, comillas, esquemas peligrosos (`javascript:`, `data:`, `file:`) y payloads SQLi.
   - `validateTaxId`: exige formato `[A-Za-z0-9-]{4,30}` con al menos 4 dígitos válidos (y longitud exacta de 8 dígitos para `DNI` y 11 para `RUC`), rechazando payloads de Path Traversal (`customers`, `suppliers`, `../`) y SQLi sin romper documentos reales de negocio.
5. **Observabilidad de disponibilidad y recuperación (`backend/src/monitoring/metrics.ts`):**
   - Métricas reales de disponibilidad observada (`observedAvailabilityPercent`, sondas totales/exitosas/fallidas, conteo de caídas, timestamps de caída y recuperación) y registro de transiciones de alerta `TRIGGERED` → `RESOLVED`.
6. **Pruebas automatizadas adicionales (+9 pruebas sobre `c950e1e`, total 58/58):**
   - `backend/src/p0-persistence.test.mjs`
   - `backend/src/p0-sales-inventory.test.mjs`
   - `backend/src/p0-purchase-orders.test.mjs`
   - `backend/src/owasp-input-validation.test.mjs`

---

## 3. Compatibilidad con MongoDB Atlas y Límites Declarados

- **MongoDB Atlas:** Compatible de forma nativa con URIs `mongodb+srv://`, `readConcern: 'snapshot'`, `writeConcern: 'majority'` y transacciones multi-documento de Replica Set. No se modificó Atlas ni se accedió a datos de producción durante las pruebas.
- **Continuidad vs. Alta Disponibilidad:** El mecanismo implementado en `scripts/continuidad/` corresponde a **recuperación ante desastres mediante respaldos cifrados y verificados** (RPO ≤ 24 h, RTO ≤ 60 min; 10.81 s medidos en laboratorio con datos sintéticos). No se declara alta disponibilidad (HA) activa-activa.
