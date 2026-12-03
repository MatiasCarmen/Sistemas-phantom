# Arquitectura Final Real — Phantom ERP (Release Candidate)

**Rama:** `final/release-candidate` | **Stack:** React 19 + TypeScript + Vite 6 / Express 4 + TypeScript / MongoDB 9 (Replica Set / Atlas)

---

## 1. Diagrama de Componentes y Flujo de Datos

```mermaid
flowchart LR
    UI["Frontend SPA\nReact 19 + Vite 6\n(CSP, X-Frame-Options: DENY)"]
    BI["Power BI / Analítica\n(x-api-key)"]
    API["Backend API REST\nExpress + TypeScript\n(requestMonitor + CORS + RBAC + RateLimit)"]
    TX["Capa Transaccional\nAsyncLocalStorage + DataStore\n(Validación UoM, Stock, OC, URL, taxId)"]
    MONGO["MongoDB Replica Set / Atlas\n(session.withTransaction,\nsnapshot/majority, writeRevision)"]
    MON["Monitoreo Operativo\nJSONL Logger (rotación/redacción)\nMetrics + Alerts + Health live/ready"]
    DRP["Continuidad (DRP)\nmongodump/mongorestore\nDPAPI/CMS + SHA-256"]

    UI -->|"HTTPS/HTTP + JWT Bearer"| API
    BI -->|"GET /api/bi/* + x-api-key"| API
    API --> TX
    TX -->|"Transacciones ACID\n+ audit_logs atómico"| MONGO
    API --> MON
    MONGO -.->|"Heartbeat / Ping"| MON
    MONGO -.->|"Respaldo programado"| DRP
```

---

## 2. Capas Técnicas Verificadas

1. **Presentación (`frontend/`):**
   - SPA React 19 compilada con Vite `6.4.6` (`npm run build` sin errores).
   - Cabeceras de seguridad configuradas en `frontend/vite.config.ts` y retiro de recursos externos sin SRI (`frontend/index.html`).
2. **Seguridad y Middleware HTTP (`backend/src/app.ts`, `security.ts`, `loginRateLimit.ts`, `middlewares/errorHandler.ts`):**
   - `x-powered-by` deshabilitado; cabeceras `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy`, `Referrer-Policy`, `Permissions-Policy`, `COOP`, `CORP` y `Cache-Control: no-store` en `/api`.
   - Autenticación con hashes `scrypt`, JWT HMAC-SHA256 revocable por sesión/usuario y *rate limiting* por IP en `/api/auth/login`.
   - Control de acceso basado en roles y permisos granulares (`requireAdmin`, `requirePermission`, `requireAnyPermission`).
   - Validación de entrada en backend: lista blanca `pickAllowedFields`, validación de *magic bytes* en imágenes, parser URL (`validateWebsiteUrl`), validación tributaria (`validateTaxId`) y validación de unidades de medida (`validateQuantityForUnit`).
3. **Persistencia Transaccional (`backend/src/mongo.ts`, `backend/src/dataStore.ts`, `backend/src/routes.ts`):**
   - Cada solicitud de escritura (`POST`, `PUT`, `DELETE`) se ejecuta aislada en `AsyncLocalStorage` (`db.runMutation`), valida reglas de negocio sobre una copia de trabajo y solo confirma en memoria tras completar `session.withTransaction` en MongoDB con `readConcern: 'snapshot'`, `writeConcern: 'majority'` y control optimista `writeRevision`.
   - Los eventos de `audit_logs` se escriben dentro de la misma transacción MongoDB.
   - Si MongoDB cae o existe conflicto de revisión, la memoria no se contamina y el cliente recibe HTTP `503` o `409`.
   - **Requisito de topología:** Requiere Replica Set (MongoDB Atlas o Replica Set local de 1+ miembros para pruebas).
4. **Monitoreo y Salud (`backend/src/monitoring/`):**
   - Sondas diferenciadas: `/api/health/live` (liveness), `/api/health/ready` (readiness) y `/api/health` (combinado).
   - Endpoints protegidos: `/api/monitoring/metrics`, `/api/monitoring/alerts`, `/api/monitoring/logs`.
5. **Integración Analítica (`backend/src/biRoutes.ts`):**
   - Endpoints `/api/bi/{fact_ventas, dim_productos, fact_kardex, fact_compras, fact_transferencias, dim_clientes}` en formato JSON y CSV (con mitigación de CSV Formula Injection) protegidos por `x-api-key`.
6. **Continuidad (`scripts/continuidad/`):**
   - Respaldos cifrados con manifiesto SHA-256, rotación automática y restauración validada contra destino aislado vacío.
