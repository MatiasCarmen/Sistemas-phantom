import { randomBytes } from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { 
  AuditLogEvent,
  Product, 
  Category, 
  Supplier, 
  Customer, 
  InventoryMovement, 
  Quote, 
  Sale, 
  SaleItem,
  CompanySettings, 
  DashboardMetrics,
  MovementType,
  User,
  Store,
  StoreStock,
  StockTransfer,
  ReplenishmentSuggestion,
  PurchaseSuggestion,
  PurchaseOrder
} from './types';
import { buildReplenishmentSuggestions } from './replenishment';
import { buildPurchaseSuggestions } from './purchaseSuggestions';
import { getNextSaleNumber, getStoreSeriesNumber } from './saleNumbering';
import { 
  initialProducts, 
  initialCategories, 
  initialSuppliers, 
  initialCustomers, 
  initialInventoryMovements, 
  initialQuotes, 
  initialSales, 
  initialCompanySettings,
  initialUsers
} from './initialData';
import { closeMongoConnection, loadDatabaseSnapshot, MongoSnapshotConflictError, saveDatabaseSnapshot } from './mongo';
import { logger } from './monitoring/logger';
import { hashPassword, verifyPassword, revokeUserSessions, revokeAllSessions } from './security';
import { ROLE_LABELS, userValidationError } from '../../shared/userValidation';

export class TransactionValidationError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'TransactionValidationError';
    this.statusCode = statusCode;
  }
}

const FRACTIONAL_UNITS = new Set([
  'KG', 'G', 'GR', 'L', 'LT', 'LTS', 'ML', 'M', 'MT', 'MTS', 'CM', 'M2', 'M3'
]);
export const MAX_QUANTITY = 1_000_000;
export const MAX_MONETARY_AMOUNT = 10_000_000;

export function parseStrictNumber(value: unknown, fieldName: string): number {
  if (typeof value === 'boolean' || value === null || value === undefined || typeof value === 'object') {
    throw new TransactionValidationError(`Valor numérico inválido para ${fieldName}`, 400);
  }
  if (typeof value === 'string' && value.trim() === '') {
    throw new TransactionValidationError(`Valor numérico inválido para ${fieldName}`, 400);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new TransactionValidationError(`Valor numérico inválido para ${fieldName}`, 400);
  }
  return parsed;
}

export function validateQuantityForUnit(
  rawQuantity: unknown,
  unit: string | undefined,
  productName: string,
  semanticStatusCode = 400
): number {
  const quantity = parseStrictNumber(rawQuantity, `cantidad de ${productName}`);
  if (quantity <= 0 || quantity > MAX_QUANTITY) {
    throw new TransactionValidationError(`Cantidad inválida (fuera de rango) para ${productName}`, semanticStatusCode);
  }
  const normalizedUnit = String(unit || 'UND').trim().toUpperCase();
  if (FRACTIONAL_UNITS.has(normalizedUnit)) {
    const rounded = Math.round(quantity * 1000) / 1000;
    if (Math.abs(quantity - rounded) > 1e-9) {
      throw new TransactionValidationError(
        `Cantidad inválida para ${productName}: la unidad ${normalizedUnit} admite máximo 3 decimales`,
        semanticStatusCode
      );
    }
    return rounded;
  }
  if (!Number.isInteger(quantity)) {
    throw new TransactionValidationError(
      `Cantidad inválida para ${productName}: la unidad ${normalizedUnit} requiere números enteros`,
      semanticStatusCode
    );
  }
  return quantity;
}

export function isValidIsoDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Valida URL de sitio web permitiendo únicamente protocolos http: y https:,
 * o dominios sin esquema (ej. www.phantomgaming.pe) compatibles con datos existentes.
 * Rechaza espacios, comillas, esquemas peligrosos (javascript:, data:, file:) y payloads de inyección.
 */
export function validateWebsiteUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TransactionValidationError('El sitio web debe ser una cadena de texto válida', 400);
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return '';
  }
  if (trimmed.length > 2048 || /[\s'"<>`;\\]/.test(trimmed) || trimmed.includes('--')) {
    throw new TransactionValidationError('URL de sitio web inválida: contiene caracteres no permitidos', 400);
  }
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  const candidate = hasExplicitScheme ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new TransactionValidationError('URL de sitio web malformada', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TransactionValidationError('Protocolo de sitio web no permitido (solo http o https)', 400);
  }
  if (!parsed.hostname || !/^[a-zA-Z0-9.-]+$/.test(parsed.hostname) || (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost')) {
    throw new TransactionValidationError('Dominio de sitio web inválido', 400);
  }
  return trimmed;
}

/**
 * Valida documentos de identidad y tributarios compatibles con Perú (RUC 11 dígitos, DNI 8 dígitos,
 * CE/Pasaporte alfanuméricos con dígitos) y documentos comerciales/sintéticos de prueba.
 * Exige solo [A-Za-z0-9-] (6..30 chars, o 4..30 si incluye prefijo) y al menos 4 dígitos,
 * rechazando path traversal (../), metacaracteres SQL y nombres de ruta sin dígitos.
 */
export function validateTaxId(raw: unknown, documentType?: unknown): string {
  if (typeof raw !== 'string') {
    throw new TransactionValidationError('El documento de identidad/RUC debe ser una cadena de texto válida', 400);
  }
  const clean = raw.trim();
  if (!/^[A-Za-z0-9-]{4,30}$/.test(clean)) {
    throw new TransactionValidationError(
      'Formato de documento de identidad/RUC inválido (solo alfanumérico y guiones, 4 a 30 caracteres)',
      400
    );
  }
  const digits = clean.replace(/\D/g, '');
  if (digits.length < 4) {
    throw new TransactionValidationError(
      'El documento de identidad/RUC debe contener al menos 4 dígitos válidos',
      400
    );
  }
  const normalizedType = typeof documentType === 'string' ? documentType.trim().toUpperCase() : '';
  if (normalizedType === 'DNI' && !/^\d{8}$/.test(clean)) {
    throw new TransactionValidationError('El DNI debe tener exactamente 8 dígitos numéricos', 400);
  }
  if (normalizedType === 'RUC' && !/^\d{11}$/.test(clean)) {
    throw new TransactionValidationError('El RUC debe tener exactamente 11 dígitos numéricos', 400);
  }
  return clean;
}

const ALLOWED_PRODUCT_UNITS = new Set([
  'UND', 'CJ', 'CAJA', 'PAQ', 'KG', 'G', 'GR', 'L', 'LT', 'LTS', 'ML',
  'M', 'MT', 'MTS', 'CM', 'M2', 'M3', 'PZA', 'DOC', 'BOL', 'PAR', 'JGO',
  'ROL', 'GL', 'OZ', 'LB', 'TON'
]);

const ALLOWED_CATEGORY_COLORS = new Set([
  'blue', 'green', 'red', 'indigo', 'emerald', 'amber', 'purple', 'pink',
  'cyan', 'teal', 'orange', 'slate', 'zinc', 'gray', 'yellow', 'violet',
  'rose', 'sky', 'lime', 'fuchsia', 'black', 'white'
]);

/**
 * Valida unidades de medida de producto contra el catálogo comercial permitido
 * (UND, CJ, CAJA, PAQ, KG, MTS, LTS, M2, PZA, etc.), rechazando palabras arbitrarias, HTML y SQL.
 */
export function validateProductUnit(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new TransactionValidationError('La unidad de medida debe ser una cadena de texto válida', 400);
  }
  const clean = raw.trim().toUpperCase();
  if (!ALLOWED_PRODUCT_UNITS.has(clean)) {
    throw new TransactionValidationError(
      'Unidad de medida no permitida (ej. UND, CJ, PAQ, KG, MTS, LTS, PZA)',
      400
    );
  }
  return clean;
}

/**
 * Valida texto de negocio libre (nombres, descripciones, notas, categorías) preservando
 * acentos y puntuación legítima, pero rechazando bytes nulos y etiquetas/delimitadores HTML (< o >).
 */
export function validateSafeText(
  raw: unknown,
  fieldName: string,
  options: { maxLength?: number; allowEmpty?: boolean } = {}
): string {
  const { maxLength = 500, allowEmpty = true } = options;
  if (raw === undefined || raw === null) {
    if (allowEmpty) return '';
    throw new TransactionValidationError(`El campo ${fieldName} es obligatorio`, 400);
  }
  if (typeof raw !== 'string') {
    throw new TransactionValidationError(`El campo ${fieldName} debe ser una cadena de texto válida`, 400);
  }
  const trimmed = raw.trim();
  if (!allowEmpty && trimmed === '') {
    throw new TransactionValidationError(`El campo ${fieldName} es obligatorio`, 400);
  }
  if (trimmed.length > maxLength) {
    throw new TransactionValidationError(`El campo ${fieldName} supera el máximo de ${maxLength} caracteres`, 400);
  }
  if (/[\0<>]/.test(trimmed)) {
    throw new TransactionValidationError(`El campo ${fieldName} contiene caracteres no permitidos (<, > o NUL)`, 400);
  }
  return trimmed;
}

/**
 * Valida identificador de color de categoría (nombre de paleta permitido o hexadecimal #RGB/#RRGGBB).
 */
export function validateColorValue(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') {
    return 'blue';
  }
  if (typeof raw !== 'string') {
    throw new TransactionValidationError('El color debe ser una cadena de texto válida', 400);
  }
  const trimmed = raw.trim();
  const isHex = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/.test(trimmed);
  if (!isHex && !ALLOWED_CATEGORY_COLORS.has(trimmed.toLowerCase())) {
    throw new TransactionValidationError('Color inválido', 400);
  }
  return isHex ? trimmed : trimmed.toLowerCase();
}

/**
 * Valida URL o ruta local de imagen de producto (/assets/... o http(s)://...).
 */
export function validateProductImageUrl(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new TransactionValidationError('La URL de imagen debe ser una cadena de texto válida', 400);
  }
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (/[\s'"<>`;\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new TransactionValidationError('URL de imagen inválida', 400);
  }
  if (trimmed.startsWith('/assets/')) {
    if (!/^\/assets\/[A-Za-z0-9._-]+$/.test(trimmed)) {
      throw new TransactionValidationError('Ruta de imagen local inválida', 400);
    }
    return trimmed;
  }
  return validateWebsiteUrl(trimmed);
}

export interface DatabaseSchema {
  products: Product[];
  categories: Category[];
  suppliers: Supplier[];
  customers: Customer[];
  inventoryMovements: InventoryMovement[];
  quotes: Quote[];
  sales: Sale[];
  settings: CompanySettings;
  users: User[];
  stores: Store[];
  storeStock: StoreStock[];
  stockTransfers: StockTransfer[];
  purchaseOrders: PurchaseOrder[];
  lastUpdated: string;
}

const DUMMY_PASSWORD_HASH = hashPassword(randomBytes(32).toString('hex'));

class DataStore {
  private committedData: DatabaseSchema;
  private persistenceRevision: string | null = null;
  private persistenceQueue: Promise<void> = Promise.resolve();
  private readonly mutation = new AsyncLocalStorage<{
    data: DatabaseSchema;
    changed: boolean;
    effects: Array<() => void>;
  }>();

  constructor() {
    this.committedData = this.getDefaultSchema();
  }

  private get data(): DatabaseSchema {
    return this.mutation.getStore()?.data ?? this.committedData;
  }

  private set data(data: DatabaseSchema) {
    const pending = this.mutation.getStore();
    if (pending) pending.data = data;
    else this.committedData = data;
  }

  afterCommit(effect: () => void): void {
    const pending = this.mutation.getStore();
    if (pending) pending.effects.push(effect);
    else effect();
  }

  runMutation<T>(action: (before: DatabaseSchema) => Promise<{
    result: T;
    commit: boolean;
    auditEvents: AuditLogEvent[];
  }>): Promise<T> {
    const execution = this.persistenceQueue.then(async () => {
      const before = this.committedData;
      const pending = { data: structuredClone(before), changed: false, effects: [] as Array<() => void> };
      const outcome = await this.mutation.run(pending, () => action(before));
      if (outcome.commit && pending.changed) {
        try {
          this.persistenceRevision = await saveDatabaseSnapshot(pending.data, this.persistenceRevision, outcome.auditEvents);
        } catch (error) {
          if (error instanceof MongoSnapshotConflictError) {
            const latest = await loadDatabaseSnapshot();
            if (latest) {
              this.committedData = latest.data;
              this.persistenceRevision = latest.revision;
            }
          }
          throw error;
        }
        this.committedData = pending.data;
      }
      if (outcome.commit) for (const effect of pending.effects) effect();
      return outcome.result;
    });
    this.persistenceQueue = execution.then(() => undefined, () => undefined);
    return execution;
  }

  private getDefaultSchema(): DatabaseSchema {
    return {
      products: JSON.parse(JSON.stringify(initialProducts)),
      categories: JSON.parse(JSON.stringify(initialCategories)),
      suppliers: JSON.parse(JSON.stringify(initialSuppliers)),
      customers: JSON.parse(JSON.stringify(initialCustomers)),
      inventoryMovements: JSON.parse(JSON.stringify(initialInventoryMovements)),
      quotes: JSON.parse(JSON.stringify(initialQuotes)),
      sales: JSON.parse(JSON.stringify(initialSales)),
      settings: JSON.parse(JSON.stringify(initialCompanySettings)),
      users: JSON.parse(JSON.stringify(initialUsers)),
      stores: [
        { id: 'main-warehouse', name: 'Tienda principal', code: 'ALM-01', verificationNumber: '00', type: 'MAIN_WAREHOUSE', address: 'Almacén central - Lima', status: 'ACTIVE' },
        { id: 'store-01', name: 'Jockey Plaza', code: 'TDA-01', verificationNumber: '01', type: 'STORE', address: 'Surco, Lima', status: 'ACTIVE' },
        { id: 'store-02', name: 'Plaza San Miguel', code: 'TDA-02', verificationNumber: '02', type: 'STORE', address: 'San Miguel, Lima', status: 'ACTIVE' },
        { id: 'store-03', name: 'Plaza Norte', code: 'TDA-03', verificationNumber: '03', type: 'STORE', address: 'Independencia, Lima', status: 'ACTIVE' },
        { id: 'store-04', name: 'Mall del Sur', code: 'TDA-04', verificationNumber: '04', type: 'STORE', address: 'SJM, Lima', status: 'ACTIVE' },
        { id: 'store-05', name: 'Lima Centro', code: 'TDA-05', verificationNumber: '05', type: 'STORE', address: 'Real Plaza Centro', status: 'ACTIVE' },
        { id: 'store-06', name: 'Mega Plaza - Independencia', code: 'TDA-06', verificationNumber: '06', type: 'STORE', address: 'Independencia, Lima', status: 'ACTIVE' },
        { id: 'store-07', name: 'Mall Aventura - Comas', code: 'TDA-07', verificationNumber: '07', type: 'STORE', address: 'Comas, Lima', status: 'ACTIVE' },
        { id: 'store-08', name: 'Real Plaza Puruchuco', code: 'TDA-08', verificationNumber: '08', type: 'STORE', address: 'Ate, Lima', status: 'ACTIVE' }
      ],
      storeStock: [
        ...JSON.parse(JSON.stringify(initialProducts)).flatMap((product: Product, productIndex: number) =>
          ['store-01', 'store-02', 'store-03', 'store-04', 'store-05']
            .slice(0, productIndex % 5 === 0 ? 2 : 1)
            .map((storeId, storeIndex) => ({ storeId, productId: product.id, quantity: Math.max(1, (product.stock % 7) + storeIndex) }))
        )
      ],
      stockTransfers: [],
      purchaseOrders: [],
      lastUpdated: new Date().toISOString()
    };
  }

  private normalizeQuoteNumbering(): void {
    const chronologicalQuotes = [...this.data.quotes].sort((firstQuote, secondQuote) => {
      return new Date(firstQuote.createdAt).getTime() - new Date(secondQuote.createdAt).getTime();
    });
    const quoteNumbersById = new Map<string, string>();

    chronologicalQuotes.forEach((quote, index) => {
      const quoteNumber = `COT-${String(index + 1).padStart(8, '0')}`;
      quote.quoteNumber = quoteNumber;
      quoteNumbersById.set(quote.id, quoteNumber);
    });

    for (const sale of this.data.sales) {
      if (sale.quoteIdReference && quoteNumbersById.has(sale.quoteIdReference)) {
        sale.quoteNumberReference = quoteNumbersById.get(sale.quoteIdReference);
      }
    }

    this.data.settings.quotePrefix = 'COT-';
    this.data.settings.nextQuoteNumber = chronologicalQuotes.length + 1;
  }

  async initialize(): Promise<void> {
    const stored = await loadDatabaseSnapshot();
    this.persistenceRevision = stored?.revision ?? null;
    const snapshot = stored?.data ?? null;
    const loadedFromMongo = Boolean(snapshot && Array.isArray(snapshot.products));

    if (loadedFromMongo && snapshot) {
      const snapshotData = { ...snapshot } as DatabaseSchema & { mysqlConfig?: unknown };
      delete snapshotData.mysqlConfig;
      this.data = {
        ...this.getDefaultSchema(),
        ...snapshotData
      };
      if (!Array.isArray(this.data.users) || this.data.users.length === 0) {
        this.data.users = JSON.parse(JSON.stringify(initialUsers));
      }
      if (!this.data.settings) {
        this.data.settings = JSON.parse(JSON.stringify(initialCompanySettings));
      }
    } else {
      this.data = this.getDefaultSchema();
    }

    if (loadedFromMongo) {
      // Los documentos restaurados desde MongoDB son la fuente de verdad:
      // no se renumeran, no se recalculan importes y no se persiste nada al iniciar.
      if (!Array.isArray(this.data.stores)) this.data.stores = [];
      if (!Array.isArray(this.data.storeStock)) this.data.storeStock = [];
      if (!Array.isArray(this.data.stockTransfers)) this.data.stockTransfers = [];
      return;
    }

    if (!Array.isArray(this.data.stores) || this.data.stores.length < 6) {
      this.data.stores = this.getDefaultSchema().stores;
    } else {
      const existingStoreIds = new Set(this.data.stores.map(store => store.id));
      const missingStores = this.getDefaultSchema().stores.filter(store => !existingStoreIds.has(store.id));
      this.data.stores.push(...missingStores);
    }
    this.data.stores.forEach((store, index) => {
      if (!store.verificationNumber) {
        store.verificationNumber = store.type === 'MAIN_WAREHOUSE' ? '00' : String(index).padStart(2, '0');
      }
    });
    if (!Array.isArray(this.data.storeStock)) this.data.storeStock = [];
    if (!Array.isArray(this.data.stockTransfers)) this.data.stockTransfers = [];
    if (!Array.isArray(this.data.purchaseOrders)) this.data.purchaseOrders = [];
    this.normalizeProductCodes();
    this.normalizeHistoricalTransactions();
    this.normalizeSaleNumbering();
    this.normalizeQuoteNumbering();
    this.data.lastUpdated = new Date().toISOString();
    const initialSnapshot = JSON.parse(JSON.stringify(this.data)) as DatabaseSchema;
    this.persistenceRevision = await saveDatabaseSnapshot(initialSnapshot, this.persistenceRevision);
    await this.flushPersistence();
  }

  async flushPersistence(): Promise<void> {
    await this.persistenceQueue;
  }

  async close(): Promise<void> {
    await this.flushPersistence();
    await closeMongoConnection();
  }

  private normalizeHistoricalTransactions(): void {
    const productsById = new Map(this.data.products.map((product) => [product.id, product]));
    const productsBySku = new Map(this.data.products.map((product) => [product.sku, product]));

    const recalculateItems = (items: Array<any>) => {
      let subtotal = 0;
      let discountTotal = 0;
      let taxTotal = 0;

      for (const item of items) {
        const product = productsById.get(item.productId) || productsBySku.get(item.sku);
        if (!product) {
          continue;
        }

        item.productId = product.id;
        item.sku = product.sku;
        item.name = product.name;
        item.unit = product.unit;
        item.unitPrice = product.sellingPrice;
        item.costPrice = product.costPrice;
        item.taxRate = product.taxRate;

        const quantity = Number(item.quantity) || 0;
        const discountPercent = Number(item.discountPercent) || 0;
        const grossLine = item.unitPrice * quantity;
        const lineTotal = grossLine * (1 - discountPercent / 100);
        const lineSubtotal = lineTotal / (1 + item.taxRate / 100);
        const lineTax = lineTotal - lineSubtotal;

        item.subtotal = Number(lineSubtotal.toFixed(2));
        item.taxAmount = Number(lineTax.toFixed(2));
        item.total = Number(lineTotal.toFixed(2));
        subtotal += lineSubtotal;
        discountTotal += grossLine - lineTotal;
        taxTotal += lineTax;
      }

      return {
        subtotal: Number(subtotal.toFixed(2)),
        discountTotal: Number(discountTotal.toFixed(2)),
        taxTotal: Number(taxTotal.toFixed(2)),
        total: Number((subtotal + taxTotal).toFixed(2))
      };
    };

    for (const quote of this.data.quotes) {
      const totals = recalculateItems(quote.items);
      quote.subtotal = totals.subtotal;
      quote.discountTotal = totals.discountTotal;
      quote.taxTotal = totals.taxTotal;
      quote.total = totals.total;
    }

    for (const sale of this.data.sales) {
      const totals = recalculateItems(sale.items);
      sale.subtotal = totals.subtotal;
      sale.discountTotal = totals.discountTotal;
      sale.taxTotal = totals.taxTotal;
      sale.total = totals.total;
      sale.paidAmount = sale.paymentStatus === 'PAID'
        ? totals.total
        : Math.min(Number(sale.paidAmount) || 0, totals.total);
      sale.dueAmount = Number(Math.max(totals.total - sale.paidAmount, 0).toFixed(2));
    }

    for (const movement of this.data.inventoryMovements) {
      const product = productsById.get(movement.productId);
      if (product) {
        movement.productSku = product.sku;
        movement.productName = product.name;
        movement.unitCost = product.costPrice;
      }
    }
  }

  private createUniqueSku(usedCodes: Set<string>): string {
    let code = '';
    do {
      code = randomBytes(4).readUInt32BE(0).toString().slice(-6).padStart(6, '0');
    } while (usedCodes.has(code));
    usedCodes.add(code);
    return code;
  }

  private createUniqueBarcode(usedCodes: Set<string>): string {
    let code = '';
    do {
      code = `775${randomBytes(4).readUInt32BE(0).toString().slice(-6).padStart(6, '0')}`;
    } while (usedCodes.has(code));
    usedCodes.add(code);
    return code;
  }

  private normalizeProductCodes(): void {
    const usedSkus = new Set<string>();
    const usedBarcodes = new Set<string>();

    for (const product of this.data.products) {
      const currentBarcode = product.barcode || '';
      const hasUniqueSku = Boolean(product.sku) && !usedSkus.has(product.sku) && /^\d{6}$/.test(product.sku);
      const hasUniqueBarcode = Boolean(currentBarcode) && !usedBarcodes.has(currentBarcode) && /^775\d{6}$/.test(currentBarcode);
      const resolvedSku = hasUniqueSku ? product.sku : this.createUniqueSku(usedSkus);
      const resolvedBarcode = hasUniqueBarcode ? currentBarcode : this.createUniqueBarcode(usedBarcodes);
      product.sku = resolvedSku;
      product.barcode = resolvedBarcode;
      usedSkus.add(resolvedSku);
      usedBarcodes.add(resolvedBarcode);
    }
  }

  private normalizeSaleNumbering(): void {
    const chronologicalSales = [...this.data.sales].sort((firstSale, secondSale) => {
      return new Date(firstSale.createdAt).getTime() - new Date(secondSale.createdAt).getTime();
    });
    const saleNumbersById = new Map<string, string>();
    const saleNumbersByPreviousNumber = new Map<string, string>();
    const storeNumbers = new Map(this.data.stores.map(store => [store.id, getStoreSeriesNumber(store)]));
    let legacySequence = chronologicalSales.reduce((highest, sale) => {
      const sequence = Number(sale.saleNumber.match(/^FAC-(\d{8})$/)?.[1] || 0);
      return Math.max(highest, sequence);
    }, 0);

    chronologicalSales.forEach(sale => {
      const previousSaleNumber = sale.saleNumber;
      const storeNumber = (sale.storeId && storeNumbers.get(sale.storeId)) || '00';
      const expectedSeries = `${sale.voucherType === 'BOLETA' ? 'BOL' : sale.voucherType === 'TICKET' ? 'TKT' : 'FAC'}${storeNumber}`;
      const matchesExpectedSeries = new RegExp(`^${expectedSeries}-\\d{8}$`).test(previousSaleNumber);
      const saleNumber = matchesExpectedSeries
        ? previousSaleNumber
        : getNextSaleNumber(this.data.sales, storeNumber, sale.voucherType);
      if (!matchesExpectedSeries && /^FAC-\d{8}$/.test(previousSaleNumber)) {
        legacySequence += 1;
      }
      saleNumbersById.set(sale.id, saleNumber);
      saleNumbersByPreviousNumber.set(previousSaleNumber, saleNumber);
      sale.saleNumber = saleNumber;
    });

    for (const quote of this.data.quotes) {
      if (quote.convertedToSaleId && saleNumbersById.has(quote.convertedToSaleId)) {
        quote.convertedToSaleNumber = saleNumbersById.get(quote.convertedToSaleId);
      }
    }

    for (const movement of this.data.inventoryMovements) {
      if (movement.referenceId) {
        const normalizedReference = saleNumbersByPreviousNumber.get(movement.referenceId);
        if (normalizedReference) {
          movement.referenceId = normalizedReference;
        }
      }
    }

    this.data.settings.invoicePrefix = 'FAC-';
    this.data.settings.nextInvoiceNumber = legacySequence + 1;
  }

  private persistToMongo() {
    this.data.lastUpdated = new Date().toISOString();
    const pending = this.mutation.getStore();
    if (pending) {
      pending.changed = true;
      return;
    }
    const snapshot = structuredClone(this.data);
    this.persistenceQueue = this.persistenceQueue.then(async () => {
      this.persistenceRevision = await saveDatabaseSnapshot(snapshot, this.persistenceRevision);
    }).catch(() => {
      logger.error('db.mongo.persistence_failed', { metadata: { reason: 'snapshot_write_failed' } });
    });
  }

  // --- PURCHASE ORDERS ---
  getPurchaseOrders(): PurchaseOrder[] {
    return this.data.purchaseOrders || [];
  }

  addPurchaseOrder(orderData: Omit<PurchaseOrder, 'id' | 'orderNumber' | 'createdAt' | 'updatedAt'> & { orderNumber?: string }): PurchaseOrder {
    const now = new Date().toISOString();
    const maximum = (this.data.purchaseOrders || []).reduce((highest, order) => {
      const match = order.orderNumber.match(/(\d+)$/);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    const order: PurchaseOrder = {
      ...orderData,
      id: `oc-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      orderNumber: orderData.orderNumber || `OC-${String(maximum + 1).padStart(8, '0')}`,
      createdAt: now,
      updatedAt: now
    };
    this.data.purchaseOrders.unshift(order);
    this.persistToMongo();
    return order;
  }

  updatePurchaseOrder(id: string, updates: Partial<PurchaseOrder>): PurchaseOrder | null {
    const index = this.data.purchaseOrders.findIndex(order => order.id === id);
    if (index === -1) return null;
    const existing = this.data.purchaseOrders[index];
    if (existing.status === 'RECEIVED' || existing.status === 'CANCELLED') {
      throw new TransactionValidationError('No se puede modificar una orden de compra ya recibida o cancelada', 422);
    }
    if (updates.status === 'RECEIVED') {
      throw new TransactionValidationError('Use el endpoint de recepción para marcar una orden como recibida', 422);
    }
    if (existing.status === 'ISSUED' && updates.status === 'DRAFT') {
      throw new TransactionValidationError('No se puede revertir una orden emitida a borrador', 422);
    }
    if (updates.items !== undefined && existing.status !== 'DRAFT') {
      throw new TransactionValidationError('Solo se pueden modificar las líneas de una orden en estado DRAFT', 422);
    }
    this.data.purchaseOrders[index] = {
      ...existing,
      ...updates,
      updatedAt: new Date().toISOString()
    };
    this.persistToMongo();
    return this.data.purchaseOrders[index];
  }

  receivePurchaseOrder(id: string, receivedBy: string, receptionItems?: unknown): PurchaseOrder | null {
    const order = this.data.purchaseOrders.find(item => item.id === id);
    if (!order) return null;
    if (order.status === 'RECEIVED' || order.status === 'CANCELLED') {
      throw new TransactionValidationError('La orden de compra ya fue recibida o cancelada', 422);
    }

    const validatedReceptionByProduct = new Map<string, { sellingPrice?: number; minStock?: number }>();
    if (receptionItems !== undefined) {
      if (!Array.isArray(receptionItems)) {
        throw new TransactionValidationError('El listado de ítems de recepción debe ser un arreglo', 400);
      }
      const orderProductIds = new Set(order.items.map(item => item.productId));
      for (const rawEntry of receptionItems) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
          throw new TransactionValidationError('Cada ítem de recepción debe ser un objeto válido', 400);
        }
        const entry = rawEntry as Record<string, unknown>;
        if (typeof entry.productId !== 'string' || !orderProductIds.has(entry.productId)) {
          throw new TransactionValidationError('Producto de recepción inválido o no pertenece a la orden', 422);
        }
        let sellingPrice: number | undefined;
        let minStock: number | undefined;
        if (entry.sellingPrice !== undefined) {
          sellingPrice = parseStrictNumber(entry.sellingPrice, 'sellingPrice');
          if (sellingPrice < 0 || sellingPrice > MAX_MONETARY_AMOUNT) {
            throw new TransactionValidationError('Precio de venta fuera de rango en recepción', 422);
          }
        }
        if (entry.minStock !== undefined) {
          minStock = parseStrictNumber(entry.minStock, 'minStock');
          if (!Number.isInteger(minStock) || minStock < 0 || minStock > MAX_QUANTITY) {
            throw new TransactionValidationError('Stock mínimo inválido en recepción', 422);
          }
        }
        validatedReceptionByProduct.set(entry.productId, { sellingPrice, minStock });
      }
    }

    for (const item of order.items) {
      const product = this.getProductById(item.productId);
      if (!product ||
          !Number.isFinite(item.unitCost) || item.unitCost < 0 ||
          !Number.isFinite(item.taxRate) || item.taxRate < 0 || item.taxRate > 100) {
        throw new TransactionValidationError('La orden contiene productos o cantidades inválidas', 422);
      }
      validateQuantityForUnit(item.quantity, product.unit, product.name, 422);
    }

    for (const item of order.items) {
      const product = this.getProductById(item.productId)!;
      const previousStock = product.stock;
      const receptionItem = validatedReceptionByProduct.get(item.productId);
      product.stock = Number((product.stock + item.quantity).toFixed(3));
      if (receptionItem) {
        if (receptionItem.sellingPrice !== undefined) product.sellingPrice = receptionItem.sellingPrice;
        if (receptionItem.minStock !== undefined) product.minStock = receptionItem.minStock;
        product.location = 'Almacén principal';
      }
      product.updatedAt = new Date().toISOString();
      product.status = product.stock <= 0 ? 'out_of_stock' : (product.stock <= product.minStock ? 'low_stock' : 'in_stock');
      this.addInventoryMovement({
        productId: product.id,
        productSku: product.sku,
        productName: product.name,
        type: 'IN_PURCHASE',
        quantity: item.quantity,
        previousStock,
        newStock: product.stock,
        unitCost: item.unitCost,
        referenceId: order.orderNumber,
        notes: `Recepción de orden de compra ${order.orderNumber}`,
        createdBy: receivedBy
      });
    }

    order.status = 'RECEIVED';
    order.receivedAt = new Date().toISOString();
    order.updatedAt = new Date().toISOString();
    this.persistToMongo();
    return order;
  }

  deletePurchaseOrder(id: string): boolean {
    const index = this.data.purchaseOrders.findIndex(order => order.id === id);
    if (index === -1) return false;

    const order = this.data.purchaseOrders[index];
    if (order.status === 'RECEIVED') {
      for (const item of order.items) {
        const product = this.getProductById(item.productId);
        if (!product) continue;
        product.stock = Math.max(0, product.stock - item.quantity);
        product.updatedAt = new Date().toISOString();
        product.status = product.stock <= 0 ? 'out_of_stock' : (product.stock <= product.minStock ? 'low_stock' : 'in_stock');
      }
      this.data.inventoryMovements = this.data.inventoryMovements.filter(movement => movement.referenceId !== order.orderNumber);
    }

    this.data.purchaseOrders.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  // --- PRODUCTS ---
  getProducts(): Product[] {
    return this.data.products;
  }

  getProductById(id: string): Product | undefined {
    return this.data.products.find(p => p.id === id);
  }

  addProduct(productData: Omit<Product, 'id' | 'createdAt' | 'updatedAt' | 'status'> & { id?: string }): Product {
    const id = productData.id || `prod-${Date.now()}`;
    const now = new Date().toISOString();
    const usedSkus = new Set(this.data.products.map(product => product.sku));
    const usedBarcodes = new Set(this.data.products.map(product => product.barcode).filter(Boolean) as string[]);
    const sku = productData.sku && !usedSkus.has(productData.sku)
      ? productData.sku
      : this.createUniqueSku(usedSkus);
    const barcode = productData.barcode && !usedBarcodes.has(productData.barcode)
      ? productData.barcode
      : this.createUniqueBarcode(usedBarcodes);
    
    // Auto status
    let status: Product['status'] = 'in_stock';
    if (productData.stock <= 0) {
      status = 'out_of_stock';
    } else if (productData.stock <= productData.minStock) {
      status = 'low_stock';
    }

    const mainWarehouse = this.data.stores.find(store => store.type === 'MAIN_WAREHOUSE' && store.status === 'ACTIVE');
    const newProduct: Product = {
      ...productData,
      location: mainWarehouse?.name || 'Tienda principal',
      sku,
      barcode,
      id,
      status,
      createdAt: now,
      updatedAt: now
    };

    this.data.products.unshift(newProduct);

    // If initial stock > 0, register initial Kardex entry
    if (newProduct.stock > 0) {
      this.addInventoryMovement({
        productId: newProduct.id,
        productSku: newProduct.sku,
        productName: newProduct.name,
        type: 'IN_ADJUSTMENT',
        quantity: newProduct.stock,
        previousStock: 0,
        newStock: newProduct.stock,
        unitCost: newProduct.costPrice,
        notes: 'Stock inicial al registrar producto',
        createdBy: 'Sistema'
      });
    }

    this.persistToMongo();
    return newProduct;
  }

  updateProduct(id: string, updates: Partial<Product>): Product | null {
    const index = this.data.products.findIndex(p => p.id === id);
    if (index === -1) return null;

    const existing = this.data.products[index];
    const usedSkus = new Set(this.data.products.filter(product => product.id !== id).map(product => product.sku));
    const usedBarcodes = new Set(this.data.products.filter(product => product.id !== id).map(product => product.barcode).filter(Boolean) as string[]);
    const sku = updates.sku === undefined
      ? existing.sku
      : (updates.sku && !usedSkus.has(updates.sku) ? updates.sku : this.createUniqueSku(usedSkus));
    const barcode = updates.barcode === undefined
      ? existing.barcode
      : (updates.barcode && !usedBarcodes.has(updates.barcode) ? updates.barcode : this.createUniqueBarcode(usedBarcodes));
    const newStock = updates.stock !== undefined ? updates.stock : existing.stock;
    const minStock = updates.minStock !== undefined ? updates.minStock : existing.minStock;

    let status: Product['status'] = 'in_stock';
    if (newStock <= 0) {
      status = 'out_of_stock';
    } else if (newStock <= minStock) {
      status = 'low_stock';
    }

    const mainWarehouse = this.data.stores.find(store => store.type === 'MAIN_WAREHOUSE' && store.status === 'ACTIVE');
    const updated: Product = {
      ...existing,
      ...updates,
      stock: newStock,
      location: mainWarehouse?.name || 'Tienda principal',
      sku,
      barcode,
      id,
      status,
      updatedAt: new Date().toISOString()
    };

    this.data.products[index] = updated;
    if (newStock !== existing.stock) {
      this.addInventoryMovement({
        productId: existing.id,
        productSku: updated.sku,
        productName: updated.name,
        type: newStock > existing.stock ? 'IN_ADJUSTMENT' : 'OUT_ADJUSTMENT',
        quantity: Math.abs(newStock - existing.stock),
        previousStock: existing.stock,
        newStock,
        unitCost: updated.costPrice,
        notes: 'Stock del almacén principal editado desde el producto',
        createdBy: 'Administrador'
      });
    } else {
      this.persistToMongo();
    }
    return updated;
  }

  deleteProduct(id: string): boolean {
    const index = this.data.products.findIndex(p => p.id === id);
    if (index === -1) return false;
    this.data.products.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  adjustStock(params: {
    productId: string;
    type: MovementType;
    quantity: number;
    notes?: string;
    createdBy?: string;
    referenceId?: string;
  }): { product: Product; movement: InventoryMovement } | null {
    const product = this.getProductById(params.productId);
    if (!product) return null;

    const qty = Math.abs(params.quantity);
    const prevStock = product.stock;
    let newStock = prevStock;

    if (params.type.startsWith('IN_')) {
      newStock = prevStock + qty;
    } else if (params.type.startsWith('OUT_')) {
      newStock = Math.max(0, prevStock - qty);
    }

    // Update product stock
    let status: Product['status'] = 'in_stock';
    if (newStock <= 0) {
      status = 'out_of_stock';
    } else if (newStock <= product.minStock) {
      status = 'low_stock';
    }

    product.stock = newStock;
    product.status = status;
    product.updatedAt = new Date().toISOString();

    // Create movement
    const movement = this.addInventoryMovement({
      productId: product.id,
      productSku: product.sku,
      productName: product.name,
      type: params.type,
      quantity: qty,
      previousStock: prevStock,
      newStock: newStock,
      unitCost: product.costPrice,
      referenceId: params.referenceId,
      notes: params.notes,
      createdBy: params.createdBy || 'Usuario Almacén'
    });

    this.persistToMongo();
    return { product, movement };
  }

  adjustStockByLocation(params: {
    productId: string;
    locationId: string;
    newQuantity: number;
    notes?: string;
    createdBy?: string;
  }): { product: Product; movement: InventoryMovement } | null {
    const product = this.getProductById(params.productId);
    if (!product) return null;

    const locationId = params.locationId || 'main-warehouse';
    const newQuantity = Math.max(0, Math.floor(Number(params.newQuantity)));

    if (locationId === 'main-warehouse') {
      const movementType = newQuantity >= product.stock ? 'IN_ADJUSTMENT' : 'OUT_ADJUSTMENT';
      return this.adjustStock({
        productId: product.id,
        type: movementType,
        quantity: Math.abs(newQuantity - product.stock),
        notes: params.notes,
        createdBy: params.createdBy
      });
    }

    const location = this.getStores().find(store => store.id === locationId && store.status === 'ACTIVE');
    if (!location) return null;

    const stockIndex = this.data.storeStock.findIndex(item => item.storeId === locationId && item.productId === product.id);
    const previousStock = stockIndex >= 0 ? this.data.storeStock[stockIndex].quantity : 0;
    if (stockIndex >= 0) this.data.storeStock[stockIndex].quantity = newQuantity;
    else this.data.storeStock.push({ storeId: locationId, productId: product.id, quantity: newQuantity });

    const difference = newQuantity - previousStock;
    const movement = this.addInventoryMovement({
      productId: product.id,
      productSku: product.sku,
      productName: product.name,
      type: difference >= 0 ? 'IN_ADJUSTMENT' : 'OUT_ADJUSTMENT',
      quantity: Math.abs(difference),
      previousStock,
      newStock: newQuantity,
      unitCost: product.costPrice,
      notes: `${params.notes || 'Ajuste manual de existencias'} · ${location.name}`,
      createdBy: params.createdBy || 'Administrador'
    });

    this.persistToMongo();
    return { product, movement };
  }

  getStores(): Store[] {
    return this.data.stores || [];
  }

  getStoreStock(): StoreStock[] {
    return this.data.storeStock || [];
  }

  transferStock(params: { productId: string; toStoreId: string; quantity: number; guideNumber?: string; notes?: string; transportSupplierId?: string; transportSupplierName?: string; createdBy?: string }): StockTransfer | null {
    const product = this.getProductById(params.productId);
    const destination = this.getStores().find(store => store.id === params.toStoreId && store.type === 'STORE' && store.status === 'ACTIVE');
    const quantity = Math.floor(Number(params.quantity));
    if (!product || !destination || quantity <= 0 || product.stock < quantity) return null;

    const sourceStock = product.stock;
    const transfer: StockTransfer = {
      id: `TR-${Date.now()}-${product.id}`,
      guideNumber: params.guideNumber || this.createNextTransferGuideNumber(),
      verificationNumber: destination.verificationNumber,
      productId: product.id,
      fromStoreId: 'main-warehouse',
      toStoreId: destination.id,
      quantity,
      notes: params.notes,
      transportSupplierId: params.transportSupplierId,
      transportSupplierName: params.transportSupplierName,
      createdBy: params.createdBy || 'Usuario Almacén',
      status: 'IN_TRANSIT',
      createdAt: new Date().toISOString()
    };
    this.data.stockTransfers.unshift(transfer);

    product.stock -= quantity;
    product.updatedAt = new Date().toISOString();
    product.status = product.stock <= 0 ? 'out_of_stock' : (product.stock <= product.minStock ? 'low_stock' : 'in_stock');
    this.addInventoryMovement({
      productId: product.id,
      productSku: product.sku,
      productName: product.name,
      type: 'OUT_ADJUSTMENT',
      quantity,
      previousStock: sourceStock,
      newStock: product.stock,
      unitCost: product.costPrice,
      referenceId: transfer.id,
      notes: `Transferencia al almacén ${destination.name}${params.notes ? `: ${params.notes}` : ''}`,
      createdBy: params.createdBy || 'Usuario Almacén'
    });
    this.persistToMongo();
    return transfer;
  }

  createNextTransferGuideNumber(): string {
    const maximum = (this.data.stockTransfers || []).reduce((highest, transfer) => {
      const match = transfer.guideNumber?.match(/(\d+)$/);
      return match ? Math.max(highest, Number(match[1])) : highest;
    }, 0);
    return `TRS-${String(maximum + 1).padStart(8, '0')}`;
  }

  confirmTransferReceipt(guideNumber: string, storeId: string): StockTransfer[] | null {
    const transfers = this.data.stockTransfers.filter(transfer => transfer.guideNumber === guideNumber && transfer.toStoreId === storeId && transfer.status !== 'RECEIVED');
    if (!transfers.length) return null;

    transfers.forEach(transfer => {
      const stockIndex = this.data.storeStock.findIndex(item => item.storeId === storeId && item.productId === transfer.productId);
      if (stockIndex >= 0) this.data.storeStock[stockIndex].quantity += transfer.quantity;
      else this.data.storeStock.push({ storeId, productId: transfer.productId, quantity: transfer.quantity });
      transfer.status = 'RECEIVED';
      transfer.receivedAt = new Date().toISOString();
    });

    this.persistToMongo();
    return transfers;
  }

  getStockTransfers(): StockTransfer[] {
    return this.data.stockTransfers || [];
  }

  getReplenishmentSuggestions(): ReplenishmentSuggestion[] {
    return buildReplenishmentSuggestions({
      products: this.data.products,
      stores: this.data.stores,
      storeStock: this.data.storeStock,
      transfers: this.data.stockTransfers,
      sales: this.data.sales
    });
  }

  getPurchaseSuggestions(): PurchaseSuggestion[] {
    return buildPurchaseSuggestions({
      products: this.data.products,
      sales: this.data.sales,
      orders: this.data.purchaseOrders,
      stores: this.data.stores,
      storeStock: this.data.storeStock,
      transfers: this.data.stockTransfers
    });
  }

  // --- CATEGORIES ---
  getCategories(): Category[] {
    // Recount items dynamically
    return this.data.categories.map(cat => ({
      ...cat,
      itemCount: this.data.products.filter(p => p.category.toLowerCase() === cat.name.toLowerCase()).length
    }));
  }

  addCategory(category: Omit<Category, 'id'> & { id?: string }): Category {
    const newCat: Category = {
      ...category,
      id: category.id || `cat-${Date.now()}`,
      itemCount: 0
    };
    this.data.categories.push(newCat);
    this.persistToMongo();
    return newCat;
  }

  deleteCategory(id: string): boolean {
    const index = this.data.categories.findIndex(c => c.id === id);
    if (index === -1) return false;
    this.data.categories.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  // --- SUPPLIERS ---
  getSuppliers(): Supplier[] {
    return this.data.suppliers;
  }

  addSupplier(data: Omit<Supplier, 'id' | 'createdAt'> & { id?: string }): Supplier {
    const newSup: Supplier = {
      ...data,
      id: data.id || `sup-${Date.now()}`,
      createdAt: new Date().toISOString()
    };
    this.data.suppliers.push(newSup);
    this.persistToMongo();
    return newSup;
  }

  updateSupplier(id: string, updates: Partial<Supplier>): Supplier | null {
    const index = this.data.suppliers.findIndex(s => s.id === id);
    if (index === -1) return null;
    this.data.suppliers[index] = { ...this.data.suppliers[index], ...updates };
    this.persistToMongo();
    return this.data.suppliers[index];
  }

  deleteSupplier(id: string): boolean {
    const index = this.data.suppliers.findIndex(s => s.id === id);
    if (index === -1) return false;
    this.data.suppliers.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  // --- CUSTOMERS ---
  getCustomers(): Customer[] {
    return this.data.customers.map(c => {
      const sales = this.data.sales.filter(s => s.customerId === c.id && s.status === 'COMPLETED');
      const totalPurchases = sales.reduce((sum, s) => sum + s.total, 0);
      return { ...c, totalPurchases };
    });
  }

  getCustomerById(id: string): Customer | undefined {
    return this.getCustomers().find(c => c.id === id);
  }

  addCustomer(data: Omit<Customer, 'id' | 'createdAt' | 'totalPurchases'> & { id?: string }): Customer {
    const newCustomer: Customer = {
      ...data,
      id: data.id || `cust-${Date.now()}`,
      createdAt: new Date().toISOString(),
      totalPurchases: 0
    };
    this.data.customers.push(newCustomer);
    this.persistToMongo();
    return newCustomer;
  }

  updateCustomer(id: string, updates: Partial<Customer>): Customer | null {
    const index = this.data.customers.findIndex(c => c.id === id);
    if (index === -1) return null;
    this.data.customers[index] = { ...this.data.customers[index], ...updates };
    this.persistToMongo();
    return this.getCustomerById(id) || null;
  }

  deleteCustomer(id: string): boolean {
    const index = this.data.customers.findIndex(c => c.id === id);
    if (index === -1) return false;
    this.data.customers.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  // --- INVENTORY MOVEMENTS (KARDEX) ---
  getInventoryMovements(productId?: string): InventoryMovement[] {
    if (productId) {
      return this.data.inventoryMovements.filter(m => m.productId === productId);
    }
    return this.data.inventoryMovements;
  }

  addInventoryMovement(movement: Omit<InventoryMovement, 'id' | 'createdAt'> & { id?: string }): InventoryMovement {
    const newMov: InventoryMovement = {
      ...movement,
      id: movement.id || `mov-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      createdAt: new Date().toISOString()
    };
    this.data.inventoryMovements.unshift(newMov);
    this.persistToMongo();
    return newMov;
  }

  // --- QUOTES ---
  getQuotes(): Quote[] {
    return this.data.quotes;
  }

  getQuoteById(id: string): Quote | undefined {
    return this.data.quotes.find(q => q.id === id);
  }

  addQuote(quoteData: Omit<Quote, 'id' | 'quoteNumber' | 'createdAt' | 'updatedAt'> & { id?: string; quoteNumber?: string }): Quote {
    const settings = this.data.settings;
    const existingSequences = this.data.quotes
      .map(quote => Number((quote.quoteNumber.match(/^COT-(\d{8})$/)?.[1] || '0')))
      .filter(sequence => Number.isFinite(sequence));
    const nextSequence = existingSequences.length > 0 ? Math.max(...existingSequences) + 1 : 1;
    const quoteNumber = `COT-${String(nextSequence).padStart(8, '0')}`;
    settings.quotePrefix = 'COT-';
    settings.nextQuoteNumber = nextSequence + 1;
    const now = new Date().toISOString();

    const newQuote: Quote = {
      ...quoteData,
      id: quoteData.id || `quote-${Date.now()}`,
      quoteNumber,
      createdAt: now,
      updatedAt: now
    };

    this.data.quotes.unshift(newQuote);
    this.persistToMongo();
    return newQuote;
  }

  updateQuote(id: string, updates: Partial<Quote>): Quote | null {
    const index = this.data.quotes.findIndex(q => q.id === id);
    if (index === -1) return null;

    this.data.quotes[index] = {
      ...this.data.quotes[index],
      ...updates,
      id,
      updatedAt: new Date().toISOString()
    };

    this.persistToMongo();
    return this.data.quotes[index];
  }

  deleteQuote(id: string): boolean {
    const index = this.data.quotes.findIndex(q => q.id === id);
    if (index === -1) return false;
    this.data.quotes.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  convertQuoteToSale(quoteId: string, options?: {
    voucherType?: 'FACTURA' | 'BOLETA' | 'TICKET';
    paymentMethod?: 'CASH' | 'CARD' | 'TRANSFER' | 'CREDIT' | 'MIXED';
    sellerName?: string;
    storeId?: string;
  }): { sale: Sale; quote: Quote } | null {
    const quote = this.getQuoteById(quoteId);
    if (!quote) return null;
    if (quote.status === 'CONVERTED') return null;

    if (options?.storeId) {
      const store = this.data.stores.find(item => item.id === options.storeId && item.status === 'ACTIVE');
      if (!store) {
        throw new TransactionValidationError('La tienda seleccionada no existe o está inactiva');
      }
    }

    const calculation = this.calculateTransaction(quote.items);
    const saleItems = calculation.items.map(item => ({
      ...item,
      id: `sitem-${Date.now()}-${Math.floor(Math.random() * 1000)}`
    }));

    const sale = this.addSale({
      voucherType: options?.voucherType || 'FACTURA',
      customerId: quote.customerId,
      customerName: quote.customerName,
      customerTaxId: quote.customerTaxId,
      customerEmail: quote.customerEmail,
      customerPhone: quote.customerPhone,
      customerAddress: quote.customerAddress,
      date: new Date().toISOString().split('T')[0],
      storeId: options?.storeId,
      items: saleItems,
      subtotal: calculation.subtotal,
      discountTotal: calculation.discountTotal,
      taxTotal: calculation.taxTotal,
      total: calculation.total,
      currency: quote.currency,
      paymentMethod: options?.paymentMethod || 'TRANSFER',
      paymentStatus: 'PAID',
      paidAmount: calculation.total,
      dueAmount: 0,
      quoteIdReference: quote.id,
      quoteNumberReference: quote.quoteNumber,
      notes: `Venta generada a partir de Cotización ${quote.quoteNumber}. ${quote.notes || ''}`,
      sellerName: options?.sellerName || quote.createdBy || 'Ventas',
      status: 'COMPLETED'
    });

    // Update Quote status
    quote.status = 'CONVERTED';
    quote.convertedToSaleId = sale.id;
    quote.convertedToSaleNumber = sale.saleNumber;
    quote.updatedAt = new Date().toISOString();

    this.persistToMongo();
    return { sale, quote };
  }

  calculateTransaction(items: unknown): {
    items: SaleItem[];
    subtotal: number;
    discountTotal: number;
    taxTotal: number;
    total: number;
  } {
    if (!Array.isArray(items) || items.length === 0) {
      throw new TransactionValidationError('Debe ingresar al menos un producto');
    }

    let subtotal = 0;
    let discountTotal = 0;
    let taxTotal = 0;
    const normalizedItems: SaleItem[] = [];

    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new TransactionValidationError('Cada producto debe ser un objeto válido');
      }

      const item = rawItem as Partial<SaleItem>;
      const product = this.getProductById(String(item.productId || ''));
      if (!product) {
        throw new TransactionValidationError(`Producto no encontrado: ${String(item.productId || '')}`);
      }

      const quantity = validateQuantityForUnit(item.quantity, product.unit, product.name, 400);
      const discountPercent = item.discountPercent === undefined
        ? 0
        : parseStrictNumber(item.discountPercent, `descuento de ${product.name}`);
      if (discountPercent < 0 || discountPercent > 100) {
        throw new TransactionValidationError(`Descuento inválido para ${product.name}`);
      }

      const grossLine = product.sellingPrice * quantity;
      const lineTotal = grossLine * (1 - discountPercent / 100);
      const lineSubtotal = lineTotal / (1 + product.taxRate / 100);
      const lineTax = lineTotal - lineSubtotal;
      const normalizedSubtotal = Number(lineSubtotal.toFixed(2));
      const normalizedTax = Number(lineTax.toFixed(2));
      const normalizedTotal = Number(lineTotal.toFixed(2));

      normalizedItems.push({
        id: typeof item.id === 'string' && item.id ? item.id : `item-${Date.now()}-${normalizedItems.length}`,
        productId: product.id,
        sku: product.sku,
        name: product.name,
        unit: product.unit,
        unitPrice: product.sellingPrice,
        costPrice: product.costPrice,
        quantity,
        discountPercent,
        taxRate: product.taxRate,
        subtotal: normalizedSubtotal,
        taxAmount: normalizedTax,
        total: normalizedTotal
      });
      subtotal += lineSubtotal;
      discountTotal += grossLine - lineTotal;
      taxTotal += lineTax;
    }

    return {
      items: normalizedItems,
      subtotal: Number(subtotal.toFixed(2)),
      discountTotal: Number(discountTotal.toFixed(2)),
      taxTotal: Number(taxTotal.toFixed(2)),
      total: Number((subtotal + taxTotal).toFixed(2))
    };
  }

  // --- SALES ---
  getSales(): Sale[] {
    return this.data.sales;
  }

  getSaleById(id: string): Sale | undefined {
    return this.data.sales.find(s => s.id === id);
  }

  private validateSaleStock(items: SaleItem[], storeId?: string): void {
    const quantities = new Map<string, number>();
    for (const item of items) {
      const product = this.getProductById(item.productId);
      if (!product) throw new TransactionValidationError('Uno de los productos no existe en el catálogo');
      const qty = validateQuantityForUnit(item.quantity, product.unit, product.name, 400);
      const total = Number(((quantities.get(item.productId) ?? 0) + qty).toFixed(3));
      if (!Number.isFinite(total) || total > MAX_QUANTITY) {
        throw new TransactionValidationError('Cantidad de venta inválida');
      }
      quantities.set(item.productId, total);
    }

    for (const [productId, quantity] of quantities) {
      const product = this.getProductById(productId);
      if (!product) throw new TransactionValidationError('Uno de los productos no existe en el catálogo');
      const available = storeId && storeId !== 'main-warehouse'
        ? this.data.storeStock.find(stock => stock.storeId === storeId && stock.productId === productId)?.quantity ?? 0
        : product.stock;
      if (available < quantity) {
        throw new TransactionValidationError(`Stock insuficiente para ${product.name}. Stock disponible: ${available}, solicitado: ${quantity}`);
      }
    }
  }

  addSale(saleData: Omit<Sale, 'id' | 'saleNumber' | 'createdAt' | 'updatedAt'> & { id?: string; saleNumber?: string }): Sale {
    const store = saleData.storeId
      ? this.data.stores.find(candidate => candidate.id === saleData.storeId && candidate.status === 'ACTIVE')
      : this.data.stores.find(candidate => candidate.id === 'main-warehouse');
    if (saleData.storeId && !store) {
      throw new TransactionValidationError('La tienda seleccionada no existe o está inactiva');
    }
    this.validateSaleStock(saleData.items, saleData.storeId);
    const storeNumber = getStoreSeriesNumber(store);
    const saleNumber = getNextSaleNumber(
      this.data.sales,
      storeNumber,
      saleData.voucherType || 'FACTURA'
    );
    const now = new Date().toISOString();

    const newSale: Sale = {
      ...saleData,
      id: saleData.id || `sale-${Date.now()}-${randomBytes(3).toString('hex')}`,
      saleNumber,
      createdAt: now,
      updatedAt: now
    };

    this.data.sales.unshift(newSale);

    // Atomically decrement stock for each item and record Kardex
    for (const item of newSale.items) {
      const product = this.getProductById(item.productId);
      if (product) {
        const isBranchSale = Boolean(newSale.storeId && newSale.storeId !== 'main-warehouse');
        const stockEntry = isBranchSale
          ? this.data.storeStock.find(entry => entry.storeId === newSale.storeId && entry.productId === product.id)
          : undefined;
        const prevStock = isBranchSale ? (stockEntry?.quantity ?? 0) : product.stock;
        const newStock = Number((prevStock - item.quantity).toFixed(3));

        if (stockEntry) {
          stockEntry.quantity = newStock;
        }
        else product.stock = newStock;

        if (newStock <= 0) product.status = 'out_of_stock';
        else if (newStock <= product.minStock) product.status = 'low_stock';
        else product.status = 'in_stock';
        product.updatedAt = now;

        this.addInventoryMovement({
          productId: product.id,
          productSku: product.sku,
          productName: product.name,
          type: 'OUT_SALE',
          quantity: item.quantity,
          previousStock: prevStock,
          newStock: newStock,
          unitCost: product.costPrice,
          referenceId: newSale.saleNumber,
          storeId: newSale.storeId,
          notes: `Venta comprobante ${newSale.saleNumber} - Cliente: ${newSale.customerName}`,
          createdBy: newSale.sellerName || 'Cajero / Ventas'
        });
      }
    }

    this.persistToMongo();
    return newSale;
  }

  cancelSale(saleId: string, reason: string): Sale | null {
    const sale = this.getSaleById(saleId);
    if (!sale || sale.status === 'CANCELLED') return null;

    sale.status = 'CANCELLED';
    sale.cancellationReason = reason;
    sale.cancelledAt = new Date().toISOString();
    sale.updatedAt = new Date().toISOString();

    // Revert inventory
    for (const item of sale.items) {
      const product = this.getProductById(item.productId);
      if (product) {
        const stockEntry = sale.storeId && sale.storeId !== 'main-warehouse'
          ? this.data.storeStock.find(entry => entry.storeId === sale.storeId && entry.productId === product.id)
          : undefined;
        const prevStock = stockEntry?.quantity ?? product.stock;
        const newStock = prevStock + item.quantity;

        if (stockEntry) stockEntry.quantity = newStock;
        else product.stock = newStock;
        if (newStock <= 0) {
          product.status = 'out_of_stock';
        } else if (newStock <= product.minStock) {
          product.status = 'low_stock';
        } else {
          product.status = 'in_stock';
        }
        product.updatedAt = new Date().toISOString();

        this.addInventoryMovement({
          productId: product.id,
          productSku: product.sku,
          productName: product.name,
          type: 'IN_ADJUSTMENT',
          quantity: item.quantity,
          previousStock: prevStock,
          newStock: newStock,
          unitCost: product.costPrice,
          referenceId: sale.saleNumber,
          storeId: sale.storeId,
          notes: `Anulación de venta ${sale.saleNumber}. Motivo: ${reason}`,
          createdBy: 'Sistema de Reversión'
        });
      }
    }

    this.persistToMongo();
    return sale;
  }

  // --- SETTINGS ---
  getSettings(): CompanySettings {
    return this.data.settings;
  }

  updateSettings(updates: Partial<CompanySettings>): CompanySettings {
    this.data.settings = { ...this.data.settings, ...updates };
    this.persistToMongo();
    return this.data.settings;
  }

  // --- DASHBOARD METRICS ---
  getDashboardMetrics(): DashboardMetrics {
    const todayStr = new Date().toISOString().split('T')[0];
    const completedSales = this.data.sales.filter(s => s.status === 'COMPLETED');

    const totalSalesToday = completedSales
      .filter(s => s.date === todayStr || s.createdAt.startsWith(todayStr))
      .reduce((sum, s) => sum + s.total, 0);

    const totalSalesMonth = completedSales.reduce((sum, s) => sum + s.total, 0);
    const totalSalesCountMonth = completedSales.length;

    // Gross profit = sum((unitPrice - costPrice) * qty)
    let totalGrossProfitMonth = 0;
    for (const sale of completedSales) {
      for (const item of sale.items) {
        const profitPerUnit = (item.unitPrice * (1 - (item.discountPercent || 0) / 100)) - (item.costPrice || 0);
        totalGrossProfitMonth += profitPerUnit * item.quantity;
      }
    }

    const totalInventoryValuation = this.data.products.reduce(
      (sum, p) => sum + (p.stock * p.costPrice), 
      0
    );

    const totalProductsCount = this.data.products.length;
    const lowStockCount = this.data.products.filter(p => p.status === 'low_stock').length;
    const outOfStockCount = this.data.products.filter(p => p.status === 'out_of_stock').length;

    const pendingQuotesCount = this.data.quotes.filter(q => q.status === 'SENT' || q.status === 'DRAFT' || q.status === 'APPROVED').length;
    const approvedQuotesCount = this.data.quotes.filter(q => q.status === 'CONVERTED' || q.status === 'APPROVED').length;
    const totalQuotesCount = this.data.quotes.length;
    const quoteConversionRate = totalQuotesCount > 0 
      ? Math.round((approvedQuotesCount / totalQuotesCount) * 100) 
      : 0;

    // Sales by day (last 7 days)
    const salesByDayMap: Record<string, { total: number; count: number }> = {};
    const daysArr: { date: string; label: string; total: number; count: number }[] = [];
    
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateKey = d.toISOString().split('T')[0];
      const dayName = d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' });
      salesByDayMap[dateKey] = { total: 0, count: 0 };
      daysArr.push({ date: dateKey, label: dayName, total: 0, count: 0 });
    }

    for (const sale of completedSales) {
      const saleDate = sale.date || sale.createdAt.split('T')[0];
      if (salesByDayMap[saleDate] !== undefined) {
        salesByDayMap[saleDate].total += sale.total;
        salesByDayMap[saleDate].count += 1;
      }
    }

    const salesByDay = daysArr.map(d => ({
      ...d,
      total: Math.round((salesByDayMap[d.date]?.total || 0) * 100) / 100,
      count: salesByDayMap[d.date]?.count || 0
    }));

    // Top selling products
    const productSalesMap: Record<string, { id: string; name: string; sku: string; soldQuantity: number; revenue: number }> = {};
    for (const sale of completedSales) {
      for (const item of sale.items) {
        if (!productSalesMap[item.productId]) {
          productSalesMap[item.productId] = {
            id: item.productId,
            name: item.name,
            sku: item.sku,
            soldQuantity: 0,
            revenue: 0
          };
        }
        productSalesMap[item.productId].soldQuantity += item.quantity;
        productSalesMap[item.productId].revenue += item.total;
      }
    }

    const topSellingProducts = Object.values(productSalesMap)
      .sort((a, b) => b.soldQuantity - a.soldQuantity)
      .slice(0, 5);

    return {
      totalSalesToday,
      totalSalesMonth,
      totalSalesCountMonth,
      totalGrossProfitMonth: Math.round(totalGrossProfitMonth * 100) / 100,
      totalInventoryValuation: Math.round(totalInventoryValuation * 100) / 100,
      totalProductsCount,
      lowStockCount,
      outOfStockCount,
      pendingQuotesCount,
      approvedQuotesCount,
      quoteConversionRate,
      salesByDay,
      topSellingProducts,
      recentSales: this.data.sales.slice(0, 5),
      recentQuotes: this.data.quotes.slice(0, 5)
    };
  }

  // --- USERS & AUTHENTICATION ---
  getUsers(): User[] {
    return this.data.users.map(u => {
      const { password, ...safeUser } = u;
      return safeUser as User;
    });
  }

  getUserById(id: string): User | undefined {
    return this.data.users.find(u => u.id === id);
  }

  getUserByUsernameOrEmail(identifier: string): User | undefined {
    const clean = identifier.trim().toLowerCase();
    return this.data.users.find(u => 
      u.username.toLowerCase() === clean || 
      u.email.toLowerCase() === clean
    );
  }

  authenticateUser(identifier: string, passwordAttempt: string): { user?: User; error?: string } {
    const user = typeof identifier === 'string' ? this.getUserByUsernameOrEmail(identifier) : undefined;
    const storedPassword = user?.password;
    const validPassword = verifyPassword(passwordAttempt, storedPassword || DUMMY_PASSWORD_HASH);
    if (!user || !storedPassword || user.status !== 'active' || !validPassword) {
      return { error: 'Credenciales inválidas' };
    }
    user.lastLogin = new Date().toISOString();
    this.persistToMongo();

    const { password, ...safeUser } = user;
    return { user: safeUser as User };
  }

  private validateUserInput(input: unknown, creating: boolean): asserts input is Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TransactionValidationError('Datos de usuario inválidos');
    }
    const error = userValidationError(input as Record<string, unknown>, creating);
    if (error) throw new TransactionValidationError(error);
  }

  private assertUniqueUser(username: string, email: string, excludedId?: string): void {
    const identifiers = [username.trim().toLowerCase(), email.trim().toLowerCase()];
    if (this.data.users.some(user => user.id !== excludedId &&
        [user.username.toLowerCase(), user.email.toLowerCase()].some(value => identifiers.includes(value)))) {
      throw new TransactionValidationError('El nombre de usuario o correo ya está registrado');
    }
  }

  private assertAdminRemains(id: string, replacement?: User): void {
    const existing = this.getUserById(id);
    if (existing?.role !== 'admin' || existing.status !== 'active') return;
    const candidates = this.data.users.filter(user => user.id !== id);
    if (replacement) candidates.push(replacement);
    if (!candidates.some(user => user.role === 'admin' && user.status === 'active' &&
        user.permissions?.canManageUsers !== false && user.permissions?.canManageSettings !== false &&
        user.permissions?.canDeleteRecords !== false)) {
      throw new TransactionValidationError('Debe conservar al menos un administrador activo con permisos administrativos');
    }
  }

  addUser(userData: Partial<User>): User {
    this.validateUserInput(userData, true);
    const username = userData.username!.trim().toLowerCase();
    const email = userData.email!.trim().toLowerCase();
    this.assertUniqueUser(username, email);
    const role = userData.role!;
    const newUser: User = {
      id: 'usr-' + randomBytes(16).toString('hex'),
      username,
      name: userData.name!.trim(),
      email,
      role,
      roleLabel: ROLE_LABELS[role],
      password: hashPassword(userData.password!),
      status: userData.status ?? 'active',
      avatarColor: userData.avatarColor ?? (role === 'admin' ? 'indigo' : 'emerald'),
      permissions: userData.permissions ? { ...userData.permissions } : {
        canViewDashboard: true,
        canManageInventory: role === 'admin' || role === 'warehouse',
        canViewCosts: role === 'admin',
        canManageQuotes: role !== 'warehouse',
        canManageSales: role !== 'warehouse',
        canManageContacts: true,
        canManageSettings: role === 'admin',
        canManageUsers: role === 'admin',
        canDeleteRecords: role === 'admin'
      },
      createdAt: new Date().toISOString()
    };
    this.data.users.push(newUser);
    this.persistToMongo();

    const { password, ...safeUser } = newUser;
    return safeUser as User;
  }

  updateUser(id: string, updates: Partial<User>): User | null {
    const index = this.data.users.findIndex(user => user.id === id);
    if (index === -1) return null;
    this.validateUserInput(updates, false);
    const existing = this.data.users[index];
    const next: User = { ...existing };
    if (updates.username !== undefined) next.username = updates.username.trim().toLowerCase();
    if (updates.name !== undefined) next.name = updates.name.trim();
    if (updates.email !== undefined) next.email = updates.email.trim().toLowerCase();
    if (updates.avatarColor !== undefined) next.avatarColor = updates.avatarColor;
    if (updates.role !== undefined) next.role = updates.role;
    if (updates.status !== undefined) next.status = updates.status;
    if (updates.permissions !== undefined) next.permissions = { ...updates.permissions };
    if (updates.password !== undefined) next.password = hashPassword(updates.password);
    next.roleLabel = ROLE_LABELS[next.role];
    this.assertUniqueUser(next.username, next.email, id);
    this.assertAdminRemains(id, next);
    if (updates.password !== undefined || next.role !== existing.role || next.status !== existing.status ||
        JSON.stringify(next.permissions) !== JSON.stringify(existing.permissions)) this.afterCommit(() => revokeUserSessions(id));
    this.data.users[index] = next;
    this.persistToMongo();
    const { password, ...safeUser } = next;
    return safeUser as User;
  }

  deleteUser(id: string): boolean {
    const index = this.data.users.findIndex(user => user.id === id);
    if (index === -1) return false;
    this.assertAdminRemains(id);
    this.afterCommit(() => revokeUserSessions(id));
    this.data.users.splice(index, 1);
    this.persistToMongo();
    return true;
  }

  // --- SYSTEM STATE & RESET ---
  exportDatabase(): DatabaseSchema {
    return this.data;
  }

  resetDemoData(): DatabaseSchema {
    this.afterCommit(revokeAllSessions);
    this.data = this.getDefaultSchema();
    this.persistToMongo();
    return this.data;
  }
}

export const db = new DataStore();
