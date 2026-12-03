# Evidencia verificable de análisis activo OWASP ZAP 2.17.1 — Phantom ERP

## 1. Identificación de versión y alcance evaluado

- **Commit base confirmado (`final/release-candidate`):** `0dff55d606a68b5bad9e605a8da3d1baa34849c6` (`tree: fd1de879f05986969a17e31f9122e0f20fd89513`, `176` blobs).
- **Correcciones aplicadas sobre `0dff55d6` (verificadas por SHA-256 en el árbol evaluado):**
  - `backend/src/dataStore.ts` — SHA-256 `6e5853ff0f0d1bb0a460dd6a35dbc0edc6086f861b42e27a273e7d66d1b611c9`
  - `backend/src/routes.ts` — SHA-256 `793b7e04b82ce048c719bcda3bfad9c840ff7aa4b98fdb2fde692b6b5af072ce`
  - `backend/src/owasp-input-validation.test.mjs` — SHA-256 `0ecba4f1a58506122dd719fdfec85c12f9151678e95c7169c5e9e9255614d4aa`
  - `scripts/security/run-owasp-zap-active-lab.mjs` — SHA-256 `e01c8a82114a55e92ab8b5d4f3145205ec8b2ca605277e6e7fde3cb6ecd88cb8`
- **Nota de repositorio:** El índice Git del worktree (`.git/worktrees/release-candidate/index.lock`) está protegido contra escritura en el entorno (`Permission denied`), por lo que las correcciones verificadas permanecen en el árbol de trabajo sobre `0dff55d6` listas para `git commit` sin haberse ejecutado `push` ni `merge`.
- **Validación previa a la corrida final:** `npm run lint` (`0`), `npm run build` (`0`), `npm test --prefix backend` (`61/61` aprobadas) y `node --test scripts/security/zap-runner-exit.test.mjs` (`6/6` aprobadas).

---

## 2. Evolución de corridas activas OWASP ZAP 2.17.1 (evidencias conservadas)

| Corrida | Base / Estado | Duración | Rutas activas (`GET`/`POST`/`PUT`/`DELETE`) | Alertas detectadas (API Summary) | Vulnerabilidades confirmadas |
|---|---|---:|---|---|---|
| `run-20261203T185829Z` *(original)* | `bb18ae60` | 1916 s | `71/71` (`41`/`16`/`7`/`7`) | `4` High (`1x 40014`, `3x 90035`), `0` Medium, `12` Low, `770` Info | `40014` XSS persistente en `unit`/`sql-export` y campos JSON (`Low`); `90035` falso positivo |
| `run-20261203T195246Z` *(intermedia)* | `0dff55d6` + `validateSafeText` / `unit` alfanumérico | 1098 s | `71/71` (`41`/`16`/`7`/`7`) | `2` High (`2x 6` Path Traversal Low-conf en `unit="products"` y `color="categories"`), `0` Medium, `11` Low, `770` Info | `40014` High eliminado (`0`); `90035` eliminado (`0`); `6` heurístico por aceptar palabras arbitrarias en `unit`/`color` |
| **`run-20261203T201427Z` *(final)*** | `0dff55d6` + catálogo estricto `unit`/`color`/`type` | **849 s** | **`71/71`** (`41`/`16`/`7`/`7`) | **`1` tipo High** (`90035`, `12` inst. API), **`0` Medium**, **`2` Low** (`10096`), **`770` Info** | **`0` vulnerabilidades confirmadas** (`40014 = 0`, `6 = 0`, `90035` = falso positivo demostrado) |

---

## 3. Verificación independiente de las alertas SSTI `90035` (Falsos positivos)

### A. Corrida original `run-20261203T185829Z` (`3` instancias `90035`)
- **Petición atacada (`messageId=10484`):** `POST /api/stock-transfers`, parámetro `notes`, payload `zj{{8637*3758}}zj` (`8637 * 3758 = 32457846`).
- **Prueba reportada por ZAP:** Subcadena `32457846` localizada en `GET /api/system/raw-db` y `GET /api/bi/fact_transferencias`.
- **Verificación independiente:** En `zap-alerts-api.json`, `32457846` aparece únicamente como subcadena dentro del identificador temporal `"referenceId":"TR-1796324578460-prod-1796324314855"` (derivado de `Date.now()` en una transferencia previa), mientras que el campo `notes` almacena literalmente `"zj{{8637*3758}}zj"` sin evaluación (`zj32457846zj` no existe en ninguna respuesta).

### B. Corrida final `run-20261203T201427Z` (`1` grupo / `12` instancias `90035`)
- **Petición atacada:** `PUT /api/products/prod-1796328870511`, parámetro `name`, payload `zj{{29710|add:43440}}zj` (`29710 + 43440 = 73150`).
- **Verificación independiente:** En `zap-alerts-api.json`, la subcadena de 5 dígitos `73150` aparece en el índice `20109` del volcado JSON `/api/system/raw-db` dentro de `"sku":"373150"` perteneciente a otro producto (`"name":"ZAP Created Prod\";get-help"`), mientras que el producto atacado (`"sku":"933246"`) conserva literalmente `"name":"zj{{29710|add:43440}}zj"` sin evaluar.
- **Conclusión técnica:** Phantom ERP no utiliza ningún motor de plantillas en el backend ni evalúa expresiones `{{...}}`. Todas las alertas `90035` corresponden a **falsos positivos por colisión numérica aleatoria** dentro del volcado completo `/api/system/raw-db`.

---

## 4. Corrección de XSS persistente `40014` y flujo almacenamiento/presentación

- **Causa raíz identificada:** `POST /api/products` y `PUT /api/products/:id` aceptaban cadenas arbitrarias con `<script>...</script>` en `unit` (y en `name`, `category`, `description`, `notes`), persistiendo ese contenido en MongoDB. Aunque `GET /api/system/sql-export` devuelve `Content-Type: text/plain; charset=utf-8`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` y `CSP: default-src 'none'`, y el frontend React no utiliza `dangerouslySetInnerHTML`, `innerHTML` ni `document.write`, ZAP `40014` clasificó como **High (Low confidence)** el reflejo en `sql-export` y como **Low** el reflejo en respuestas JSON.
- **Correcciones implementadas (`backend/src/dataStore.ts` y `backend/src/routes.ts`):**
  1. `validateProductUnit`: valida `unit` contra el catálogo comercial (`UND`, `CJ`, `CAJA`, `PAQ`, `KG`, `G`, `GR`, `L`, `LT`, `LTS`, `ML`, `M`, `MT`, `MTS`, `CM`, `M2`, `M3`, `PZA`, `DOC`, `BOL`, `PAR`, `JGO`, `ROL`, `GL`, `OZ`, `LB`, `TON`), rechazando HTML, SQL y palabras arbitrarias (`"products"`).
  2. `validateSafeText`: rechaza bytes `NUL` y delimitadores HTML (`<`, `>`) en campos de texto de productos, categorías, proveedores, clientes, cotizaciones, ventas, transferencias, ajustes y órdenes de compra, preservando acentos, guiones, paréntesis y barras legítimas.
  3. `validateColorValue`: restringe `color` de categorías a hexadecimal `#RGB`/`#RRGGBB`/`#RRGGBBAA` o nombres de paleta permitidos (`blue`, `green`, etc.).
  4. `validateProductImageUrl` y `validateEnumOption`: validan `imageUrl` (`/assets/...` o `http(s)`), `voucherType`, `paymentMethod`, `status` de cotizaciones y `type` en `/api/products/adjust-stock`.
- **Resultado verificado en `run-20261203T201427Z`:** **`0` alertas `40014`** (ni High ni Low) y **`0` alertas `6`** (*Path Traversal*).

---

## 5. Cobertura DOM XSS (`40026`), Firefox/`geckodriver` y errores de red

- **Preflight de navegador (`browserPreflight`):** En el host Windows actual Firefox no está instalado, Edge (`158.0.4370.45`) no dispone de `msedgedriver`, y el driver local en caché (`chromedriver 145.0.7632.77`) es incompatible con Chrome instalado (`158.0.8127.107`, error `session not created`). El entorno aislado no tiene acceso a Internet para descargar binarios.
- **Mejora en el runner:** `run-owasp-zap-active-lab.mjs` incorpora `browserPreflight` y soporte explícito para `--domxss-browser` / `PHANTOM_ZAP_DOMXSS_BROWSER` (`chrome-headless`, `edge-headless`, `firefox-headless`) y `--chromedriver` / `PHANTOM_ZAP_CHROMEDRIVER`, permitiendo habilitar `40026` en un entorno autorizado con navegador/driver emparejados.
- **Impacto en la corrida actual:** `DomXssScanRule` (`40026`) y `Log4Shell` (`40043`, sin OAST externo) fueron las únicas `2` reglas omitidas de `53` (`51` completaron `Complete`). `40026` evalúa ejecución DOM en navegador sobre vistas HTML/SPA, fuera del alcance de esta API REST (`97 %` `application/json`, `2 %` `text/plain`).
- **Estabilidad y red (`run-20261203T201427Z`):** `170/170` sondas de salud exitosas (`0` fallidas), `0` respuestas `5xx`, `0` peticiones abortadas en `17,976` peticiones de ZAP (`17,236` activas); `zap_jvm=0`, `mongod=0`, `harness=0`.

---

## 6. Diferenciación final: alertas detectadas vs. vulnerabilidades confirmadas (`run-20261203T201427Z`)

| Regla ZAP | Severidad reportada | Instancias API | Clasificación real |
|---|---|---:|---|
| `90035` — Server Side Template Injection | High (High) | 12 (1 grupo) | **Falso positivo** (colisión de `73150` en `"sku":"373150"` de `/api/system/raw-db`; `zj{{29710\|add:43440}}zj` no evaluado) |
| `10096` — Timestamp Disclosure - Unix | Low (Low) | 2 | **Informativo/Aceptado** (timestamps internos en `/api/products` y `/api/system/raw-db`) |
| `10104` — User Agent Fuzzer | Informational | 768 (3 grupos) | **Informativo** (sondeo estándar de User-Agent) |
| `10111` — Authentication Request Identified | Informational | 2 | **Informativo** (identificación de `POST /api/auth/login`) |
| **Total vulnerabilidades confirmadas** | **High / Medium** | **0** | **0 vulnerabilidades confirmadas** (`40014 = 0`, `6 = 0`) |

---

## 7. Manifiestos y artefactos conservados

- **Corrida original (`bb18ae60`):** `reports/final/owasp-activo/run-20261203T185829Z/MANIFIESTO.json` (`28` archivos, SHA-256 `467501b6edc3d902f1e83b50c0260a5db416855e1412fed2b5e4c342b7c2c69b`)
- **Corrida final (`0dff55d6` + correcciones):** `reports/final/owasp-activo/run-20261203T201427Z/MANIFIESTO.json` (`28` archivos, SHA-256 `f16d013ebd9f9659789df1dfe082816ef084dfcb81513f94a05e4ac8e2455d37`):
  - `zap-report.html` (`18a4e573d3c20084702b156c98aa37f4a8413ad543a60f12134981df797acdb1`)
  - `zap-report.json` (`37033494531e68a24c34b5179b67a1f25567b7447be9f5187a739aab27046fd5`)
  - `zap.log.sanitized.txt` (`ed75a3f5a1933e2063e1408b02ad0df060cd26d1ad91a2cd7d8260c7b23494aa`)
  - `coverage.json` (`034e83254fca54c07214c23f9059e508e7f57e0562b3bbc1c67d01b312dc35ac`)
  - `run-metadata.json` (`8a41ecb17e70b1d271de99ea08ffede72d39c0812097b1c54dab46e1964d7951`)
