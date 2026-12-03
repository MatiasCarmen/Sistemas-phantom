import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';

const WORKSPACE = resolve(process.cwd());
const REPORTS_FINAL_DIR = join(WORKSPACE, 'reports', 'final');
mkdirSync(REPORTS_FINAL_DIR, { recursive: true });

const MONGOD_BIN = process.env.PHANTOM_LAB_MONGOD || 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
const ZAP_BAT = 'C:\\Program Files\\ZAP\\Zed Attack Proxy\\zap.bat';
const MONGO_PORT = 27028;
const REPL_SET = 'rsZapFull';
const API_PORT = 3055;
const DB_NAME = `phantom_zap_full_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const JWT_SECRET = `zap-ephemeral-secret-${randomUUID()}-${randomUUID()}`;
const BI_API_KEY = `zap-ephemeral-bi-key-${randomUUID()}`;

const tempMongoDir = mkdtempSync(join(tmpdir(), 'phantom-zap-rs-'));
const tempZapDir = mkdtempSync(join(tmpdir(), 'phantom-zap-plan-'));

let mongodProc = null;
let apiServer = null;
let db;

async function waitForPrimary(timeoutMs = 20000) {
  const directUri = `mongodb://127.0.0.1:${MONGO_PORT}/?directConnection=true`;
  const deadline = Date.now() + timeoutMs;
  let initiated = false;
  while (Date.now() < deadline) {
    const c = new MongoClient(directUri, { serverSelectionTimeoutMS: 800, connectTimeoutMS: 800 });
    try {
      await c.connect();
      if (!initiated) {
        try {
          await c.db('admin').command({
            replSetInitiate: { _id: REPL_SET, members: [{ _id: 0, host: `127.0.0.1:${MONGO_PORT}` }] },
          });
        } catch {}
        initiated = true;
      }
      const hello = await c.db('admin').command({ hello: 1 });
      await c.close();
      if (hello.isWritablePrimary) return;
    } catch {
      try { await c.close(); } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timeout esperando primario de Replica Set local para ZAP');
}

async function stopProc(proc) {
  if (!proc) return;
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolveStop(); }, 4000);
    proc.once('exit', () => { clearTimeout(timer); resolveStop(); });
    try { proc.kill(); } catch { clearTimeout(timer); resolveStop(); }
  });
}

async function run() {
  try {
    console.log('[ZAP-Runner] Starting isolated local MongoDB Replica Set on port', MONGO_PORT);
    mongodProc = spawn(
      MONGOD_BIN,
      ['--dbpath', tempMongoDir, '--port', String(MONGO_PORT), '--bind_ip', '127.0.0.1', '--replSet', REPL_SET, '--quiet'],
      { stdio: 'ignore' }
    );
    await waitForPrimary();

    process.env.MONGODB_URI = `mongodb://127.0.0.1:${MONGO_PORT}/?replicaSet=${REPL_SET}`;
    process.env.MONGODB_DATABASE = DB_NAME;
    process.env.JWT_SECRET = JWT_SECRET;
    process.env.BI_API_KEY = BI_API_KEY;
    process.env.FRONTEND_URL = 'http://127.0.0.1:5175';
    process.env.NODE_ENV = 'test';
    process.env.LOG_CONSOLE = 'false';
    process.env.LOG_DIR = join(tempZapDir, 'logs');

    const { createApp } = await import('../../backend/src/app.ts');
    ({ db } = await import('../../backend/src/dataStore.ts'));
    const { signAuthToken } = await import('../../backend/src/security.ts');

    await db.initialize();
    const app = createApp();
    apiServer = app.listen(API_PORT, '127.0.0.1');
    await new Promise((r) => apiServer.once('listening', r));
    const baseUrl = `http://127.0.0.1:${API_PORT}/api`;
    console.log('[ZAP-Runner] Isolated Phantom ERP API listening on', baseUrl);

    const users = db.getUsers();
    const admin = users.find((u) => u.role === 'admin' && u.status === 'active');
    const warehouse = users.find((u) => u.role === 'warehouse' && u.status === 'active');
    const cashier = users.find((u) => u.role === 'cashier' && u.status === 'active');
    const collaborator = users.find((u) => u.role === 'collaborator' && u.status === 'active');

    const tokens = {
      anonymous: null,
      admin: signAuthToken({ id: admin.id, username: admin.username, role: admin.role }),
      warehouse: signAuthToken({ id: warehouse.id, username: warehouse.username, role: warehouse.role }),
      cashier: signAuthToken({ id: cashier.id, username: cashier.username, role: cashier.role }),
      collaborator: signAuthToken({ id: collaborator.id, username: collaborator.username, role: collaborator.role }),
    };

    // 1. Multi-role RBAC verification across GET/POST/PUT/DELETE + Power BI
    const firstProduct = db.getProducts()[0];
    const firstSupplier = db.getSuppliers()[0];
    const rbacChecks = [
      { method: 'GET', path: '/health', expected: { anonymous: 200, admin: 200, warehouse: 200, cashier: 200, collaborator: 200 } },
      { method: 'GET', path: '/health/live', expected: { anonymous: 200, admin: 200, warehouse: 200, cashier: 200, collaborator: 200 } },
      { method: 'GET', path: '/health/ready', expected: { anonymous: 200, admin: 200, warehouse: 200, cashier: 200, collaborator: 200 } },
      { method: 'GET', path: '/products', expected: { anonymous: 401, admin: 200, warehouse: 200, cashier: 200, collaborator: 200 } },
      { method: 'POST', path: '/products', body: { name: 'RBAC Probe', category: 'Test', costPrice: 10, sellingPrice: 20, stock: 1 }, expected: { anonymous: 401, admin: 201, warehouse: 201, cashier: 403, collaborator: 403 } },
      { method: 'PUT', path: `/products/${firstProduct.id}`, body: { description: 'ok' }, expected: { anonymous: 401, admin: 200, warehouse: 200, cashier: 403, collaborator: 403 } },
      { method: 'DELETE', path: '/products/nonexistent-rbac', expected: { anonymous: 401, admin: 404, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/sales', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 200, collaborator: 200 } },
      { method: 'GET', path: '/quotes', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 200, collaborator: 200 } },
      { method: 'POST', path: '/purchase-orders', body: { supplierId: firstSupplier.id, items: [{ productId: firstProduct.id, quantity: 1 }] }, expected: { anonymous: 401, admin: 201, warehouse: 201, cashier: 403, collaborator: 403 } },
      { method: 'DELETE', path: '/purchase-orders/nonexistent-rbac', expected: { anonymous: 401, admin: 404, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/users', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/audit/logs', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/monitoring/metrics', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/monitoring/alerts', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/monitoring/logs', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/database/mysql-script', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'GET', path: '/system/raw-db', expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
      { method: 'PUT', path: '/settings', body: { website: 'https://phantom.local' }, expected: { anonymous: 401, admin: 200, warehouse: 403, cashier: 403, collaborator: 403 } },
    ];

    const rbacResults = [];
    let rbacPass = 0;
    let rbacTotal = 0;
    for (const check of rbacChecks) {
      const row = { method: check.method, path: check.path, results: {} };
      for (const role of Object.keys(tokens)) {
        const headers = { 'Content-Type': 'application/json' };
        if (tokens[role]) headers.Authorization = `Bearer ${tokens[role]}`;
        const res = await fetch(`${baseUrl}${check.path}`, {
          method: check.method,
          headers,
          ...(check.body ? { body: JSON.stringify(check.body) } : {}),
        });
        const ok = res.status === check.expected[role];
        rbacTotal += 1;
        if (ok) rbacPass += 1;
        row.results[role] = { actual: res.status, expected: check.expected[role], pass: ok };
      }
      rbacResults.push(row);
    }

    const biNoKey = await fetch(`${baseUrl}/bi/fact_ventas`);
    const biWithKey = await fetch(`${baseUrl}/bi/fact_ventas`, { headers: { 'x-api-key': BI_API_KEY } });
    const biCsv = await fetch(`${baseUrl}/bi/dim_productos?format=csv`, { headers: { 'x-api-key': BI_API_KEY } });
    rbacResults.push({
      method: 'GET',
      path: '/bi/fact_ventas',
      results: {
        withoutApiKey: { actual: biNoKey.status, expected: 401, pass: biNoKey.status === 401 },
        withApiKey: { actual: biWithKey.status, expected: 200, pass: biWithKey.status === 200 },
        csvFormat: { actual: biCsv.status, expected: 200, pass: biCsv.status === 200 },
      },
    });
    rbacTotal += 3;
    if (biNoKey.status === 401) rbacPass += 1;
    if (biWithKey.status === 200) rbacPass += 1;
    if (biCsv.status === 200) rbacPass += 1;

    writeFileSync(
      join(REPORTS_FINAL_DIR, 'rbac-matrix-final.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), totalChecks: rbacTotal, passedChecks: rbacPass, checks: rbacResults }, null, 2),
      'utf8'
    );
    console.log(`[ZAP-Runner] RBAC verification: ${rbacPass}/${rbacTotal} passed`);

    // 2. Seed synthetic entities for PUT/DELETE ZAP requests
    const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.admin}` };
    const seedProd = (await (await fetch(`${baseUrl}/products`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ name: 'ZAP Target Product', category: 'ZAP', costPrice: 15, sellingPrice: 30, stock: 50, minStock: 2, unit: 'UND' }),
    })).json()).data;
    const seedProdDel = (await (await fetch(`${baseUrl}/products`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ name: 'ZAP Delete Product', category: 'ZAP', costPrice: 10, sellingPrice: 20, stock: 5, minStock: 1, unit: 'UND' }),
    })).json()).data;
    const seedCatDel = (await (await fetch(`${baseUrl}/categories`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ name: 'ZAP Delete Category', description: 'Synthetic', color: 'blue' }),
    })).json()).data;
    const seedCust = (await (await fetch(`${baseUrl}/customers`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ name: 'ZAP Customer', taxId: '20999888771', email: 'zap@example.local', phone: '999000111' }),
    })).json()).data;
    const seedSup = (await (await fetch(`${baseUrl}/suppliers`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ name: 'ZAP Supplier', taxId: '20999888772', email: 'sup@example.local', phone: '999000222' }),
    })).json()).data;
    const seedQuote = (await (await fetch(`${baseUrl}/quotes`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ customerId: seedCust.id, customerName: seedCust.name, items: [{ productId: seedProd.id, quantity: 1 }] }),
    })).json()).data;
    const seedQuoteDel = (await (await fetch(`${baseUrl}/quotes`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ customerId: seedCust.id, customerName: seedCust.name, items: [{ productId: seedProd.id, quantity: 1 }] }),
    })).json()).data;
    const seedPo = (await (await fetch(`${baseUrl}/purchase-orders`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ supplierId: seedSup.id, items: [{ productId: seedProd.id, quantity: 2, unitCost: 15 }] }),
    })).json()).data;
    const seedPoDel = (await (await fetch(`${baseUrl}/purchase-orders`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ supplierId: seedSup.id, items: [{ productId: seedProd.id, quantity: 1, unitCost: 15 }] }),
    })).json()).data;

    // 3. Build ZAP Automation Framework YAML plan with GET, POST, PUT, DELETE coverage
    const requests = [
      { url: `${baseUrl}/health`, method: 'GET' },
      { url: `${baseUrl}/health/live`, method: 'GET' },
      { url: `${baseUrl}/health/ready`, method: 'GET' },
      { url: `${baseUrl}/settings`, method: 'GET' },
      { url: `${baseUrl}/auth/me`, method: 'GET' },
      { url: `${baseUrl}/dashboard/stats`, method: 'GET' },
      { url: `${baseUrl}/products`, method: 'GET' },
      { url: `${baseUrl}/products/${seedProd.id}`, method: 'GET' },
      { url: `${baseUrl}/categories`, method: 'GET' },
      { url: `${baseUrl}/stores`, method: 'GET' },
      { url: `${baseUrl}/store-stock`, method: 'GET' },
      { url: `${baseUrl}/inventory/movements`, method: 'GET' },
      { url: `${baseUrl}/stock-transfers/suggestions`, method: 'GET' },
      { url: `${baseUrl}/purchase-orders`, method: 'GET' },
      { url: `${baseUrl}/purchase-orders/suggestions`, method: 'GET' },
      { url: `${baseUrl}/suppliers`, method: 'GET' },
      { url: `${baseUrl}/customers`, method: 'GET' },
      { url: `${baseUrl}/quotes`, method: 'GET' },
      { url: `${baseUrl}/quotes/${seedQuote.id}`, method: 'GET' },
      { url: `${baseUrl}/sales`, method: 'GET' },
      { url: `${baseUrl}/users`, method: 'GET' },
      { url: `${baseUrl}/audit/logs`, method: 'GET' },
      { url: `${baseUrl}/database/status`, method: 'GET' },
      { url: `${baseUrl}/monitoring/metrics`, method: 'GET' },
      { url: `${baseUrl}/monitoring/alerts`, method: 'GET' },
      { url: `${baseUrl}/monitoring/logs`, method: 'GET' },
      { url: `${baseUrl}/bi/fact_ventas`, method: 'GET' },
      { url: `${baseUrl}/bi/dim_productos`, method: 'GET' },
      { url: `${baseUrl}/bi/fact_kardex`, method: 'GET' },
      { url: `${baseUrl}/bi/fact_compras`, method: 'GET' },
      { url: `${baseUrl}/bi/fact_transferencias`, method: 'GET' },
      { url: `${baseUrl}/auth/login`, method: 'POST', data: JSON.stringify({ username: 'invalid_zap', password: 'wrong' }) },
      { url: `${baseUrl}/products`, method: 'POST', data: JSON.stringify({ name: 'ZAP Created Prod', category: 'ZAP', costPrice: 12, sellingPrice: 24, stock: 10, minStock: 1, unit: 'UND' }) },
      { url: `${baseUrl}/products/adjust-stock`, method: 'POST', data: JSON.stringify({ productId: seedProd.id, type: 'IN_ADJUSTMENT', quantity: 2, notes: 'ZAP adjust' }) },
      { url: `${baseUrl}/categories`, method: 'POST', data: JSON.stringify({ name: 'ZAP Cat Created', description: 'Test', color: 'green' }) },
      { url: `${baseUrl}/suppliers`, method: 'POST', data: JSON.stringify({ name: 'ZAP Sup Created', taxId: '20888777661' }) },
      { url: `${baseUrl}/customers`, method: 'POST', data: JSON.stringify({ name: 'ZAP Cust Created', taxId: '20888777662' }) },
      { url: `${baseUrl}/quotes`, method: 'POST', data: JSON.stringify({ customerId: seedCust.id, customerName: seedCust.name, items: [{ productId: seedProd.id, quantity: 1 }] }) },
      { url: `${baseUrl}/sales`, method: 'POST', data: JSON.stringify({ customerId: seedCust.id, customerName: seedCust.name, items: [{ productId: seedProd.id, quantity: 1 }] }) },
      { url: `${baseUrl}/purchase-orders`, method: 'POST', data: JSON.stringify({ supplierId: seedSup.id, items: [{ productId: seedProd.id, quantity: 2, unitCost: 15 }] }) },
      { url: `${baseUrl}/stock-transfers`, method: 'POST', data: JSON.stringify({ productId: seedProd.id, toStoreId: 'store-01', quantity: 1, notes: 'ZAP transfer' }) },
      { url: `${baseUrl}/uploads/product-image`, method: 'POST', data: JSON.stringify({ dataUrl: 'data:image/png;base64,aGVsbG8=', fileName: 'zap.png' }) },
      { url: `${baseUrl}/products/${seedProd.id}`, method: 'PUT', data: JSON.stringify({ name: 'ZAP Target Product Updated', sellingPrice: 32 }) },
      { url: `${baseUrl}/suppliers/${seedSup.id}`, method: 'PUT', data: JSON.stringify({ notes: 'Updated by ZAP' }) },
      { url: `${baseUrl}/customers/${seedCust.id}`, method: 'PUT', data: JSON.stringify({ notes: 'Updated by ZAP' }) },
      { url: `${baseUrl}/quotes/${seedQuote.id}`, method: 'PUT', data: JSON.stringify({ notes: 'Updated by ZAP' }) },
      { url: `${baseUrl}/purchase-orders/${seedPo.id}`, method: 'PUT', data: JSON.stringify({ notes: 'Updated by ZAP' }) },
      { url: `${baseUrl}/settings`, method: 'PUT', data: JSON.stringify({ website: 'https://phantom-zap.local' }) },
      { url: `${baseUrl}/categories/${seedCatDel.id}`, method: 'DELETE' },
      { url: `${baseUrl}/purchase-orders/${seedPoDel.id}`, method: 'DELETE' },
      { url: `${baseUrl}/quotes/${seedQuoteDel.id}`, method: 'DELETE' },
      { url: `${baseUrl}/products/${seedProdDel.id}`, method: 'DELETE' },
    ];

    const yamlEscape = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const requestsYaml = requests
      .map((r) => {
        const lines = [`      - url: ${yamlEscape(r.url)}`, `        method: ${yamlEscape(r.method)}`];
        if (r.data) lines.push(`        data: ${yamlEscape(r.data)}`);
        return lines.join('\n');
      })
      .join('\n');

    const reportDirYaml = REPORTS_FINAL_DIR.replaceAll('\\', '/');
    const zapPlanYaml = `env:
  contexts:
    - name: PhantomERP-API-Full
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
      maxDuration: 2

  - type: activeScan
    parameters:
      context: PhantomERP-API-Full
      maxRuleDurationInMins: 1
      maxScanDurationInMins: 5
      threadPerHost: 4
    policyDefinition:
      defaultStrength: medium
      defaultThreshold: medium

  - type: report
    parameters:
      template: traditional-html
      reportDir: ${yamlEscape(reportDirYaml)}
      reportFile: zap-report-final.html
      reportTitle: "OWASP ZAP Full Multi-Method Report - Phantom ERP (Release Candidate)"
      reportDescription: "Escaneo DAST autenticado (activo y pasivo) cubriendo GET, POST, PUT y DELETE en entorno aislado con Replica Set MongoDB y datos sintéticos."

  - type: report
    parameters:
      template: traditional-json
      reportDir: ${yamlEscape(reportDirYaml)}
      reportFile: zap-report-final.json
      reportTitle: "OWASP ZAP Full Multi-Method Report - Phantom ERP (Release Candidate)"
`;

    const planPath = join(tempZapDir, 'zap-plan-full.yaml');
    const zapHomeDir = join(tempZapDir, 'zap-home');
    mkdirSync(zapHomeDir, { recursive: true });
    writeFileSync(planPath, zapPlanYaml, 'utf8');
    console.log('[ZAP-Runner] Executing OWASP ZAP Automation Framework with', requests.length, 'multi-method requests...');

    const zapStartedAt = Date.now();
    const zapCode = await new Promise((resolveExit, rejectExit) => {
      const zapProc = spawn('cmd.exe', ['/c', ZAP_BAT, '-cmd', '-dir', zapHomeDir, '-autorun', planPath], {
        cwd: 'C:\\Program Files\\ZAP\\Zed Attack Proxy',
        stdio: 'inherit',
      });
      zapProc.once('error', rejectExit);
      zapProc.once('close', (code, signal) => {
        if (signal) console.error('[ZAP-Runner] ZAP terminated by signal:', signal);
        resolveExit(code ?? 1);
      });
    });
    console.log('[ZAP-Runner] ZAP exited with code:', zapCode);
    if (zapCode !== 0) {
      process.exitCode = zapCode;
      return;
    }

    const jsonReportPath = join(REPORTS_FINAL_DIR, 'zap-report-final.json');
    const htmlReportPath = join(REPORTS_FINAL_DIR, 'zap-report-final.html');
    const currentReports = [jsonReportPath, htmlReportPath].every(
      path => (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= zapStartedAt,
    );
    if (currentReports) {
      const report = JSON.parse(readFileSync(jsonReportPath, 'utf8'));
      const insights = report.insights || [];
      const methodInsights = insights.filter((i) => i.key?.startsWith('insight.endpoint.method.') || i.key === 'insight.endpoint.total');
      const alerts = (report.site || []).flatMap((s) => s.alerts || []);
      const byRisk = { High: 0, Medium: 0, Low: 0, Informational: 0 };
      for (const a of alerts) {
        const r = String(a.riskdesc || '').split(' ')[0];
        if (r in byRisk) byRisk[r] += 1;
      }
      console.log('[ZAP-Runner] Endpoint Insights:', JSON.stringify(methodInsights, null, 2));
      console.log('[ZAP-Runner] Alerts by Risk:', JSON.stringify(byRisk, null, 2));
      console.log('[ZAP-Runner] Alert List:', alerts.map((a) => `${a.pluginid} [${a.riskdesc}] ${a.name} (${a.count})`));
    } else {
      console.error('[ZAP-Runner] Missing JSON or HTML report from this execution!');
      process.exitCode = 1;
    }

  } finally {
    if (apiServer) await new Promise((r) => apiServer.close(r));
    try {
      await db?.close();
    } finally {
      await stopProc(mongodProc);
      rmSync(tempMongoDir, { recursive: true, force: true });
      rmSync(tempZapDir, { recursive: true, force: true });
    }
  }
}

run().catch((err) => {
  console.error('[ZAP-Runner] Fatal error:', err);
  process.exitCode ||= 1;
});
