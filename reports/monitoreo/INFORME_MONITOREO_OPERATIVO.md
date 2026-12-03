# Informe Técnico de Monitoreo Operativo y Gestión de Incidentes — Phantom ERP

**Proyecto:** Phantom ERP (Sistema de Inventario, Cotizaciones y Ventas) — Integrador II, Ingeniería de Sistemas (UTP)  
**Repositorio:** `MatiasCarmen/Sistemas-phantom`  
**Rama:** `final/monitoreo` (creada desde `final/seguridad-owasp`, commit base `b0b3be3`)  
**Enfoque:** Observabilidad operativa nativa sobre Express + TypeScript + MongoDB, sin infraestructura externa innecesaria.

---

## 1. Diferencia entre Auditoría de Usuarios y Monitoreo Operativo

| Dimensión | Bitácora de Auditoría de Usuarios (existente) | Monitoreo Operativo (implementado) |
|---|---|---|
| **Propósito** | Trazabilidad funcional y contable: *¿quién creó, modificó o eliminó un registro de negocio?* | Salud, disponibilidad, rendimiento y seguridad del servicio: *¿el ERP está disponible, rápido, sin errores ni anomalías?* |
| **Componentes** | `backend/src/audit.ts`, colección `audit_logs`, `AuditLogModal.tsx` | `backend/src/monitoring/{logger,metrics,requestMonitor}.ts`, `/api/health`, `/api/monitoring/*` |
| **Datos registrados** | Dif `before`/`after` de entidades (`Producto`, `Venta`, `Usuario`, etc.) | `timestamp`, `level` (`INFO`/`WARN`/`ERROR`), `event`, `requestId`, `method`, `path`, `statusCode`, `durationMs`, métricas HTTP/DB y alertas |
| **Almacenamiento** | MongoDB (`audit_logs`) | Archivos JSONL rotados en `backend/logs/phantom-erp.log` (`.1`..`.5`) + métricas en memoria |
| **Uso operativo** | Cumplimiento, revisión administrativa de cambios | Detección temprana de fallas, diagnóstico por `X-Request-Id`, gestión de incidentes (ITSM) |

---

## 2. Arquitectura y Configuración de Logs Estructurados

### Módulos implementados
- **`backend/src/monitoring/logger.ts`**: Logger JSON Lines (`.jsonl`) con niveles `INFO`, `WARN`, `ERROR`, sanitización recursiva de secretos/PII y rotación automática por tamaño.
- **`backend/src/monitoring/metrics.ts`**: Motor de indicadores operativos (disponibilidad, tasa de errores 4xx/5xx, latencia promedio/p95/máxima, contadores de seguridad/operaciones, estado MongoDB) y evaluación de umbrales con alertas activas.
- **`backend/src/monitoring/requestMonitor.ts`**: Middleware Express que inyecta/propaga `X-Request-Id`, mide duración con `process.hrtime.bigint()`, registra métricas y emite logs estructurados por cada solicitud HTTP.
- **Instrumentación integrada** en `app.ts`, `server.ts`, `mongo.ts`, `errorHandler.ts`, `loginRateLimit.ts`, `biRoutes.ts` y `routes.ts`.

### Configuración de almacenamiento y rotación (`backend/.env.example`)
| Variable | Valor por defecto | Propósito |
|---|---|---|
| `LOG_LEVEL` | `INFO` | Nivel mínimo registrado (`INFO`, `WARN`, `ERROR`) |
| `LOG_DIR` | `backend/logs` | Directorio de almacenamiento (ignorado en `.gitignore`) |
| `LOG_FILE_NAME` | `phantom-erp.log` | Archivo activo en formato JSON Lines |
| `LOG_MAX_BYTES` | `5242880` (5 MB) | Tamaño máximo antes de rotar automáticamente |
| `LOG_MAX_FILES` | `5` | Número de respaldos históricos retenidos (`.1` a `.5`) |
| `HEALTH_CHECK_INTERVAL_MS` | `30000` (30 s) | Intervalo de sonda proactiva de MongoDB en `server.ts` |

### Detección proactiva, persistencia ante reinicios y alcance (Implementado vs. Pendiente)

- **Desconexión real de MongoDB en `GET /api/health`:** Cuando MongoDB se desconecta, `/api/health` responde **HTTP `503 Service Unavailable`** con `status: "degraded"`, `checks.database: "down"`, `checks.databaseLatencyMs: null` y `availabilityStatus: "CRITICAL"` (verificado por prueba automatizada #30 en `monitoring.test.mjs`).
- **Detección automática sin intervención humana:** No depende de que un administrador consulte `/api/monitoring/*`. El driver MongoDB escucha eventos SDAM (`serverHeartbeatFailed`, `serverHeartbeatSucceeded`, `topologyClosed`) en `backend/src/mongo.ts` y `backend/src/server.ts` ejecuta una sonda periódica no bloqueante (`setInterval(...).unref()` cada 30 s) que registra automáticamente caídas y recuperaciones en los logs estructurados.
- **Supervivencia ante reinicios del backend:**
  - **Logs operativos (`backend/logs/phantom-erp.log` y rotados `.1`–`.5`):** **Sí sobreviven** al reinicio (persistidos en disco en formato JSONL y consultables vía `GET /api/monitoring/logs`).
  - **Bitácora de auditoría (`audit_logs`):** **Sí sobrevive** al reinicio (persistida en MongoDB).
  - **Métricas HTTP/seguridad y estado de alertas activas (`metrics.ts`):** **No sobreviven** al reinicio (residen en memoria del proceso para evitar infraestructura adicional como Prometheus/Redis; se reinician a cero tras un restart).
- **Notificación de alertas e interfaz visual (Implementado vs. Pendiente):**
  - **Implementado:** Emisión automática de logs `WARN`/`ERROR` en JSONL, detección proactiva de caída MongoDB, endpoint público `/api/health` (`200`/`503`) y API REST protegida por RBAC (`/api/monitoring/metrics`, `/api/monitoring/alerts`, `/api/monitoring/logs`).
  - **Pendiente (fuera de esta iteración ligera):** Envío *push* a canales externos (correo SMTP, Slack, Microsoft Teams, Telegram o webhooks) y una pantalla dedicada en el frontend React para visualizar métricas/alertas operativas (actualmente el frontend solo dispone de `AuditLogModal.tsx` para la bitácora de auditoría de negocio).

### Política de privacidad y redacción automática
- Claves redactadas recursivamente a `[REDACTADO]`: `password`, `token`, `authorization`, `x-api-key`, `secret`, `credential`, `cookie`, `jwt`, `session`, `email`, `phone`, `taxId`, `ruc`, `dni`, `address`.
- Patrones sanitizados en cadenas libres: `Bearer ...`, tokens JWT (`eyJ...`), hashes `scrypt$...` y URIs `mongodb(+srv)://...`.
- Las rutas HTTP registran únicamente el `pathname` sin *query string*.

---

## 3. Matriz de Eventos y Umbrales Operativos

| Evento (`event`) | Nivel | Disparador | Umbral / Condición | Acción recomendada |
|---|---|---|---|---|
| `system.server.started` / `shutdown` | `INFO` | Arranque o apagado controlado del backend | Informativo | Confirmar despliegue/reinicio |
| `system.server.startup_error` | `ERROR` | Falla crítica al iniciar (ej. `JWT_SECRET` o MongoDB) | Inmediato (P1) | Revisar `.env` y conectividad MongoDB |
| `db.mongo.connected` | `INFO` | Conexión exitosa a MongoDB con duración (ms) | Informativo | Verificar latencia inicial |
| `db.mongo.disconnected` | `WARN` | Cierre de conexión MongoDB | Inmediato | Verificar red/servidor MongoDB |
| `db.mongo.connection_error` / `ping_failed` | `ERROR` | Error de conexión o ping fallido (`DB_DISCONNECTED`) | 1 evento -> `CRITICAL` | Activar protocolo de incidente P1 |
| `http.request.completed` | `INFO` | Solicitud HTTP normal (`2xx`/`3xx`/`404`) | `< 500 ms` | Seguimiento de tráfico base |
| `http.request.rejected` | `WARN` | Respuestas `401`, `403`, `429` | Informativo / ráfaga | Correlacionar con eventos de seguridad |
| `http.request.slow` | `WARN` | Solicitud lenta | `>= 500 ms` (`ELEVATED_LATENCY_P95`) | Revisar consultas o carga |
| `http.request.critical_latency` | `ERROR` | Latencia crítica | `>= 1500 ms` (`HIGH_LATENCY_P95`) | Investigar cuello de botella (P2) |
| `http.request.server_error` / `http.internal_error` | `ERROR` | Respuestas HTTP `5xx` | `>= 2%` (`WARN`), `>= 5%` (`ERROR`, mín. 10 req) | Inspeccionar por `requestId` (P1/P2) |
| `auth.login.success` / `auth.logout` | `INFO` | Inicio o cierre de sesión válido | Informativo | Trazabilidad de acceso |
| `auth.login.failed` | `WARN` | Credenciales inválidas o usuario inactivo | `>= 5` en 5 min (`AUTH_FAILURE_BURST`) | Verificar intento de fuerza bruta |
| `auth.login.rate_limited` | `WARN` | Bloqueo HTTP `429` en `/api/auth/login` | `>= 3` en 5 min (`LOGIN_RATE_LIMIT_BURST`) | Revisar origen y proteger cuenta |
| `security.access_denied` / `bi_access_denied` | `WARN` | Intento HTTP `403` o `x-api-key` BI inválida | `>= 5` en 5 min (`ACCESS_DENIED_BURST`) | Auditar rol/permisos o abuso |
| `ops.sale.created`, `ops.stock.adjusted`, `ops.transfer.created`, `ops.purchase_order.received`, `ops.user.created` | `INFO` | Operaciones relevantes del ERP | Informativo | Correlación operativa con auditoría |
| `ops.sale.cancelled` | `WARN` | Anulación de venta y reversión de stock | Informativo | Seguimiento posventa |

---

## 4. Resultados Medidos y Verificación de Control de Acceso

### Pruebas automatizadas (`npm test`), Lint y Build
- **`npm test`:** **49/49 pruebas aprobadas (0 fallos)** en `5.83 s` contra MongoDB local aislado (conserva las 48 pruebas verificadas + prueba #30 que valida `GET /api/health` devolviendo **HTTP 503** y `availabilityStatus: CRITICAL` ante desconexión real de MongoDB y registro automático `db.mongo.disconnected`).
- **`npm run lint`:** `frontend` y `backend` aprobados sin errores.
- **`npm run build`:** `backend` (`esbuild`) y `frontend` (`vite v6.4.6`) aprobados sin errores.

### Resultados reales de la prueba controlada (`reports/monitoreo/measured-metrics.json`)
- **`GET /api/health` (estado base):** `status: "ok"`, `availabilityStatus: "OPERATIONAL"`, `checks.api: "up"`, `checks.database: "up"`, `databaseLatencyMs: 2.19 ms`, `memoryRssMb: 99.31 MB`.
- **Logs reales capturados (`reports/monitoreo/sample-operational-logs.jsonl`):** **49 registros JSONL** (`12 INFO`, `34 WARN`, `3 ERROR`), verificados con **0 secretos, 0 contraseñas y 0 tokens expuestos**.
- **KPIs HTTP medidos bajo prueba controlada:** `totalRequests: 26` (`2xx: 7`, `4xx: 18`, `5xx: 1`), `errorRate5xxPercent: 3.85%`, `avgResponseTimeMs: 19.63 ms`, `p95ResponseTimeMs: 68.64 ms`, `maxResponseTimeMs: 95.15 ms`, `database.lastPingMs: 1.19 ms`, `stockAdjustments: 1`.
- **Alertas disparadas automáticamente:** `ELEVATED_5XX_ERROR_RATE` (`3.85% >= 2%`), `AUTH_FAILURE_BURST` (`5 >= 5`), `ACCESS_DENIED_BURST` (`9 >= 5`) → `availabilityStatus: "DEGRADED"`.

### Control de acceso RBAC en endpoints de monitoreo (verificado en backend)
| Endpoint | `anonymous` | `warehouse` | `cashier` | `collaborator` | `admin` |
|---|---:|---:|---:|---:|---:|
| `GET /api/health` (público sin secretos) | `200` | `200` | `200` | `200` | `200` |
| `GET /api/monitoring/metrics` | `401` | `403` | `403` | `403` | `200` |
| `GET /api/monitoring/alerts` | `401` | `403` | `403` | `403` | `200` |
| `GET /api/monitoring/logs` | `401` | `403` | `403` | `403` | `200` |

---

## 5. Procedimiento de Gestión de Incidentes (Ciclo ITSM)

1. **Detección:** Monitoreo periódico de `GET /api/health`, `GET /api/monitoring/alerts` y alertas automáticas en `phantom-erp.log` (`WARN`/`ERROR`).
2. **Clasificación y Priorización:**
   - **P1 (Crítico):** `DB_DISCONNECTED`, `HIGH_5XX_ERROR_RATE` (`>= 5%`), caída del servicio (`availabilityStatus: CRITICAL`). Tiempo de respuesta objetivo: `< 15 min`.
   - **P2 (Alto/Degradado):** `ELEVATED_5XX_ERROR_RATE` (`>= 2%`), `HIGH_LATENCY_P95` (`>= 1500 ms`), `system.bi_not_configured`. Objetivo: `< 30 min`.
   - **P3 (Preventivo/Seguridad):** `AUTH_FAILURE_BURST`, `ACCESS_DENIED_BURST`, `LOGIN_RATE_LIMIT_BURST`, `ELEVATED_LATENCY_P95` (`>= 500 ms`). Objetivo: `< 2 h`.
3. **Diagnóstico:** Obtener el `requestId` desde el encabezado `X-Request-Id` o la alerta y consultar `GET /api/monitoring/logs?requestId=<id>` o filtrar por `level=ERROR` / `event=...` (como administrador). Correlacionar con `GET /api/health` y la bitácora de auditoría si hubo cambios administrativos previos.
4. **Resolución y Recuperación:** Aplicar la corrección técnica (restaurar variable de entorno/servicio MongoDB, bloquear cuenta comprometida, corregir defecto de código), validar con `GET /api/health` (`status: ok`) y ejecutar pruebas de regresión (`npm test`).
5. **Cierre y Post-mortem:** Verificar retorno a `availabilityStatus: OPERATIONAL`, documentar causa raíz, acciones preventivas y archivar el ticket de incidente.

---

## 6. Registro de Incidente Simulado (`INC-2026-001`)

- **ID del incidente:** `INC-2026-001` (prueba controlada en entorno aislado)
- **Fecha/Hora detección (UTC):** `2026-12-03T15:40:33.784Z`
- **Severidad / Prioridad:** **P2 — Servicio Degradado (`DEGRADED`)**
- **Síntomas detectados automáticamente:**
  1. Alerta `ELEVATED_5XX_ERROR_RATE`: tasa de errores `5xx` alcanzó `3.85%` (umbral `>= 2%`) tras error `503` en `/api/bi/fact_ventas` (`requestId: req-inc-bi-503`, evento `system.bi_not_configured`).
  2. Alerta `AUTH_FAILURE_BURST`: `5` fallos consecutivos de login (`requestId: req-inc-auth-001`..`005`).
  3. Alerta `ACCESS_DENIED_BURST`: `9` rechazos HTTP `403` en intentos de consulta a `/api/monitoring/*` por roles no autorizados.
  4. Evento `ERROR` registrado en `/api/sales` (`requestId: req-inc-sim-500`, `statusCode: 500`).
- **Diagnóstico:** Al consultar `GET /api/monitoring/logs?level=ERROR` como `admin`, se identificó inmediatamente la causa del `503` (`BI_API_KEY` no definida en el entorno de prueba) y se aislaron los intentos no autorizados mediante `actorRole` y `requestId` sin exposición de contraseñas ni tokens.
- **Resolución:** Configurar `BI_API_KEY` en entorno seguro, validar `GET /api/health` (`database: up`, latencia `2.19 ms`), confirmar bloqueo RBAC (`403`) y validar `48/48` pruebas automatizadas.
- **Estado y Cierre:** **CERRADO** — Controles de detección, redacción y RBAC verificados con evidencias reales en `reports/monitoreo/sample-operational-logs.jsonl` y `reports/monitoreo/measured-metrics.json`.

---

## 7. Guion de Demostración para el Profesor (3 minutos)

1. **Diferenciación conceptual (30 s):** *"Phantom ERP ya contaba con una bitácora de auditoría de usuarios (`audit.ts` / `AuditLogModal.tsx`) para cambios en datos de negocio. En la rama `final/monitoreo` implementamos un sistema real de monitoreo operativo independiente: logs estructurados JSONL con niveles `INFO`/`WARN`/`ERROR`, rotación automática, correlación `X-Request-Id`, métricas de disponibilidad/latencia/errores y detección por umbrales."*
2. **Salud y trazabilidad en vivo (45 s):** Mostrar `GET /api/health` (latencia real de MongoDB, estado `api`/`database`, `uptimeSeconds`, `memoryRssMb` y header `X-Request-Id`). Explicar que no expone credenciales ni URIs.
3. **Privacidad y RBAC (45 s):** Demostrar que `warehouse`/`cashier`/`collaborator` reciben `403` en `/api/monitoring/metrics`, `/api/monitoring/alerts` y `/api/monitoring/logs`, mientras `admin` recibe `200`. Mostrar `reports/monitoreo/sample-operational-logs.jsonl` comprobando que contraseñas, tokens JWT y PII quedan redactados.
4. **Detección de incidente y pruebas (60 s):** Mostrar `reports/monitoreo/measured-metrics.json` con las alertas automáticas (`ELEVATED_5XX_ERROR_RATE`, `AUTH_FAILURE_BURST`, `ACCESS_DENIED_BURST`), explicar el ciclo ITSM con el incidente simulado `INC-2026-001` y cerrar mostrando los **48/48 tests automatizados en verde**.
