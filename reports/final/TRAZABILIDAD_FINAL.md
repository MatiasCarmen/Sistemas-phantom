# Matriz oficial de trazabilidad para la entrega

La sección «Product Backlog» de `Phantom_APF3_completo.docx` contiene seis historias numeradas y sus criterios de aceptación. Los ID `APF3-HU-01` a `APF3-HU-06` conservan exactamente esa numeración. El archivo académico se consultó fuera del repositorio. Su SHA-256 es `b1e94cb5ec7234aadfd963cb101ff60320fe7482c8bfa6a03c5db6a6d092dee3`.

La tabla original carece de una columna de prioridad. En esta entrega, P0 identifica integridad o seguridad de operaciones críticas, P1 identifica flujos o evidencias principales y P2 identifica alcance pendiente sin evidencia funcional. Las historias `ERP-07` a `ERP-13` documentan el alcance técnico posterior al APF3. Su prioridad se asignó para esta entrega.

## Objetivos

| ID | Objetivo |
| --- | --- |
| OG | Automatizar inventario, cotizaciones y punto de venta para reducir errores y demoras del control manual. |
| OE-1 | Centralizar las existencias y la trazabilidad de stock entre almacén y tiendas. |
| OE-2 | Agilizar la emisión y aprobación de cotizaciones con consulta de disponibilidad. |
| OE-3 | Agilizar la venta presencial y reflejar el descuento de stock en Kardex. |
| OE-4 | Proveer datos para analizar rentabilidad por tienda, rotación y metas de ventas en BI. |
| OE-5 | Proteger el acceso y preservar la integridad transaccional de los datos. |
| OE-6 | Detectar incidentes y recuperar el servicio con respaldos verificables. |

## Historias y comprobaciones

Los nombres de pruebas corresponden a `backend/src/`. Las comprobaciones funcionales citadas se ejecutaron en la auditoría independiente de `bb18ae60b4bfe13ca28cfaa8b661c58ca121772e`. El estado se refiere a los criterios de cada fila.

| ID | Objetivo · prioridad | Historia y criterio de aceptación | Funcionalidad y evidencia | Estado |
| --- | --- | --- | --- | --- |
| APF3-HU-01 | OE-1 · P0 | Registrar y actualizar productos con SKU único, categoría, marca, proveedor, precios e imagen y ver el cambio persistido. | `InventoryView.tsx`, `routes.ts`, `dataStore.ts`. `controlled-persistence.test.mjs` y `api-security.test.mjs` cubren persistencia y validaciones, incluida la carga de archivo. Falta una comprobación integral de todos los campos y del SKU repetido desde la interfaz. | PARCIAL |
| APF3-HU-02 | OE-1 · P1 | Consultar existencias y ver el aviso cuando el stock sea menor o igual al mínimo, también en el panel. | `InventoryView.tsx`, `DashboardView.tsx`, `dataStore.ts`. Chrome abrió Inventario. Las pruebas de ventas verifican el saldo resultante. Falta evidencia del aviso en el panel en el límite exacto del umbral. | PARCIAL |
| APF3-HU-03 | OE-2, OE-3 · P1 | Registrar y buscar clientes por documento, validar DNI y RUC y vincular al cliente a una venta o cotización. | `CustomersSuppliersView.tsx`, `QuotesView.tsx`, `SalesView.tsx`, `owasp-input-validation.test.mjs`. Alta desde Chrome y persistencia comprobada en MongoDB. Falta evidencia del alta rápida y autocompletado en ambos formularios comerciales. | PARCIAL |
| APF3-HU-04 | OE-2 · P1 | Emitir cotizaciones con vencimiento, correlativo, estado pendiente, impuestos, total y PDF. | `QuotesView.tsx`, `frontend/src/lib/pdfGenerator.ts`, `authorization-pricing.test.mjs`, `p0-sales-inventory.test.mjs`. Totales desde catálogo y conversión verificados. Falta evidencia directa del PDF generado y del conjunto completo de criterios desde Chrome. | PARCIAL |
| APF3-HU-05 | OE-3 · P0 | Registrar una venta con uno o más medios de pago, emitir comprobante y descontar stock con movimiento de Kardex. | `SalesView.tsx`, `saleNumbering.test.mjs`, `p0-sales-inventory.test.mjs`. Venta y movimiento comprobados en MongoDB, con prueba concurrente en dos procesos. La interfaz selecciona un medio de pago y queda sin demostrar el pago mixto y la emisión del PDF en la misma sesión. | PARCIAL |
| APF3-HU-06 | OE-3 · P2 | Registrar pedidos con costo de envío y seguir los estados pendiente, preparando, enviado, entregado y cancelado. | La revisión de rutas, modelo de ventas e interfaz carece de evidencia de un flujo logístico completo con recargo y transiciones verificadas. | NO VERIFICADO |
| ERP-07 | OE-5 · P0 | Iniciar sesión, revocar sesiones y limitar las rutas por rol y permiso. | `security.test.mjs`, `auth-users.test.mjs`, `api-security.test.mjs`. Repetición independiente de las [98 verificaciones RBAC](rbac-matrix-final.json). | CUMPLE |
| ERP-08 | OE-1, OE-5 · P0 | Transferir y recibir existencias por sucursal, validar cantidades de compra y registrar recepción y Kardex. | `replenishment.test.mjs`, `controlled-persistence.test.mjs`, `p0-purchase-orders.test.mjs`. Recepción verificada y compras inválidas rechazadas sin cambios persistentes. | CUMPLE |
| ERP-09 | OE-1, OE-3, OE-5 · P0 | Rechazar sobreventa por SKU y tienda, resolver conflictos concurrentes y rechazar escrituras si MongoDB cae. | `p0-sales-inventory.test.mjs`, `p0-persistence.test.mjs`. Venta de 3 + 3 con stock 5 rechazada, competencia entre dos procesos con un único commit y recuperación con escritura persistida. | CUMPLE |
| ERP-10 | OE-5 · P1 | Gestionar proveedores y ajustes de empresa con validación de documento y URL. | `routes.ts`, `dataStore.ts`, `owasp-input-validation.test.mjs`. Pruebas de entrada en API y vista de proveedores abierta en Chrome. | CUMPLE |
| ERP-11 | OE-4 · P1 | Publicar datos BI en JSON y CSV con control de clave y verificar su consumo. | `biRoutes.ts`, `bi-routes.test.mjs`. API con clave ausente o inválida `401` y clave válida `200`. Refresco de Power BI Desktop pendiente. | PARCIAL |
| ERP-12 | OE-6 · P1 | Consultar salud, métricas y logs y completar el ciclo de una interrupción. | `monitoring.test.mjs`, `p0-persistence.test.mjs` y [registro del incidente](REGISTRO_INCIDENTES.md). Se reprodujeron siete etapas en laboratorio. | CUMPLE |
| ERP-13 | OE-6 · P1 | Generar, verificar y restaurar un respaldo cifrado en un destino aislado. | `scripts/continuidad/Demo-Continuidad.mjs` y [evidencia de continuidad](INFORME_CONTINUIDAD.md). Coincidieron colecciones, documentos e índices y existe evidencia de disparo programado histórico. | CUMPLE |

## Equivalencias con matrices históricas

| Versión histórica | Referencia final por criterio |
| --- | --- |
| [Entrega integrada](../entrega-integrada/TRAZABILIDAD.md) | HU-01 → APF3-HU-05, ERP-08. HU-02 → ERP-09. HU-03 → ERP-08. HU-04 → ERP-09. HU-05 → ERP-07, APF3-HU-01, APF3-HU-02. HU-06 → ERP-12. HU-07 → ERP-13. |
| [Matriz reconstruida de la candidata](MATRIZ_HISTORIAS_USUARIO.md) | HU-01 → ERP-07. HU-02 → APF3-HU-01, APF3-HU-02. HU-03 y HU-04 → ERP-08. HU-05 → APF3-HU-04. HU-06 → APF3-HU-05, ERP-09. HU-07 → APF3-HU-03, ERP-10. HU-08 → ERP-09. HU-09 → ERP-12. HU-10 → ERP-11, ERP-13. |
