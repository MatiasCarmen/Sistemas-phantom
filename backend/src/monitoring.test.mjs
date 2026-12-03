import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';

process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DATABASE = `phantom_monitoring_${randomUUID().replaceAll('-', '')}`;
process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters-long';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.NODE_ENV = 'test';

const tempLogDir = mkdtempSync(join(tmpdir(), 'phantom-mon-logs-'));

const { configureLogger, getActiveLogFilePath, logger, readOperationalLogs } = await import('./monitoring/logger.ts');
const { resetMetrics } = await import('./monitoring/metrics.ts');
const { createApp } = await import('./app.ts');
const { db } = await import('./dataStore.ts');
const { signAuthToken } = await import('./security.ts');

let server;
let baseUrl;
let adminToken;
let warehouseToken;
let cashierToken;

before(async () => {
  configureLogger({
    level: 'INFO',
    logDir: tempLogDir,
    fileName: 'phantom-test.log',
    maxBytes: 1024 * 1024,
    maxFiles: 3,
    enableConsole: false,
  });
  resetMetrics();
  await db.initialize();
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  const users = db.getUsers();
  const admin = users.find((u) => u.role === 'admin' && u.status === 'active');
  const warehouse = users.find((u) => u.role === 'warehouse' && u.status === 'active');
  const cashier = users.find((u) => u.role === 'cashier' && u.status === 'active');
  adminToken = signAuthToken({ id: admin.id, username: admin.username, role: admin.role });
  warehouseToken = signAuthToken({ id: warehouse.id, username: warehouse.username, role: warehouse.role });
  cashierToken = signAuthToken({ id: cashier.id, username: cashier.username, role: cashier.role });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  const mongo = new MongoClient(process.env.MONGODB_URI);
  await mongo.connect();
  await mongo.db(process.env.MONGODB_DATABASE).dropDatabase();
  await mongo.close();
  rmSync(tempLogDir, { recursive: true, force: true });
});

test('redacta contraseñas, tokens, cabeceras de autorización, URIs y PII en logs estructurados', () => {
  const entry = logger.warn('test.redaction.check', {
    requestId: 'req-redaction-001',
    method: 'POST',
    path: '/api/auth/login?token=secret123',
    statusCode: 401,
    durationMs: 12.345,
    message: 'Fallo con Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3IifQ.sig123456 y mongodb+srv://user:pass@cluster.mongodb.net/db',
    metadata: {
      password: 'SuperSecretPassword!',
      authorization: 'Bearer secret-token',
      'x-api-key': 'my-bi-key',
      email: 'persona@ejemplo.pe',
      phone: '999888777',
      safeField: 'valor-permitido',
    },
  });

  assert.ok(entry);
  assert.equal(entry.level, 'WARN');
  assert.equal(entry.path, '/api/auth/login');
  assert.equal(entry.metadata.password, '[REDACTADO]');
  assert.equal(entry.metadata.authorization, '[REDACTADO]');
  assert.equal(entry.metadata['x-api-key'], '[REDACTADO]');
  assert.equal(entry.metadata.email, '[REDACTADO]');
  assert.equal(entry.metadata.phone, '[REDACTADO]');
  assert.equal(entry.metadata.safeField, 'valor-permitido');

  const rawFile = readFileSync(getActiveLogFilePath(), 'utf8');
  assert.ok(!rawFile.includes('SuperSecretPassword!'));
  assert.ok(!rawFile.includes('secret-token'));
  assert.ok(!rawFile.includes('my-bi-key'));
  assert.ok(!rawFile.includes('persona@ejemplo.pe'));
  assert.ok(!rawFile.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!rawFile.includes('mongodb+srv://user:pass'));
});

test('rota archivos de log automáticamente al superar maxBytes y conserva historial', () => {
  const rotationDir = mkdtempSync(join(tmpdir(), 'phantom-mon-rot-'));
  try {
    configureLogger({
      logDir: rotationDir,
      fileName: 'rot.log',
      maxBytes: 450,
      maxFiles: 2,
      enableConsole: false,
    });

    for (let i = 0; i < 12; i += 1) {
      logger.info('test.rotation.entry', {
        requestId: `req-rot-${String(i).padStart(4, '0')}`,
        message: `Evento controlado de rotación número ${i}`,
      });
    }

    const active = join(rotationDir, 'rot.log');
    assert.ok(existsSync(active));
    assert.ok(existsSync(`${active}.1`));
    assert.ok(existsSync(`${active}.2`));
    assert.ok(!existsSync(`${active}.3`));

    const read = readOperationalLogs({ event: 'test.rotation.entry', limit: 20 });
    assert.ok(read.entries.length >= 4);
    assert.deepEqual(read.rotatedFiles, ['rot.log.1', 'rot.log.2']);
  } finally {
    configureLogger({
      logDir: tempLogDir,
      fileName: 'phantom-test.log',
      maxBytes: 1024 * 1024,
      maxFiles: 3,
      enableConsole: false,
    });
    rmSync(rotationDir, { recursive: true, force: true });
  }
});

test('endpoint /api/health expone estado operativo, verificación de MongoDB y X-Request-Id', async () => {
  const customReqId = 'req-health-check-2026';
  const res = await fetch(`${baseUrl}/health`, {
    headers: { 'X-Request-Id': customReqId },
  });
  const body = await res.json();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-request-id'), customReqId);
  assert.equal(body.status, 'ok');
  assert.equal(body.checks.api, 'up');
  assert.equal(body.checks.database, 'up');
  assert.equal(typeof body.checks.databaseLatencyMs, 'number');
  assert.equal(typeof body.uptimeSeconds, 'number');
  assert.equal(typeof body.memoryRssMb, 'number');
});

test('protege /api/monitoring/* mediante RBAC estricto desde el backend', async () => {
  const endpoints = ['/monitoring/metrics', '/monitoring/alerts', '/monitoring/logs'];

  for (const ep of endpoints) {
    const anon = await fetch(`${baseUrl}${ep}`);
    const wh = await fetch(`${baseUrl}${ep}`, { headers: { Authorization: `Bearer ${warehouseToken}` } });
    const ca = await fetch(`${baseUrl}${ep}`, { headers: { Authorization: `Bearer ${cashierToken}` } });
    const ad = await fetch(`${baseUrl}${ep}`, { headers: { Authorization: `Bearer ${adminToken}` } });

    assert.equal(anon.status, 401, `Anonymous debe recibir 401 en ${ep}`);
    assert.equal(wh.status, 403, `Warehouse debe recibir 403 en ${ep}`);
    assert.equal(ca.status, 403, `Cashier debe recibir 403 en ${ep}`);
    assert.equal(ad.status, 200, `Admin debe recibir 200 en ${ep}`);
  }
});

test('detecta umbrales de fallos de autenticación y accesos denegados y registra INFO/WARN/ERROR', async () => {
  resetMetrics();

  // 5 fallos de login -> umbral AUTH_FAILURE_BURST
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'jperez', password: 'wrong-password' }),
    });
    assert.equal(res.status, 401);
  }

  // 5 accesos denegados (403) -> umbral ACCESS_DENIED_BURST
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${baseUrl}/users`, {
      headers: { Authorization: `Bearer ${cashierToken}` },
    });
    assert.equal(res.status, 403);
  }

  // Evento ERROR controlado
  logger.error('incident.simulated.error', {
    requestId: 'req-err-sim-001',
    method: 'GET',
    path: '/api/sales',
    statusCode: 500,
    message: 'Error simulado para verificación de nivel ERROR',
  });

  const metricsRes = await fetch(`${baseUrl}/monitoring/metrics`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const metricsBody = await metricsRes.json();
  assert.equal(metricsRes.status, 200);
  assert.equal(metricsBody.data.availabilityStatus, 'DEGRADED');
  assert.ok(metricsBody.data.security.authFailuresInWindow >= 5);
  assert.ok(metricsBody.data.security.accessDeniedInWindow >= 5);

  const alertCodes = metricsBody.data.activeAlerts.map((a) => a.code);
  assert.ok(alertCodes.includes('AUTH_FAILURE_BURST'));
  assert.ok(alertCodes.includes('ACCESS_DENIED_BURST'));

  const errorLogsRes = await fetch(`${baseUrl}/monitoring/logs?level=ERROR&limit=10`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const errorLogsBody = await errorLogsRes.json();
  assert.equal(errorLogsRes.status, 200);
  assert.ok(errorLogsBody.data.entries.some((e) => e.event === 'incident.simulated.error'));
});

test('endpoint /api/health devuelve HTTP 503 y estado degraded/CRITICAL cuando MongoDB se desconecta', async () => {
  await db.close();

  const res = await fetch(`${baseUrl}/health`, {
    headers: { 'X-Request-Id': 'req-health-db-down-001' },
  });
  const body = await res.json();

  assert.equal(res.status, 503);
  assert.equal(body.status, 'degraded');
  assert.equal(body.checks.api, 'up');
  assert.equal(body.checks.database, 'down');
  assert.equal(body.checks.databaseLatencyMs, null);
  assert.equal(body.availabilityStatus, 'CRITICAL');

  const disconnectLogs = readOperationalLogs({ event: 'db.mongo.disconnected', limit: 5 });
  assert.ok(disconnectLogs.entries.length >= 1);
});
