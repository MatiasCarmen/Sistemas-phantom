import { Router, Request, Response, type NextFunction } from 'express';
import {
  db,
  isValidIsoDateString,
  MAX_MONETARY_AMOUNT,
  parseStrictNumber,
  TransactionValidationError,
  validateColorValue,
  validateProductImageUrl,
  validateProductUnit,
  validateQuantityForUnit,
  validateSafeText,
  validateTaxId,
  validateWebsiteUrl,
  type DatabaseSchema
} from './dataStore';

const VALID_VOUCHER_TYPES = new Set(['FACTURA', 'BOLETA', 'TICKET']);
const VALID_PAYMENT_METHODS = new Set(['CASH', 'CARD', 'TRANSFER', 'CREDIT', 'MIXED']);
const VALID_QUOTE_STATUSES = new Set(['DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CONVERTED']);
const VALID_MOVEMENT_TYPES = new Set(['IN_PURCHASE', 'OUT_SALE', 'IN_ADJUSTMENT', 'OUT_ADJUSTMENT', 'RETURN']);

function validateEnumOption(raw: unknown, allowed: Set<string>, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new TransactionValidationError(`${fieldName} inválido`, 400);
  }
  const clean = raw.trim().toUpperCase();
  if (!allowed.has(clean)) {
    throw new TransactionValidationError(`${fieldName} no permitido`, 400);
  }
  return clean;
}
import { buildAuditEvents } from './audit';
import { getMongoStatus, loadAuditEvents, MongoSnapshotConflictError, pingMongoDatabase } from './mongo';
import { signAuthToken, verifyAuthToken, revokeAuthToken } from './security';
import { getLoggerConfig, logger, readOperationalLogs, type LogLevel } from './monitoring/logger';
import {
  getOperationalMetrics,
  recordAccessDenied,
  recordAuthEvent,
  recordBusinessOperation,
} from './monitoring/metrics';
import { getRequestId } from './monitoring/requestMonitor';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { existsSync } from 'node:fs';

const router = Router();

function isValidImageBuffer(buffer: Buffer, mime: string): boolean {
  if (mime === 'image/jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (mime === 'image/gif') {
    const header = buffer.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function escapeSqlLiteral(value: unknown): string {
  return String(value ?? '').replace(/\0/g, '').replace(/'/g, "''");
}

function escapeMySqlLiteral(value: unknown): string {
  return String(value ?? '')
    .replace(/\0/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function pickAllowedFields<T extends Record<string, unknown>>(
  source: unknown,
  allowedKeys: readonly string[]
): Partial<T> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return {};
  }
  const result: Record<string, unknown> = {};
  const record = source as Record<string, unknown>;
  for (const key of allowedKeys) {
    if (record[key] !== undefined) {
      result[key] = record[key];
    }
  }
  return result as Partial<T>;
}

function handleInternalError(res: Response, context: string, error: unknown, req?: Request): void {
  const message = error instanceof Error ? error.message : String(error);
  logger.error('http.route.internal_error', {
    requestId: req ? getRequestId(req) : undefined,
    method: req?.method,
    path: req ? (req.originalUrl || req.url).split('?')[0] : undefined,
    statusCode: 500,
    message: `${context}: ${message}`,
  });
  res.status(500).json({ success: false, error: 'Error interno del servidor' });
}

function getAuthenticatedUser(req: Request) {
  const verified = verifyAuthToken(req.headers.authorization);
  const user = verified ? db.getUserById(verified.userId) : undefined;
  return user?.status === 'active' ? user : undefined;
}

function redactUserPasswords(data: DatabaseSchema): DatabaseSchema {
  const sanitized = JSON.parse(JSON.stringify(data)) as DatabaseSchema;
  if (Array.isArray(sanitized.users)) {
    sanitized.users = sanitized.users.map(({ password, ...user }) => user);
  }
  return sanitized;
}

function authenticate(req: Request, res: Response, next: NextFunction): void {
  if (!getAuthenticatedUser(req)) {
    res.status(401).json({ success: false, error: 'Sesión no válida o expirada' });
    return;
  }
  next();
}

type Permission =
  | 'canViewDashboard'
  | 'canManageInventory'
  | 'canManageQuotes'
  | 'canManageSales'
  | 'canManageContacts'
  | 'canManageSettings'
  | 'canManageUsers'
  | 'canDeleteRecords';

function requirePermission(permission: Permission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = getAuthenticatedUser(req);
    if (user?.role === 'admin' || user?.permissions?.[permission] === true) {
      next();
      return;
    }
    const requestId = getRequestId(req);
    const cleanPath = (req.originalUrl || req.url).split('?')[0];
    recordAccessDenied(requestId, cleanPath, permission);
    logger.warn('security.access_denied', {
      requestId,
      method: req.method,
      path: cleanPath,
      statusCode: 403,
      message: `Permiso insuficiente: ${permission}`,
      metadata: { actorId: user?.id || 'anonymous', actorRole: user?.role || 'none', requiredPermission: permission },
    });
    res.status(403).json({ success: false, error: `Permiso insuficiente: ${permission}` });
  };
}

function requireAnyPermission(...permissions: Permission[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = getAuthenticatedUser(req);
    if (user?.role === 'admin' || permissions.some(permission => user?.permissions?.[permission] === true)) {
      next();
      return;
    }
    const requestId = getRequestId(req);
    const cleanPath = (req.originalUrl || req.url).split('?')[0];
    recordAccessDenied(requestId, cleanPath, permissions.join('|'));
    logger.warn('security.access_denied', {
      requestId,
      method: req.method,
      path: cleanPath,
      statusCode: 403,
      message: 'Permisos insuficientes para esta operación',
      metadata: { actorId: user?.id || 'anonymous', actorRole: user?.role || 'none', requiredPermissions: permissions },
    });
    res.status(403).json({ success: false, error: 'Permisos insuficientes para esta operación' });
  };
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const user = getAuthenticatedUser(req);
  if (user?.role !== 'admin') {
    const requestId = getRequestId(req);
    const cleanPath = (req.originalUrl || req.url).split('?')[0];
    recordAccessDenied(requestId, cleanPath, 'role:admin');
    logger.warn('security.access_denied', {
      requestId,
      method: req.method,
      path: cleanPath,
      statusCode: 403,
      message: 'Acceso administrativo denegado',
      metadata: { actorId: user?.id || 'anonymous', actorRole: user?.role || 'none', requiredRole: 'admin' },
    });
    res.status(403).json({ success: false, error: 'Solo los administradores pueden realizar esta acción' });
    return;
  }
  next();
}

router.use((req: Request, res: Response, next: NextFunction) => {
  const isPublic =
    (req.method === 'GET' && (req.path === '/health' || req.path === '/health/live' || req.path === '/health/ready')) ||
    (req.method === 'POST' && req.path === '/auth/login') ||
    (req.method === 'GET' && req.path === '/settings');

  if (isPublic) {
    next();
    return;
  }
  authenticate(req, res, next);
});

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ||
      req.path === '/auth/logout' || req.path === '/uploads/product-image') {
    next();
    return;
  }

  const isLogin = req.path === '/auth/login';
  const originalJson = res.json.bind(res);
  let issuedToken: string | undefined;
  void db.runMutation(async before => {
    if (res.destroyed) throw new Error('La solicitud fue cancelada');
    const actor = getAuthenticatedUser(req);
    const reply = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const disconnected = () => reject(new Error('La solicitud fue cancelada'));
      res.once('close', disconnected);
      res.json = (body: unknown) => {
        res.removeListener('close', disconnected);
        resolve({ status: res.statusCode, body });
        return res;
      };
      if (isLogin) next();
      else authenticate(req, res, next);
    });
    if (isLogin && reply.body && typeof reply.body === 'object' && 'token' in reply.body &&
        typeof reply.body.token === 'string') issuedToken = reply.body.token;
    const commit = reply.status < 400;
    const auditEvents = commit && !isLogin
      ? buildAuditEvents(before, db.exportDatabase(), {
        id: actor?.id || 'unknown',
        name: actor?.name || 'Usuario no identificado',
      }, { method: req.method, path: req.path, ip: req.ip || 'unknown' })
      : [];
    return { result: reply, commit, auditEvents };
  }).then(reply => {
    if (!res.destroyed) {
      res.status(reply.status);
      originalJson(reply.body);
    }
  }).catch(error => {
    if (issuedToken) revokeAuthToken('Bearer ' + issuedToken);
    const conflict = error instanceof MongoSnapshotConflictError;
    logger.error('db.mongo.persistence_failed', {
      requestId: getRequestId(req),
      method: req.method,
      path: req.path,
      statusCode: conflict ? 409 : 503,
      metadata: { reason: conflict ? 'snapshot_conflict' : 'snapshot_write_failed' },
    });
    if (!res.destroyed) {
      res.status(conflict ? 409 : 503);
      originalJson({
        success: false,
        error: conflict
          ? 'Otra operación cambió los datos. Revise el estado e intente nuevamente.'
          : 'No se pudo confirmar la operación en MongoDB. Revise el estado antes de reintentar.',
      });
    }
  });
});

router.use('/users', requireAdmin);
router.use('/system', requireAdmin);

// Liveness probe: verifica únicamente que el proceso API está activo
router.get('/health/live', (_req: Request, res: Response) => {
  const memoryRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const metrics = getOperationalMetrics();
  res.status(200).json({
    status: 'ok',
    check: 'liveness',
    timestamp: new Date().toISOString(),
    uptimeSeconds: metrics.uptimeSeconds,
    memoryRssMb,
  });
});

// Readiness probe: verifica que MongoDB está accesible y listo para persistir transacciones
router.get('/health/ready', async (_req: Request, res: Response) => {
  const mongoPing = await pingMongoDatabase();
  const metrics = getOperationalMetrics(mongoPing.ok);
  res.status(mongoPing.ok ? 200 : 503).json({
    status: mongoPing.ok ? 'ready' : 'not_ready',
    check: 'readiness',
    timestamp: new Date().toISOString(),
    availabilityStatus: metrics.availabilityStatus,
    checks: {
      api: 'up',
      database: mongoPing.ok ? 'up' : 'down',
      databaseLatencyMs: mongoPing.latencyMs,
    },
  });
});

// Health check operativo combinado (público, sin exponer credenciales ni detalles internos sensibles)
router.get('/health', async (_req: Request, res: Response) => {
  const mongoPing = await pingMongoDatabase();
  const dbStatus = mongoPing.ok ? 'up' : 'down';
  const memoryRssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const metrics = getOperationalMetrics(mongoPing.ok);

  res.status(mongoPing.ok ? 200 : 503).json({
    status: mongoPing.ok ? 'ok' : 'degraded',
    liveness: 'up',
    readiness: dbStatus,
    message: mongoPing.ok
      ? 'Sistema de Inventario, Cotizaciones y Ventas API RESTful activo'
      : 'Servicio degradado: conexión con MongoDB no disponible',
    timestamp: new Date().toISOString(),
    uptimeSeconds: metrics.uptimeSeconds,
    availabilityStatus: metrics.availabilityStatus,
    checks: {
      api: 'up',
      database: dbStatus,
      databaseLatencyMs: mongoPing.latencyMs,
    },
    memoryRssMb,
  });
});

// --- MONITOREO OPERATIVO (protegido por RBAC) ---
router.get('/monitoring/metrics', requirePermission('canManageSettings'), async (_req: Request, res: Response) => {
  const mongoPing = await pingMongoDatabase();
  const snapshot = getOperationalMetrics(mongoPing.ok);
  res.json({ success: true, data: snapshot });
});

router.get('/monitoring/alerts', requirePermission('canManageSettings'), async (_req: Request, res: Response) => {
  const mongoPing = await pingMongoDatabase();
  const snapshot = getOperationalMetrics(mongoPing.ok);
  res.json({
    success: true,
    data: {
      availabilityStatus: snapshot.availabilityStatus,
      activeAlerts: snapshot.activeAlerts,
      thresholds: snapshot.thresholds,
    },
  });
});

router.get('/monitoring/logs', requireAdmin, (req: Request, res: Response) => {
  const rawLevel = typeof req.query.level === 'string' ? req.query.level.trim().toUpperCase() : undefined;
  const level: LogLevel | undefined =
    rawLevel === 'INFO' || rawLevel === 'WARN' || rawLevel === 'ERROR' ? rawLevel : undefined;
  const event = typeof req.query.event === 'string' ? req.query.event.trim().slice(0, 80) : undefined;
  const requestId = typeof req.query.requestId === 'string' ? req.query.requestId.trim().slice(0, 64) : undefined;
  const limit = Number.parseInt(String(req.query.limit || '50'), 10) || 50;

  const logResult = readOperationalLogs({ level, event, requestId, limit });
  const loggerCfg = getLoggerConfig();
  res.json({
    success: true,
    data: {
      ...logResult,
      rotation: {
        level: loggerCfg.level,
        maxBytes: loggerCfg.maxBytes,
        maxFiles: loggerCfg.maxFiles,
      },
    },
  });
});

router.post('/uploads/product-image', requirePermission('canManageInventory'), async (req: Request, res: Response) => {
  try {
    const dataUrl = String(req.body?.dataUrl || '');
    const originalName = String(req.body?.fileName || 'producto');
    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
    if (!match) return res.status(400).json({ success: false, error: 'Formato de imagen no válido' });

    const mime = match[1];
    const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowedMimeTypes.includes(mime)) return res.status(400).json({ success: false, error: 'Solo se permiten JPG, PNG, WEBP o GIF' });

    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ success: false, error: 'La imagen debe pesar 5 MB como máximo' });
    }
    if (!isValidImageBuffer(buffer, mime)) {
      return res.status(400).json({ success: false, error: 'El contenido binario no corresponde al tipo de imagen declarado' });
    }

    const extensionByMime: Record<string, string> = {
      'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif'
    };
    const safeExtension = extensionByMime[mime];
    const baseName = (originalName
      .replace(extname(originalName), '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/^-+|-+$/g, '') || 'producto').slice(0, 64);
    const fileName = `${baseName}-${Date.now()}${safeExtension}`;

    const assetsDirCandidates = [
      resolve(process.cwd(), 'frontend/public/assets'),
      resolve(process.cwd(), '../frontend/public/assets')
    ];
    const assetsDir = resolve(
      assetsDirCandidates.find(candidate => existsSync(candidate)) || assetsDirCandidates[1]
    );
    const targetPath = resolve(assetsDir, fileName);
    if (!targetPath.startsWith(`${assetsDir}${sep}`)) {
      return res.status(400).json({ success: false, error: 'Nombre de archivo inválido' });
    }
    await mkdir(assetsDir, { recursive: true });
    await writeFile(targetPath, buffer);

    res.status(201).json({ success: true, data: { imageUrl: `/assets/${fileName}` } });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'POST /uploads/product-image', error);
  }
});

router.get('/database/status', requirePermission('canManageSettings'), (req: Request, res: Response) => {
  res.json({ success: true, status: getMongoStatus() });
});

router.get('/audit/logs', requirePermission('canManageSettings'), async (req: Request, res: Response) => {
  const user = getAuthenticatedUser(req);
  if (user?.role !== 'admin') {
    return res.status(403).json({ success: false, error: 'Solo los administradores pueden consultar la bitácora' });
  }

  try {
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '25'), 10) || 25));
    const result = await loadAuditEvents({
      page,
      limit,
      entity: typeof req.query.entity === 'string' ? req.query.entity : undefined,
      action: typeof req.query.action === 'string' ? req.query.action : undefined,
      search: typeof req.query.search === 'string' ? req.query.search.slice(0, 100) : undefined
    });
    res.json({ success: true, data: result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Dashboard metrics
router.get('/dashboard/stats', requirePermission('canViewDashboard'), (req: Request, res: Response) => {
  try {
    const stats = db.getDashboardMetrics();
    res.json({ success: true, data: stats });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- PRODUCTS ---
router.get('/products', requireAnyPermission('canManageInventory', 'canManageSales', 'canManageQuotes'), (req: Request, res: Response) => {
  try {
    const products = db.getProducts();
    const { category, search, status } = req.query;

    let filtered = [...products];

    if (category && typeof category === 'string' && category !== 'ALL') {
      filtered = filtered.filter(p => p.category.toLowerCase() === category.toLowerCase());
    }

    if (status && typeof status === 'string' && status !== 'ALL') {
      filtered = filtered.filter(p => p.status === status);
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.toLowerCase().trim();
      filtered = filtered.filter(p => 
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.barcode && p.barcode.toLowerCase().includes(q)) ||
        (p.brand && p.brand.toLowerCase().includes(q))
      );
    }

    res.json({ success: true, data: filtered, count: filtered.length });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/products/:id', requireAnyPermission('canManageInventory', 'canManageSales', 'canManageQuotes'), (req: Request, res: Response) => {
  try {
    const product = db.getProductById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, error: 'Producto no encontrado' });
    }
    res.json({ success: true, data: product });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/products', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const { name, sku, category, costPrice, sellingPrice, stock, minStock, unit } = req.body;
    if (!name || !category || costPrice === undefined || sellingPrice === undefined || stock === undefined) {
      return res.status(400).json({ 
        success: false, 
        error: 'Faltan campos obligatorios (nombre, categoría, precio costo, precio venta, stock)' 
      });
    }

    const parsedCostPrice = Number(costPrice);
    const parsedSellingPrice = Number(sellingPrice);
    const parsedStock = Number(stock);
    const parsedMinStock = Number(minStock ?? 5);
    const parsedMaxStock = Number(req.body.maxStock ?? 100);
    const parsedTaxRate = Number(req.body.taxRate ?? 18);

    if (
      !Number.isFinite(parsedCostPrice) || parsedCostPrice < 0 ||
      !Number.isFinite(parsedSellingPrice) || parsedSellingPrice < 0 ||
      !Number.isFinite(parsedStock) || parsedStock < 0 ||
      !Number.isFinite(parsedMinStock) || parsedMinStock < 0 ||
      !Number.isFinite(parsedMaxStock) || parsedMaxStock < 0 ||
      !Number.isFinite(parsedTaxRate) || parsedTaxRate < 0 || parsedTaxRate > 100
    ) {
      return res.status(400).json({
        success: false,
        error: 'Valores numéricos inválidos en precio, impuesto o stock'
      });
    }

    const newProduct = db.addProduct({
      name: validateSafeText(name, 'nombre del producto', { maxLength: 254, allowEmpty: false }),
      sku: validateSafeText(sku, 'SKU', { maxLength: 64, allowEmpty: true }),
      barcode: validateSafeText(req.body.barcode, 'código de barras', { maxLength: 64, allowEmpty: true }),
      description: validateSafeText(req.body.description, 'descripción', { maxLength: 2000, allowEmpty: true }),
      category: validateSafeText(category, 'categoría', { maxLength: 120, allowEmpty: false }),
      brand: validateSafeText(req.body.brand, 'marca', { maxLength: 120, allowEmpty: true }),
      costPrice: parsedCostPrice,
      sellingPrice: parsedSellingPrice,
      taxRate: parsedTaxRate,
      stock: parsedStock,
      minStock: parsedMinStock,
      maxStock: parsedMaxStock,
      unit: unit === undefined || unit === '' ? 'UND' : validateProductUnit(unit),
      location: validateSafeText(req.body.location, 'ubicación', { maxLength: 160, allowEmpty: true }),
      supplierId: validateSafeText(req.body.supplierId, 'proveedor', { maxLength: 80, allowEmpty: true }),
      supplierName: validateSafeText(req.body.supplierName, 'nombre de proveedor', { maxLength: 254, allowEmpty: true }),
      imageUrl: validateProductImageUrl(req.body.imageUrl)
    });

    res.status(201).json({ success: true, data: newProduct });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'POST /products', error, req);
  }
});

router.put('/products/:id', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const allowedProductUpdates = pickAllowedFields<any>(req.body, [
      'name', 'sku', 'barcode', 'description', 'category', 'brand',
      'costPrice', 'sellingPrice', 'taxRate', 'stock', 'minStock', 'maxStock',
      'unit', 'location', 'supplierId', 'supplierName', 'imageUrl'
    ]);
    for (const numericField of ['costPrice', 'sellingPrice', 'stock', 'minStock', 'maxStock', 'taxRate'] as const) {
      if (allowedProductUpdates[numericField] !== undefined) {
        const val = Number(allowedProductUpdates[numericField]);
        if (!Number.isFinite(val) || val < 0 || (numericField === 'taxRate' && val > 100)) {
          return res.status(400).json({ success: false, error: `Valor numérico inválido para ${numericField}` });
        }
        allowedProductUpdates[numericField] = val;
      }
    }
    if (allowedProductUpdates.unit !== undefined) {
      allowedProductUpdates.unit = validateProductUnit(allowedProductUpdates.unit);
    }
    if (allowedProductUpdates.imageUrl !== undefined) {
      allowedProductUpdates.imageUrl = validateProductImageUrl(allowedProductUpdates.imageUrl);
    }
    for (const [field, label, maxLength, allowEmpty] of [
      ['name', 'nombre del producto', 254, false],
      ['sku', 'SKU', 64, true],
      ['barcode', 'código de barras', 64, true],
      ['description', 'descripción', 2000, true],
      ['category', 'categoría', 120, false],
      ['brand', 'marca', 120, true],
      ['location', 'ubicación', 160, true],
      ['supplierId', 'proveedor', 80, true],
      ['supplierName', 'nombre de proveedor', 254, true],
    ] as const) {
      if (allowedProductUpdates[field] !== undefined) {
        allowedProductUpdates[field] = validateSafeText(allowedProductUpdates[field], label, { maxLength, allowEmpty });
      }
    }
    const updated = db.updateProduct(req.params.id, allowedProductUpdates);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Producto no encontrado' });
    }
    res.json({ success: true, data: updated });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'PUT /products/:id', error, req);
  }
});

router.delete('/products/:id', requirePermission('canManageInventory'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const success = db.deleteProduct(req.params.id);
    if (!success) {
      return res.status(404).json({ success: false, error: 'Producto no encontrado' });
    }
    res.json({ success: true, message: 'Producto eliminado correctamente' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/products/adjust-stock', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const { productId, type, quantity, locationId, newQuantity, notes, createdBy } = req.body;
    if (!productId || quantity === undefined) {
      return res.status(400).json({ success: false, error: 'Faltan parámetros requeridos para el ajuste de stock' });
    }

    const cleanNotes = validateSafeText(notes, 'notas', { maxLength: 1000, allowEmpty: true });
    const cleanCreatedBy = validateSafeText(createdBy, 'creado por', { maxLength: 160, allowEmpty: true });
    const validatedType = !locationId
      ? validateEnumOption(type, VALID_MOVEMENT_TYPES, 'tipo de movimiento') as any
      : type;
    const result = locationId
      ? db.adjustStockByLocation({
          productId,
          locationId,
          newQuantity: newQuantity ?? Number(quantity),
          notes: cleanNotes,
          createdBy: cleanCreatedBy
        })
      : db.adjustStock({
          productId,
          type: validatedType,
          quantity: Number(quantity),
          notes: cleanNotes,
          createdBy: cleanCreatedBy
        });

    if (!result) {
      return res.status(404).json({ success: false, error: 'Producto no encontrado' });
    }

    db.afterCommit(() => recordBusinessOperation('stock_adjusted'));
    db.afterCommit(() => logger.info('ops.stock.adjusted', {
      requestId: getRequestId(req),
      method: req.method,
      path: '/api/products/adjust-stock',
      statusCode: 200,
      metadata: { productId, locationId: locationId || 'main-warehouse' },
    }));

    res.json({ success: true, data: result });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- STORES & TRANSFERENCES ---
router.get('/stores', requireAnyPermission('canManageInventory', 'canManageSales'), (req: Request, res: Response) => {
  res.json({ success: true, data: db.getStores() });
});

router.get('/store-stock', requireAnyPermission('canManageInventory', 'canManageSales'), (req: Request, res: Response) => {
  res.json({ success: true, data: { storeStock: db.getStoreStock(), transfers: db.getStockTransfers() } });
});

router.get('/stock-transfers/suggestions', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  res.json({ success: true, data: db.getReplenishmentSuggestions() });
});

router.post('/stock-transfers', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const cleanNotes = validateSafeText(req.body.notes, 'notas', { maxLength: 1000, allowEmpty: true });
    const cleanTransportSupplierName = validateSafeText(req.body.transportSupplierName, 'proveedor de transporte', { maxLength: 254, allowEmpty: true });
    const cleanCreatedBy = validateSafeText(req.body.createdBy, 'creado por', { maxLength: 160, allowEmpty: true });
    const items = Array.isArray(req.body.items) && req.body.items.length > 0
      ? req.body.items
      : [{ productId: req.body.productId, quantity: Number(req.body.quantity) }];
    const transfers = [];
    const guideNumber = db.createNextTransferGuideNumber();
    for (const item of items) {
      const quantity = Number(item.quantity);
      if (!item.productId || quantity <= 0) continue;
      const transfer = db.transferStock({
        productId: item.productId,
        toStoreId: req.body.toStoreId,
        quantity,
        guideNumber,
        notes: cleanNotes,
        transportSupplierId: req.body.transportSupplierId,
        transportSupplierName: cleanTransportSupplierName,
        createdBy: cleanCreatedBy
      });
      if (!transfer) return res.status(400).json({ success: false, error: 'Una cantidad supera el stock disponible o la tienda destino no es válida' });
      transfers.push(transfer);
    }
    if (transfers.length === 0) return res.status(400).json({ success: false, error: 'Indique al menos un producto y una cantidad válida' });
    db.afterCommit(() => recordBusinessOperation('transfer_created'));
    db.afterCommit(() => logger.info('ops.transfer.created', {
      requestId: getRequestId(req),
      method: req.method,
      path: '/api/stock-transfers',
      statusCode: 201,
      metadata: { guideNumber, toStoreId: req.body.toStoreId, itemCount: transfers.length },
    }));
    res.status(201).json({ success: true, data: transfers });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'POST /stock-transfers', error, req);
  }
});

router.get('/purchase-orders', requireAnyPermission('canManageInventory', 'canManageContacts'), (req: Request, res: Response) => {
  res.json({ success: true, data: db.getPurchaseOrders() });
});

router.get('/purchase-orders/suggestions', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  res.json({ success: true, data: db.getPurchaseSuggestions() });
});

function normalizePurchaseOrderItems(items: unknown) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new TransactionValidationError('Agregue al menos un producto', 400);
  }
  if (items.length > 500) {
    throw new TransactionValidationError('La orden excede el límite máximo de 500 líneas', 422);
  }
  let subtotal = 0;
  let taxTotal = 0;
  const normalizedItems = items.map((rawItem: unknown, idx: number) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new TransactionValidationError('Producto de compra inválido', 400);
    }
    const item = rawItem as Record<string, unknown>;
    const productId = typeof item.productId === 'string' ? item.productId.trim() : '';
    const product = db.getProductById(productId);
    if (!product) throw new TransactionValidationError('Uno de los productos seleccionados no existe', 422);
    const quantity = validateQuantityForUnit(item.quantity, product.unit, product.name, 400);
    const unitCost = item.unitCost === undefined
      ? product.costPrice
      : parseStrictNumber(item.unitCost, `costo unitario de ${product.name}`);
    const taxRate = item.taxRate === undefined
      ? (product.taxRate ?? 18)
      : parseStrictNumber(item.taxRate, `impuesto de ${product.name}`);
    if (unitCost < 0 || unitCost > MAX_MONETARY_AMOUNT || taxRate < 0 || taxRate > 100) {
      throw new TransactionValidationError('Costo unitario o impuesto fuera de rango válido', 422);
    }
    const itemSubtotal = Number((quantity * unitCost).toFixed(2));
    const itemTax = Number(((itemSubtotal * taxRate) / 100).toFixed(2));
    if (!Number.isFinite(itemSubtotal + itemTax)) {
      throw new TransactionValidationError('Importe de compra inválido', 422);
    }
    subtotal += itemSubtotal;
    taxTotal += itemTax;
    return {
      id: `oci-${Date.now()}-${idx}-${product.id}`,
      productId: product.id,
      sku: product.sku,
      name: product.name,
      unit: product.unit,
      quantity,
      unitCost,
      taxRate,
      subtotal: itemSubtotal,
      taxAmount: itemTax,
      total: Number((itemSubtotal + itemTax).toFixed(2))
    };
  });
  return {
    items: normalizedItems,
    subtotal: Number(subtotal.toFixed(2)),
    taxTotal: Number(taxTotal.toFixed(2)),
    total: Number((subtotal + taxTotal).toFixed(2))
  };
}

router.post('/purchase-orders', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, error: 'Cuerpo de solicitud inválido' });
    }
    const supplier = db.getSuppliers().find(item => item.id === req.body.supplierId);
    if (!supplier) return res.status(400).json({ success: false, error: 'Proveedor no válido' });

    const requestedStatus = req.body.status === undefined ? 'DRAFT' : req.body.status;
    if (requestedStatus !== 'DRAFT' && requestedStatus !== 'ISSUED') {
      return res.status(422).json({ success: false, error: 'Estado inicial de orden de compra inválido (solo DRAFT o ISSUED)' });
    }
    const date = req.body.date === undefined ? new Date().toISOString().slice(0, 10) : req.body.date;
    if (!isValidIsoDateString(date)) {
      return res.status(400).json({ success: false, error: 'Fecha de emisión inválida (formato YYYY-MM-DD)' });
    }
    if (req.body.expectedDate !== undefined && req.body.expectedDate !== '' && !isValidIsoDateString(req.body.expectedDate)) {
      return res.status(400).json({ success: false, error: 'Fecha esperada inválida (formato YYYY-MM-DD)' });
    }

    const calculation = normalizePurchaseOrderItems(req.body.items);

    const order = db.addPurchaseOrder({
      supplierId: supplier.id,
      supplierName: supplier.name,
      supplierTaxId: supplier.taxId,
      date,
      expectedDate: req.body.expectedDate || undefined,
      status: requestedStatus,
      items: calculation.items,
      subtotal: calculation.subtotal,
      taxTotal: calculation.taxTotal,
      total: calculation.total,
      currency: validateSafeText(req.body.currency, 'moneda', { maxLength: 12, allowEmpty: true }) || db.getSettings().currencySymbol || 'S/.',
      paymentTerms: validateSafeText(req.body.paymentTerms, 'condiciones de pago', { maxLength: 120, allowEmpty: true }) || supplier.paymentTerms || '',
      notes: validateSafeText(req.body.notes, 'notas', { maxLength: 2000, allowEmpty: true }),
      createdBy: validateSafeText(req.body.createdBy, 'creado por', { maxLength: 160, allowEmpty: true }) || getAuthenticatedUser(req)?.name || 'Usuario'
    });
    res.status(201).json({ success: true, data: order });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'Error al crear orden de compra' });
  }
});

router.put('/purchase-orders/:id', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const allowedStatuses = ['DRAFT', 'ISSUED', 'RECEIVED', 'CANCELLED'];
    if (req.body.status !== undefined && !allowedStatuses.includes(req.body.status)) {
      return res.status(400).json({ success: false, error: 'Estado de orden inválido' });
    }
    if (req.body.expectedDate !== undefined && req.body.expectedDate !== '' && !isValidIsoDateString(req.body.expectedDate)) {
      return res.status(400).json({ success: false, error: 'Fecha esperada inválida (formato YYYY-MM-DD)' });
    }
    const updates = pickAllowedFields<any>(req.body, [
      'expectedDate', 'status', 'paymentTerms', 'notes', 'currency'
    ]);
    if (updates.paymentTerms !== undefined) updates.paymentTerms = validateSafeText(updates.paymentTerms, 'condiciones de pago', { maxLength: 120, allowEmpty: true });
    if (updates.notes !== undefined) updates.notes = validateSafeText(updates.notes, 'notas', { maxLength: 2000, allowEmpty: true });
    if (updates.currency !== undefined) updates.currency = validateSafeText(updates.currency, 'moneda', { maxLength: 12, allowEmpty: true });
    if (req.body.items !== undefined) {
      const calculation = normalizePurchaseOrderItems(req.body.items);
      updates.items = calculation.items;
      updates.subtotal = calculation.subtotal;
      updates.taxTotal = calculation.taxTotal;
      updates.total = calculation.total;
    }
    const order = db.updatePurchaseOrder(req.params.id, updates);
    if (!order) return res.status(404).json({ success: false, error: 'Orden de compra no encontrada' });
    res.json({ success: true, data: order });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'PUT /purchase-orders/:id', error, req);
  }
});

router.post('/purchase-orders/:id/receive', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  const receptionItems = req.body?.items;
  let order;
  try {
    order = db.receivePurchaseOrder(req.params.id, getAuthenticatedUser(req)?.name || 'Usuario Almacén', receptionItems);
  } catch (error) {
    if (!(error instanceof TransactionValidationError)) throw error;
    return res.status(error.statusCode || 400).json({ success: false, error: error.message });
  }
  if (!order) return res.status(404).json({ success: false, error: 'Orden de compra no encontrada' });
  db.afterCommit(() => recordBusinessOperation('po_received'));
  db.afterCommit(() => logger.info('ops.purchase_order.received', {
    requestId: getRequestId(req),
    method: req.method,
    path: `/api/purchase-orders/${req.params.id}/receive`,
    statusCode: 200,
    metadata: { orderId: order.id, orderNumber: order.orderNumber },
  }));
  res.json({ success: true, data: order });
});

router.delete('/purchase-orders/:id', requirePermission('canManageInventory'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  if (!db.deletePurchaseOrder(req.params.id)) {
    return res.status(404).json({ success: false, error: 'La orden de compra no existe' });
  }
  res.json({ success: true });
});

router.post('/stock-transfers/receive', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  const { guideNumber, storeId } = req.body;
  if (!guideNumber || !storeId) return res.status(400).json({ success: false, error: 'Guía y tienda de destino son requeridas' });
  const transfers = db.confirmTransferReceipt(guideNumber, storeId);
  if (!transfers) return res.status(404).json({ success: false, error: 'No existe una transferencia pendiente para recibir' });
  res.json({ success: true, data: transfers });
});

// --- CATEGORIES ---
router.get('/categories', requireAnyPermission('canManageInventory', 'canManageSales', 'canManageQuotes'), (req: Request, res: Response) => {
  try {
    const categories = db.getCategories();
    res.json({ success: true, data: categories });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/categories', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const { name, description, color } = req.body;
    if (!name) {
      return res.status(400).json({ success: false, error: 'El nombre de la categoría es obligatorio' });
    }
    const newCat = db.addCategory({
      name: validateSafeText(name, 'nombre de categoría', { maxLength: 120, allowEmpty: false }),
      description: validateSafeText(description, 'descripción de categoría', { maxLength: 500, allowEmpty: true }),
      color: validateColorValue(color),
    });
    res.status(201).json({ success: true, data: newCat });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/categories/:id', requirePermission('canManageInventory'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const success = db.deleteCategory(req.params.id);
    res.json({ success });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- SUPPLIERS ---
router.get('/suppliers', requirePermission('canManageContacts'), (req: Request, res: Response) => {
  try {
    const suppliers = db.getSuppliers();
    res.json({ success: true, data: suppliers });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/suppliers', requirePermission('canManageContacts'), (req: Request, res: Response) => {
  try {
    const { name, taxId, email, phone, address, contactPerson, category, paymentTerms, status, notes } = req.body;
    if (!name || !taxId) {
      return res.status(400).json({ success: false, error: 'Nombre y RUC/Identificación fiscal son obligatorios' });
    }
    const cleanTaxId = validateTaxId(taxId);
    const newSup = db.addSupplier({
      name: validateSafeText(name, 'nombre del proveedor', { maxLength: 254, allowEmpty: false }),
      taxId: cleanTaxId,
      email: validateSafeText(email, 'correo', { maxLength: 254, allowEmpty: true }),
      phone: validateSafeText(phone, 'teléfono', { maxLength: 64, allowEmpty: true }),
      address: validateSafeText(address, 'dirección', { maxLength: 500, allowEmpty: true }),
      contactPerson: validateSafeText(contactPerson, 'persona de contacto', { maxLength: 254, allowEmpty: true }),
      category: validateSafeText(category, 'categoría', { maxLength: 120, allowEmpty: true }),
      paymentTerms: validateSafeText(paymentTerms, 'condiciones de pago', { maxLength: 120, allowEmpty: true }),
      status: validateSafeText(status, 'estado', { maxLength: 40, allowEmpty: true }) || 'Activo',
      notes: validateSafeText(notes, 'notas', { maxLength: 2000, allowEmpty: true }),
    });
    res.status(201).json({ success: true, data: newSup });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'POST /suppliers', error, req);
  }
});

router.put('/suppliers/:id', requirePermission('canManageContacts'), (req: Request, res: Response) => {
  try {
    const updates = pickAllowedFields<any>(req.body, [
      'name', 'taxId', 'email', 'phone', 'address', 'contactPerson', 'category', 'paymentTerms', 'status', 'notes'
    ]);
    if (updates.taxId !== undefined) {
      updates.taxId = validateTaxId(updates.taxId);
    }
    for (const [field, label, maxLength, allowEmpty] of [
      ['name', 'nombre del proveedor', 254, false],
      ['email', 'correo', 254, true],
      ['phone', 'teléfono', 64, true],
      ['address', 'dirección', 500, true],
      ['contactPerson', 'persona de contacto', 254, true],
      ['category', 'categoría', 120, true],
      ['paymentTerms', 'condiciones de pago', 120, true],
      ['status', 'estado', 40, true],
      ['notes', 'notas', 2000, true],
    ] as const) {
      if (updates[field] !== undefined) {
        updates[field] = validateSafeText(updates[field], label, { maxLength, allowEmpty });
      }
    }
    const updated = db.updateSupplier(req.params.id, updates);
    if (!updated) return res.status(404).json({ success: false, error: 'Proveedor no encontrado' });
    res.json({ success: true, data: updated });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'PUT /suppliers/:id', error, req);
  }
});

router.delete('/suppliers/:id', requirePermission('canManageContacts'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const success = db.deleteSupplier(req.params.id);
    res.json({ success });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- CUSTOMERS ---
router.get('/customers', requirePermission('canManageContacts'), (req: Request, res: Response) => {
  try {
    const customers = db.getCustomers();
    res.json({ success: true, data: customers });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/customers', requirePermission('canManageContacts'), (req: Request, res: Response) => {
  try {
    const { name, taxId, documentType, email, phone, address, city, creditLimit, paymentTerms, status, notes } = req.body;
    if (!name || !taxId) {
      return res.status(400).json({ success: false, error: 'Nombre y Documento de Identidad/RUC son obligatorios' });
    }
    const cleanTaxId = validateTaxId(taxId, documentType);
    if (db.getCustomers().some(customer => customer.taxId.replace(/\D/g, '') === cleanTaxId.replace(/\D/g, ''))) {
      return res.status(409).json({ success: false, error: 'Ya existe un cliente registrado con ese documento' });
    }
    const newCust = db.addCustomer({ 
      name: validateSafeText(name, 'nombre del cliente', { maxLength: 254, allowEmpty: false }), 
      taxId: cleanTaxId, 
      documentType,
      email: validateSafeText(email, 'correo', { maxLength: 254, allowEmpty: true }), 
      phone: validateSafeText(phone, 'teléfono', { maxLength: 64, allowEmpty: true }), 
      address: validateSafeText(address, 'dirección', { maxLength: 500, allowEmpty: true }),
      city: validateSafeText(city, 'ciudad', { maxLength: 120, allowEmpty: true }),
      creditLimit: Number(creditLimit || 0),
      paymentTerms: validateSafeText(paymentTerms, 'condiciones de pago', { maxLength: 120, allowEmpty: true }) || 'Contado',
      status: validateSafeText(status, 'estado', { maxLength: 40, allowEmpty: true }) || 'Activo',
      notes: validateSafeText(notes, 'notas', { maxLength: 2000, allowEmpty: true }) 
    });
    res.status(201).json({ success: true, data: newCust });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'POST /customers', error, req);
  }
});

router.put('/customers/:id', requirePermission('canManageContacts'), (req: Request, res: Response) => {
  try {
    const updates = pickAllowedFields<any>(req.body, [
      'name', 'taxId', 'documentType', 'email', 'phone', 'address', 'city', 'creditLimit', 'paymentTerms', 'status', 'notes'
    ]);
    if (updates.taxId !== undefined) {
      updates.taxId = validateTaxId(updates.taxId, updates.documentType);
    }
    for (const [field, label, maxLength, allowEmpty] of [
      ['name', 'nombre del cliente', 254, false],
      ['email', 'correo', 254, true],
      ['phone', 'teléfono', 64, true],
      ['address', 'dirección', 500, true],
      ['city', 'ciudad', 120, true],
      ['paymentTerms', 'condiciones de pago', 120, true],
      ['status', 'estado', 40, true],
      ['notes', 'notas', 2000, true],
    ] as const) {
      if (updates[field] !== undefined) {
        updates[field] = validateSafeText(updates[field], label, { maxLength, allowEmpty });
      }
    }
    const updated = db.updateCustomer(req.params.id, updates);
    if (!updated) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    res.json({ success: true, data: updated });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'PUT /customers/:id', error, req);
  }
});

router.delete('/customers/:id', requirePermission('canManageContacts'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const success = db.deleteCustomer(req.params.id);
    res.json({ success });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- INVENTORY MOVEMENTS (KARDEX) ---
router.get('/inventory/movements', requirePermission('canManageInventory'), (req: Request, res: Response) => {
  try {
    const { productId } = req.query;
    const movements = db.getInventoryMovements(productId as string);
    res.json({ success: true, data: movements, count: movements.length });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- QUOTES ---
router.get('/quotes', requirePermission('canManageQuotes'), (req: Request, res: Response) => {
  try {
    const quotes = db.getQuotes();
    const { status, search } = req.query;
    let filtered = [...quotes];

    if (status && typeof status === 'string' && status !== 'ALL') {
      filtered = filtered.filter(q => q.status === status);
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.toLowerCase().trim();
      filtered = filtered.filter(item => 
        item.quoteNumber.toLowerCase().includes(q) ||
        item.customerName.toLowerCase().includes(q) ||
        item.customerTaxId.toLowerCase().includes(q)
      );
    }

    res.json({ success: true, data: filtered, count: filtered.length });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/quotes/:id', requirePermission('canManageQuotes'), (req: Request, res: Response) => {
  try {
    const quote = db.getQuoteById(req.params.id);
    if (!quote) return res.status(404).json({ success: false, error: 'Cotización no encontrada' });
    res.json({ success: true, data: quote });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/quotes', requirePermission('canManageQuotes'), (req: Request, res: Response) => {
  try {
    const { 
      customerId, 
      customerName, 
      customerTaxId, 
      customerEmail, 
      customerPhone,
      customerAddress,
      date, 
      expiryDate, 
      items, 
      subtotal, 
      discountTotal, 
      taxTotal, 
      total, 
      currency, 
      paymentTerms, 
      notes, 
      termsAndConditions, 
      createdBy, 
      status 
    } = req.body;

    if (!customerName || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Debe ingresar el cliente y al menos un producto a cotizar' });
    }

    let calculation;
    try {
      calculation = db.calculateTransaction(items);
    } catch (error) {
      if (error instanceof TransactionValidationError) {
        return res.status(400).json({ success: false, error: error.message });
      }
      throw error;
    }

    const newQuote = db.addQuote({
      customerId: validateSafeText(customerId, 'identificador de cliente', { maxLength: 80, allowEmpty: true }) || `cust-${Date.now()}`,
      customerName: validateSafeText(customerName, 'nombre del cliente', { maxLength: 254, allowEmpty: false }),
      customerTaxId: validateSafeText(customerTaxId, 'documento del cliente', { maxLength: 30, allowEmpty: true }),
      customerEmail: validateSafeText(customerEmail, 'correo del cliente', { maxLength: 254, allowEmpty: true }),
      customerPhone: validateSafeText(customerPhone, 'teléfono del cliente', { maxLength: 64, allowEmpty: true }),
      customerAddress: validateSafeText(customerAddress, 'dirección del cliente', { maxLength: 500, allowEmpty: true }),
      date: date || new Date().toISOString().split('T')[0],
      expiryDate: expiryDate || new Date(Date.now() + 15 * 86400000).toISOString().split('T')[0],
      status: (status ? validateEnumOption(status, VALID_QUOTE_STATUSES, 'estado de cotización') : 'SENT') as any,
      items: calculation.items,
      subtotal: calculation.subtotal,
      discountTotal: calculation.discountTotal,
      taxTotal: calculation.taxTotal,
      total: calculation.total,
      currency: validateSafeText(currency, 'moneda', { maxLength: 12, allowEmpty: true }) || db.getSettings().currencySymbol || 'S/.',
      paymentTerms: validateSafeText(paymentTerms, 'condiciones de pago', { maxLength: 120, allowEmpty: true }) || 'Contado / Transferencia',
      notes: validateSafeText(notes, 'notas', { maxLength: 2000, allowEmpty: true }),
      termsAndConditions: validateSafeText(termsAndConditions, 'términos y condiciones', { maxLength: 4000, allowEmpty: true }),
      createdBy: validateSafeText(createdBy, 'creado por', { maxLength: 160, allowEmpty: true }) || 'Asesor Comercial'
    });

    res.status(201).json({ success: true, data: newQuote });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/quotes/:id', requirePermission('canManageQuotes'), (req: Request, res: Response) => {
  try {
    if (req.body.status !== undefined) {
      const authenticatedUser = getAuthenticatedUser(req);
      if (authenticatedUser?.role !== 'admin') {
        return res.status(403).json({ success: false, error: 'Solo los administradores pueden cambiar el estado de una cotización' });
      }
    }

    const updates = pickAllowedFields<any>(req.body, [
      'customerId', 'customerName', 'customerTaxId', 'customerEmail', 'customerPhone',
      'customerAddress', 'date', 'expiryDate', 'status', 'currency',
      'paymentTerms', 'notes', 'termsAndConditions'
    ]);
    if (updates.status !== undefined) {
      updates.status = validateEnumOption(updates.status, VALID_QUOTE_STATUSES, 'estado de cotización');
    }
    for (const [field, label, maxLength, allowEmpty] of [
      ['customerId', 'identificador de cliente', 80, true],
      ['customerName', 'nombre del cliente', 254, false],
      ['customerTaxId', 'documento del cliente', 30, true],
      ['customerEmail', 'correo del cliente', 254, true],
      ['customerPhone', 'teléfono del cliente', 64, true],
      ['customerAddress', 'dirección del cliente', 500, true],
      ['currency', 'moneda', 12, true],
      ['paymentTerms', 'condiciones de pago', 120, true],
      ['notes', 'notas', 2000, true],
      ['termsAndConditions', 'términos y condiciones', 4000, true],
    ] as const) {
      if (updates[field] !== undefined) {
        updates[field] = validateSafeText(updates[field], label, { maxLength, allowEmpty });
      }
    }

    if (Array.isArray(req.body.items) && req.body.items.length > 0) {
      const calculation = db.calculateTransaction(req.body.items);
      updates.items = calculation.items;
      updates.subtotal = calculation.subtotal;
      updates.discountTotal = calculation.discountTotal;
      updates.taxTotal = calculation.taxTotal;
      updates.total = calculation.total;
    }

    const updated = db.updateQuote(req.params.id, updates);
    if (!updated) return res.status(404).json({ success: false, error: 'Cotización no encontrada' });
    res.json({ success: true, data: updated });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'PUT /quotes/:id', error);
  }
});

router.delete('/quotes/:id', requirePermission('canManageQuotes'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const success = db.deleteQuote(req.params.id);
    if (!success) return res.status(404).json({ success: false, error: 'Cotización no encontrada' });
    res.json({ success: true, message: 'Cotización eliminada' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/quotes/:id/convert-to-sale', requirePermission('canManageQuotes'), requirePermission('canManageSales'), (req: Request, res: Response) => {
  try {
    const { voucherType, paymentMethod, sellerName, storeId } = req.body;
    const result = db.convertQuoteToSale(req.params.id, {
      voucherType: (voucherType !== undefined ? validateEnumOption(voucherType, VALID_VOUCHER_TYPES, 'tipo de comprobante') : undefined) as any,
      paymentMethod: (paymentMethod !== undefined ? validateEnumOption(paymentMethod, VALID_PAYMENT_METHODS, 'método de pago') : undefined) as any,
      sellerName: validateSafeText(sellerName, 'vendedor', { maxLength: 160, allowEmpty: true }) || undefined,
      storeId: validateSafeText(storeId, 'tienda', { maxLength: 80, allowEmpty: true }) || undefined
    });

    if (!result) {
      return res.status(404).json({ success: false, error: 'Cotización no encontrada o no se pudo convertir' });
    }

    db.afterCommit(() => recordBusinessOperation('sale_created'));
    db.afterCommit(() => logger.info('ops.quote.converted_to_sale', {
      requestId: getRequestId(req),
      method: req.method,
      path: `/api/quotes/${req.params.id}/convert-to-sale`,
      statusCode: 200,
      metadata: { quoteId: req.params.id },
    }));

    res.json({ success: true, data: result });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- SALES ---
router.get('/sales', requirePermission('canManageSales'), (req: Request, res: Response) => {
  try {
    const sales = db.getSales();
    const { status, voucherType, search, startDate, endDate } = req.query;
    let filtered = [...sales];

    if (status && typeof status === 'string' && status !== 'ALL') {
      filtered = filtered.filter(s => s.status === status);
    }

    if (voucherType && typeof voucherType === 'string' && voucherType !== 'ALL') {
      filtered = filtered.filter(s => s.voucherType === voucherType);
    }

    if (startDate && typeof startDate === 'string') {
      filtered = filtered.filter(s => s.date >= startDate);
    }

    if (endDate && typeof endDate === 'string') {
      filtered = filtered.filter(s => s.date <= endDate);
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.toLowerCase().trim();
      filtered = filtered.filter(s => 
        s.saleNumber.toLowerCase().includes(q) ||
        s.customerName.toLowerCase().includes(q) ||
        s.customerTaxId.toLowerCase().includes(q)
      );
    }

    res.json({ success: true, data: filtered, count: filtered.length });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/sales/:id', requirePermission('canManageSales'), (req: Request, res: Response) => {
  try {
    const sale = db.getSaleById(req.params.id);
    if (!sale) return res.status(404).json({ success: false, error: 'Venta no encontrada' });
    res.json({ success: true, data: sale });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/sales', requirePermission('canManageSales'), (req: Request, res: Response) => {
  try {
    const {
      voucherType,
      customerId,
      customerName,
      customerTaxId,
      customerEmail,
      customerPhone,
      customerAddress,
      date,
      storeId,
      items,
      subtotal,
      discountTotal,
      taxTotal,
      total,
      currency,
      paymentMethod,
      paymentStatus,
      paidAmount,
      dueAmount,
      quoteIdReference,
      quoteNumberReference,
      notes,
      sellerName
    } = req.body;

    if (!customerName || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Datos de cliente y productos requeridos para registrar la venta' });
    }

    if (storeId) {
      const store = db.getStores().find(item => item.id === storeId && item.status === 'ACTIVE');
      if (!store) {
        return res.status(400).json({ success: false, error: 'La tienda seleccionada no existe o está inactiva' });
      }
    }

    let calculation;
    try {
      calculation = db.calculateTransaction(items);
    } catch (error) {
      if (error instanceof TransactionValidationError) {
        return res.status(400).json({ success: false, error: error.message });
      }
      throw error;
    }

    const requestedPaymentStatus = paymentStatus || 'PAID';
    const requestedPaidAmount = paymentStatus === undefined && paidAmount === undefined
      ? calculation.total
      : Number(paidAmount ?? 0);
    if (!['PAID', 'PENDING', 'PARTIAL'].includes(requestedPaymentStatus)) {
      return res.status(400).json({ success: false, error: 'Estado de pago inválido' });
    }
    if (!Number.isFinite(requestedPaidAmount) || requestedPaidAmount < 0 || requestedPaidAmount > calculation.total) {
      return res.status(400).json({ success: false, error: 'El importe pagado no es válido para el total calculado' });
    }

    const validatedVoucherType = (voucherType === undefined || voucherType === ''
      ? 'FACTURA'
      : validateEnumOption(voucherType, VALID_VOUCHER_TYPES, 'tipo de comprobante')) as any;
    const validatedPaymentMethod = (paymentMethod === undefined || paymentMethod === ''
      ? 'CASH'
      : validateEnumOption(paymentMethod, VALID_PAYMENT_METHODS, 'método de pago')) as any;

    const newSale = db.addSale({
      voucherType: validatedVoucherType,
      customerId: validateSafeText(customerId, 'identificador de cliente', { maxLength: 80, allowEmpty: true }) || `cust-${Date.now()}`,
      customerName: validateSafeText(customerName, 'nombre del cliente', { maxLength: 254, allowEmpty: false }),
      customerTaxId: validateSafeText(customerTaxId, 'documento del cliente', { maxLength: 30, allowEmpty: true }),
      customerEmail: validateSafeText(customerEmail, 'correo del cliente', { maxLength: 254, allowEmpty: true }),
      customerPhone: validateSafeText(customerPhone, 'teléfono del cliente', { maxLength: 64, allowEmpty: true }),
      customerAddress: validateSafeText(customerAddress, 'dirección del cliente', { maxLength: 500, allowEmpty: true }),
      date: date || new Date().toISOString().split('T')[0],
      storeId: storeId || undefined,
      items: calculation.items,
      subtotal: calculation.subtotal,
      discountTotal: calculation.discountTotal,
      taxTotal: calculation.taxTotal,
      total: calculation.total,
      currency: validateSafeText(currency, 'moneda', { maxLength: 12, allowEmpty: true }) || db.getSettings().currencySymbol || 'S/.',
      paymentMethod: validatedPaymentMethod,
      paymentStatus: requestedPaymentStatus,
      paidAmount: requestedPaymentStatus === 'PAID' ? calculation.total : requestedPaidAmount,
      dueAmount: Number((calculation.total - (requestedPaymentStatus === 'PAID' ? calculation.total : requestedPaidAmount)).toFixed(2)),
      quoteIdReference,
      quoteNumberReference,
      notes: validateSafeText(notes, 'notas', { maxLength: 2000, allowEmpty: true }),
      sellerName: validateSafeText(sellerName, 'vendedor', { maxLength: 160, allowEmpty: true }) || 'Cajero Principal',
      status: 'COMPLETED'
    });

    db.afterCommit(() => recordBusinessOperation('sale_created'));
    db.afterCommit(() => logger.info('ops.sale.created', {
      requestId: getRequestId(req),
      method: req.method,
      path: '/api/sales',
      statusCode: 201,
      metadata: {
        saleId: newSale.id,
        saleNumber: newSale.saleNumber,
        storeId: newSale.storeId || 'main-warehouse',
        total: newSale.total,
      },
    }));

    res.status(201).json({ success: true, data: newSale });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/sales/:id/cancel', requirePermission('canManageSales'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const { reason } = req.body;
    if (!reason) {
      return res.status(400).json({ success: false, error: 'Debe especificar el motivo de anulación' });
    }

    const cleanReason = validateSafeText(reason, 'motivo de anulación', { maxLength: 500, allowEmpty: false });
    const cancelled = db.cancelSale(req.params.id, cleanReason);
    if (!cancelled) {
      return res.status(404).json({ success: false, error: 'Venta no encontrada o ya se encuentra anulada' });
    }

    db.afterCommit(() => recordBusinessOperation('sale_cancelled'));
    db.afterCommit(() => logger.warn('ops.sale.cancelled', {
      requestId: getRequestId(req),
      method: req.method,
      path: `/api/sales/${req.params.id}/cancel`,
      statusCode: 200,
      metadata: { saleId: cancelled.id, saleNumber: cancelled.saleNumber },
    }));

    res.json({ success: true, data: cancelled, message: 'Venta anulada y stock devuelto exitosamente al inventario' });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- SETTINGS ---
router.get('/settings', (req: Request, res: Response) => {
  try {
    const settings = db.getSettings();
    res.json({ success: true, data: settings });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/settings', requirePermission('canManageSettings'), (req: Request, res: Response) => {
  try {
    const updates = pickAllowedFields<any>(req.body, [
      'companyName', 'taxId', 'phone', 'email', 'address', 'website', 'logoUrl',
      'currencySymbol', 'currencyCode', 'defaultTaxRate', 'quotePrefix', 'invoicePrefix', 'ticketPrefix', 'termsAndConditions'
    ]);
    if (updates.website !== undefined) {
      updates.website = validateWebsiteUrl(updates.website);
    }
    if (updates.taxId !== undefined) {
      updates.taxId = validateTaxId(updates.taxId);
    }
    for (const [field, label, maxLength, allowEmpty] of [
      ['name', 'nombre del proveedor', 254, false],
      ['email', 'correo', 254, true],
      ['phone', 'teléfono', 64, true],
      ['address', 'dirección', 500, true],
      ['contactPerson', 'persona de contacto', 254, true],
      ['category', 'categoría', 120, true],
      ['paymentTerms', 'condiciones de pago', 120, true],
      ['status', 'estado', 40, true],
      ['notes', 'notas', 2000, true],
    ] as const) {
      if (updates[field] !== undefined) {
        updates[field] = validateSafeText(updates[field], label, { maxLength, allowEmpty });
      }
    }
    const updated = db.updateSettings(updates);
    res.json({ success: true, data: updated });
  } catch (error: unknown) {
    if (error instanceof TransactionValidationError) {
      return res.status(error.statusCode || 400).json({ success: false, error: error.message });
    }
    handleInternalError(res, 'PUT /settings', error, req);
  }
});

// --- AUTHENTICATION & USERS ---
router.post('/auth/login', (req: Request, res: Response) => {
  const requestId = getRequestId(req);
  try {
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || !username.trim() || username.length > 254 ||
        typeof password !== 'string' || !password || password.length > 1024) {
      recordAuthEvent('failure', requestId);
      logger.warn('auth.login.failed', {
        requestId,
        method: req.method,
        path: '/api/auth/login',
        statusCode: 401,
        message: 'Formato de credenciales inválido',
      });
      return res.status(401).json({ success: false, error: 'Credenciales inválidas' });
    }

    const authResult = db.authenticateUser(username, password);
    if (authResult.error || !authResult.user) {
      recordAuthEvent('failure', requestId);
      logger.warn('auth.login.failed', {
        requestId,
        method: req.method,
        path: '/api/auth/login',
        statusCode: 401,
        message: 'Intento de inicio de sesión rechazado',
        metadata: { usernameAttempt: username.trim().slice(0, 40) },
      });
      return res.status(401).json({ success: false, error: authResult.error || 'Credenciales inválidas' });
    }

    const token = signAuthToken({
      id: authResult.user.id,
      username: authResult.user.username,
      role: authResult.user.role
    });
    recordAuthEvent('success', requestId);
    const loggedInUser = authResult.user;
    db.afterCommit(() => logger.info('auth.login.success', {
      requestId,
      method: req.method,
      path: '/api/auth/login',
      statusCode: 200,
      message: 'Inicio de sesión exitoso',
      metadata: { userId: loggedInUser.id, role: loggedInUser.role },
    }));
    res.json({
      success: true,
      token,
      user: authResult.user,
      message: `Bienvenido(a), ${authResult.user.name}`
    });
  } catch (error) {
    logger.error('auth.login.error', {
      requestId,
      method: req.method,
      path: '/api/auth/login',
      statusCode: 503,
      message: error instanceof Error ? error.message : 'Error interno en login',
    });
    res.status(503).json({ success: false, error: 'No se pudo iniciar sesión. Intente de nuevo más tarde.' });
  }
});

router.get('/auth/me', (req: Request, res: Response) => {
  try {
    const user = getAuthenticatedUser(req);
    if (!user) {
      return res.status(401).json({ success: false, error: 'Sesión no válida o expirada' });
    }

    const { password, ...safeUser } = user;
    res.json({ success: true, user: safeUser });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/auth/logout', (req: Request, res: Response) => {
  const user = getAuthenticatedUser(req);
  revokeAuthToken(req.headers.authorization);
  logger.info('auth.logout', {
    requestId: getRequestId(req),
    method: req.method,
    path: '/api/auth/logout',
    statusCode: 200,
    metadata: { userId: user?.id || 'unknown' },
  });
  res.json({ success: true, message: 'Sesión cerrada correctamente' });
});

router.get('/users', requirePermission('canManageUsers'), (req: Request, res: Response) => {
  try {
    const users = db.getUsers();
    res.json({ success: true, data: users, count: users.length });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/users', requirePermission('canManageUsers'), (req: Request, res: Response) => {
  try {
    const newUser = db.addUser(req.body);
    db.afterCommit(() => recordBusinessOperation('user_change'));
    db.afterCommit(() => logger.info('ops.user.created', {
      requestId: getRequestId(req),
      method: req.method,
      path: '/api/users',
      statusCode: 201,
      metadata: { userId: newUser.id, role: newUser.role },
    }));

    res.status(201).json({ success: true, data: newUser, message: 'Usuario colaborador creado con éxito' });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/users/:id', requirePermission('canManageUsers'), (req: Request, res: Response) => {
  try {
    const updated = db.updateUser(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }
    res.json({ success: true, data: updated, message: 'Usuario actualizado correctamente' });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/users/:id', requirePermission('canManageUsers'), requirePermission('canDeleteRecords'), (req: Request, res: Response) => {
  try {
    const success = db.deleteUser(req.params.id);
    if (!success) {
      return res.status(400).json({ success: false, error: 'No se puede eliminar el usuario (no existe o es el último administrador)' });
    }
    res.json({ success: true, message: 'Usuario eliminado exitosamente' });
  } catch (error: any) {
    if (error instanceof TransactionValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({ success: false, error: error.message });
  }
});

// --- SYSTEM STATE / RESET / SQL EXPORT ---
router.get('/system/raw-db', (req: Request, res: Response) => {
  try {
    const data = redactUserPasswords(db.exportDatabase());
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/system/sql-export', (req: Request, res: Response) => {
  try {
    const data = db.exportDatabase();
    
    let sql = `-- ==========================================\n`;
    sql += `-- NEXUS ERP - EXPORTACIÓN DE BASE DE DATOS SQL\n`;
    sql += `-- Generado: ${new Date().toISOString()}\n`;
    sql += `-- Moneda Base: ${data.settings.currencySymbol} (${data.settings.currencyCode})\n`;
    sql += `-- ==========================================\n\n`;

    // Users Table
    sql += `-- TABLA: users\n`;
    sql += `CREATE TABLE IF NOT EXISTS users (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  username VARCHAR(50) UNIQUE NOT NULL,\n`;
    sql += `  name VARCHAR(100) NOT NULL,\n`;
    sql += `  email VARCHAR(100) UNIQUE NOT NULL,\n`;
    sql += `  password VARCHAR(255) NOT NULL,\n`;
    sql += `  role VARCHAR(20) NOT NULL,\n`;
    sql += `  role_label VARCHAR(50),\n`;
    sql += `  status VARCHAR(20) DEFAULT 'active',\n`;
    sql += `  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  last_login TIMESTAMP WITH TIME ZONE\n`;
    sql += `);\n\n`;

    // Categories Table
    sql += `-- TABLA: categories\n`;
    sql += `CREATE TABLE IF NOT EXISTS categories (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  name VARCHAR(100) NOT NULL,\n`;
    sql += `  description TEXT,\n`;
    sql += `  color VARCHAR(20)\n`;
    sql += `);\n\n`;

    // Products Table
    sql += `-- TABLA: products\n`;
    sql += `CREATE TABLE IF NOT EXISTS products (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  sku VARCHAR(50) UNIQUE NOT NULL,\n`;
    sql += `  name VARCHAR(200) NOT NULL,\n`;
    sql += `  description TEXT,\n`;
    sql += `  category_id VARCHAR(50) REFERENCES categories(id),\n`;
    sql += `  category_name VARCHAR(100),\n`;
    sql += `  cost_price NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  sale_price NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  stock INTEGER NOT NULL DEFAULT 0,\n`;
    sql += `  min_stock INTEGER NOT NULL DEFAULT 5,\n`;
    sql += `  unit VARCHAR(20) DEFAULT 'UND',\n`;
    sql += `  warehouse VARCHAR(100) DEFAULT 'Almacén Central',\n`;
    sql += `  location VARCHAR(50),\n`;
    sql += `  barcode VARCHAR(50),\n`;
    sql += `  supplier_name VARCHAR(100),\n`;
    sql += `  status VARCHAR(20) DEFAULT 'active',\n`;
    sql += `  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP\n`;
    sql += `);\n\n`;

    // Customers Table
    sql += `-- TABLA: customers\n`;
    sql += `CREATE TABLE IF NOT EXISTS customers (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  name VARCHAR(150) NOT NULL,\n`;
    sql += `  doc_type VARCHAR(20) NOT NULL,\n`;
    sql += `  doc_number VARCHAR(30) UNIQUE NOT NULL,\n`;
    sql += `  email VARCHAR(100),\n`;
    sql += `  phone VARCHAR(30),\n`;
    sql += `  address TEXT,\n`;
    sql += `  contact_person VARCHAR(100),\n`;
    sql += `  status VARCHAR(20) DEFAULT 'active'\n`;
    sql += `);\n\n`;

    // Suppliers Table
    sql += `-- TABLA: suppliers\n`;
    sql += `CREATE TABLE IF NOT EXISTS suppliers (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  name VARCHAR(150) NOT NULL,\n`;
    sql += `  doc_type VARCHAR(20) NOT NULL,\n`;
    sql += `  doc_number VARCHAR(30) UNIQUE NOT NULL,\n`;
    sql += `  email VARCHAR(100),\n`;
    sql += `  phone VARCHAR(30),\n`;
    sql += `  address TEXT,\n`;
    sql += `  contact_person VARCHAR(100),\n`;
    sql += `  payment_terms VARCHAR(50),\n`;
    sql += `  status VARCHAR(20) DEFAULT 'active'\n`;
    sql += `);\n\n`;

    // Inventory Movements (Kardex)
    sql += `-- TABLA: inventory_movements (KARDEX)\n`;
    sql += `CREATE TABLE IF NOT EXISTS inventory_movements (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  product_id VARCHAR(50) REFERENCES products(id),\n`;
    sql += `  product_name VARCHAR(200) NOT NULL,\n`;
    sql += `  type VARCHAR(20) NOT NULL,\n`;
    sql += `  quantity INTEGER NOT NULL,\n`;
    sql += `  previous_stock INTEGER NOT NULL,\n`;
    sql += `  new_stock INTEGER NOT NULL,\n`;
    sql += `  unit_cost NUMERIC(12,2),\n`;
    sql += `  total_cost NUMERIC(12,2),\n`;
    sql += `  reason TEXT,\n`;
    sql += `  document_number VARCHAR(50),\n`;
    sql += `  warehouse VARCHAR(100),\n`;
    sql += `  created_by VARCHAR(100),\n`;
    sql += `  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP\n`;
    sql += `);\n\n`;

    // Quotes Table
    sql += `-- TABLA: quotes\n`;
    sql += `CREATE TABLE IF NOT EXISTS quotes (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  code VARCHAR(50) UNIQUE NOT NULL,\n`;
    sql += `  customer_id VARCHAR(50),\n`;
    sql += `  customer_name VARCHAR(150) NOT NULL,\n`;
    sql += `  customer_doc VARCHAR(30),\n`;
    sql += `  subtotal NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  tax NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  total NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  status VARCHAR(20) DEFAULT 'draft',\n`;
    sql += `  payment_condition VARCHAR(50),\n`;
    sql += `  delivery_time VARCHAR(50),\n`;
    sql += `  valid_until DATE,\n`;
    sql += `  notes TEXT,\n`;
    sql += `  items JSONB,\n`;
    sql += `  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP\n`;
    sql += `);\n\n`;

    // Sales Table
    sql += `-- TABLA: sales\n`;
    sql += `CREATE TABLE IF NOT EXISTS sales (\n`;
    sql += `  id VARCHAR(50) PRIMARY KEY,\n`;
    sql += `  invoice_number VARCHAR(50) UNIQUE NOT NULL,\n`;
    sql += `  customer_id VARCHAR(50),\n`;
    sql += `  customer_name VARCHAR(150) NOT NULL,\n`;
    sql += `  customer_doc VARCHAR(30),\n`;
    sql += `  subtotal NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  tax NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  total NUMERIC(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  payment_method VARCHAR(50),\n`;
    sql += `  status VARCHAR(20) DEFAULT 'completed',\n`;
    sql += `  items JSONB,\n`;
    sql += `  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP\n`;
    sql += `);\n\n`;

    // INSERT STATEMENTS
    sql += `-- INSERTS: CATEGORIES (${data.categories.length})\n`;
    data.categories.forEach(c => {
      sql += `INSERT INTO categories (id, name, description, color) VALUES ('${escapeSqlLiteral(c.id)}', '${escapeSqlLiteral(c.name)}', '${escapeSqlLiteral(c.description || '')}', '${escapeSqlLiteral(c.color || 'blue')}') ON CONFLICT (id) DO NOTHING;\n`;
    });
    sql += `\n`;

    sql += `-- INSERTS: PRODUCTS (${data.products.length})\n`;
    data.products.forEach(p => {
      const catName = escapeSqlLiteral(p.category || '');
      const prodName = escapeSqlLiteral(p.name || '');
      const loc = escapeSqlLiteral(p.location || 'Almacén Central');
      const supp = escapeSqlLiteral(p.supplierName || '');
      sql += `INSERT INTO products (id, sku, name, category_name, cost_price, sale_price, stock, min_stock, unit, warehouse, barcode, supplier_name, status) VALUES ('${escapeSqlLiteral(p.id)}', '${escapeSqlLiteral(p.sku)}', '${prodName}', '${catName}', ${Number(p.costPrice) || 0}, ${Number(p.sellingPrice) || 0}, ${Number(p.stock) || 0}, ${Number(p.minStock) || 0}, '${escapeSqlLiteral(p.unit || 'UND')}', '${loc}', '${escapeSqlLiteral(p.barcode || '')}', '${supp}', '${escapeSqlLiteral(p.status || 'in_stock')}') ON CONFLICT (id) DO NOTHING;\n`;
    });
    sql += `\n`;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=nexus_erp_schema_${Date.now()}.sql`);
    res.send(sql);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/database/mysql-script', requireAdmin, (req: Request, res: Response) => {
  try {
    const data = redactUserPasswords(db.exportDatabase());
    const dbName = 'phantom_erp';
    const prefix = 'nexus_';

    let sql = `-- ========================================================\n`;
    sql += `-- NEXUS ERP - SCRIPT OFICIAL DE BASE DE DATOS MYSQL\n`;
    sql += `-- Motor: InnoDB | Charset: utf8mb4 | Collation: utf8mb4_unicode_ci\n`;
    sql += `-- Generado: ${new Date().toLocaleString('es-PE')}\n`;
    sql += `-- Moneda del Sistema: ${data.settings.currencySymbol} (${data.settings.currencyCode || 'PEN'})\n`;
    sql += `-- ========================================================\n\n`;

    sql += `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n`;
    sql += `USE \`${dbName}\`;\n\n`;
    sql += `SET FOREIGN_KEY_CHECKS = 0;\n\n`;

    // Users
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}users\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}users\`;\n`;
    sql += `CREATE TABLE \`${prefix}users\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`username\` VARCHAR(50) NOT NULL UNIQUE,\n`;
    sql += `  \`name\` VARCHAR(100) NOT NULL,\n`;
    sql += `  \`email\` VARCHAR(100) NOT NULL UNIQUE,\n`;
    sql += `  \`password\` VARCHAR(255) NOT NULL,\n`;
    sql += `  \`role\` ENUM('admin', 'collaborator', 'cashier', 'warehouse') NOT NULL DEFAULT 'collaborator',\n`;
    sql += `  \`role_label\` VARCHAR(60) NOT NULL,\n`;
    sql += `  \`avatar_color\` VARCHAR(20) DEFAULT 'indigo',\n`;
    sql += `  \`status\` ENUM('active', 'inactive') NOT NULL DEFAULT 'active',\n`;
    sql += `  \`permissions\` JSON NULL,\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  \`last_login\` DATETIME NULL,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_user_role\` (\`role\`),\n`;
    sql += `  INDEX \`idx_user_status\` (\`status\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Categories
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}categories\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}categories\`;\n`;
    sql += `CREATE TABLE \`${prefix}categories\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`name\` VARCHAR(100) NOT NULL,\n`;
    sql += `  \`description\` TEXT NULL,\n`;
    sql += `  \`color\` VARCHAR(30) DEFAULT 'blue',\n`;
    sql += `  PRIMARY KEY (\`id\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Suppliers
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}suppliers\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}suppliers\`;\n`;
    sql += `CREATE TABLE \`${prefix}suppliers\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`name\` VARCHAR(150) NOT NULL,\n`;
    sql += `  \`tax_id\` VARCHAR(30) NOT NULL UNIQUE,\n`;
    sql += `  \`email\` VARCHAR(100) NULL,\n`;
    sql += `  \`phone\` VARCHAR(30) NULL,\n`;
    sql += `  \`address\` TEXT NULL,\n`;
    sql += `  \`contact_person\` VARCHAR(100) NULL,\n`;
    sql += `  \`payment_terms\` VARCHAR(50) NULL,\n`;
    sql += `  \`notes\` TEXT NULL,\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_supplier_tax_id\` (\`tax_id\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Customers
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}customers\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}customers\`;\n`;
    sql += `CREATE TABLE \`${prefix}customers\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`name\` VARCHAR(150) NOT NULL,\n`;
    sql += `  \`tax_id\` VARCHAR(30) NOT NULL UNIQUE,\n`;
    sql += `  \`email\` VARCHAR(100) NULL,\n`;
    sql += `  \`phone\` VARCHAR(30) NULL,\n`;
    sql += `  \`address\` TEXT NULL,\n`;
    sql += `  \`city\` VARCHAR(100) NULL,\n`;
    sql += `  \`credit_limit\` DECIMAL(12,2) DEFAULT 0.00,\n`;
    sql += `  \`payment_terms\` VARCHAR(50) DEFAULT 'Contado',\n`;
    sql += `  \`notes\` TEXT NULL,\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_customer_tax_id\` (\`tax_id\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Products
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}products\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}products\`;\n`;
    sql += `CREATE TABLE \`${prefix}products\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`sku\` VARCHAR(50) NOT NULL UNIQUE,\n`;
    sql += `  \`barcode\` VARCHAR(50) NULL,\n`;
    sql += `  \`name\` VARCHAR(200) NOT NULL,\n`;
    sql += `  \`description\` TEXT NULL,\n`;
    sql += `  \`category\` VARCHAR(100) NOT NULL,\n`;
    sql += `  \`brand\` VARCHAR(100) NULL,\n`;
    sql += `  \`cost_price\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`selling_price\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`tax_rate\` DECIMAL(5,2) NOT NULL DEFAULT 18.00,\n`;
    sql += `  \`stock\` INT NOT NULL DEFAULT 0,\n`;
    sql += `  \`min_stock\` INT NOT NULL DEFAULT 5,\n`;
    sql += `  \`unit\` VARCHAR(20) NOT NULL DEFAULT 'UND',\n`;
    sql += `  \`location\` VARCHAR(100) DEFAULT 'Almacén Central',\n`;
    sql += `  \`supplier_id\` VARCHAR(50) NULL,\n`;
    sql += `  \`supplier_name\` VARCHAR(150) NULL,\n`;
    sql += `  \`image_url\` VARCHAR(500) NULL,\n`;
    sql += `  \`status\` ENUM('in_stock', 'low_stock', 'out_of_stock') NOT NULL DEFAULT 'in_stock',\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_prod_sku\` (\`sku\`),\n`;
    sql += `  INDEX \`idx_prod_category\` (\`category\`),\n`;
    sql += `  INDEX \`idx_prod_status\` (\`status\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Kardex Inventory Movements
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}kardex_movements\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}kardex_movements\`;\n`;
    sql += `CREATE TABLE \`${prefix}kardex_movements\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`product_id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`product_sku\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`product_name\` VARCHAR(200) NOT NULL,\n`;
    sql += `  \`type\` VARCHAR(30) NOT NULL,\n`;
    sql += `  \`quantity\` INT NOT NULL,\n`;
    sql += `  \`previous_stock\` INT NOT NULL,\n`;
    sql += `  \`new_stock\` INT NOT NULL,\n`;
    sql += `  \`unit_cost\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`total_cost\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`reason\` TEXT NULL,\n`;
    sql += `  \`reference_doc\` VARCHAR(60) NULL,\n`;
    sql += `  \`created_by\` VARCHAR(100) NOT NULL,\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_kardex_product\` (\`product_id\`),\n`;
    sql += `  INDEX \`idx_kardex_type\` (\`type\`),\n`;
    sql += `  INDEX \`idx_kardex_date\` (\`created_at\`) \n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Quotes
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}quotes\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}quotes\`;\n`;
    sql += `CREATE TABLE \`${prefix}quotes\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`quote_number\` VARCHAR(50) NOT NULL UNIQUE,\n`;
    sql += `  \`customer_id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`customer_name\` VARCHAR(150) NOT NULL,\n`;
    sql += `  \`customer_tax_id\` VARCHAR(30) NOT NULL,\n`;
    sql += `  \`customer_email\` VARCHAR(100) NULL,\n`;
    sql += `  \`customer_phone\` VARCHAR(30) NULL,\n`;
    sql += `  \`date\` DATE NOT NULL,\n`;
    sql += `  \`valid_until\` DATE NOT NULL,\n`;
    sql += `  \`subtotal\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`discount_total\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`tax_total\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`total\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`currency\` VARCHAR(10) NOT NULL DEFAULT 'S/.',\n`;
    sql += `  \`status\` ENUM('DRAFT', 'SENT', 'APPROVED', 'REJECTED', 'CONVERTED_TO_SALE') NOT NULL DEFAULT 'DRAFT',\n`;
    sql += `  \`payment_terms\` VARCHAR(100) NULL,\n`;
    sql += `  \`delivery_time\` VARCHAR(100) NULL,\n`;
    sql += `  \`seller_name\` VARCHAR(100) NOT NULL,\n`;
    sql += `  \`notes\` TEXT NULL,\n`;
    sql += `  \`items_json\` JSON NOT NULL,\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_quote_num\` (\`quote_number\`),\n`;
    sql += `  INDEX \`idx_quote_status\` (\`status\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Sales & Invoices
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}sales\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}sales\`;\n`;
    sql += `CREATE TABLE \`${prefix}sales\` (\n`;
    sql += `  \`id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`sale_number\` VARCHAR(50) NOT NULL UNIQUE,\n`;
    sql += `  \`voucher_type\` ENUM('FACTURA', 'BOLETA', 'TICKET') NOT NULL DEFAULT 'BOLETA',\n`;
    sql += `  \`customer_id\` VARCHAR(50) NOT NULL,\n`;
    sql += `  \`customer_name\` VARCHAR(150) NOT NULL,\n`;
    sql += `  \`customer_tax_id\` VARCHAR(30) NOT NULL,\n`;
    sql += `  \`customer_email\` VARCHAR(100) NULL,\n`;
    sql += `  \`customer_phone\` VARCHAR(30) NULL,\n`;
    sql += `  \`date\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  \`subtotal\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`discount_total\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`tax_total\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`total\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`currency\` VARCHAR(10) NOT NULL DEFAULT 'S/.',\n`;
    sql += `  \`payment_method\` ENUM('CASH', 'CARD', 'TRANSFER', 'CREDIT', 'MIXED') NOT NULL DEFAULT 'CASH',\n`;
    sql += `  \`payment_status\` ENUM('PAID', 'PENDING', 'PARTIAL') NOT NULL DEFAULT 'PAID',\n`;
    sql += `  \`paid_amount\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`due_amount\` DECIMAL(12,2) NOT NULL DEFAULT 0.00,\n`;
    sql += `  \`quote_ref\` VARCHAR(50) NULL,\n`;
    sql += `  \`seller_name\` VARCHAR(100) NOT NULL,\n`;
    sql += `  \`status\` ENUM('COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'COMPLETED',\n`;
    sql += `  \`items_json\` JSON NOT NULL,\n`;
    sql += `  \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n`;
    sql += `  PRIMARY KEY (\`id\`),\n`;
    sql += `  INDEX \`idx_sale_num\` (\`sale_number\`),\n`;
    sql += `  INDEX \`idx_sale_voucher\` (\`voucher_type\`),\n`;
    sql += `  INDEX \`idx_sale_date\` (\`date\`)\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // Company Settings
    sql += `-- --------------------------------------------------------\n`;
    sql += `-- Estructura de tabla para: \`${prefix}company_settings\`\n`;
    sql += `-- --------------------------------------------------------\n`;
    sql += `DROP TABLE IF EXISTS \`${prefix}company_settings\`;\n`;
    sql += `CREATE TABLE \`${prefix}company_settings\` (\n`;
    sql += `  \`id\` INT AUTO_INCREMENT PRIMARY KEY,\n`;
    sql += `  \`company_name\` VARCHAR(200) NOT NULL,\n`;
    sql += `  \`tax_id\` VARCHAR(30) NOT NULL,\n`;
    sql += `  \`phone\` VARCHAR(30) NULL,\n`;
    sql += `  \`email\` VARCHAR(100) NULL,\n`;
    sql += `  \`address\` TEXT NULL,\n`;
    sql += `  \`currency_symbol\` VARCHAR(10) DEFAULT 'S/.',\n`;
    sql += `  \`currency_code\` VARCHAR(10) DEFAULT 'PEN',\n`;
    sql += `  \`default_tax_rate\` DECIMAL(5,2) DEFAULT 18.00,\n`;
    sql += `  \`quote_prefix\` VARCHAR(10) DEFAULT 'COT-',\n`;
    sql += `  \`invoice_prefix\` VARCHAR(10) DEFAULT 'FAC-',\n`;
    sql += `  \`ticket_prefix\` VARCHAR(10) DEFAULT 'BOL-',\n`;
    sql += `  \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP\n`;
    sql += `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n`;

    // INSERTS
    sql += `-- ========================================================\n`;
    sql += `-- INSERTS DE DATOS INICIALES\n`;
    sql += `-- ========================================================\n\n`;

    // Users
    data.users.forEach(u => {
      const perms = escapeMySqlLiteral(JSON.stringify(u.permissions || {}));
      const password = escapeMySqlLiteral(u.password || '[REDACTED]');
      sql += `INSERT INTO \`${prefix}users\` (\`id\`, \`username\`, \`name\`, \`email\`, \`password\`, \`role\`, \`role_label\`, \`avatar_color\`, \`status\`, \`permissions\`) VALUES ('${escapeMySqlLiteral(u.id)}', '${escapeMySqlLiteral(u.username)}', '${escapeMySqlLiteral(u.name)}', '${escapeMySqlLiteral(u.email)}', '${password}', '${escapeMySqlLiteral(u.role)}', '${escapeMySqlLiteral(u.roleLabel)}', '${escapeMySqlLiteral(u.avatarColor || 'indigo')}', '${escapeMySqlLiteral(u.status)}', '${perms}');\n`;
    });
    sql += `\n`;

    // Categories
    data.categories.forEach(c => {
      sql += `INSERT INTO \`${prefix}categories\` (\`id\`, \`name\`, \`description\`, \`color\`) VALUES ('${escapeMySqlLiteral(c.id)}', '${escapeMySqlLiteral(c.name)}', '${escapeMySqlLiteral(c.description || '')}', '${escapeMySqlLiteral(c.color || 'blue')}');\n`;
    });
    sql += `\n`;

    // Customers
    data.customers.forEach(cu => {
      sql += `INSERT INTO \`${prefix}customers\` (\`id\`, \`name\`, \`tax_id\`, \`email\`, \`phone\`, \`address\`, \`city\`, \`credit_limit\`, \`payment_terms\`) VALUES ('${escapeMySqlLiteral(cu.id)}', '${escapeMySqlLiteral(cu.name)}', '${escapeMySqlLiteral(cu.taxId)}', '${escapeMySqlLiteral(cu.email || '')}', '${escapeMySqlLiteral(cu.phone || '')}', '${escapeMySqlLiteral(cu.address || '')}', '${escapeMySqlLiteral(cu.city || 'Lima')}', ${Number(cu.creditLimit) || 0}, '${escapeMySqlLiteral(cu.paymentTerms || 'Contado')}');\n`;
    });
    sql += `\n`;

    // Suppliers
    data.suppliers.forEach(s => {
      sql += `INSERT INTO \`${prefix}suppliers\` (\`id\`, \`name\`, \`tax_id\`, \`email\`, \`phone\`, \`address\`, \`contact_person\`, \`payment_terms\`) VALUES ('${escapeMySqlLiteral(s.id)}', '${escapeMySqlLiteral(s.name)}', '${escapeMySqlLiteral(s.taxId)}', '${escapeMySqlLiteral(s.email || '')}', '${escapeMySqlLiteral(s.phone || '')}', '${escapeMySqlLiteral(s.address || '')}', '${escapeMySqlLiteral(s.contactPerson || '')}', '${escapeMySqlLiteral(s.paymentTerms || 'Crédito 30 días')}');\n`;
    });
    sql += `\n`;

    // Products
    data.products.forEach(p => {
      const prodName = escapeMySqlLiteral(p.name);
      const cat = escapeMySqlLiteral(p.category);
      const loc = escapeMySqlLiteral(p.location || 'Almacén Central');
      const supp = escapeMySqlLiteral(p.supplierName || '');
      sql += `INSERT INTO \`${prefix}products\` (\`id\`, \`sku\`, \`barcode\`, \`name\`, \`category\`, \`cost_price\`, \`selling_price\`, \`tax_rate\`, \`stock\`, \`min_stock\`, \`unit\`, \`location\`, \`supplier_name\`, \`status\`) VALUES ('${escapeMySqlLiteral(p.id)}', '${escapeMySqlLiteral(p.sku)}', '${escapeMySqlLiteral(p.barcode || '')}', '${prodName}', '${cat}', ${Number(p.costPrice) || 0}, ${Number(p.sellingPrice) || 0}, ${Number(p.taxRate) || 18}, ${Number(p.stock) || 0}, ${Number(p.minStock) || 0}, '${escapeMySqlLiteral(p.unit || 'UND')}', '${loc}', '${supp}', '${escapeMySqlLiteral(p.status)}');\n`;
    });
    sql += `\n`;

    // Company Settings
    const set = data.settings;
    sql += `INSERT INTO \`${prefix}company_settings\` (\`company_name\`, \`tax_id\`, \`phone\`, \`email\`, \`address\`, \`currency_symbol\`, \`currency_code\`, \`default_tax_rate\`) VALUES ('${escapeMySqlLiteral(set.companyName)}', '${escapeMySqlLiteral(set.taxId)}', '${escapeMySqlLiteral(set.phone)}', '${escapeMySqlLiteral(set.email)}', '${escapeMySqlLiteral(set.address || '')}', '${escapeMySqlLiteral(set.currencySymbol || 'S/.')}', '${escapeMySqlLiteral(set.currencyCode || 'PEN')}', ${Number(set.defaultTaxRate) || 18});\n\n`;

    sql += `SET FOREIGN_KEY_CHECKS = 1;\n`;
    sql += `-- FIN DEL SCRIPT MYSQL NEXUS ERP\n`;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=nexus_erp_mysql_schema_${Date.now()}.sql`);
    res.send(sql);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/system/reset-demo', (req: Request, res: Response) => {
  try {
    const data = redactUserPasswords(db.resetDemoData());
    res.json({ success: true, message: 'Datos de prueba reiniciados con éxito', data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
