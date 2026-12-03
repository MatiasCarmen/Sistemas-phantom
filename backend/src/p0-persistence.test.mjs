import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient } from 'mongodb';

const MONGOD_CANDIDATES = [
  process.env.MONGOD_PATH,
  process.env.PHANTOM_LAB_MONGOD,
  'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe',
].filter(Boolean);

const MONGOD_BIN = MONGOD_CANDIDATES.find((candidate) => existsSync(candidate));
const TEST_PORT = 27029;
const REPL_SET = 'rsP0Persist';
const TEST_DB_NAME = `phantom_p0_persist_${randomUUID().replaceAll('-', '')}`;
const tempMongoDir = mkdtempSync(join(tmpdir(), 'phantom-p0-rs-'));
const tempLogDir = mkdtempSync(join(tmpdir(), 'phantom-p0-logs-'));

process.env.MONGODB_URI = `mongodb://127.0.0.1:${TEST_PORT}/?replicaSet=${REPL_SET}`;
process.env.MONGODB_DATABASE = TEST_DB_NAME;
process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters-long';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.NODE_ENV = 'test';

let mongodProc = null;
let replicaInitiated = false;

async function waitForPrimary(timeoutMs = 20000) {
  const directUri = `mongodb://127.0.0.1:${TEST_PORT}/?directConnection=true`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const client = new MongoClient(directUri, { serverSelectionTimeoutMS: 800, connectTimeoutMS: 800 });
    try {
      await client.connect();
      if (!replicaInitiated) {
        try {
          await client.db('admin').command({
            replSetInitiate: { _id: REPL_SET, members: [{ _id: 0, host: `127.0.0.1:${TEST_PORT}` }] },
          });
        } catch {}
        replicaInitiated = true;
      }
      const hello = await client.db('admin').command({ hello: 1 });
      await client.close();
      if (hello.isWritablePrimary) return;
    } catch {
      try { await client.close(); } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timeout esperando primario de Replica Set local');
}

async function startLocalReplicaSet() {
  assert.ok(MONGOD_BIN, 'No se encontró mongod.exe local para pruebas aisladas de persistencia');
  mongodProc = spawn(
    MONGOD_BIN,
    ['--dbpath', tempMongoDir, '--port', String(TEST_PORT), '--bind_ip', '127.0.0.1', '--replSet', REPL_SET, '--quiet'],
    { stdio: 'ignore' }
  );
  await waitForPrimary();
}

async function stopLocalReplicaSet() {
  if (!mongodProc) return;
  const proc = mongodProc;
  mongodProc = null;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.kill(); } catch { clearTimeout(timer); resolve(); }
  });
}

const { configureLogger, readOperationalLogs } = await import('./monitoring/logger.ts');
const { resetMetrics } = await import('./monitoring/metrics.ts');
const { createApp } = await import('./app.ts');
const { db } = await import('./dataStore.ts');
const { signAuthToken } = await import('./security.ts');

let server;
let baseUrl;
let adminToken;

before(async () => {
  configureLogger({
    level: 'INFO',
    logDir: tempLogDir,
    fileName: 'p0-persist.log',
    maxBytes: 1024 * 1024,
    maxFiles: 2,
    enableConsole: false,
  });
  resetMetrics();
  await startLocalReplicaSet();
  await db.initialize();
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const admin = db.getUsers().find((u) => u.role === 'admin' && u.status === 'active');
  adminToken = signAuthToken({ id: admin.id, username: admin.username, role: admin.role });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try { await db.close(); } catch {}
  await stopLocalReplicaSet();
  rmSync(tempMongoDir, { recursive: true, force: true });
  rmSync(tempLogDir, { recursive: true, force: true });
});

test('P0 Persistencia Transaccional: rechaza escrituras con HTTP 503 al caer Replica Set, diferencia liveness/readiness y recupera tras reinicio', async () => {
  const [liveUp, readyUp, healthUp] = await Promise.all([
    fetch(`${baseUrl}/health/live`),
    fetch(`${baseUrl}/health/ready`),
    fetch(`${baseUrl}/health`),
  ]);
  assert.equal(liveUp.status, 200);
  assert.equal(readyUp.status, 200);
  assert.equal(healthUp.status, 200);
  const readyUpBody = await readyUp.json();
  assert.equal(readyUpBody.status, 'ready');
  assert.equal(readyUpBody.check, 'readiness');

  const createdRes = await fetch(`${baseUrl}/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      name: 'Producto Persistido Antes de Caída',
      sku: '910001',
      category: 'Pruebas',
      costPrice: 50,
      sellingPrice: 100,
      stock: 10,
      minStock: 2,
      unit: 'UND',
    }),
  });
  assert.equal(createdRes.status, 201);
  const productBeforeOutageId = (await createdRes.json()).data.id;

  // Detener Replica Set local
  await stopLocalReplicaSet();

  const [liveDown, readyDown, healthDown] = await Promise.all([
    fetch(`${baseUrl}/health/live`),
    fetch(`${baseUrl}/health/ready`),
    fetch(`${baseUrl}/health`),
  ]);
  assert.equal(liveDown.status, 200);
  assert.equal(readyDown.status, 503);
  assert.equal(healthDown.status, 503);
  const healthDownBody = await healthDown.json();
  assert.equal(healthDownBody.status, 'degraded');
  assert.equal(healthDownBody.liveness, 'up');
  assert.equal(healthDownBody.readiness, 'down');
  assert.equal(healthDownBody.availabilityStatus, 'CRITICAL');

  // Escritura rechazada con HTTP 503 sin persistencia silenciosa en memoria
  const rejectedRes = await fetch(`${baseUrl}/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      name: 'Producto Fantasma Sin Mongo',
      sku: '910002',
      category: 'Pruebas',
      costPrice: 30,
      sellingPrice: 60,
      stock: 5,
      minStock: 1,
      unit: 'UND',
    }),
  });
  assert.equal(rejectedRes.status, 503);

  const listWhileDownRes = await fetch(`${baseUrl}/products`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const listWhileDownBody = await listWhileDownRes.json();
  assert.equal(
    listWhileDownBody.data.some((p) => p.name === 'Producto Fantasma Sin Mongo'),
    false
  );

  const errorLogs = readOperationalLogs({ level: 'ERROR', limit: 30 });
  assert.ok(errorLogs.entries.some((e) => e.event === 'db.mongo.persistence_failed'));

  // Reiniciar Replica Set y confirmar reconexión automática
  await startLocalReplicaSet();

  let recovered = false;
  for (let i = 0; i < 20; i += 1) {
    const readyRetry = await fetch(`${baseUrl}/health/ready`);
    if (readyRetry.status === 200) {
      recovered = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(recovered, true);

  const metricsRes = await fetch(`${baseUrl}/monitoring/metrics`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(metricsRes.status, 200);
  const metricsBody = await metricsRes.json();
  assert.equal(metricsBody.data.database.connected, true);
  assert.ok(metricsBody.data.availability.downtimeEventsCount >= 1);
  assert.ok(metricsBody.data.availability.observedAvailabilityPercent < 100);
  assert.ok(metricsBody.data.recentAlertEvents.some((e) => e.code === 'DB_DISCONNECTED' && e.state === 'TRIGGERED'));
  assert.ok(metricsBody.data.recentAlertEvents.some((e) => e.code === 'DB_DISCONNECTED' && e.state === 'RESOLVED'));

  // Nueva escritura tras recuperación
  const afterRecoveryRes = await fetch(`${baseUrl}/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      name: 'Producto Persistido Tras Recuperación',
      sku: '910003',
      category: 'Pruebas',
      costPrice: 40,
      sellingPrice: 80,
      stock: 7,
      minStock: 1,
      unit: 'UND',
    }),
  });
  assert.equal(afterRecoveryRes.status, 201);
  const productAfterRecoveryId = (await afterRecoveryRes.json()).data.id;

  // Reiniciar API y confirmar persistencia real desde MongoDB
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  await db.initialize();
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  const [p1Res, p2Res, allRes] = await Promise.all([
    fetch(`${baseUrl}/products/${productBeforeOutageId}`, { headers: { Authorization: `Bearer ${adminToken}` } }),
    fetch(`${baseUrl}/products/${productAfterRecoveryId}`, { headers: { Authorization: `Bearer ${adminToken}` } }),
    fetch(`${baseUrl}/products`, { headers: { Authorization: `Bearer ${adminToken}` } }),
  ]);
  assert.equal(p1Res.status, 200);
  assert.equal(p2Res.status, 200);
  const allBody = await allRes.json();
  assert.equal(allBody.data.some((p) => p.name === 'Producto Fantasma Sin Mongo'), false);
});
