# Registro de Incidentes — Demostración de Ciclo Completo (`INC-2026-001`)

**Script reproducible:** `scripts/monitoring/demo-incident-lifecycle.mjs`  
**Evidencia JSON generada:** `reports/final/incident-demo-evidence.json`  
**Entorno:** Replica Set MongoDB local aislado (`rsIncidentDemo`, puerto `27030`, datos sintéticos)  
**Duración total de recuperación observada:** `22,115 ms` (`22.12 s`)

---

## Ficha del Incidente `INC-2026-001`

| Campo | Valor |
|---|---|
| **ID del Incidente** | `INC-2026-001` |
| **Severidad** | **SEV-1 (Crítico)** — Indisponibilidad total de persistencia transaccional |
| **Servicio afectado** | Phantom ERP API (`phantom-erp-backend`) / Persistencia MongoDB |
| **Inicio (UTC)** | `2026-12-03T17:46:18.908Z` |
| **Recuperación (UTC)** | `2026-12-03T17:46:40.669Z` |
| **Estado final** | **Cerrado** — Alerta `DB_DISCONNECTED` resuelta (`RESOLVED`), persistencia operativa verificada |

---

## Cronología Verificada (7 Etapas)

| Etapa | Timestamp (UTC) | Evidencia Real Observada |
|---|---|---|
| **0. Línea base** | `17:46:18.570Z` | `/api/health` → `200 ok`, `/api/health/ready` → `200 ready`, latencia MongoDB `1.60 ms`. |
| **1. Detección** | `17:46:28.990Z` | Al detener el nodo Replica Set: `/api/health/live` mantiene `200`, mientras `/api/health/ready` y `/api/health` responden **`503`** (`availabilityStatus: CRITICAL`, `database: down`). |
| **2. Notificación** | `17:46:34.003Z` | `GET /api/monitoring/alerts` expone alertas activas **`DB_DISCONNECTED`** (`ERROR`) y **`HIGH_LATENCY_P95`** (`ERROR`, `5016.27 ms > 1500 ms`). |
| **3. Clasificación** | `17:46:39.060Z` | Clasificado como **SEV-1**: intento `POST /api/products` (`X-Request-Id: inc-impact-write-001`) rechazado limpiamente con **HTTP `503`** sin persistencia silenciosa en memoria ni corrupción de estado. |
| **4. Diagnóstico** | `17:46:39.063Z` | Logs estructurados JSONL (`level=ERROR`) correlacionan `inc-impact-write-001` con eventos `db.mongo.persistence_failed`, `db.mongo.heartbeat_failed`, `db.mongo.ping_failed`, `http.request.server_error` (`statusCode: 503`, `durationMs: 5045.42`). |
| **5. Respuesta** | `17:46:39.063Z` | Ejecución del runbook operativo: reinicio del nodo Replica Set MongoDB (`rsIncidentDemo`) sobre el mismo `dbpath`. |
| **6. Recuperación** | `17:46:40.822Z` | Reconexión automática confirmada en `22.12 s`: `/api/health/ready` vuelve a **HTTP `200`** (`database: up`, latencia `13.32 ms`) y una nueva escritura `POST /api/products` (`inc-recover-write-001`) se confirma con **HTTP `201`**. |
| **7. Cierre** | `17:46:40.842Z` | Transición registrada `DB_DISCONNECTED`: `TRIGGERED` (`17:46:18.908Z`) → `RESOLVED` (`17:46:40.669Z`). Métricas registran `downtimeEventsCount: 1` y `observedAvailabilityPercent: 13.46%` sobre las sondas de la ventana de prueba. *(Nota transparente: las alertas acumuladas `HIGH_5XX_ERROR_RATE` y `HIGH_LATENCY_P95` permanecen reflejando el impacto del incidente en el contador del proceso hasta normalizarse el tráfico o reiniciar la ventana).* |
