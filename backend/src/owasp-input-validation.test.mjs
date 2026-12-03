import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';

process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DATABASE = `phantom_owasp_val_${randomUUID().replaceAll('-', '')}`;
process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters-long';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.NODE_ENV = 'test';

const { createApp } = await import('./app.ts');
const { db } = await import('./dataStore.ts');
const { signAuthToken } = await import('./security.ts');

let server;
let baseUrl;
let adminToken;
let mongo;

before(async () => {
  await db.initialize();
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const admin = db.getUsers().find((u) => u.role === 'admin' && u.status === 'active');
  adminToken = signAuthToken({ id: admin.id, username: admin.username, role: admin.role });
  mongo = new MongoClient(process.env.MONGODB_URI);
  await mongo.connect();
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await db.close();
  if (mongo) {
    await mongo.db(process.env.MONGODB_DATABASE).dropDatabase();
    await mongo.close();
  }
});

test('OWASP Regresión: PUT /api/settings valida website con parser URL y protocolos permitidos (http/https)', async () => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` };

  const invalidWebsites = [
    "https://phantom-zap.local AND 1=1 -- ",
    "https://phantom-zap.local' OR '1'='1",
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'ftp://files.example.com',
    'no es una url valida',
    'sinpunto',
  ];

  for (const website of invalidWebsites) {
    const res = await fetch(`${baseUrl}/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ website }),
    });
    assert.equal(res.status, 400, `website inválido debió ser 400: ${website}`);
  }

  const validWebsites = [
    'https://phantomgaming.pe',
    'http://localhost:5173',
    'www.phantomgaming.pe',
    '',
  ];

  for (const website of validWebsites) {
    const res = await fetch(`${baseUrl}/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ website }),
    });
    assert.equal(res.status, 200, `website legítimo debió ser 200: ${website}`);
  }
});

test('OWASP Regresión: POST/PUT /api/customers y /api/suppliers validan taxId rechazando SQLi y Path Traversal sin romper documentos reales', async () => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` };

  const maliciousTaxIds = [
    "20888777662' AND '1'='1' -- ",
    'customers',
    'suppliers',
    '../../../etc/passwd',
    '..\\..\\windows\\win.ini',
    'RUC 20123456789; DROP TABLE users;',
    'abc',
  ];

  for (const taxId of maliciousTaxIds) {
    const custRes = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Cliente Malicioso', taxId }),
    });
    assert.equal(custRes.status, 400, `Customer taxId malicioso debió ser 400: ${taxId}`);

    const supRes = await fetch(`${baseUrl}/suppliers`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Proveedor Malicioso', taxId }),
    });
    assert.equal(supRes.status, 400, `Supplier taxId malicioso debió ser 400: ${taxId}`);
  }

  // Documentos reales legítimos: RUC (11 dígitos), DNI (8 dígitos), CE/Pasaporte y formato de prueba
  const validCustomers = [
    { name: 'Empresa Peruana SAC', taxId: '20609998881', documentType: 'RUC' },
    { name: 'Persona Natural', taxId: '74125896', documentType: 'DNI' },
    { name: 'Cliente Extranjero', taxId: 'CE00123456', documentType: 'CE' },
  ];

  for (const payload of validCustomers) {
    const res = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201, `Cliente legítimo debió ser 201: ${JSON.stringify(payload)}`);
    const created = (await res.json()).data;

    // Validar consistencia en PUT
    const badPut = await fetch(`${baseUrl}/customers/${created.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ taxId: '../customers' }),
    });
    assert.equal(badPut.status, 400);
  }

  // Validación estricta cuando documentType es DNI o RUC
  const badDni = await fetch(`${baseUrl}/customers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'DNI Corto', taxId: '12345', documentType: 'DNI' }),
  });
  assert.equal(badDni.status, 400);
});
