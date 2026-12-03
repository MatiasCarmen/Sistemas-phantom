# Informe de Monitoreo Operativo — Phantom ERP

**Rama:** `final/release-candidate` | **Componentes:** `backend/src/monitoring/{logger.ts,metrics.ts,requestMonitor.ts}`, `backend/src/mongo.ts`, `backend/src/routes.ts`

---

## 1. Arquitectura de Observabilidad Implementada

1. **Correlación de solicitudes (`requestMonitor.ts`):**
   - Cada petición HTTP recibe un identificador único `X-Request-Id` (UUID v4 o propagado si cumple `/^[a-zA-Z0-9._-]{8,64}$/`), devuelto en la cabecera de respuesta y registrado en todos los logs asociados.
   - Mide latencia real con `process.hrtime.bigint()` y clasifica automáticamente eventos en `INFO` (`http.request.completed`), `WARN` (`http.request.slow`, `http.request.rejected` para 401/403/429) y `ERROR` (`http.request.server_error` para 5xx, `http.request.critical_latency`).
2. **Logs estructurados JSONL con sanitización y rotación (`logger.ts`):**
   - Niveles `INFO`, `WARN` y `ERROR` persistidos en formato JSONL (`backend/logs/phantom-erp.log`).
   - Rotación automática por tamaño (`LOG_MAX_BYTES`, por defecto `5 MB`) y retención de archivos históricos (`LOG_MAX_FILES`, por defecto `5`).
   - Redacción automática de secretos y PII: contraseñas, tokens `Bearer`, JWT (`eyJ...`), hashes `scrypt$`, `x-api-key`, URIs `mongodb(+srv)://`, correos, teléfonos, RUC/DNI y direcciones (`[REDACTADO]`).
3. **Sondas de salud diferenciadas (`routes.ts`, `mongo.ts`):**
   - `GET /api/health/live` *(público)*: **Liveness** — responde HTTP `200` mientras el proceso Node.js esté vivo, incluso si MongoDB se encuentra caído.
   - `GET /api/health/ready` *(público)*: **Readiness** — ejecuta `ping` real contra MongoDB; responde HTTP `200` (`ready`) o HTTP `503` (`not_ready`).
   - `GET /api/health` *(público)*: estado combinado (`ok` 200 / `degraded` 503), exponiendo `liveness`, `readiness`, `availabilityStatus`, `databaseLatencyMs`, `uptimeSeconds` y `memoryRssMb`.
   - Sonda proactiva periódica en `server.ts` (`HEALTH_CHECK_INTERVAL_MS`, por defecto `30 s`) más listeners nativos del driver MongoDB (`topologyClosed`, `serverHeartbeatFailed`, `serverHeartbeatSucceeded`).
4. **Métricas reales y disponibilidad observada (`metrics.ts`):**
   - **HTTP:** `totalRequests`, desglose `2xx/3xx/4xx/5xx`, `errorRate5xxPercent`, `errorRate4xxPercent`, latencia `avg`, `p95`, `max` y conteo de solicitudes lentas.
   - **Disponibilidad observada (`availability`):** `observedAvailabilityPercent`, `totalProbes`, `successfulProbes`, `failedProbes`, `downtimeEventsCount`, `lastDowntimeAt`, `lastRecoveryAt`.
   - **Seguridad:** éxitos/fallos de login, bloqueos `429` y rechazos `403` acumulados y en ventana móvil de 5 minutos.
   - **Base de datos:** `connected`, `lastPingMs`, `errorCount`.
   - **Operaciones de negocio:** ventas creadas/anuladas, ajustes de stock, transferencias, recepciones de OC y cambios de usuarios.
   - **Alertas e historial:** `activeAlerts` y `recentAlertEvents` con transiciones `TRIGGERED` → `RESOLVED` y emisión de logs `monitoring.alert.triggered` / `monitoring.alert.resolved`.

---

## 2. Umbrales Documentados (`MONITORING_THRESHOLDS`)

| Métrica | Umbral Preventivo (`WARN`) | Umbral Crítico (`ERROR`) | Código de Alerta |
|---|---:|---:|---|
| Conectividad MongoDB (`database.connected`) | — | `false` | `DB_DISCONNECTED` |
| Latencia p95 (`http.p95ResponseTimeMs`) | ≥ `500 ms` | ≥ `1500 ms` | `ELEVATED_LATENCY_P95` / `HIGH_LATENCY_P95` |
| Tasa HTTP 5xx (`http.errorRate5xxPercent`, mín. 10 req) | ≥ `2%` | ≥ `5%` | `ELEVATED_5XX_ERROR_RATE` / `HIGH_5XX_ERROR_RATE` |
| Fallos de autenticación en 5 min | ≥ `5` | — | `AUTH_FAILURE_BURST` |
| Accesos denegados HTTP 403 en 5 min | ≥ `5` | — | `ACCESS_DENIED_BURST` |
| Bloqueos rate limit HTTP 429 en 5 min | ≥ `3` | — | `LOGIN_RATE_LIMIT_BURST` |

---

## 3. Protección de Endpoints de Monitoreo

Verificado en `reports/final/rbac-matrix-final.json` y `backend/src/monitoring.test.mjs`:
- `GET /api/monitoring/metrics`: exige permiso `canManageSettings` (`401` anónimo, `403` warehouse/cashier/collaborator, `200` admin).
- `GET /api/monitoring/alerts`: exige permiso `canManageSettings` (`401` anónimo, `403` no-admin, `200` admin).
- `GET /api/monitoring/logs`: exige rol `admin` (`requireAdmin`), devuelve entradas ya redactadas con soporte de filtro por `level`, `event`, `requestId` y `limit`.
