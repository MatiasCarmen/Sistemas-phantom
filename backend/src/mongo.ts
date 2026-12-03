import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { MongoClient, MongoError, type ClientSession, type Db, type Document } from 'mongodb';
import type { DatabaseSchema } from './dataStore';
import type { AuditLogEvent } from './types';
import { logger } from './monitoring/logger';
import { recordDatabaseState } from './monitoring/metrics';

let client: MongoClient | undefined;
let connection: Promise<MongoClient> | undefined;
let connected = false;
let manuallyClosed = false;
let auditIndexesReady: Promise<void> | undefined;

type MongoRecord = Document & { _id: string };

function isDemoMode(): boolean {
  return process.env.PHANTOM_DEMO_MODE === 'true';
}

function getRequiredMongoUri(): string {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    throw new Error('La variable de entorno MONGODB_URI no está configurada. Defínala en el archivo .env.');
  }
  return uri;
}

export function getConfiguredDatabaseName(): string {
  const uri = getRequiredMongoUri();
  let uriDatabase = '';
  try {
    uriDatabase = new URL(uri).pathname.slice(1);
  } catch {
    uriDatabase = '';
  }
  const database = process.env.MONGODB_DATABASE || uriDatabase || 'phantom_erp';
  if (isDemoMode() && database !== 'phantom_erp_demo') {
    throw new Error('PHANTOM_DEMO_MODE requiere MONGODB_DATABASE=phantom_erp_demo');
  }
  return database;
}

function getMongoClient(): MongoClient {
  if (!client) {
    const uri = getRequiredMongoUri();
    client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });
    client.on('topologyClosed', () => {
      if (connected) {
        connected = false;
        recordDatabaseState(false, null, false);
        logger.warn('db.mongo.disconnected', {
          message: 'Conexión con MongoDB cerrada',
        });
      }
    });
    client.on('serverHeartbeatFailed', (event) => {
      connected = false;
      recordDatabaseState(false, null, true);
      logger.error('db.mongo.heartbeat_failed', {
        message: event.failure instanceof Error ? event.failure.message : 'Fallo de heartbeat en MongoDB',
      });
    });
    client.on('serverHeartbeatSucceeded', (event) => {
      if (!connected) {
        connected = true;
        recordDatabaseState(true, event.duration, false);
        logger.info('db.mongo.reconnected', {
          durationMs: event.duration,
          message: 'Conexión con MongoDB recuperada automáticamente',
        });
      }
    });
  }
  return client;
}

async function getMongoDatabase() {
  const mongoClient = getMongoClient();
  if (!connection) {
    const startNs = process.hrtime.bigint();
    connection = mongoClient
      .connect()
      .then((connectedClient) => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
        connected = true;
        recordDatabaseState(true, durationMs, false);
        logger.info('db.mongo.connected', {
          durationMs,
          message: 'Conexión establecida con MongoDB',
          metadata: { database: getConfiguredDatabaseName() },
        });
        return connectedClient;
      })
      .catch((error) => {
        connected = false;
        connection = undefined;
        recordDatabaseState(false, null, true);
        logger.error('db.mongo.connection_error', {
          message: error instanceof Error ? error.message : String(error),
        });
        try {
          void mongoClient.close();
        } catch {}
        client = undefined;
        throw error;
      });
  }

  const connectedClient = await connection;
  return connectedClient.db(getConfiguredDatabaseName());
}

async function readSnapshotRevision(database: Db, session?: ClientSession): Promise<string | null> {
  const metadata = await database.collection<MongoRecord>('system_state')
    .findOne({ _id: 'primary' }, { projection: { writeRevision: 1 }, session });
  return typeof metadata?.writeRevision === 'string' ? metadata.writeRevision : null;
}

export class MongoSnapshotConflictError extends Error {}

export async function loadDatabaseSnapshot(): Promise<{ data: DatabaseSchema; revision: string | null } | null> {
  manuallyClosed = false;
  try {
    const database = await getMongoDatabase();
    const revision = await readSnapshotRevision(database);
    const legacySnapshot = await database
      .collection<{ _id: string; data: DatabaseSchema }>('erp_state')
      .findOne({ _id: 'primary' });
    if (legacySnapshot?.data) {
      if (revision !== await readSnapshotRevision(database)) throw new MongoSnapshotConflictError('El estado cambió al cargar MongoDB');
      return { data: legacySnapshot.data, revision };
    }

    const [
      products,
      categories,
      suppliers,
      customers,
      inventoryMovements,
      quotes,
      sales,
      users,
      stores,
      storeStock,
      stockTransfers,
      purchaseOrders,
      settings,
      metadata,
    ] = await Promise.all([
      database.collection<MongoRecord>('products').find().toArray(),
      database.collection<MongoRecord>('categories').find().toArray(),
      database.collection<MongoRecord>('suppliers').find().toArray(),
      database.collection<MongoRecord>('customers').find().toArray(),
      database.collection<MongoRecord>('inventory_movements').find().toArray(),
      database.collection<MongoRecord>('quotes').find().toArray(),
      database.collection<MongoRecord>('sales').find().toArray(),
      database.collection<MongoRecord>('users').find().toArray(),
      database.collection<MongoRecord>('stores').find().toArray(),
      database.collection<MongoRecord>('store_stock').find().toArray(),
      database.collection<MongoRecord>('stock_transfers').find().toArray(),
      database.collection<MongoRecord>('purchase_orders').find().toArray(),
      database.collection<MongoRecord>('company_settings').findOne({ _id: 'primary' }),
      database.collection<MongoRecord>('system_state').findOne({ _id: 'primary' }),
    ]);

    const currentRevision = typeof metadata?.writeRevision === 'string' ? metadata.writeRevision : null;
    if (revision !== currentRevision || revision !== await readSnapshotRevision(database)) {
      throw new MongoSnapshotConflictError('El estado cambió al cargar MongoDB');
    }

    if (
      !products.length &&
      !categories.length &&
      !suppliers.length &&
      !customers.length &&
      !inventoryMovements.length &&
      !quotes.length &&
      !sales.length &&
      !purchaseOrders.length &&
      !users.length &&
      !settings
    ) {
      return null;
    }

    const removeMongoId = (records: MongoRecord[]) => records.map(({ _id, ...record }) => record);
    const data: DatabaseSchema = {
      products: removeMongoId(products) as unknown as DatabaseSchema['products'],
      categories: removeMongoId(categories) as unknown as DatabaseSchema['categories'],
      suppliers: removeMongoId(suppliers) as unknown as DatabaseSchema['suppliers'],
      customers: removeMongoId(customers) as unknown as DatabaseSchema['customers'],
      inventoryMovements: removeMongoId(inventoryMovements) as unknown as DatabaseSchema['inventoryMovements'],
      quotes: removeMongoId(quotes) as unknown as DatabaseSchema['quotes'],
      sales: removeMongoId(sales) as unknown as DatabaseSchema['sales'],
      users: removeMongoId(users) as unknown as DatabaseSchema['users'],
      stores: removeMongoId(stores) as unknown as DatabaseSchema['stores'],
      storeStock: removeMongoId(storeStock) as unknown as DatabaseSchema['storeStock'],
      stockTransfers: removeMongoId(stockTransfers) as unknown as DatabaseSchema['stockTransfers'],
      purchaseOrders: removeMongoId(purchaseOrders) as unknown as DatabaseSchema['purchaseOrders'],
      settings: settings?.value as DatabaseSchema['settings'],
      lastUpdated: String(metadata?.lastUpdated || new Date().toISOString()),
    };
    return { data, revision };
  } catch (error) {
    throw new Error(
      `No se pudo conectar o cargar datos desde MongoDB: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function writeDatabaseSnapshot(
  database: Db, data: DatabaseSchema, revision: string, session: ClientSession
): Promise<void> {
  const collections = [
    ['products', data.products],
    ['categories', data.categories],
    ['suppliers', data.suppliers],
    ['customers', data.customers],
    ['inventory_movements', data.inventoryMovements],
    ['quotes', data.quotes],
    ['sales', data.sales],
    ['users', data.users],
    ['stores', data.stores],
    ['stock_transfers', data.stockTransfers],
    ['purchase_orders', data.purchaseOrders || []],
    ['store_stock', data.storeStock.map(stock => ({ ...stock, id: stock.storeId + '::' + stock.productId }))],
  ] as const;
  for (const [name, records] of collections) {
    const collection = database.collection<MongoRecord>(name);
    if (records.length) {
      await collection.bulkWrite(records.map(record => {
        const { id, ...fields } = record;
        return {
          replaceOne: {
            filter: { _id: id },
            replacement: { ...fields, ...(name === 'store_stock' ? {} : { id }), _id: id },
            upsert: true,
          },
        };
      }), { session });
    }
    await collection.deleteMany({ _id: { $nin: records.map(record => record.id) } }, { session });
  }
  await database.collection<MongoRecord>('company_settings')
    .replaceOne({ _id: 'primary' }, { _id: 'primary', value: data.settings }, { upsert: true, session });
  await database.collection<MongoRecord>('system_state')
    .replaceOne({ _id: 'primary' }, { _id: 'primary', lastUpdated: data.lastUpdated, writeRevision: revision }, { upsert: true, session });
  await database.collection<MongoRecord>('erp_state').deleteOne({ _id: 'primary' }, { session });
}

export async function saveDatabaseSnapshot(
  data: DatabaseSchema, expectedRevision: string | null, events: AuditLogEvent[] = []
): Promise<string> {
  const database = await getMongoDatabase();
  const revision = randomUUID();
  const auditCollection = database.collection<MongoRecord>('audit_logs');
  if (events.length) {
    if (!auditIndexesReady) {
      auditIndexesReady = Promise.all([
        auditCollection.createIndex({ occurredAt: -1 }),
        auditCollection.createIndex({ entity: 1, occurredAt: -1 }),
      ]).then(() => undefined).catch(error => {
        auditIndexesReady = undefined;
        throw error;
      });
    }
    await auditIndexesReady;
  }
  try {
    await getMongoClient().withSession(session => session.withTransaction(async () => {
      if (expectedRevision !== await readSnapshotRevision(database, session)) {
        throw new MongoSnapshotConflictError('Otra operación ya modificó la base de datos.');
      }
      await writeDatabaseSnapshot(database, data, revision, session);
      if (events.length) {
        await auditCollection.insertMany(events.map(event => ({ ...event, _id: event.id })), { session });
      }
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, timeoutMS: 10000 }));
  } catch (error) {
    if (!(error instanceof MongoError) || !error.hasErrorLabel('UnknownTransactionCommitResult') ||
        await readSnapshotRevision(database) !== revision) throw error;
  }
  return revision;
}

export async function loadAuditEvents(options: {
  page: number;
  limit: number;
  entity?: string;
  action?: string;
  search?: string;
}): Promise<{ events: AuditLogEvent[]; total: number }> {
  const database = await getMongoDatabase();
  const filter: Document = {};
  if (options.entity) filter.entity = options.entity;
  if (options.action) filter.action = options.action;
  if (options.search) {
    const escapedSearch = options.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchPattern = new RegExp(escapedSearch, 'i');
    filter.$or = [
      { actorName: searchPattern },
      { actorId: searchPattern },
      { entityId: searchPattern },
      { route: searchPattern },
    ];
  }

  const collection = database.collection<MongoRecord>('audit_logs');
  const [documents, total] = await Promise.all([
    collection
      .find(filter)
      .sort({ occurredAt: -1 })
      .skip((options.page - 1) * options.limit)
      .limit(options.limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);

  return {
    events: documents.map(({ _id, ...event }) => ({ ...event, id: String(event.id || _id) }) as AuditLogEvent),
    total,
  };
}

export function getMongoTopologyInfo(): { type: string; supportsTransactions: boolean } {
  const topologyType = (client as unknown as {
    topology?: { description?: { type?: string } };
  } | undefined)?.topology?.description?.type || 'Unknown';
  return {
    type: topologyType,
    supportsTransactions: topologyType === 'ReplicaSetWithPrimary' || topologyType === 'Sharded',
  };
}

export function getMongoStatus(): {
  connected: boolean;
  database: string;
  topology: string;
  supportsTransactions: boolean;
} {
  const topologyInfo = getMongoTopologyInfo();
  return {
    connected,
    database: getConfiguredDatabaseName(),
    topology: topologyInfo.type,
    supportsTransactions: topologyInfo.supportsTransactions,
  };
}

export async function pingMongoDatabase(): Promise<{ ok: boolean; latencyMs: number | null }> {
  if (manuallyClosed || !client) {
    connected = false;
    recordDatabaseState(false, null, false);
    return { ok: false, latencyMs: null };
  }
  const startNs = process.hrtime.bigint();
  try {
    await client.db(getConfiguredDatabaseName()).command({ ping: 1 });
    const latencyMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(2));
    const wasDisconnected = !connected;
    connected = true;
    recordDatabaseState(true, latencyMs, false);
    if (wasDisconnected) {
      logger.info('db.mongo.reconnected', {
        durationMs: latencyMs,
        message: 'Conexión con MongoDB recuperada tras sonda de salud',
      });
    }
    return { ok: true, latencyMs };
  } catch (error) {
    connected = false;
    recordDatabaseState(false, null, true);
    logger.error('db.mongo.ping_failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, latencyMs: null };
  }
}

export async function closeMongoConnection(): Promise<void> {
  manuallyClosed = true;
  if (client) {
    await client.close();
    client = undefined;
    connection = undefined;
    connected = false;
    auditIndexesReady = undefined;
  } else if (connected) {
    connected = false;
    recordDatabaseState(false, null, false);
  }
}
