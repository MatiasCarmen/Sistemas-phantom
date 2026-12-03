import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Binary, Decimal128, Long, MongoClient, ObjectId } from 'mongodb';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(scripts, '..', '..');
const id = randomBytes(6).toString('hex');
const source = 'phantom_lab_' + id;
const target = 'phantom_recovery_' + id;
const sourceUri = 'mongodb://127.0.0.1:37117';
const targetUri = 'mongodb://127.0.0.1:37118';
const apiUrl = 'http://127.0.0.1:33110/api';
const mongo = process.env.PHANTOM_LAB_MONGOD ||
  'C:/Program Files/MongoDB/Server/9.0/bin/mongod.exe';
const runtime = path.join(repository, '.continuidad', 'ensayo-' + id);
const backupRoot = path.join(runtime, 'backups');
const corruptRoot = path.join(runtime, 'corrupt');
const evidence = path.join(runtime, 'evidencia');
const key = randomBytes(32).toString('hex');
const marker = 'PHANTOM-DR-' + id;
const lateMarker = marker + '-POSTERIOR';
const children = new Set();
const scheduled = process.argv.includes('--scheduled');
const taskName = 'PhantomERP-Continuidad-Lab-' + id;
let taskRegistered = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const utc = () => new Date().toISOString();
const elapsed = start => Math.round(performance.now() - start);
const check = (condition, message) => { if (!condition) throw new Error(message); };
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function powershell(args, options = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', ...args], {
    cwd: repository, env: { ...env, PHANTOM_BACKUP_URI: sourceUri, PHANTOM_RESTORE_URI: targetUri },
    encoding: 'utf8', timeout: 90_000, windowsHide: true
  });
  if (!options.allowFailure && result.status !== 0) {
    throw new Error('PowerShell (' + (result.error?.code ?? result.status) + '): ' +
      (result.stderr || result.stdout || '').trim().replace(/mongodb(?:\+srv)?:\/\/\S+/gi, '[URI oculta]'));
  }
  return result;
}

function script(name, args, options) {
  return powershell(['-File', path.join(scripts, name + '.ps1'), ...args], options);
}

async function assertPortFree(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}

function start(executable, args, env = process.env) {
  const proc = spawn(executable, args, { cwd: runtime, env, windowsHide: true, stdio: 'ignore' });
  proc.on('error', () => {});
  children.add(proc);
  return proc;
}

async function stop(proc) {
  if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
    const exited = once(proc, 'exit');
    proc.kill();
    await exited;
  }
  children.delete(proc);
}

function startMongo(name, port) {
  const directory = path.join(runtime, name);
  fs.mkdirSync(directory);
  return start(mongo, ['--dbpath', directory, '--logpath', path.join(runtime, name + '.log'),
    '--bind_ip', '127.0.0.1', '--port', String(port)]);
}

function startApi(database, uri) {
  return start(process.execPath, ['--import', 'tsx', path.join(scripts, 'lab-api.ts')], {
    ...process.env,
    MONGODB_URI: uri, MONGODB_DATABASE: database, PHANTOM_DEMO_MODE: 'false', PORT: '33110',
    JWT_SECRET: key, BI_API_KEY: key, DOTENV_CONFIG_PATH: path.join(runtime, 'no-env'),
    DOTENV_CONFIG_QUIET: 'true'
  });
}

async function withMongo(uri, fn) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 500, connectTimeoutMS: 500 });
  try { return await fn(client); } finally { await client.close(); }
}

async function waitFor(label, fn, timeoutMs = 30_000) {
  const until = performance.now() + timeoutMs;
  do {
    try {
      const result = await fn();
      if (result) return result;
    } catch {}
    await sleep(200);
  } while (performance.now() < until);
  throw new Error('Tiempo de espera agotado: ' + label);
}

const ping = uri => withMongo(uri, client => client.db('admin').command({ ping: 1 }));

async function probeApi() {
  const health = await fetch(apiUrl + '/health', { signal: AbortSignal.timeout(1200) });
  const business = await fetch(apiUrl + '/bi/dim_productos', {
    headers: { 'x-api-key': key }, signal: AbortSignal.timeout(1200)
  });
  if (!health.ok || !business.ok) return false;
  const rows = await business.json();
  return {
    utc: utc(), healthHttp: health.status, businessHttp: business.status,
    productRows: rows.length, markerFound: rows.some(row => row.sku === marker && row.stock_actual === 12),
    lateMarkerFound: rows.some(row => row.sku === lateMarker)
  };
}

function product(sku) {
  return {
    _id: sku, id: sku, sku, name: 'Producto sintetico de continuidad', category: 'Ensayo',
    stock: 12, minStock: 1, costPrice: 10, sellingPrice: 15, taxRate: 0.18, createdAt: utc()
  };
}

async function validate(uri, name) {
  return withMongo(uri, async client => {
    const db = client.db(name);
    const collections = await db.listCollections().toArray();
    const result = [];
    for (const info of collections.sort((a, b) => a.name.localeCompare(b.name))) {
      const response = await db.command({ validate: info.name, full: true });
      check(response.valid === true, 'MongoDB validate fallo: ' + info.name);
      result.push({ collection: info.name, valid: response.valid, records: response.nrecords });
    }
    return result;
  });
}

const packages = root => fs.readdirSync(root).filter(entry => entry.startsWith('backup_' + source + '_'));

async function getScheduledBackup() {
  const existing = new Set(packages(backupRoot));
  script('Save-PhantomMongoConnection', ['-Purpose', 'backup', '-BackupRoot', backupRoot, '-FromProcessEnvironment']);
  const at = new Date(Date.now() + 30_000).toTimeString().slice(0, 8);
  script('Register-PhantomMongoBackup', ['-TaskName', taskName, '-Database', source, '-BackupRoot', backupRoot,
    '-RetentionDays', '14', '-MaxBackups', '1', '-At', at]);
  taskRegistered = true;
  const info = await waitFor('disparador diario del Programador', () => {
    const packageId = packages(backupRoot).find(entry => !existing.has(entry));
    if (!packageId) return false;
    const command = '$t=Get-ScheduledTask -TaskName "' + taskName + '"; $i=$t | Get-ScheduledTaskInfo; ' +
      'if ($t.State -eq "Running") { exit 2 }; [pscustomobject]@{state=[string]$t.State; ' +
      'trigger=$t.Triggers[0].StartBoundary; taskType=$t.Triggers[0].CimClass.CimClassName; result=$i.LastTaskResult; ' +
      'lastRunUtc=$i.LastRunTime.ToUniversalTime().ToString("o"); logonType=[string]$t.Principal.LogonType; ' +
      'intervalDays=$t.Triggers[0].DaysInterval; executable=[IO.Path]::GetFileName($t.Actions[0].Execute); ' +
      'backupScript=($t.Actions[0].Arguments -match "Backup-PhantomMongo.ps1"); ' +
      'timeZoneId=(Get-TimeZone).Id} | ConvertTo-Json -Compress';
    const result = powershell(['-Command', command], { allowFailure: true });
    return result.status === 0 ? { ...JSON.parse(result.stdout.trim()), packageId } : false;
  }, 75_000);
  check(info.result === 0, 'Resultado no exitoso de la tarea');
  return { taskName, launchedBy: 'daily_trigger', ...info };
}

async function main() {
  await Promise.all([37117, 37118, 33110].map(assertPortFree));
  fs.mkdirSync(evidence, { recursive: true });
  console.log('Evidencia de esta ejecucion: ' + evidence);
  const sourceProcess = startMongo('mongo-origen', 37117);
  startMongo('mongo-destino', 37118);
  const [serverVersion] = await Promise.all([sourceUri, targetUri].map(async uri => {
    await waitFor('MongoDB local', () => ping(uri));
    return withMongo(uri, async client => (await client.db('admin').command({ buildInfo: 1 })).version);
  }));
  await withMongo(sourceUri, async client => {
    const db = client.db(source);
    await db.collection('products').insertMany([product(marker), product(marker + '-2')]);
    await db.collection('products').createIndex({ sku: 1, stock: -1 }, { unique: true, name: 'sku_stock' });
    await db.collection('stores').insertOne({ _id: 'lab-store', id: 'lab-store', name: 'Tienda sintetica' });
    await db.collection('store_stock').insertOne({ _id: 'lab-store::' + marker, storeId: 'lab-store', productId: marker, quantity: 12 });
    await db.collection('store_stock').createIndex({ storeId: 1, productId: 1 }, { unique: true });
    await db.collection('bson_probe').insertOne({
      _id: new ObjectId(), date: new Date(), price: Decimal128.fromString('199.90'),
      counter: Long.fromString('9007199254740993'), bytes: new Binary(Buffer.from([0, 13, 255])),
      nested: { z: [1, 2, 3], a: true }
    });
    await db.createCollection('empty_probe');
  });
  const sourceValidation = await validate(sourceUri, source);
  const sourceApi = startApi(source, sourceUri);
  const beforeHttp = await waitFor('API de origen', probeApi);
  check(beforeHttp.markerFound && !beforeHttp.lateMarkerFound, 'No se encontro el producto del ensayo en el origen');

  let automation = { state: 'not_requested' };
  const backupArguments = ['-Database', source, '-BackupRoot', backupRoot, '-RetentionDays', '14', '-MaxBackups', '1'];
  script('Backup-PhantomMongo', backupArguments);
  if (scheduled) {
    try {
      automation = await getScheduledBackup();
      powershell(['-Command', 'Disable-ScheduledTask -TaskName "' + taskName + '" | Out-Null']);
      taskRegistered = false;
      automation.disabledAfterLab = true;
    } catch (error) {
      automation = { taskName, state: 'failed', error: error.message };
      console.error(error.message);
    }
  }

  if (!automation.launchedBy) script('Backup-PhantomMongo', backupArguments);
  const retained = packages(backupRoot);
  check(retained.length === 1, 'La retencion debia dejar un solo paquete');
  const [backupId] = retained;
  check(!automation.launchedBy || automation.packageId === backupId, 'El paquete restaurado debe proceder de la tarea');
  const manifest = readJson(path.join(backupRoot, backupId, 'manifest.json'));
  await withMongo(sourceUri, async client => {
    const products = client.db(source).collection('products');
    await products.insertOne(product(lateMarker));
    check(await products.countDocuments({ sku: lateMarker }) === 1, 'No se confirmo la escritura posterior');
  });
  const lateWriteConfirmedUtc = utc();

  const incidentUtc = utc();
  const incidentStart = performance.now();
  await stop(sourceApi);
  await stop(sourceProcess);
  const downtime = {};
  try { await probeApi(); downtime.httpUnavailable = false; } catch { downtime.httpUnavailable = true; }
  try { await ping(sourceUri); downtime.sourceMongoUnavailable = false; } catch { downtime.sourceMongoUnavailable = true; }
  downtime.observedUtc = utc();
  check(downtime.httpUnavailable && downtime.sourceMongoUnavailable, 'La interrupcion no se pudo observar');

  script('Restore-PhantomMongo', ['-BackupId', backupId, '-TargetDatabase', target, '-BackupRoot', backupRoot]);
  const integrity = fs.readdirSync(backupRoot).find(name => name.startsWith('integrity_'));
  const integrityResult = readJson(path.join(backupRoot, integrity));
  check(integrityResult.matches, 'Fallo la comparacion antes/despues');
  const targetValidation = await validate(targetUri, target);
  check(JSON.stringify(sourceValidation) === JSON.stringify(targetValidation), 'MongoDB validate difiere del origen');
  startApi(target, targetUri);
  const afterHttp = await waitFor('API recuperada', probeApi);
  check(afterHttp.markerFound && !afterHttp.lateMarkerFound, 'El dato recuperado no coincide con el punto de respaldo');
  const rtoMs = elapsed(incidentStart);

  const collision = script('Restore-PhantomMongo', ['-BackupId', backupId, '-TargetDatabase', target, '-BackupRoot', backupRoot], { allowFailure: true });
  check(collision.status === 1 && collision.stderr.includes('target_empty'), 'La restauracion sobre una base ocupada debia fallar');
  const prohibited = script('Restore-PhantomMongo', ['-BackupId', backupId, '-TargetDatabase', 'phantom_erp', '-BackupRoot', backupRoot], { allowFailure: true });
  check(prohibited.status === 1 && prohibited.stderr.includes('TargetDatabase'), 'El nombre de la base principal fue aceptado');
  script('Save-PhantomMongoConnection', ['-Purpose', 'restore', '-BackupRoot', corruptRoot, '-FromProcessEnvironment']);
  const corruptCopy = path.join(corruptRoot, backupId);
  fs.cpSync(path.join(backupRoot, backupId), corruptCopy, { recursive: true });
  const modified = path.join(corruptCopy, 'archive.enc');
  const bytes = fs.readFileSync(modified);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(modified, bytes);
  const corruptTarget = 'phantom_recovery_corrupt_' + id;
  const corrupt = script('Restore-PhantomMongo', ['-BackupId', backupId, '-TargetDatabase', corruptTarget, '-BackupRoot', corruptRoot,
    '-ConnectionFile', path.join(corruptRoot, 'connection-restore.dpapi')], { allowFailure: true });
  check(corrupt.status === 1 && corrupt.stderr.includes('encrypted_checksum'), 'Se acepto un respaldo alterado');
  const remainedEmpty = await withMongo(targetUri, async client => (await client.db(corruptTarget).listCollections().toArray()).length === 0);
  check(remainedEmpty, 'La prueba negativa modifico el destino vacio');

  for (const directory of [backupRoot, corruptRoot]) {
    for (const name of fs.readdirSync(directory)) {
      if (name.endsWith('.jsonl') || name === integrity) fs.copyFileSync(path.join(directory, name), path.join(evidence, name));
    }
  }
  json(path.join(evidence, 'manifiesto.json'), manifest);
  json(path.join(evidence, 'resultado.json'), {
    run: id, mongoServerVersion: serverVersion, sourceDatabase: source, targetDatabase: target,
    sourcePort: 37117, recoveryPort: 37118, httpPort: 33110,
    beforeHttp, incidentUtc, downtime, afterHttp, serviceRecoveryMs: rtoMs,
    recoveryPointUtc: manifest.recoveryPointUtc, lateWriteConfirmedUtc,
    recoveryPointAgeMs: Date.parse(incidentUtc) - Date.parse(manifest.recoveryPointUtc),
    confirmedSyntheticWritesLost: 1, sourceValidation, targetValidation, automation,
    checks: {
      retainedPackages: retained.length, occupiedDestinationRejected: true, principalNameRejected: true,
      corruptArchiveRejected: true, corruptTargetRemainedEmpty: remainedEmpty,
      publishedArchiveHashMatches: hash(path.join(backupRoot, backupId, 'archive.enc')) === manifest.encryptedSha256
    }
  });
  console.log('Recuperacion verificada en ' + rtoMs + ' ms.');
  if (scheduled && !automation.launchedBy) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (taskRegistered) powershell(['-Command', 'Disable-ScheduledTask -TaskName "' + taskName + '" | Out-Null'], { allowFailure: true });
  await Promise.all([...children].map(stop));
}
