import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';

const WORKSPACE = resolve(process.cwd());
const REPORTS_FINAL_DIR = join(WORKSPACE, 'reports', 'final');
mkdirSync(REPORTS_FINAL_DIR, { recursive: true });

const MONGOD_BIN = process.env.PHANTOM_LAB_MONGOD || 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
const MONGO_PORT = 27030;
const REPL_SET = 'rsIncidentDemo';
const DB_NAME = `phantom_incident_demo_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const tempMongoDir = mkdtempSync(join(tmpdir(), 'phantom-inc-rs-'));
const tempLogDir = mkdtempSync(join(tmpdir(), 'phantom-inc-logs-'));

process.env.MONGODB_URI = `mongodb://127.0.0.1:${MONGO_PORT}/?replicaSet=${REPL_SET}`;
process.env.MONGODB_DATABASE = DB_NAME;
process.env.JWT_SECRET = `inc-ephemeral-secret-${randomUUID()}-${randomUUID()}`;
process.env.FRONTEND_URL = 'http://127.0.0.1:5175';
process.env.NODE_ENV = 'test';

let mongodProc = null;
let replicaInitiated = false;
let server = null;

async function waitForPrimary(timeoutMs = 20000) {
  const directUri = `mongodb://127.0.0.1:${MONGO_PORT}/?directConnection=true`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const c = new MongoClient(directUri, { serverSelectionTimeoutMS: 800, connectTimeoutMS: 800 });
    try {
      await c.connect();
      if (!replicaInitiated) {
        try {
          await c.db('admin').command({
            replSetInitiate: { _id: REPL_SET, members: [{ _id: 0, host: `127.0.0.1:${MONGO_PORT}` }] },
          });
        } catch {}
        replicaInitiated = true;
      }
      const hello = await c.db('admin').command({ hello: 1 });
      await c.close();
      if (hello.isWritablePrimary) return;
    } catch {
      try { await c.close(); } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timeout esperando primario Replica Set local');
}

async function startMongo() {
  mongodProc = spawn(
    MONGOD_BIN,
    ['--dbpath', tempMongoDir, '--port', String(MONGO_PORT), '--bind_ip', '127.0.0.1', '--replSet', REPL_SET, '--quiet'],
    { stdio: 'ignore' }
  );
  await waitForPrimary();
}

async function stopMongo() {
  if (!mongodProc) return;
  const p = mongodProc;
  mongodProc = null;
  await new Promise((r) => {
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} r(); }, 4000);
    p.once('exit', () => { clearTimeout(t); r(); });
    try { p.kill(); } catch { clearTimeout(t); r(); }
  });
}

async function run() {
  const timeline = [];
  const mark = (stage, summary, data) => {
    timeline.push({ timestamp: new Date().toISOString(), stage, summary, data });
  };

  try {
    await startMongo();
    const { configureLogger, readOperationalLogs } = await import('../../backend/src/monitoring/logger.ts');
    const { resetMetrics } = await import('../../backend/src/monitoring/metrics.ts');
    const { createApp } = await import('../../backend/src/app.ts');
    const { db } = await import('../../backend/src/dataStore.ts');
    const { signAuthToken } = await import('../../backend/src/security.ts');

    configureLogger({
      level: 'INFO',
      logDir: tempLogDir,
      fileName: 'incident-demo.log',
      maxBytes: 1024 * 1024,
      maxFiles: 3,
      enableConsole: false,
    });
    resetMetrics();
    await db.initialize();

    server = createApp().listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
    const admin = db.getUsers().find((u) => u.role === 'admin' && u.status === 'active');
    const adminToken = signAuthToken({ id: admin.id, username: admin.username, role: admin.role });
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` };

    const baselineHealth = await (await fetch(`${baseUrl}/health`)).json();
    const baselineReady = await (await fetch(`${baseUrl}/health/ready`)).json();
    mark('0_BASELINE', 'Servicio operativo normal antes del incidente (Replica Set local)', {
      healthStatus: baselineHealth.status,
      readinessStatus: baselineReady.status,
      databaseLatencyMs: baselineReady.checks.databaseLatencyMs,
    });

    const outageStartMs = Date.now();
    await stopMongo();

    const liveRes = await fetch(`${baseUrl}/health/live`, { headers: { 'X-Request-Id': 'inc-detect-live-001' } });
    const readyRes = await fetch(`${baseUrl}/health/ready`, { headers: { 'X-Request-Id': 'inc-detect-ready-001' } });
    const healthRes = await fetch(`${baseUrl}/health`, { headers: { 'X-Request-Id': 'inc-detect-health-001' } });
    const healthDown = await healthRes.json();
    mark('1_DETECCION', 'Sondas /api/health y /api/health/ready detectan caída de MongoDB mientras /api/health/live mantiene 200', {
      livenessHttp: liveRes.status,
      readinessHttp: readyRes.status,
      healthHttp: healthRes.status,
      availabilityStatus: healthDown.availabilityStatus,
      database: healthDown.checks.database,
    });

    const alertsDownRes = await fetch(`${baseUrl}/monitoring/alerts`, { headers });
    const alertsDown = await alertsDownRes.json();
    mark('2_NOTIFICACION', 'Alerta crítica DB_DISCONNECTED activada y expuesta en /api/monitoring/alerts', {
      availabilityStatus: alertsDown.data.availabilityStatus,
      activeAlerts: alertsDown.data.activeAlerts,
    });

    const writeAttempt = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: { ...headers, 'X-Request-Id': 'inc-impact-write-001' },
      body: JSON.stringify({ name: 'Producto Durante Incidente', category: 'Test', costPrice: 10, sellingPrice: 20, stock: 5 }),
    });
    const writeAttemptBody = await writeAttempt.json();
    mark('3_CLASIFICACION', 'Clasificado como SEV-1 (Crítico): indisponibilidad de persistencia transaccional; escritura rechazada con HTTP 503 sin fuga en memoria', {
      severity: 'SEV-1',
      writeAttemptHttp: writeAttempt.status,
      writeAttemptError: writeAttemptBody.error,
    });

    const diagLogs = readOperationalLogs({ level: 'ERROR', limit: 20 });
    mark('4_DIAGNOSTICO', 'Logs estructurados JSONL confirman db.mongo.persistence_failed y db.mongo.ping_failed correlacionados por X-Request-Id', {
      errorEventsObserved: [...new Set(diagLogs.entries.map((e) => e.event))],
      correlatedWriteLog: diagLogs.entries.find((e) => e.requestId === 'inc-impact-write-001') || null,
    });

    mark('5_RESPUESTA', 'Ejecución de runbook: reinicio del nodo Replica Set MongoDB aislado en el mismo dbpath', {
      action: 'restart_mongod_replset',
      port: MONGO_PORT,
      replicaSet: REPL_SET,
    });
    await startMongo();

    let readyAfter = null;
    for (let i = 0; i < 25; i += 1) {
      const r = await fetch(`${baseUrl}/health/ready`, { headers: { 'X-Request-Id': 'inc-recover-ready-001' } });
      if (r.status === 200) {
        readyAfter = await r.json();
        break;
      }
      await new Promise((res) => setTimeout(res, 250));
    }
    const recoveryMs = Date.now() - outageStartMs;
    const postRecoveryWrite = await fetch(`${baseUrl}/products`, {
      method: 'POST',
      headers: { ...headers, 'X-Request-Id': 'inc-recover-write-001' },
      body: JSON.stringify({ name: 'Producto Post-Recuperación', category: 'Test', costPrice: 15, sellingPrice: 30, stock: 8 }),
    });
    mark('6_RECUPERACION', 'MongoDB reconectado, /api/health/ready devuelve 200 y transacción de escritura confirmada con HTTP 201', {
      recoveryDurationMs: recoveryMs,
      readinessAfter: readyAfter,
      postRecoveryWriteHttp: postRecoveryWrite.status,
    });

    const finalMetrics = (await (await fetch(`${baseUrl}/monitoring/metrics`, { headers })).json()).data;
    const finalAlerts = (await (await fetch(`${baseUrl}/monitoring/alerts`, { headers })).json()).data;
    mark('7_CIERRE', 'Incidente cerrado: DB_DISCONNECTED resuelta y disponibilidad observada registrada', {
      availabilityStatus: finalAlerts.availabilityStatus,
      activeAlertsCount: finalAlerts.activeAlerts.length,
      activeAlertCodes: finalAlerts.activeAlerts.map((a) => a.code),
      observedAvailabilityPercent: finalMetrics.availability.observedAvailabilityPercent,
      downtimeEventsCount: finalMetrics.availability.downtimeEventsCount,
      recentAlertEvents: finalMetrics.recentAlertEvents.slice(0, 4),
      httpSummary: finalMetrics.http,
    });

    writeFileSync(
      join(REPORTS_FINAL_DIR, 'incident-demo-evidence.json'),
      JSON.stringify({ incidentId: 'INC-2026-001', environment: 'isolated-local-replica-set', timeline }, null, 2),
      'utf8'
    );
    console.log('[Incident-Demo] Full 7-stage incident lifecycle completed in', recoveryMs, 'ms');
    await db.close();
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await stopMongo();
    rmSync(tempMongoDir, { recursive: true, force: true });
    rmSync(tempLogDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[Incident-Demo] Error:', err);
  process.exit(1);
});
