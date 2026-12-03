# Guía de Demostración para Sustentación — Phantom ERP (UTP Integrador II)

**Rama de demostración:** `final/release-candidate`  
**Regla de seguridad en vivo:** Todas las demostraciones se ejecutan en entorno local aislado con datos sintéticos; nunca se modifica MongoDB Atlas ni se muestran secretos en pantalla.

---

## 1. Preparación Rápida (1 minuto)

Ubicarse en el worktree de la versión candidata:

```powershell
cd "C:\Users\mathi\Downloads\sistema-de-inventario-cotización-y-ventas\.continuidad\release-candidate"
git status --short --branch
git rev-parse HEAD
```

---

## 2. Guion de Sustentación (6–8 minutos)

### Bloque 1 — Integración, Calidad y Transaccionalidad MongoDB (90 s)
1. Mostrar que `lint` y `build` pasan con 0 errores (`npm run lint`, `npm run build`).
2. Mostrar `reports/final/test-results.txt`: **58/58 pruebas aprobadas** sobre Replica Set local, incluyendo:
   - `p0-persistence.test.mjs`: detención real de MongoDB → `/api/health/live` responde `200`, `/api/health/ready` y `POST /api/products` responden `503` sin persistencia silenciosa en memoria, y recuperación automática al reiniciar MongoDB.
   - `p0-sales-inventory.test.mjs`: rechazo de doble línea (3 + 3 con stock 5), soporte `UND` vs `KG`, y **10 ventas simultáneas** que aprueban exactamente 2 y rechazan 8 dejando stock consistente en Kardex y MongoDB.
   - `p0-purchase-orders.test.mjs`: rechazo de 16 payloads inválidos (cantidades no numéricas, negativos, fechas/estados inválidos) y ciclo completo crear → editar → recibir.

### Bloque 2 — Seguridad OWASP ZAP y RBAC Multi-Rol (90 s)
1. Abrir el reporte original `reports/final/zap-report-final.html`. ZAP registró **52 endpoints**, cuatro métodos HTTP y **0 alertas altas, 0 medias**. Mostrar también los **36 errores internos, 3 advertencias y 1 fallo de red** en su JSON. Explicar que la finalización del análisis activo y el SHA evaluado en esa corrida no están verificados.
2. Explicar brevemente las dos alertas Altas detectadas al activar el escaneo sobre escritura y cómo se corrigieron en código real:
   - `40018` en `PUT /api/settings` (`website`) → `validateWebsiteUrl` (`new URL`, solo `http:`/`https:`).
   - `6` en `POST /api/customers` y `/suppliers` (`taxId`) → `validateTaxId` compatible con RUC/DNI/CE/Pasaporte.
3. Mostrar las **98/98 comprobaciones RBAC y BI** en `reports/final/rbac-matrix-final.json`. Presentar aparte la [revalidación pasiva](owasp-pasivo/resultado.html) ligada al SHA auditado.

### Bloque 3 — Monitoreo Operativo y Ciclo de Incidente (90 s)
1. Ejecutar en vivo (opcional, ~22 s) o mostrar `reports/final/incident-demo-evidence.json`:
   ```powershell
   node --import tsx scripts/monitoring/demo-incident-lifecycle.mjs
   ```
2. Recorrer las **7 etapas** del incidente `INC-2026-001`: detección (`health/ready` 503), notificación (`DB_DISCONNECTED`), clasificación SEV-1 (escritura rechazada con 503), diagnóstico (logs JSONL correlacionados por `X-Request-Id`), respuesta, recuperación (`22.12 s`) y cierre (`RESOLVED` + disponibilidad observada).

### Bloque 4 — Continuidad del Servicio (DRP) y Power BI (90 s)
1. Mostrar `reports/final/continuidad/resultado-continuidad.json` (o ejecutar `node scripts/continuidad/Demo-Continuidad.mjs`):
   - Respaldo cifrado `mongodump` + manifiesto SHA-256 + restauración verificada en **`10.81 s`** (5 colecciones, 5 documentos, 7 índices íntegros) y rechazo de copias corruptas o destinos ocupados.
   - Recalcar con honestidad técnica: metas **RPO ≤ 24 h** y **RTO ≤ 60 min** (recuperación ante desastres, no alta disponibilidad activa-activa).
2. Mostrar la verificación de endpoints Power BI (`/api/bi/*` en JSON y CSV con `x-api-key` y neutralización de CSV Formula Injection).
