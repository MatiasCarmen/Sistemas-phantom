import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';

process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DATABASE = `phantom_api_security_${randomUUID().replaceAll('-', '')}`;
process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters-long';
process.env.FRONTEND_URL = 'http://localhost:5173';

const { createApp } = await import('./app.ts');
const { db } = await import('./dataStore.ts');
const { signAuthToken } = await import('./security.ts');

let server;
let baseUrl;

before(async () => {
  await db.initialize();
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  const mongo = new MongoClient(process.env.MONGODB_URI);
  await mongo.connect();
  await mongo.db(process.env.MONGODB_DATABASE).dropDatabase();
  await mongo.close();
});

test('requiere autenticación para endpoints sensibles y conserva health público', async () => {
  const [health, products, users, database] = await Promise.all([
    fetch(`${baseUrl}/health`),
    fetch(`${baseUrl}/products`),
    fetch(`${baseUrl}/users`),
    fetch(`${baseUrl}/system/raw-db`)
  ]);

  assert.equal(health.status, 200);
  assert.equal(products.status, 401);
  assert.equal(users.status, 401);
  assert.equal(database.status, 401);
});

test('no refleja orígenes CORS no autorizados', async () => {
  const response = await fetch(`${baseUrl}/health`, {
    headers: { Origin: 'https://atacante.example' }
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('vary'), 'Origin');
});

test('incluye cabeceras HTTP de seguridad y oculta X-Powered-By', async () => {
  const response = await fetch(`${baseUrl}/health`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.ok(response.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(response.headers.get('cache-control')?.includes('no-store'));
});

test('aplica RBAC estricto en endpoints sensibles y valida contenido de carga', async () => {
  const users = db.getUsers();
  const admin = users.find((u) => u.role === 'admin' && u.status === 'active');
  const warehouse = users.find((u) => u.role === 'warehouse' && u.status === 'active');
  const cashier = users.find((u) => u.role === 'cashier' && u.status === 'active');

  const adminToken = signAuthToken({ id: admin.id, username: admin.username, role: admin.role });
  const warehouseToken = signAuthToken({ id: warehouse.id, username: warehouse.username, role: warehouse.role });
  const cashierToken = signAuthToken({ id: cashier.id, username: cashier.username, role: cashier.role });

  // mysql-script solo admin
  const mysqlWarehouse = await fetch(`${baseUrl}/database/mysql-script`, {
    headers: { Authorization: `Bearer ${warehouseToken}` }
  });
  const mysqlAdmin = await fetch(`${baseUrl}/database/mysql-script`, {
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  assert.equal(mysqlWarehouse.status, 403);
  assert.equal(mysqlAdmin.status, 200);

  // database/status requiere canManageSettings
  const dbStatusCashier = await fetch(`${baseUrl}/database/status`, {
    headers: { Authorization: `Bearer ${cashierToken}` }
  });
  const dbStatusAdmin = await fetch(`${baseUrl}/database/status`, {
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  assert.equal(dbStatusCashier.status, 403);
  assert.equal(dbStatusAdmin.status, 200);

  // uploads/product-image requiere canManageInventory y valida magic bytes
  const uploadCashier = await fetch(`${baseUrl}/uploads/product-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
    body: JSON.stringify({ dataUrl: 'data:image/png;base64,aGVsbG8=', fileName: 'fake.png' })
  });
  const uploadFakeAdmin = await fetch(`${baseUrl}/uploads/product-image`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ dataUrl: 'data:image/png;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', fileName: 'fake.png' })
  });
  assert.equal(uploadCashier.status, 403);
  assert.equal(uploadFakeAdmin.status, 400);

  // DELETE purchase-orders requiere canDeleteRecords
  const deletePoWarehouse = await fetch(`${baseUrl}/purchase-orders/nonexistent`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${warehouseToken}` }
  });
  assert.equal(deletePoWarehouse.status, 403);

  // Validación numérica en POST /products
  const badProduct = await fetch(`${baseUrl}/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ name: 'Test', category: 'General', costPrice: -10, sellingPrice: 20, stock: 5 })
  });
  assert.equal(badProduct.status, 400);
});
