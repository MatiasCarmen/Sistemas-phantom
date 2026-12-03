import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';

process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DATABASE = `phantom_p0_po_${randomUUID().replaceAll('-', '')}`;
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
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await db.close();
  if (mongo) {
    await mongo.db(process.env.MONGODB_DATABASE).dropDatabase();
    await mongo.close();
  }
});

test('P0 Órdenes de Compra: rechaza cantidades no numéricas, nulas, negativas, decimales inválidos, precios/impuestos/fechas/estados inválidos sin persistir nada', async () => {
  const supplier = db.getSuppliers()[0];
  const product = db.getProducts()[0];
  const countBefore = db.getPurchaseOrders().length;

  const invalidCases = [
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 'abc' }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: null }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: '' }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: true }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 0 }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: -5 }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 1.5 }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 1e9 }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 2, unitCost: 'caro' }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 2, unitCost: -10 }] },
    { supplierId: supplier.id, items: [{ productId: product.id, quantity: 2, taxRate: 150 }] },
    { supplierId: supplier.id, items: [{ productId: 'prod-inexistente', quantity: 2 }] },
    { supplierId: 'sup-inexistente', items: [{ productId: product.id, quantity: 2 }] },
    { supplierId: supplier.id, status: 'RECEIVED', items: [{ productId: product.id, quantity: 2 }] },
    { supplierId: supplier.id, date: '2026-02-31', items: [{ productId: product.id, quantity: 2 }] },
    { supplierId: supplier.id, items: [] },
  ];

  for (const payload of invalidCases) {
    const res = await fetch(`${baseUrl}/purchase-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(payload),
    });
    assert.ok(
      res.status === 400 || res.status === 422,
      `Payload inválido debe devolver 400/422, recibió ${res.status}: ${JSON.stringify(payload)}`
    );
  }

  assert.equal(db.getPurchaseOrders().length, countBefore);
  const storedCount = await mongo.db(process.env.MONGODB_DATABASE).collection('purchase_orders').countDocuments();
  assert.equal(storedCount, countBefore);
});

test('P0 Órdenes de Compra: ciclo completo de creación, modificación validada y recepción con actualización de inventario y Kardex', async () => {
  const supplier = db.getSuppliers()[0];
  const product = db.getProducts()[0];
  const initialStock = product.stock;

  // 1. Crear OC válida en DRAFT
  const createRes = await fetch(`${baseUrl}/purchase-orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      supplierId: supplier.id,
      date: '2026-12-03',
      expectedDate: '2026-12-10',
      status: 'DRAFT',
      items: [{ productId: product.id, quantity: 4, unitCost: 100, taxRate: 18 }],
    }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()).data;
  assert.equal(created.subtotal, 400);
  assert.equal(created.taxTotal, 72);
  assert.equal(created.total, 472);

  // 2. Rechazar modificación inválida (marcar RECEIVED vía PUT o items con cantidad inválida)
  const badStatusPut = await fetch(`${baseUrl}/purchase-orders/${created.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status: 'RECEIVED' }),
  });
  assert.equal(badStatusPut.status, 422);

  const badItemsPut = await fetch(`${baseUrl}/purchase-orders/${created.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ items: [{ productId: product.id, quantity: 'dos' }] }),
  });
  assert.equal(badItemsPut.status, 400);

  // 3. Modificación válida (actualizar cantidad a 6 y emitir a ISSUED)
  const validPut = await fetch(`${baseUrl}/purchase-orders/${created.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      status: 'ISSUED',
      items: [{ productId: product.id, quantity: 6, unitCost: 100, taxRate: 18 }],
      notes: 'Orden validada y emitida',
    }),
  });
  assert.equal(validPut.status, 200);
  const updated = (await validPut.json()).data;
  assert.equal(updated.status, 'ISSUED');
  assert.equal(updated.total, 708);

  // 4. Rechazar recepción con precios/minStock inválidos sin alterar stock
  const badReceive = await fetch(`${baseUrl}/purchase-orders/${created.id}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ items: [{ productId: product.id, sellingPrice: 'invalido', minStock: -3 }] }),
  });
  assert.equal(badReceive.status, 400);
  assert.equal(db.getProductById(product.id).stock, initialStock);

  // 5. Recibir OC válidamente -> actualiza stock y Kardex
  const validReceive = await fetch(`${baseUrl}/purchase-orders/${created.id}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ items: [{ productId: product.id, sellingPrice: 180, minStock: 3 }] }),
  });
  assert.equal(validReceive.status, 200);
  assert.equal(db.getProductById(product.id).stock, initialStock + 6);
  assert.ok(
    db.getInventoryMovements(product.id).some((m) => m.type === 'IN_PURCHASE' && m.referenceId === created.orderNumber)
  );

  // 6. Rechazar doble recepción y edición posterior
  const doubleReceive = await fetch(`${baseUrl}/purchase-orders/${created.id}/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({}),
  });
  assert.equal(doubleReceive.status, 422);

  const editClosed = await fetch(`${baseUrl}/purchase-orders/${created.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ notes: 'Intento post-recepción' }),
  });
  assert.equal(editClosed.status, 422);
});
