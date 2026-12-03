// Laboratorio aislado OWASP ZAP 2.17.1 (activo + pasivo, autenticado) con evidencia verificable.
// Basado en scripts/security/run-owasp-zap-full.mjs (runner corregido), con estos cambios de evidencia:
//  - El código evaluado es un export exacto de un commit (verificación blob a blob contra git ls-tree).
//  - ZAP se ejecuta en modo daemon y el plan AF se lanza por API para obtener progreso por regla.
//  - Sin límites de duración del escaneo activo (maxRuleDurationInMins/maxScanDurationInMins = 0).
//  - injectPluginIdInHeader para atribuir cada petición activa a su regla en el backend.
//  - Instrumentación de cada petición recibida por el backend y sondas de salud periódicas.
//  - Se conservan zap.log, consola, plan, estadísticas y reportes (sanitizados los logs).
// No modifica código de negocio ni desactiva reglas.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync, readdirSync, copyFileSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import os from 'node:os';
import { MongoClient } from 'mongodb';

// ---------- argumentos ----------
const argv = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));
const REPO_ROOT = resolve(argv.repo);
const TARGET = resolve(argv.target);
const EXPECT_SHA = argv['expect-sha'];
const OUT = resolve(argv.out);
const LAB = resolve(argv.lab);
const MAX_PLAN_MINUTES = Number(argv['max-minutes'] || 180);
const ALLOW_OVERLAY = 'allow-overlay' in argv;
if (!REPO_ROOT || !TARGET || !EXPECT_SHA || !OUT || !LAB) throw new Error('Uso: --repo --target --expect-sha --out --lab');

const ZAP_DIR = 'C:\\Program Files\\ZAP\\Zed Attack Proxy';
const ZAP_BAT = join(ZAP_DIR, 'zap.bat');
const MONGOD_BIN = process.env.PHANTOM_LAB_MONGOD || 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
const MONGO_PORT = 27028;
const REPL_SET = 'rsZapActiveLab';
const API_PORT = 3055;
const ZAP_PORT = 8095;
const DB_NAME = `phantom_zap_lab_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const JWT_SECRET = `zap-lab-secret-${randomUUID()}-${randomUUID()}`;
const BI_API_KEY = `zap-lab-bi-${randomUUID()}`;
const ZAP_API_KEY = randomBytes(24).toString('hex');
const SYNTH_PASSWORD = `ZapLab${randomBytes(6).toString('hex')}A9`;

mkdirSync(OUT, { recursive: true });
const dirs = {
  mongo: join(LAB, 'mongo-data'),
  zapHome: join(LAB, 'zap-home'),
  cwd: join(LAB, 'app-cwd'),
  logs: join(LAB, 'app-logs'),
};
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
mkdirSync(join(dirs.cwd, 'frontend', 'public', 'assets'), { recursive: true });

const secrets = new Set([JWT_SECRET, BI_API_KEY, ZAP_API_KEY, SYNTH_PASSWORD]);
const userProfile = os.homedir();
function sanitize(text) {
  let out = String(text);
  for (const s of secrets) if (s) out = out.split(s).join('[REDACTED]');
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_JWT]');
  out = out.split(userProfile).join('%USERPROFILE%');
  out = out.split(userProfile.replaceAll('\\', '/')).join('%USERPROFILE%');
  return out;
}

const HARNESS_LOG = join(OUT, 'harness.log');
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}`;
  console.log(sanitize(line));
  appendFileSync(HARNESS_LOG, sanitize(line) + '\n', 'utf8');
}
const writeJson = (name, data) => writeFileSync(join(OUT, name), sanitize(JSON.stringify(data, null, 2)), 'utf8');

const meta = {
  tool: 'run-owasp-zap-active-lab.mjs',
  startedAt: new Date().toISOString(),
  evaluatedCommit: EXPECT_SHA,
  host: { platform: process.platform, release: os.release(), cpus: os.cpus().length, totalMemGb: +(os.totalmem() / 2 ** 30).toFixed(1) },
  versions: { node: process.version },
  ports: { mongo: MONGO_PORT, api: API_PORT, zapApi: ZAP_PORT },
  isolation: { mongo: `127.0.0.1:${MONGO_PORT} replicaSet=${REPL_SET} (dbpath efímero)`, database: DB_NAME, atlas: false, realData: false },
  phases: {},
  problems: [],
  warnings: [],
};
const phase = (name) => { meta.phases[name] = new Date().toISOString(); currentPhase = name; log(`[fase] ${name}`); };
let currentPhase = 'init';

// ---------- 1. verificación del árbol evaluado ----------
function verifyTree() {
  const head = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', EXPECT_SHA], { encoding: 'utf8' }).trim();
  if (head !== EXPECT_SHA) throw new Error(`SHA esperado ${EXPECT_SHA} no coincide con ${head}`);
  const tree = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', `${EXPECT_SHA}^{tree}`], { encoding: 'utf8' }).trim();
  const lsTree = execFileSync('git', ['-C', REPO_ROOT, 'ls-tree', '-r', EXPECT_SHA], { encoding: 'utf8', maxBuffer: 64 * 2 ** 20 })
    .split('\n').filter(Boolean).map((l) => { const [m, path] = l.split('\t'); const [, type, sha] = m.split(' '); return { type, sha, path }; });
  const mismatches = [];
  for (const e of lsTree.filter((x) => x.type === 'blob')) {
    const file = join(TARGET, ...e.path.split('/'));
    if (!existsSync(file)) { mismatches.push({ path: e.path, reason: 'missing' }); continue; }
    const buf = readFileSync(file);
    const sha = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
    if (sha !== e.sha) mismatches.push({ path: e.path, reason: 'blob-mismatch', sha256: createHash('sha256').update(buf).digest('hex') });
  }
  const listFiles = (d) => readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.name === 'node_modules' || x.name === '.git' || x.name === 'dist' ? [] : x.isDirectory() ? listFiles(join(d, x.name)) : [join(d, x.name)]));
  const extra = listFiles(TARGET).map((f) => relative(TARGET, f).split(sep).join('/')).filter((p) => !lsTree.some((e) => e.path === p) && !p.startsWith('reports/final/owasp-activo/'));
  return { commit: head, tree, blobs: lsTree.length, mismatches, extraFiles: extra, exact: mismatches.length === 0 && extra.length === 0 };
}

// ---------- utilidades ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function portFree(port) {
  return new Promise((r) => { const s = createNetServer(); s.once('error', () => r(false)); s.listen(port, '127.0.0.1', () => s.close(() => r(true))); });
}
function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex'); }

// ---------- estado global ----------
let mongodProc = null; let mongodExit = null;
let zapProc = null; let zapExit = null;
let apiServer = null; let db = null;
const requestLog = [];
const probes = [];
const harnessErrors = [];
let probeTimer = null;
const eld = monitorEventLoopDelay({ resolution: 20 });

async function waitForPrimary(timeoutMs = 30000) {
  const uri = `mongodb://127.0.0.1:${MONGO_PORT}/?directConnection=true`;
  const deadline = Date.now() + timeoutMs; let initiated = false;
  while (Date.now() < deadline) {
    const c = new MongoClient(uri, { serverSelectionTimeoutMS: 800, connectTimeoutMS: 800 });
    try {
      await c.connect();
      if (!initiated) {
        try { await c.db('admin').command({ replSetInitiate: { _id: REPL_SET, members: [{ _id: 0, host: `127.0.0.1:${MONGO_PORT}` }] } }); } catch {}
        initiated = true;
      }
      const hello = await c.db('admin').command({ hello: 1 });
      const build = await c.db('admin').command({ buildInfo: 1 });
      await c.close();
      if (hello.isWritablePrimary) return { setName: hello.setName, version: build.version };
    } catch { try { await c.close(); } catch {} }
    await sleep(300);
  }
  throw new Error('Timeout esperando primario del Replica Set');
}

// ---------- inventario de rutas (bb18ae6) ----------
const API_ROUTES = `GET /health/live|GET /health/ready|GET /health|GET /monitoring/metrics|GET /monitoring/alerts|GET /monitoring/logs|POST /uploads/product-image|GET /database/status|GET /audit/logs|GET /dashboard/stats|GET /products|GET /products/:id|POST /products|PUT /products/:id|DELETE /products/:id|POST /products/adjust-stock|GET /stores|GET /store-stock|GET /stock-transfers/suggestions|POST /stock-transfers|GET /purchase-orders|GET /purchase-orders/suggestions|POST /purchase-orders|PUT /purchase-orders/:id|POST /purchase-orders/:id/receive|DELETE /purchase-orders/:id|POST /stock-transfers/receive|GET /categories|POST /categories|DELETE /categories/:id|GET /suppliers|POST /suppliers|PUT /suppliers/:id|DELETE /suppliers/:id|GET /customers|POST /customers|PUT /customers/:id|DELETE /customers/:id|GET /inventory/movements|GET /quotes|GET /quotes/:id|POST /quotes|PUT /quotes/:id|DELETE /quotes/:id|POST /quotes/:id/convert-to-sale|GET /sales|GET /sales/:id|POST /sales|POST /sales/:id/cancel|GET /settings|PUT /settings|POST /auth/login|GET /auth/me|POST /auth/logout|GET /users|POST /users|PUT /users/:id|DELETE /users/:id|GET /system/raw-db|GET /system/sql-export|GET /database/mysql-script|POST /system/reset-demo`.split('|');
const BI_ROUTES = ['fact_ventas', 'fact_detalle_venta', 'fact_ordenes_compra', 'fact_detalle_orden_compra', 'fact_transferencias', 'fact_kardex', 'fact_cotizaciones', 'dim_productos', 'dim_clientes', 'dim_proveedores', 'dim_tiendas'].map((r) => `GET /bi/${r}`);
const INVENTORY = [...API_ROUTES, ...BI_ROUTES].map((s) => {
  const [method, path] = s.split(' ');
  const rx = new RegExp('^/api' + path.split('/').map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/') + '/?$');
  const specificity = path.split('/').filter((x) => x && !x.startsWith(':')).length;
  return { key: s, method, path, rx, specificity };
}).sort((a, b) => b.specificity - a.specificity);
const EXCLUDED = { 'POST /auth/logout': 'Revoca el JWT inyectado y dejaría el resto del escaneo sin autenticar.', 'POST /system/reset-demo': 'Reinicia la base sintética y borra las entidades sembradas durante el escaneo.' };
function matchRoute(method, pathname) {
  const hit = INVENTORY.find((r) => r.method === method && r.rx.test(pathname));
  return hit ? hit.key : null;
}

// ---------- servidor instrumentado ----------
function instrumentedServer(app) {
  return createServer((req, res) => {
    const t0 = performance.now();
    const ts = new Date().toISOString();
    const rawUrl = req.url || '';
    let pathname = rawUrl.split('?')[0];
    try { pathname = decodeURIComponent(pathname); } catch {}
    const src = req.headers['x-lab-probe'] ? 'probe' : req.headers['x-lab-harness'] ? 'harness' : 'zap';
    const scanRule = req.headers['x-zap-scan-id'] || null;
    let done = false;
    const finish = (aborted) => {
      if (done) return; done = true;
      requestLog.push({ ts, phase: currentPhase, src, method: req.method, path: rawUrl.length > 400 ? rawUrl.slice(0, 400) + '…' : rawUrl, route: matchRoute(req.method, pathname), rule: scanRule, status: res.statusCode, ms: +(performance.now() - t0).toFixed(1), aborted });
    };
    res.once('finish', () => finish(false));
    res.once('close', () => finish(!res.writableFinished));
    app(req, res);
  });
}

// ---------- sondas de estabilidad ----------
async function probeOnce(baseUrl, adminToken) {
  const t0 = performance.now(); const row = { ts: new Date().toISOString(), phase: currentPhase };
  try {
    const r = await fetch(`${baseUrl}/health/ready`, { headers: { 'x-lab-probe': '1' }, signal: AbortSignal.timeout(10000) });
    row.readyStatus = r.status; await r.arrayBuffer();
  } catch (e) { row.readyStatus = 0; row.readyError = String(e?.cause?.code || e?.name || e); }
  row.readyMs = +(performance.now() - t0).toFixed(1);
  try {
    const t1 = performance.now();
    const r = await fetch(`${baseUrl}/auth/me`, { headers: { 'x-lab-probe': '1', Authorization: `Bearer ${adminToken}` }, signal: AbortSignal.timeout(10000) });
    row.authStatus = r.status; row.authMs = +(performance.now() - t1).toFixed(1); await r.arrayBuffer();
  } catch (e) { row.authStatus = 0; row.authError = String(e?.cause?.code || e?.name || e); }
  const mu = process.memoryUsage();
  row.rssMb = +(mu.rss / 2 ** 20).toFixed(1); row.heapMb = +(mu.heapUsed / 2 ** 20).toFixed(1);
  row.eventLoopP99Ms = +(eld.percentile(99) / 1e6).toFixed(1); row.eventLoopMaxMs = +(eld.max / 1e6).toFixed(1); eld.reset();
  row.mongodAlive = mongodProc && mongodExit === null;
  row.zapAlive = zapProc && zapExit === null;
  probes.push(row);
  return row;
}

// ---------- ZAP API ----------
async function zapApi(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const r = await fetch(`http://127.0.0.1:${ZAP_PORT}/JSON/${path}/${qs ? '?' + qs : ''}`, { headers: { 'X-ZAP-API-Key': ZAP_API_KEY }, signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`ZAP API ${path} -> ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function stopMongod() {
  if (!mongodProc || mongodExit !== null) return;
  const c = new MongoClient(`mongodb://127.0.0.1:${MONGO_PORT}/?directConnection=true`, { serverSelectionTimeoutMS: 2000 });
  try { await c.connect(); await c.db('admin').command({ shutdown: 1, force: true }); } catch {} finally { try { await c.close(); } catch {} }
  for (let i = 0; i < 40 && mongodExit === null; i++) await sleep(250);
  if (mongodExit === null) { meta.problems.push('mongod no terminó tras shutdown; se forzó kill'); try { mongodProc.kill(); } catch {} }
}

async function run() {
  phase('verify-tree');
  const treeCheck = verifyTree();
  meta.treeVerification = { ...treeCheck, extraFiles: treeCheck.extraFiles.slice(0, 50), allowOverlay: ALLOW_OVERLAY };
  log('Árbol evaluado', { commit: treeCheck.commit, tree: treeCheck.tree, blobs: treeCheck.blobs, mismatches: treeCheck.mismatches.length, extra: treeCheck.extraFiles.length, allowOverlay: ALLOW_OVERLAY });
  if (!treeCheck.exact && !ALLOW_OVERLAY) throw new Error('El árbol evaluado no coincide exactamente con el commit');
  meta.harnessSha256 = sha256File(new URL(import.meta.url));

  for (const p of [MONGO_PORT, API_PORT, ZAP_PORT]) if (!(await portFree(p))) throw new Error(`Puerto ocupado: ${p}`);

  phase('mongo-start');
  mongodProc = spawn(MONGOD_BIN, ['--dbpath', dirs.mongo, '--port', String(MONGO_PORT), '--bind_ip', '127.0.0.1', '--replSet', REPL_SET, '--logpath', join(LAB, 'mongod.log')], { stdio: 'ignore' });
  mongodProc.once('exit', (code, sig) => { mongodExit = { code, sig, at: new Date().toISOString(), phase: currentPhase }; if (currentPhase !== 'shutdown') log('ALERTA mongod terminó inesperadamente', mongodExit); });
  const rs = await waitForPrimary();
  meta.versions.mongod = rs.version; meta.isolation.replicaSetConfirmed = rs.setName;
  log('Replica Set primario listo', rs);

  phase('backend-start');
  Object.assign(process.env, {
    MONGODB_URI: `mongodb://127.0.0.1:${MONGO_PORT}/?replicaSet=${REPL_SET}`,
    MONGODB_DATABASE: DB_NAME, JWT_SECRET, BI_API_KEY,
    FRONTEND_URL: 'http://127.0.0.1:5175', NODE_ENV: 'test', LOG_CONSOLE: 'false', LOG_DIR: dirs.logs,
  });
  delete process.env.PHANTOM_DEMO_MODE;
  process.chdir(dirs.cwd); // sin .env y con frontend/public/assets efímero para subidas
  const importTarget = (p) => import(pathToFileURL(join(TARGET, ...p.split('/'))).href);
  const { createApp } = await importTarget('backend/src/app.ts');
  ({ db } = await importTarget('backend/src/dataStore.ts'));
  const { signAuthToken } = await importTarget('backend/src/security.ts');
  await db.initialize();
  const app = createApp();
  apiServer = instrumentedServer(app);
  await new Promise((r, j) => { apiServer.once('error', j); apiServer.listen(API_PORT, '127.0.0.1', r); });
  const baseUrl = `http://127.0.0.1:${API_PORT}/api`;
  eld.enable();
  log('API aislada escuchando', baseUrl);

  const users = db.getUsers();
  const pick = (role) => users.find((u) => u.role === role && u.status === 'active');
  const tokens = { anonymous: null };
  for (const role of ['admin', 'warehouse', 'cashier', 'collaborator']) {
    const u = pick(role); tokens[role] = signAuthToken({ id: u.id, username: u.username, role: u.role }); secrets.add(tokens[role]);
  }
  const H = (token, extra = {}) => ({ 'Content-Type': 'application/json', 'x-lab-harness': '1', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra });

  probeTimer = setInterval(() => { probeOnce(baseUrl, tokens.admin).catch((e) => harnessErrors.push(String(e))); }, 5000);
  await probeOnce(baseUrl, tokens.admin);

  const dbStatus = await (await fetch(`${baseUrl}/database/status`, { headers: H(tokens.admin) })).json();
  meta.isolation.databaseStatus = dbStatus;
  log('Estado DB reportado por la API', dbStatus);

  // RBAC (mismo conjunto que el runner corregido)
  phase('rbac');
  const firstProduct = db.getProducts()[0]; const firstSupplier = db.getSuppliers()[0];
  const rbacChecks = [
    ['GET', '/health', null, [200, 200, 200, 200, 200]], ['GET', '/health/live', null, [200, 200, 200, 200, 200]], ['GET', '/health/ready', null, [200, 200, 200, 200, 200]],
    ['GET', '/products', null, [401, 200, 200, 200, 200]],
    ['POST', '/products', { name: 'RBAC Probe', category: 'Test', costPrice: 10, sellingPrice: 20, stock: 1 }, [401, 201, 201, 403, 403]],
    ['PUT', `/products/${firstProduct.id}`, { description: 'ok' }, [401, 200, 200, 403, 403]],
    ['DELETE', '/products/nonexistent-rbac', null, [401, 404, 403, 403, 403]],
    ['GET', '/sales', null, [401, 200, 403, 200, 200]], ['GET', '/quotes', null, [401, 200, 403, 200, 200]],
    ['POST', '/purchase-orders', { supplierId: firstSupplier.id, items: [{ productId: firstProduct.id, quantity: 1 }] }, [401, 201, 201, 403, 403]],
    ['DELETE', '/purchase-orders/nonexistent-rbac', null, [401, 404, 403, 403, 403]],
    ['GET', '/users', null, [401, 200, 403, 403, 403]], ['GET', '/audit/logs', null, [401, 200, 403, 403, 403]],
    ['GET', '/monitoring/metrics', null, [401, 200, 403, 403, 403]], ['GET', '/monitoring/alerts', null, [401, 200, 403, 403, 403]],
    ['GET', '/monitoring/logs', null, [401, 200, 403, 403, 403]], ['GET', '/database/mysql-script', null, [401, 200, 403, 403, 403]],
    ['GET', '/system/raw-db', null, [401, 200, 403, 403, 403]], ['PUT', '/settings', { website: 'https://phantom.local' }, [401, 200, 403, 403, 403]],
  ];
  const roles = ['anonymous', 'admin', 'warehouse', 'cashier', 'collaborator'];
  const rbac = []; let rbacPass = 0; let rbacTotal = 0;
  for (const [method, path, body, exp] of rbacChecks) {
    const row = { method, path, results: {} };
    for (let i = 0; i < roles.length; i++) {
      const r = await fetch(`${baseUrl}${path}`, { method, headers: H(tokens[roles[i]]), ...(body ? { body: JSON.stringify(body) } : {}) });
      await r.arrayBuffer();
      const pass = r.status === exp[i]; rbacTotal++; if (pass) rbacPass++;
      row.results[roles[i]] = { actual: r.status, expected: exp[i], pass };
    }
    rbac.push(row);
  }
  for (const [label, headers, exp] of [['withoutApiKey', {}, 401], ['withApiKey', { 'x-api-key': BI_API_KEY }, 200]]) {
    const r = await fetch(`${baseUrl}/bi/fact_ventas`, { headers: { 'x-lab-harness': '1', ...headers } }); await r.arrayBuffer();
    rbacTotal++; if (r.status === exp) rbacPass++;
    rbac.push({ method: 'GET', path: '/bi/fact_ventas', results: { [label]: { actual: r.status, expected: exp, pass: r.status === exp } } });
  }
  writeJson('rbac-matrix.json', { generatedAt: new Date().toISOString(), totalChecks: rbacTotal, passedChecks: rbacPass, checks: rbac });
  log(`RBAC ${rbacPass}/${rbacTotal}`);
  if (rbacPass !== rbacTotal) meta.warnings.push(`RBAC previo: ${rbacTotal - rbacPass} comprobaciones no coinciden con lo esperado`);

  // Semillas sintéticas (todas validadas)
  phase('seed');
  const seedLog = [];
  async function seed(name, method, path, body, expect = [200, 201]) {
    const r = await fetch(`${baseUrl}${path}`, { method, headers: H(tokens.admin), body: body ? JSON.stringify(body) : undefined });
    const json = await r.json().catch(() => ({}));
    seedLog.push({ name, method, path, status: r.status });
    if (!expect.includes(r.status)) throw new Error(`Semilla ${name} falló: ${r.status} ${JSON.stringify(json).slice(0, 200)}`);
    return json.data;
  }
  const stamp = Date.now().toString(36);
  const prod = await seed('product', 'POST', '/products', { name: 'ZAP Target Product', category: 'ZAP', costPrice: 15, sellingPrice: 30, stock: 500, minStock: 2, unit: 'UND' });
  const prodDel = await seed('productDel', 'POST', '/products', { name: 'ZAP Delete Product', category: 'ZAP', costPrice: 10, sellingPrice: 20, stock: 5, minStock: 1, unit: 'UND' });
  const catDel = await seed('categoryDel', 'POST', '/categories', { name: 'ZAP Delete Category', description: 'Synthetic', color: 'blue' });
  const cust = await seed('customer', 'POST', '/customers', { name: 'ZAP Customer', taxId: '20999888771', email: 'zap@example.local', phone: '999000111' });
  const custDel = await seed('customerDel', 'POST', '/customers', { name: 'ZAP Customer Del', taxId: '20999888773', email: 'zapdel@example.local', phone: '999000333' });
  const sup = await seed('supplier', 'POST', '/suppliers', { name: 'ZAP Supplier', taxId: '20999888772', email: 'sup@example.local', phone: '999000222' });
  const supDel = await seed('supplierDel', 'POST', '/suppliers', { name: 'ZAP Supplier Del', taxId: '20999888774', email: 'supdel@example.local', phone: '999000444' });
  const quoteBody = { customerId: cust.id, customerName: cust.name, items: [{ productId: prod.id, quantity: 1 }] };
  const quote = await seed('quote', 'POST', '/quotes', quoteBody);
  const quoteDel = await seed('quoteDel', 'POST', '/quotes', quoteBody);
  const quoteConv = await seed('quoteConvert', 'POST', '/quotes', quoteBody);
  const poBody = { supplierId: sup.id, items: [{ productId: prod.id, quantity: 2, unitCost: 15 }] };
  const po = await seed('purchaseOrder', 'POST', '/purchase-orders', poBody);
  const poDel = await seed('purchaseOrderDel', 'POST', '/purchase-orders', poBody);
  const poRecv = await seed('purchaseOrderReceive', 'POST', '/purchase-orders', poBody);
  const saleBody = { customerId: cust.id, customerName: cust.name, voucherType: 'BOLETA', paymentMethod: 'CASH', items: [{ productId: prod.id, quantity: 1 }] };
  const sale = await seed('sale', 'POST', '/sales', saleBody);
  const saleCancel = await seed('saleCancel', 'POST', '/sales', saleBody);
  const transfer = await seed('transfer', 'POST', '/stock-transfers', { productId: prod.id, toStoreId: 'store-01', quantity: 1, notes: 'ZAP seed transfer' });
  const userBody = (n) => ({ username: `zaplab.${n}.${stamp}`, name: `ZAP Lab ${n}`, email: `zaplab.${n}.${stamp}@example.local`, password: SYNTH_PASSWORD, role: 'collaborator' });
  const userUpd = await seed('userUpdate', 'POST', '/users', userBody('upd'));
  const userDel = await seed('userDelete', 'POST', '/users', userBody('del'));
  const transferGuide = Array.isArray(transfer) ? transfer[0].guideNumber : transfer.guideNumber;
  writeJson('seed-results.json', seedLog);
  log(`Semillas creadas: ${seedLog.length}`);

  // Plan de peticiones (inventario completo salvo exclusiones justificadas)
  const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const g = (p) => ({ url: `${baseUrl}${p}`, method: 'GET' });
  const w = (method, p, body) => ({ url: `${baseUrl}${p}`, method, ...(body ? { data: JSON.stringify(body) } : {}) });
  const requests = [
    g('/health'), g('/health/live'), g('/health/ready'), g('/settings'), g('/auth/me'), g('/dashboard/stats'),
    g('/products'), g(`/products/${prod.id}`), g('/categories'), g('/stores'), g('/store-stock'), g('/inventory/movements'),
    g('/stock-transfers/suggestions'), g('/purchase-orders'), g('/purchase-orders/suggestions'), g('/suppliers'), g('/customers'),
    g('/quotes'), g(`/quotes/${quote.id}`), g('/sales'), g(`/sales/${sale.id}`), g('/users'), g('/audit/logs'), g('/database/status'),
    g('/monitoring/metrics'), g('/monitoring/alerts'), g('/monitoring/logs'), g('/system/raw-db'), g('/system/sql-export'), g('/database/mysql-script'),
    ...BI_ROUTES.map((r) => g(r.split(' ')[1])),
    w('POST', '/auth/login', { username: 'invalid_zap', password: 'wrong' }),
    w('POST', '/products', { name: 'ZAP Created Prod', category: 'ZAP', costPrice: 12, sellingPrice: 24, stock: 10, minStock: 1, unit: 'UND' }),
    w('POST', '/products/adjust-stock', { productId: prod.id, type: 'IN_ADJUSTMENT', quantity: 2, notes: 'ZAP adjust' }),
    w('POST', '/categories', { name: 'ZAP Cat Created', description: 'Test', color: 'green' }),
    w('POST', '/suppliers', { name: 'ZAP Sup Created', taxId: '20888777661' }),
    w('POST', '/customers', { name: 'ZAP Cust Created', taxId: '20888777662' }),
    w('POST', '/quotes', quoteBody),
    w('POST', '/sales', saleBody),
    w('POST', '/purchase-orders', poBody),
    w('POST', '/stock-transfers', { productId: prod.id, toStoreId: 'store-01', quantity: 1, notes: 'ZAP transfer' }),
    w('POST', '/stock-transfers/receive', { guideNumber: transferGuide, storeId: 'store-01' }),
    w('POST', `/purchase-orders/${poRecv.id}/receive`, {}),
    w('POST', `/quotes/${quoteConv.id}/convert-to-sale`, { voucherType: 'BOLETA', paymentMethod: 'CASH', sellerName: 'ZAP', storeId: 'store-01' }),
    w('POST', `/sales/${saleCancel.id}/cancel`, { reason: 'ZAP lab cancel' }),
    w('POST', '/uploads/product-image', { dataUrl: PNG_1x1, fileName: 'zap.png' }),
    w('POST', '/users', userBody('created')),
    w('PUT', `/products/${prod.id}`, { name: 'ZAP Target Product Updated', sellingPrice: 32 }),
    w('PUT', `/suppliers/${sup.id}`, { notes: 'Updated by ZAP' }),
    w('PUT', `/customers/${cust.id}`, { notes: 'Updated by ZAP' }),
    w('PUT', `/quotes/${quote.id}`, { notes: 'Updated by ZAP' }),
    w('PUT', `/purchase-orders/${po.id}`, { notes: 'Updated by ZAP' }),
    w('PUT', '/settings', { website: 'https://phantom-zap.local' }),
    w('PUT', `/users/${userUpd.id}`, { name: 'ZAP Lab Updated' }),
    w('DELETE', `/categories/${catDel.id}`), w('DELETE', `/purchase-orders/${poDel.id}`), w('DELETE', `/quotes/${quoteDel.id}`),
    w('DELETE', `/products/${prodDel.id}`), w('DELETE', `/suppliers/${supDel.id}`), w('DELETE', `/customers/${custDel.id}`),
    w('DELETE', `/users/${userDel.id}`),
  ];
  const plannedRoutes = requests.map((r) => matchRoute(r.method, new URL(r.url).pathname));
  const unplanned = INVENTORY.map((r) => r.key).filter((k) => !plannedRoutes.includes(k));
  meta.requestPlan = { total: requests.length, byMethod: requests.reduce((a, r) => ((a[r.method] = (a[r.method] || 0) + 1), a), {}), unplannedRoutes: unplanned, excluded: EXCLUDED };
  if (unplanned.some((k) => !EXCLUDED[k])) throw new Error(`Rutas sin planificar: ${unplanned.filter((k) => !EXCLUDED[k]).join(', ')}`);

  const yq = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const requestsYaml = requests.map((r) => [`      - url: ${yq(r.url)}`, `        method: ${yq(r.method)}`, ...(r.data ? [`        data: ${yq(r.data)}`] : [])].join('\n')).join('\n');
  const reportDir = OUT.replaceAll('\\', '/');
  const planYaml = `env:
  contexts:
    - name: PhantomERP-API-Lab
      urls:
        - http://127.0.0.1:${API_PORT}
      includePaths:
        - http://127.0.0.1:${API_PORT}/api/.*
      excludePaths:
        - http://127.0.0.1:${API_PORT}/api/auth/logout
        - http://127.0.0.1:${API_PORT}/api/system/reset-demo
  parameters:
    failOnError: true
    failOnWarning: false
    progressToStdout: true

jobs:
  - type: replacer
    parameters:
      deleteAllRules: true
    rules:
      - description: Inject Admin Bearer JWT
        url: http://127.0.0.1:${API_PORT}/api/.*
        matchType: req_header
        matchString: Authorization
        replacementString: Bearer ${tokens.admin}
        tokenProcessing: false
      - description: Inject BI API Key
        url: http://127.0.0.1:${API_PORT}/api/bi/.*
        matchType: req_header
        matchString: x-api-key
        replacementString: ${BI_API_KEY}
        tokenProcessing: false
      - description: Set JSON Content-Type
        url: http://127.0.0.1:${API_PORT}/api/.*
        matchType: req_header
        matchString: Content-Type
        replacementString: application/json
        tokenProcessing: false

  - type: requestor
    parameters: {}
    requests:
${requestsYaml}

  - type: passiveScan-wait
    parameters:
      maxDuration: 0

  - type: activeScan
    parameters:
      context: PhantomERP-API-Lab
      maxRuleDurationInMins: 0
      maxScanDurationInMins: 0
      threadPerHost: 4
      injectPluginIdInHeader: true
    policyDefinition:
      defaultStrength: medium
      defaultThreshold: medium

  - type: passiveScan-wait
    parameters:
      maxDuration: 0

  - type: report
    parameters:
      template: traditional-html
      reportDir: ${yq(reportDir)}
      reportFile: zap-report.html
      reportTitle: "OWASP ZAP 2.17.1 - Phantom ERP ${EXPECT_SHA.slice(0, 12)} (activo + pasivo autenticado)"
      reportDescription: "Laboratorio aislado: Replica Set MongoDB local y datos sinteticos. Commit evaluado ${EXPECT_SHA}."

  - type: report
    parameters:
      template: traditional-json
      reportDir: ${yq(reportDir)}
      reportFile: zap-report.json
      reportTitle: "OWASP ZAP 2.17.1 - Phantom ERP ${EXPECT_SHA.slice(0, 12)} (activo + pasivo autenticado)"
`;
  const planPath = join(LAB, 'zap-plan.yaml');
  writeFileSync(planPath, planYaml, 'utf8');
  writeFileSync(join(OUT, 'zap-plan.sanitized.yaml'), sanitize(planYaml), 'utf8');

  // ---------- browser preflight para DomXssScanRule (40026) ----------
  const browserPreflight = {
    firefoxInstalled: existsSync('C:\\Program Files\\Mozilla Firefox\\firefox.exe') || existsSync('C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe'),
    chromePath: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find((p) => existsSync(p)) || null,
    edgePath: ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => existsSync(p)) || null,
    requestedBrowser: argv['domxss-browser'] || process.env.PHANTOM_ZAP_DOMXSS_BROWSER || null,
    requestedChromeDriver: argv['chromedriver'] || process.env.PHANTOM_ZAP_CHROMEDRIVER || null,
    configuredDomXssBrowser: null,
  };
  const zapExtraArgs = [];
  if (browserPreflight.requestedBrowser) {
    browserPreflight.configuredDomXssBrowser = browserPreflight.requestedBrowser;
    zapExtraArgs.push('-config', `rules.domxss.browserid=${browserPreflight.requestedBrowser}`);
    if (browserPreflight.requestedChromeDriver && existsSync(browserPreflight.requestedChromeDriver)) {
      zapExtraArgs.push('-config', `selenium.chromeDriver=${browserPreflight.requestedChromeDriver}`);
    }
  } else if (browserPreflight.firefoxInstalled) {
    browserPreflight.configuredDomXssBrowser = 'firefox-headless';
  } else {
    meta.warnings.push('DomXssScanRule (40026): Firefox no está instalado y no hay driver compatible configurado para Chrome/Edge en entorno offline.');
  }
  meta.browserPreflight = browserPreflight;

  // ---------- ZAP ----------
  phase('zap-start');
  const consolePath = join(LAB, 'zap-console.log');
  zapProc = spawn('cmd.exe', ['/c', ZAP_BAT, '-daemon', '-host', '127.0.0.1', '-port', String(ZAP_PORT), '-dir', dirs.zapHome,
    '-config', `api.key=${ZAP_API_KEY}`, ...zapExtraArgs], { cwd: ZAP_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  const onOut = (b) => { appendFileSync(consolePath, b); };
  zapProc.stdout.on('data', onOut); zapProc.stderr.on('data', onOut);
  zapProc.once('error', (e) => { harnessErrors.push(`spawn ZAP: ${e}`); });
  zapProc.once('close', (code, signal) => { zapExit = { code, signal, at: new Date().toISOString(), phase: currentPhase }; log('ZAP terminó', zapExit); });

  let version = null;
  for (let i = 0; i < 240 && !version && zapExit === null; i++) {
    try { version = (await zapApi('core/view/version')).version; } catch { await sleep(1000); }
  }
  if (!version) throw new Error('ZAP no respondió en su API');
  meta.versions.zap = version;
  meta.versions.java = String(spawnSync('java', ['-version'], { encoding: 'utf8' }).stderr || '').trim().split(/\r?\n/);
  log('ZAP listo', version);
  const addons = await zapApi('autoupdate/view/installedAddons').catch((e) => ({ error: String(e) }));
  writeJson('zap-installed-addons.json', addons);
  writeJson('zap-pscan-rules.json', await zapApi('pscan/view/scanners').catch((e) => ({ error: String(e) })));
  writeJson('zap-ascan-default-policy-rules.json', await zapApi('ascan/view/scanners').catch((e) => ({ error: String(e) })));

  phase('zap-plan');
  const { planId } = await zapApi('automation/action/runPlan', { filePath: planPath });
  meta.zapPlanId = planId;
  const planStart = Date.now();
  let progress = null; let lastAscan = '';
  const ascanTimeline = [];
  while (Date.now() - planStart < MAX_PLAN_MINUTES * 60000) {
    if (zapExit !== null) throw new Error('ZAP terminó durante el plan');
    progress = await zapApi('automation/view/planProgress', { planId }).catch((e) => ({ error: String(e) }));
    const scans = await zapApi('ascan/view/scans').catch(() => ({ scans: [] }));
    const running = (scans.scans || []).find((s) => s.state === 'RUNNING');
    if (running) { if (currentPhase !== 'active-scan') phase('active-scan'); }
    else if (currentPhase === 'active-scan') phase('post-active');
    const summary = (scans.scans || []).map((s) => `${s.id}:${s.state}:${s.progress}%`).join(',');
    if (summary !== lastAscan) { lastAscan = summary; ascanTimeline.push({ ts: new Date().toISOString(), scans: scans.scans }); log('ascan', summary || '(sin escaneos aún)'); }
    if (progress.finished) break;
    await sleep(3000);
  }
  meta.planDurationSec = Math.round((Date.now() - planStart) / 1000);
  if (!progress?.finished) { meta.problems.push(`El plan no terminó en ${MAX_PLAN_MINUTES} min`); }
  phase('collect');
  writeJson('zap-plan-progress.json', progress);
  writeJson('zap-ascan-timeline.json', ascanTimeline);
  const scans = (await zapApi('ascan/view/scans')).scans || [];
  writeJson('zap-ascan-scans.json', scans);
  const scanDetails = [];
  for (const s of scans) {
    const prog = await zapApi('ascan/view/scanProgress', { scanId: s.id });
    const msgs = await zapApi('ascan/view/messagesIds', { scanId: s.id }).catch(() => ({ messagesIds: [] }));
    scanDetails.push({ scanId: s.id, state: s.state, progress: s.progress, reqCount: s.reqCount, alertCount: s.alertCount, newAlertCount: s.newAlertCount, messagesCount: (msgs.messagesIds || []).length, scanProgress: prog.scanProgress });
  }
  writeJson('zap-ascan-progress.json', scanDetails);
  writeJson('zap-stats.json', await zapApi('stats/view/stats').catch((e) => ({ error: String(e) })));
  writeJson('zap-alerts-summary-api.json', await zapApi('alert/view/alertsSummary').catch((e) => ({ error: String(e) })));
  writeJson('zap-alerts-api.json', await zapApi('alert/view/alerts', { baseurl: `http://127.0.0.1:${API_PORT}`, start: 0, count: 10000 }).catch((e) => ({ error: String(e) })));
  writeJson('zap-urls.json', await zapApi('core/view/urls').catch((e) => ({ error: String(e) })));
  writeJson('zap-pscan-records-to-scan.json', await zapApi('pscan/view/recordsToScan').catch((e) => ({ error: String(e) })));
  meta.zapNumberOfMessages = (await zapApi('core/view/numberOfMessages', { baseurl: `http://127.0.0.1:${API_PORT}` }).catch(() => ({}))).numberOfMessages;

  // comprobación funcional posterior
  phase('post-checks');
  const post = {};
  for (const [k, p] of [['ready', '/health/ready'], ['authMe', '/auth/me'], ['products', '/products']]) {
    const r = await fetch(`${baseUrl}${p}`, { headers: H(tokens.admin) }); post[k] = r.status; await r.arrayBuffer();
  }
  post.counts = { products: db.getProducts().length, users: db.getUsers().length, suppliers: db.getSuppliers().length };
  meta.postScanChecks = post;
  log('Comprobaciones posteriores', post);
  await probeOnce(baseUrl, tokens.admin);

  // ZAP shutdown
  phase('zap-shutdown');
  await zapApi('core/action/shutdown').catch((e) => meta.warnings.push(`shutdown ZAP: ${e}`));
  for (let i = 0; i < 120 && zapExit === null; i++) await sleep(500);
  if (zapExit === null) {
    meta.problems.push('ZAP no terminó tras shutdown; se forzó taskkill');
    try { execFileSync('taskkill', ['/PID', String(zapProc.pid), '/T', '/F']); } catch {}
    for (let i = 0; i < 20 && zapExit === null; i++) await sleep(500);
  }
  meta.zapExit = zapExit;
}

async function finalize(fatal) {
  phase('shutdown');
  if (probeTimer) clearInterval(probeTimer);
  if (zapProc && zapExit === null) { try { execFileSync('taskkill', ['/PID', String(zapProc.pid), '/T', '/F']); } catch {} }
  if (apiServer) await new Promise((r) => apiServer.close(() => r()));
  try { await db?.close(); } catch (e) { meta.warnings.push(`db.close: ${e}`); }
  await stopMongod();
  meta.mongodExit = mongodExit;
  meta.finishedAt = new Date().toISOString();
  meta.durationSec = Math.round((Date.parse(meta.finishedAt) - Date.parse(meta.startedAt)) / 1000);
  if (fatal) meta.problems.push(`Fatal: ${fatal?.stack || fatal}`);
  if (harnessErrors.length) meta.problems.push(...harnessErrors.map((e) => `harness: ${e}`));

  // copiar logs sanitizados
  const zapLog = join(dirs.zapHome, 'zap.log');
  const copies = [[zapLog, 'zap.log.sanitized.txt'], [join(LAB, 'zap-console.log'), 'zap-console.sanitized.txt'], [join(LAB, 'mongod.log'), 'mongod.log.sanitized.txt']];
  for (const [src, dst] of copies) {
    if (existsSync(src)) writeFileSync(join(OUT, dst), sanitize(readFileSync(src, 'utf8')), 'utf8');
    else meta.problems.push(`No se encontró ${src}`);
  }
  // logs adicionales rotados de ZAP
  if (existsSync(dirs.zapHome)) for (const f of readdirSync(dirs.zapHome).filter((f) => /^zap\.log\.\d+$/.test(f))) {
    writeFileSync(join(OUT, `${f}.sanitized.txt`), sanitize(readFileSync(join(dirs.zapHome, f), 'utf8')), 'utf8');
  }
  const appLogs = existsSync(dirs.logs) ? readdirSync(dirs.logs) : [];
  for (const f of appLogs) writeFileSync(join(OUT, `backend-${f}.sanitized.txt`), sanitize(readFileSync(join(dirs.logs, f), 'utf8')), 'utf8');

  // peticiones, sondas y cobertura
  writeFileSync(join(OUT, 'backend-requests.ndjson'), requestLog.map((r) => sanitize(JSON.stringify(r))).join('\n') + '\n', 'utf8');
  writeJson('stability-probes.json', probes);
  const zapReq = requestLog.filter((r) => r.src === 'zap');
  const coverage = INVENTORY.map((r) => r.key).sort().map((key) => {
    const rows = zapReq.filter((x) => x.route === key);
    const active = rows.filter((x) => x.rule); const passive = rows.filter((x) => !x.rule);
    const statuses = (list) => list.reduce((a, x) => ((a[x.status] = (a[x.status] || 0) + 1), a), {});
    return { route: key, excluded: EXCLUDED[key] || null, requestorHits: passive.length, requestorStatuses: statuses(passive), activeHits: active.length, activeRules: [...new Set(active.map((x) => x.rule))].length, activeStatuses: statuses(active), active5xx: active.filter((x) => x.status >= 500).length, active401: active.filter((x) => x.status === 401).length };
  });
  const unmatched = zapReq.filter((x) => !x.route);
  const byRule = {};
  for (const x of zapReq.filter((x) => x.rule)) { const b = (byRule[x.rule] ||= { requests: 0, routes: new Set(), s5xx: 0, unmatched: 0 }); b.requests++; if (x.route) b.routes.add(x.route); else b.unmatched++; if (x.status >= 500) b.s5xx++; }
  const all5xx = zapReq.filter((x) => x.status >= 500);
  writeJson('coverage.json', {
    inventoryRoutes: INVENTORY.length,
    plannedRoutes: INVENTORY.length - Object.keys(EXCLUDED).length,
    excluded: EXCLUDED,
    routesReachedByRequestor: coverage.filter((c) => c.requestorHits > 0).length,
    routesActivelyScanned: coverage.filter((c) => c.activeHits > 0).length,
    routesActivelyScannedByMethod: coverage.filter((c) => c.activeHits > 0).reduce((a, c) => { const m = c.route.split(' ')[0]; a[m] = (a[m] || 0) + 1; return a; }, {}),
    totalZapRequests: zapReq.length, totalActiveRequests: zapReq.filter((x) => x.rule).length,
    unmatchedZapRequests: unmatched.length, unmatchedSample: unmatched.slice(0, 30).map((x) => `${x.method} ${x.path} -> ${x.status} [${x.rule}]`),
    zap5xx: all5xx.length, zap5xxByRoute: all5xx.reduce((a, x) => { const k = `${x.route || 'unmatched'} ${x.status}`; a[k] = (a[k] || 0) + 1; return a; }, {}),
    zap5xxSample: all5xx.slice(0, 40).map((x) => `${x.ts} ${x.method} ${x.path} -> ${x.status} [${x.rule}]`),
    abortedRequests: zapReq.filter((x) => x.aborted).length,
    byRule: Object.fromEntries(Object.entries(byRule).map(([k, v]) => [k, { requests: v.requests, routes: v.routes.size, unmatched: v.unmatched, s5xx: v.s5xx }])),
    routes: coverage,
  });

  const failedProbes = probes.filter((p) => p.readyStatus !== 200 || p.authStatus !== 200);
  meta.stability = {
    probes: probes.length, failedProbes: failedProbes.length, failedSample: failedProbes.slice(0, 20),
    maxReadyMs: Math.max(0, ...probes.map((p) => p.readyMs || 0)), maxAuthMs: Math.max(0, ...probes.map((p) => p.authMs || 0)),
    maxRssMb: Math.max(0, ...probes.map((p) => p.rssMb || 0)), maxEventLoopMs: Math.max(0, ...probes.map((p) => p.eventLoopMaxMs || 0)),
    mongodUnexpectedExit: mongodExit && mongodExit.phase !== 'shutdown' ? mongodExit : null,
  };

  // reportes vigentes
  const fresh = (f) => { const s = statSync(join(OUT, f), { throwIfNoEntry: false }); return !!s && s.mtimeMs >= Date.parse(meta.phases['zap-plan'] || meta.startedAt); };
  meta.reportsFresh = { html: fresh('zap-report.html'), json: fresh('zap-report.json') };

  // código de salida del harness
  const reasons = [...meta.problems];
  const progressFile = join(OUT, 'zap-plan-progress.json');
  const progress = existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, 'utf8')) : null;
  if (!progress?.finished) reasons.push('Plan AF sin finalizar');
  if (progress?.error?.length) reasons.push(`Plan AF con ${progress.error.length} errores`);
  if (!meta.reportsFresh.html || !meta.reportsFresh.json) reasons.push('Reportes HTML/JSON ausentes o no vigentes');
  if (meta.zapExit?.code !== 0) reasons.push(`Código de salida JVM ZAP = ${meta.zapExit?.code}`);
  if (meta.stability.mongodUnexpectedExit) reasons.push('mongod terminó durante el escaneo');
  if (failedProbes.length) reasons.push(`${failedProbes.length} sondas de salud fallidas`);
  meta.exit = { harnessExitCode: reasons.length ? 1 : 0, reasons };
  writeJson('run-metadata.json', meta);
  writeFileSync(join(OUT, 'exit-code.txt'), `harness=${meta.exit.harnessExitCode}\nzap_jvm=${meta.zapExit?.code ?? 'n/a'}\n`, 'utf8');
  log('FIN', meta.exit);
  process.exitCode = meta.exit.harnessExitCode;
}

run().then(() => finalize(null), (e) => { log('ERROR FATAL', String(e?.stack || e)); return finalize(e); })
  .catch((e) => { console.error('Error en finalize', e); process.exitCode = 1; })
  .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 2000));
