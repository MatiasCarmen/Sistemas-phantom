# Validación de la entrega integrada

El código de aplicación validado corresponde a c57230e9e58e11e94298da74740787bc5f7bc31d. Sus ancestros conservan seguridad b0b3be3, continuidad 5792d85 y el respaldo de monitoreo b6d0f71. El trabajo posterior de monitoreo quedó en 6efb8d1. Se usó MongoDB Community 9.0.4 en una réplica local de un miembro y datos sintéticos.

| Control | Resultado observado |
| --- | --- |
| Rechazo durante la caída | Health y alta devolvieron HTTP 503. La alta rechazada nunca apareció en las lecturas y las huellas de las colecciones de negocio no cambiaron. |
| Recuperación y persistencia | Health volvió a HTTP 200 con MongoDB restablecido. Una nueva alta se guardó y se comprobó tras reiniciar el backend. |
| Stock acumulado | Se rechazaron dos líneas de tres con stock cinco, una venta mixta con insuficiencia y la conversión equivalente de cotización. |
| Concurrencia | Dos ventas simultáneas por tres unidades con stock cinco dieron HTTP 201 y 400. MongoDB conservó stock dos, una venta y un movimiento por tres unidades. |
| Compras | Se rechazaron nueve cantidades inválidas con HTTP 400. Las huellas SHA-256 de productos, ventas, movimientos y compras eran iguales antes y después de los rechazos. |
| Suite, tipos y compilación | 49 pruebas aprobadas, 0 fallos, lint y build con código 0. Vite avisó que un paquete supera 500 kB minificado. |
| Navegador y contrato de negocio | Ingreso e Inventario en Chrome. Por HTTP se verificaron roles, contactos, recepción, cotización, venta, Kardex, auditoría y Power BI JSON y CSV. |
| Monitoreo e incidente | Se activó DB_DISCONNECTED y se retiró en el mismo proceso al recuperar la base. HIGH_5XX_ERROR_RATE siguió activo debido a los errores de la prueba. El backend quedó OPERATIONAL tras el reinicio de verificación. |
| Respaldo y restauración | El disparador diario de Windows terminó con código 0. La API se recuperó en 8,049 s. Coincidieron 5 colecciones, 5 documentos y 7 índices. El punto tenía 4,640 s de antigüedad y quedó fuera una escritura posterior. |

La evidencia de laboratorio se conserva en resultado-funcional.json, resultado-continuidad.json y manifiesto-continuidad.json. La matriz de objetivos e historias está en TRAZABILIDAD.md. Los tiempos medidos corresponden a datos sintéticos. Las metas RPO y RTO se mantienen en el informe de continuidad.

## Requisito de MongoDB

Las mutaciones durables requieren una topología que admita transacciones de varios documentos. Usar Atlas autorizado o un conjunto de réplicas. El laboratorio inicia su propio mongod con una réplica de un miembro. Una instancia standalone sirve para restaurar e inspeccionar el respaldo. Para operar con escrituras se requiere un destino que admita transacciones.

[Transacciones en el driver Node.js de MongoDB](https://www.mongodb.com/docs/drivers/node/current/crud/transactions/).

## Reproducción en Windows

Ejecutar desde el worktree de final/entrega-integrada con Node.js y sus dependencias instaladas. MongoDB Community es necesario para el ensayo. Para el disparador diario se requieren también MongoDB Database Tools y acceso al Programador de tareas. Los datos, conexiones y claves del ensayo se crean en forma local y su salida se guarda bajo .continuidad.

~~~powershell
git status --short --branch
git rev-parse HEAD
node.exe --import tsx scripts/validacion/Verificar-Entrega.mjs . --suite
node.exe scripts/continuidad/Demo-Continuidad.mjs --scheduled
~~~

Para repetir la revisión pasiva del tráfico HTTP, indicar la ubicación de ZAP antes de ejecutar el runner. Las variables PHANTOM_LAB_MONGOD, PHANTOM_LAB_BROWSER y PHANTOM_LAB_JAVA admiten rutas alternativas a los ejecutables del laboratorio.

~~~powershell
$env:PHANTOM_LAB_ZAP_JAR = 'C:\Program Files\ZAP\Zed Attack Proxy\zap-2.17.1.jar'
node.exe --import tsx scripts/validacion/Verificar-Entrega.mjs . --second
~~~

## Seguridad de la revisión integrada

ZAP 2.17.1 revisó en modo pasivo 95 solicitudes HTTP del laboratorio. Métodos observados GET 62, POST 30, PUT 2, DELETE 1. El reporte registró 0 altas, 0 medias, 0 bajas y 4 informativas. El alcance incluye tráfico autenticado y rutas de escritura. Los resultados corresponden a análisis pasivo, sin un nuevo escaneo activo de la revisión integrada. [Capacidades de ZAP Passive Scanner](https://www.zaproxy.org/docs/desktop/addons/passive-scanner/).

La evidencia está en [zap-pasivo.json](zap-pasivo.json), [pruebas automatizadas](pruebas-automatizadas.json) e [integridad de la restauración](integridad-continuidad.json).
