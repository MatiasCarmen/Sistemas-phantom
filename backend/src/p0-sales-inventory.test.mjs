import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';

process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
process.env.MONGODB_DATABASE = `phantom_p0_sales_${randomUUID().replaceAll('-', '')}`;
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

async function createTestProduct({ name, stock, unit = 'UND' }) {
  const res = await fetch(`${baseUrl}/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      name,
      category: 'Pruebas',
      costPrice: 10,
      sellingPrice: 25,
      stock,
      minStock: 1,
      unit,
    }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).data;
}

test('P0 Ventas: agrupa cantidades por producto y almacén y rechaza vender 6 unidades en dos líneas cuando solo hay 5', async () => {
  const product = await createTestProduct({ name: 'Producto Doble Línea', stock: 5 });
  const salesBefore = db.getSales().length;
  const kardexBefore = db.getInventoryMovements(product.id).length;

  const res = await fetch(`${baseUrl}/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      customerName: 'Cliente Regresión',
      items: [
        { productId: product.id, quantity: 3 },
        { productId: product.id, quantity: 3 },
      ],
    }),
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.success, false);
  assert.match(body.error, /Stock insuficiente/i);

  // Verificar ZERO modificaciones parciales
  assert.equal(db.getProductById(product.id).stock, 5);
  assert.equal(db.getSales().length, salesBefore);
  assert.equal(db.getInventoryMovements(product.id).length, kardexBefore);
});

test('P0 Ventas: agrupa cantidades también en sucursal (store-01) y al convertir cotización a venta', async () => {
  const product = await createTestProduct({ name: 'Producto Sucursal Doble Línea', stock: 10 });

  // Transferir 5 unidades a store-01 y confirmar recepción
  const trRes = await fetch(`${baseUrl}/stock-transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ productId: product.id, toStoreId: 'store-01', quantity: 5 }),
  });
  assert.equal(trRes.status, 201);
  const trData = (await trRes.json()).data;
  const recRes = await fetch(`${baseUrl}/stock-transfers/receive`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ guideNumber: trData[0].guideNumber, storeId: 'store-01' }),
  });
  assert.equal(recRes.status, 200);

  // Intentar vender 6 unidades (4 + 2) desde store-01
  const branchSaleRes = await fetch(`${baseUrl}/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      storeId: 'store-01',
      customerName: 'Cliente Sucursal',
      items: [
        { productId: product.id, quantity: 4 },
        { productId: product.id, quantity: 2 },
      ],
    }),
  });
  assert.equal(branchSaleRes.status, 400);
  const branchEntry = db.getStoreStock().find((s) => s.storeId === 'store-01' && s.productId === product.id);
  assert.equal(branchEntry.quantity, 5);

  // Crear cotización con 2 líneas (3 + 3) y tratar de convertirla en store-01
  const quoteRes = await fetch(`${baseUrl}/quotes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      customerName: 'Cliente Cotización',
      items: [
        { productId: product.id, quantity: 3 },
        { productId: product.id, quantity: 3 },
      ],
    }),
  });
  assert.equal(quoteRes.status, 201);
  const quoteId = (await quoteRes.json()).data.id;

  const convRes = await fetch(`${baseUrl}/quotes/${quoteId}/convert-to-sale`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ storeId: 'store-01' }),
  });
  assert.equal(convRes.status, 400);
  assert.equal(db.getQuoteById(quoteId).status, 'SENT');
  assert.equal(db.getStoreStock().find((s) => s.storeId === 'store-01' && s.productId === product.id).quantity, 5);
});

test('P0 Ventas: valida cantidades positivas, finitas y compatibles con unidad de medida', async () => {
  const unitProduct = await createTestProduct({ name: 'Producto Entero', stock: 10, unit: 'UND' });
  const kgProduct = await createTestProduct({ name: 'Producto Granel', stock: 5, unit: 'KG' });

  const invalidPayloads = [
    { productId: unitProduct.id, quantity: 0 },
    { productId: unitProduct.id, quantity: -2 },
    { productId: unitProduct.id, quantity: 1.5 },
    { productId: unitProduct.id, quantity: 'abc' },
    { productId: unitProduct.id, quantity: null },
    { productId: unitProduct.id, quantity: true },
    { productId: kgProduct.id, quantity: 1.1234 },
  ];

  for (const badItem of invalidPayloads) {
    const res = await fetch(`${baseUrl}/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ customerName: 'Cliente UoM', items: [badItem] }),
    });
    assert.ok(res.status === 400 || res.status === 422, `Esperado 400/422 para ${JSON.stringify(badItem)}, recibido ${res.status}`);
  }

  // Venta fraccionaria válida en KG
  const validKgRes = await fetch(`${baseUrl}/sales`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      customerName: 'Cliente KG',
      items: [{ productId: kgProduct.id, quantity: 2.5 }],
    }),
  });
  assert.equal(validKgRes.status, 201);
  assert.equal(db.getProductById(kgProduct.id).stock, 2.5);
});

test('P0 Concurrencia: 10 ventas simultáneas de 2 unidades con stock 5 permiten exactamente 2 ventas y dejan stock 1 consistente con Kardex y MongoDB', async () => {
  const product = await createTestProduct({ name: 'Producto Concurrencia', stock: 5, unit: 'UND' });

  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      fetch(`${baseUrl}/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          customerName: `Cliente Concurrente ${idx + 1}`,
          items: [{ productId: product.id, quantity: 2 }],
        }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }))
    )
  );

  const succeeded = responses.filter((r) => r.status === 201);
  const rejected = responses.filter((r) => r.status === 400);

  assert.equal(succeeded.length, 2, `Deben aprobarse exactamente 2 ventas, aprobadas: ${succeeded.length}`);
  assert.equal(rejected.length, 8, `Deben rechazarse exactamente 8 ventas, rechazadas: ${rejected.length}`);

  // Verificar consistencia en memoria
  assert.equal(db.getProductById(product.id).stock, 1);
  const outMovements = db.getInventoryMovements(product.id).filter((m) => m.type === 'OUT_SALE');
  assert.equal(outMovements.length, 2);
  assert.equal(outMovements.reduce((sum, m) => sum + m.quantity, 0), 4);

  // Verificar consistencia directa en MongoDB
  const database = mongo.db(process.env.MONGODB_DATABASE);
  const storedProduct = await database.collection('products').findOne({ _id: product.id });
  const storedMovements = await database
    .collection('inventory_movements')
    .find({ productId: product.id, type: 'OUT_SALE' })
    .toArray();
  assert.equal(storedProduct.stock, 1);
  assert.equal(storedMovements.length, 2);
});
