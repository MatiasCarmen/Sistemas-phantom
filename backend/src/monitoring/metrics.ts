import { logger } from './logger';

export const MONITORING_THRESHOLDS = {
  slowRequestWarnMs: 500,
  slowRequestErrorMs: 1500,
  errorRate5xxWarnPercent: 2,
  errorRate5xxErrorPercent: 5,
  minRequestsForErrorRate: 10,
  authFailureBurstCount: 5,
  accessDeniedBurstCount: 5,
  rateLimitBurstCount: 3,
  burstWindowMs: 5 * 60 * 1000,
} as const;

export interface OperationalAlert {
  code: string;
  severity: 'WARN' | 'ERROR';
  metric: string;
  currentValue: number | string;
  threshold: number | string;
  message: string;
  detectedAt: string;
}

export interface AlertTransitionEvent {
  code: string;
  severity: 'WARN' | 'ERROR' | 'INFO';
  state: 'TRIGGERED' | 'RESOLVED';
  message: string;
  timestamp: string;
}

export interface OperationalMetricsSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  availabilityStatus: 'OPERATIONAL' | 'DEGRADED' | 'CRITICAL';
  availability: {
    observedAvailabilityPercent: number;
    totalProbes: number;
    successfulProbes: number;
    failedProbes: number;
    downtimeEventsCount: number;
    lastDowntimeAt: string | null;
    lastRecoveryAt: string | null;
  };
  http: {
    totalRequests: number;
    byStatusClass: {
      '2xx': number;
      '3xx': number;
      '4xx': number;
      '5xx': number;
    };
    errorRate5xxPercent: number;
    errorRate4xxPercent: number;
    avgResponseTimeMs: number;
    p95ResponseTimeMs: number;
    maxResponseTimeMs: number;
    slowRequestsCount: number;
  };
  security: {
    authSuccessCount: number;
    authFailureCount: number;
    authFailuresInWindow: number;
    accessDeniedCount: number;
    accessDeniedInWindow: number;
    rateLimitedCount: number;
    rateLimitedInWindow: number;
  };
  database: {
    connected: boolean;
    lastPingMs: number | null;
    errorCount: number;
  };
  operations: {
    salesCreated: number;
    salesCancelled: number;
    stockAdjustments: number;
    transfersCreated: number;
    purchaseOrdersReceived: number;
    userChanges: number;
  };
  thresholds: typeof MONITORING_THRESHOLDS;
  activeAlerts: OperationalAlert[];
  recentAlertEvents: AlertTransitionEvent[];
}

const MAX_LATENCY_SAMPLES = 500;

let startedAt = new Date().toISOString();
let startedAtMs = Date.now();
let totalRequests = 0;
let status2xx = 0;
let status3xx = 0;
let status4xx = 0;
let status5xx = 0;
let slowRequestsCount = 0;
let totalDurationMs = 0;
let maxResponseTimeMs = 0;
let latencySamples: number[] = [];

let authSuccessCount = 0;
let authFailureCount = 0;
let accessDeniedCount = 0;
let rateLimitedCount = 0;

let authFailureTimestamps: number[] = [];
let accessDeniedTimestamps: number[] = [];
let rateLimitTimestamps: number[] = [];

let dbConnected = false;
let dbLastPingMs: number | null = null;
let dbErrorCount = 0;
let totalDbProbes = 0;
let successfulDbProbes = 0;
let failedDbProbes = 0;
let downtimeEventsCount = 0;
let lastDowntimeAt: string | null = null;
let lastRecoveryAt: string | null = null;

let salesCreated = 0;
let salesCancelled = 0;
let stockAdjustments = 0;
let transfersCreated = 0;
let purchaseOrdersReceived = 0;
let userChanges = 0;

const alertTimestamps = new Map<string, string>();
let recentAlertEvents: AlertTransitionEvent[] = [];
const MAX_ALERT_HISTORY = 50;

function recordAlertTransition(event: AlertTransitionEvent): void {
  recentAlertEvents.unshift(event);
  if (recentAlertEvents.length > MAX_ALERT_HISTORY) {
    recentAlertEvents = recentAlertEvents.slice(0, MAX_ALERT_HISTORY);
  }
}

function pruneWindow(timestamps: number[], now = Date.now()): number[] {
  const cutoff = now - MONITORING_THRESHOLDS.burstWindowMs;
  return timestamps.filter((ts) => ts >= cutoff);
}

function calculatePercentile(samples: number[], percentile: number): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((percentile / 100) * sorted.length) - 1);
  return Number(sorted[index].toFixed(2));
}

export function resetMetrics(): void {
  startedAt = new Date().toISOString();
  startedAtMs = Date.now();
  totalRequests = 0;
  status2xx = 0;
  status3xx = 0;
  status4xx = 0;
  status5xx = 0;
  slowRequestsCount = 0;
  totalDurationMs = 0;
  maxResponseTimeMs = 0;
  latencySamples = [];
  authSuccessCount = 0;
  authFailureCount = 0;
  accessDeniedCount = 0;
  rateLimitedCount = 0;
  authFailureTimestamps = [];
  accessDeniedTimestamps = [];
  rateLimitTimestamps = [];
  dbLastPingMs = null;
  dbErrorCount = 0;
  totalDbProbes = 0;
  successfulDbProbes = 0;
  failedDbProbes = 0;
  downtimeEventsCount = 0;
  lastDowntimeAt = null;
  lastRecoveryAt = null;
  salesCreated = 0;
  salesCancelled = 0;
  stockAdjustments = 0;
  transfersCreated = 0;
  purchaseOrdersReceived = 0;
  userChanges = 0;
  alertTimestamps.clear();
  recentAlertEvents = [];
}

export function recordHttpRequest(statusCode: number, durationMs: number): void {
  totalRequests += 1;
  totalDurationMs += durationMs;
  if (durationMs > maxResponseTimeMs) {
    maxResponseTimeMs = durationMs;
  }
  latencySamples.push(durationMs);
  if (latencySamples.length > MAX_LATENCY_SAMPLES) {
    latencySamples.shift();
  }
  if (durationMs >= MONITORING_THRESHOLDS.slowRequestWarnMs) {
    slowRequestsCount += 1;
  }

  if (statusCode >= 500) status5xx += 1;
  else if (statusCode >= 400) status4xx += 1;
  else if (statusCode >= 300) status3xx += 1;
  else status2xx += 1;
}

export function recordAuthEvent(outcome: 'success' | 'failure' | 'rate_limited', requestId?: string): void {
  const now = Date.now();
  if (outcome === 'success') {
    authSuccessCount += 1;
    return;
  }
  if (outcome === 'failure') {
    authFailureCount += 1;
    authFailureTimestamps = pruneWindow([...authFailureTimestamps, now], now);
    if (authFailureTimestamps.length === MONITORING_THRESHOLDS.authFailureBurstCount) {
      logger.warn('monitoring.threshold.auth_failure_burst', {
        requestId,
        message: 'Umbral alcanzado: múltiples fallos de autenticación en ventana de 5 minutos',
        metadata: {
          countInWindow: authFailureTimestamps.length,
          threshold: MONITORING_THRESHOLDS.authFailureBurstCount,
        },
      });
    }
    return;
  }
  rateLimitedCount += 1;
  rateLimitTimestamps = pruneWindow([...rateLimitTimestamps, now], now);
  if (rateLimitTimestamps.length === MONITORING_THRESHOLDS.rateLimitBurstCount) {
    logger.warn('monitoring.threshold.rate_limit_burst', {
      requestId,
      message: 'Umbral alcanzado: múltiples bloqueos HTTP 429 en login',
      metadata: {
        countInWindow: rateLimitTimestamps.length,
        threshold: MONITORING_THRESHOLDS.rateLimitBurstCount,
      },
    });
  }
}

export function recordAccessDenied(requestId?: string, path?: string, requiredPermission?: string): void {
  const now = Date.now();
  accessDeniedCount += 1;
  accessDeniedTimestamps = pruneWindow([...accessDeniedTimestamps, now], now);
  if (accessDeniedTimestamps.length === MONITORING_THRESHOLDS.accessDeniedBurstCount) {
    logger.warn('monitoring.threshold.access_denied_burst', {
      requestId,
      path,
      message: 'Umbral alcanzado: múltiples intentos de acceso denegado (HTTP 403)',
      metadata: {
        countInWindow: accessDeniedTimestamps.length,
        threshold: MONITORING_THRESHOLDS.accessDeniedBurstCount,
        lastRequiredPermission: requiredPermission,
      },
    });
  }
}

export function recordDatabaseState(connected: boolean, pingMs?: number | null, isError = false): void {
  const wasConnected = dbConnected;
  const nowIso = new Date().toISOString();
  dbConnected = connected;
  totalDbProbes += 1;
  if (connected) {
    successfulDbProbes += 1;
    if (!wasConnected && totalDbProbes > 1) {
      lastRecoveryAt = nowIso;
      recordAlertTransition({
        code: 'DB_DISCONNECTED',
        severity: 'INFO',
        state: 'RESOLVED',
        message: 'Conexión con MongoDB recuperada; alerta DB_DISCONNECTED resuelta.',
        timestamp: nowIso,
      });
      logger.info('monitoring.alert.resolved', {
        message: 'Alerta DB_DISCONNECTED resuelta tras recuperación de MongoDB',
        metadata: { code: 'DB_DISCONNECTED', recoveredAt: nowIso },
      });
    }
  } else {
    failedDbProbes += 1;
    if (wasConnected) {
      downtimeEventsCount += 1;
      lastDowntimeAt = nowIso;
      recordAlertTransition({
        code: 'DB_DISCONNECTED',
        severity: 'ERROR',
        state: 'TRIGGERED',
        message: 'Conexión con MongoDB perdida; servicio degradado.',
        timestamp: nowIso,
      });
      logger.error('monitoring.alert.triggered', {
        message: 'Alerta crítica DB_DISCONNECTED activada por caída de MongoDB',
        metadata: { code: 'DB_DISCONNECTED', detectedAt: nowIso },
      });
    }
  }
  if (pingMs !== undefined) {
    dbLastPingMs = pingMs === null ? null : Number(pingMs.toFixed(2));
  }
  if (isError) {
    dbErrorCount += 1;
  }
}

export function recordBusinessOperation(
  op: 'sale_created' | 'sale_cancelled' | 'stock_adjusted' | 'transfer_created' | 'po_received' | 'user_change'
): void {
  switch (op) {
    case 'sale_created':
      salesCreated += 1;
      break;
    case 'sale_cancelled':
      salesCancelled += 1;
      break;
    case 'stock_adjusted':
      stockAdjustments += 1;
      break;
    case 'transfer_created':
      transfersCreated += 1;
      break;
    case 'po_received':
      purchaseOrdersReceived += 1;
      break;
    case 'user_change':
      userChanges += 1;
      break;
  }
}

export function getOperationalMetrics(currentDbConnected?: boolean): OperationalMetricsSnapshot {
  const now = Date.now();
  const isDbUp = currentDbConnected !== undefined ? currentDbConnected : dbConnected;
  authFailureTimestamps = pruneWindow(authFailureTimestamps, now);
  accessDeniedTimestamps = pruneWindow(accessDeniedTimestamps, now);
  rateLimitTimestamps = pruneWindow(rateLimitTimestamps, now);

  const errorRate5xxPercent =
    totalRequests > 0 ? Number(((status5xx / totalRequests) * 100).toFixed(2)) : 0;
  const errorRate4xxPercent =
    totalRequests > 0 ? Number(((status4xx / totalRequests) * 100).toFixed(2)) : 0;
  const avgResponseTimeMs =
    totalRequests > 0 ? Number((totalDurationMs / totalRequests).toFixed(2)) : 0;
  const p95ResponseTimeMs = calculatePercentile(latencySamples, 95);

  const activeAlerts: OperationalAlert[] = [];
  const registerAlert = (alert: Omit<OperationalAlert, 'detectedAt'>) => {
    const existing = alertTimestamps.get(alert.code) || new Date(now).toISOString();
    alertTimestamps.set(alert.code, existing);
    activeAlerts.push({ ...alert, detectedAt: existing });
  };

  if (!isDbUp) {
    registerAlert({
      code: 'DB_DISCONNECTED',
      severity: 'ERROR',
      metric: 'database.connected',
      currentValue: 'false',
      threshold: 'true',
      message: 'Conexión con MongoDB no disponible; servicio degradado.',
    });
  } else {
    alertTimestamps.delete('DB_DISCONNECTED');
  }

  if (
    totalRequests >= MONITORING_THRESHOLDS.minRequestsForErrorRate &&
    errorRate5xxPercent >= MONITORING_THRESHOLDS.errorRate5xxErrorPercent
  ) {
    registerAlert({
      code: 'HIGH_5XX_ERROR_RATE',
      severity: 'ERROR',
      metric: 'http.errorRate5xxPercent',
      currentValue: errorRate5xxPercent,
      threshold: MONITORING_THRESHOLDS.errorRate5xxErrorPercent,
      message: `Tasa de errores HTTP 5xx (${errorRate5xxPercent}%) supera el umbral crítico (${MONITORING_THRESHOLDS.errorRate5xxErrorPercent}%).`,
    });
  } else if (
    totalRequests >= MONITORING_THRESHOLDS.minRequestsForErrorRate &&
    errorRate5xxPercent >= MONITORING_THRESHOLDS.errorRate5xxWarnPercent
  ) {
    registerAlert({
      code: 'ELEVATED_5XX_ERROR_RATE',
      severity: 'WARN',
      metric: 'http.errorRate5xxPercent',
      currentValue: errorRate5xxPercent,
      threshold: MONITORING_THRESHOLDS.errorRate5xxWarnPercent,
      message: `Tasa de errores HTTP 5xx (${errorRate5xxPercent}%) supera el umbral preventivo (${MONITORING_THRESHOLDS.errorRate5xxWarnPercent}%).`,
    });
  } else {
    alertTimestamps.delete('HIGH_5XX_ERROR_RATE');
    alertTimestamps.delete('ELEVATED_5XX_ERROR_RATE');
  }

  if (p95ResponseTimeMs >= MONITORING_THRESHOLDS.slowRequestErrorMs) {
    registerAlert({
      code: 'HIGH_LATENCY_P95',
      severity: 'ERROR',
      metric: 'http.p95ResponseTimeMs',
      currentValue: p95ResponseTimeMs,
      threshold: MONITORING_THRESHOLDS.slowRequestErrorMs,
      message: `Latencia p95 (${p95ResponseTimeMs} ms) supera el umbral crítico (${MONITORING_THRESHOLDS.slowRequestErrorMs} ms).`,
    });
  } else if (p95ResponseTimeMs >= MONITORING_THRESHOLDS.slowRequestWarnMs) {
    registerAlert({
      code: 'ELEVATED_LATENCY_P95',
      severity: 'WARN',
      metric: 'http.p95ResponseTimeMs',
      currentValue: p95ResponseTimeMs,
      threshold: MONITORING_THRESHOLDS.slowRequestWarnMs,
      message: `Latencia p95 (${p95ResponseTimeMs} ms) supera el umbral preventivo (${MONITORING_THRESHOLDS.slowRequestWarnMs} ms).`,
    });
  } else {
    alertTimestamps.delete('HIGH_LATENCY_P95');
    alertTimestamps.delete('ELEVATED_LATENCY_P95');
  }

  if (authFailureTimestamps.length >= MONITORING_THRESHOLDS.authFailureBurstCount) {
    registerAlert({
      code: 'AUTH_FAILURE_BURST',
      severity: 'WARN',
      metric: 'security.authFailuresInWindow',
      currentValue: authFailureTimestamps.length,
      threshold: MONITORING_THRESHOLDS.authFailureBurstCount,
      message: `${authFailureTimestamps.length} fallos de autenticación en los últimos 5 minutos.`,
    });
  } else {
    alertTimestamps.delete('AUTH_FAILURE_BURST');
  }

  if (accessDeniedTimestamps.length >= MONITORING_THRESHOLDS.accessDeniedBurstCount) {
    registerAlert({
      code: 'ACCESS_DENIED_BURST',
      severity: 'WARN',
      metric: 'security.accessDeniedInWindow',
      currentValue: accessDeniedTimestamps.length,
      threshold: MONITORING_THRESHOLDS.accessDeniedBurstCount,
      message: `${accessDeniedTimestamps.length} rechazos HTTP 403 en los últimos 5 minutos.`,
    });
  } else {
    alertTimestamps.delete('ACCESS_DENIED_BURST');
  }

  if (rateLimitTimestamps.length >= MONITORING_THRESHOLDS.rateLimitBurstCount) {
    registerAlert({
      code: 'LOGIN_RATE_LIMIT_BURST',
      severity: 'WARN',
      metric: 'security.rateLimitedInWindow',
      currentValue: rateLimitTimestamps.length,
      threshold: MONITORING_THRESHOLDS.rateLimitBurstCount,
      message: `${rateLimitTimestamps.length} bloqueos HTTP 429 en login en los últimos 5 minutos.`,
    });
  } else {
    alertTimestamps.delete('LOGIN_RATE_LIMIT_BURST');
  }

  const hasErrorAlert = activeAlerts.some((alert) => alert.severity === 'ERROR');
  const hasWarnAlert = activeAlerts.some((alert) => alert.severity === 'WARN');
  const availabilityStatus = !isDbUp || hasErrorAlert ? 'CRITICAL' : hasWarnAlert ? 'DEGRADED' : 'OPERATIONAL';
  const observedAvailabilityPercent = totalDbProbes > 0
    ? Number(((successfulDbProbes / totalDbProbes) * 100).toFixed(2))
    : (isDbUp ? 100 : 0);

  return {
    startedAt,
    uptimeSeconds: Math.floor((now - startedAtMs) / 1000),
    availabilityStatus,
    availability: {
      observedAvailabilityPercent,
      totalProbes: totalDbProbes,
      successfulProbes: successfulDbProbes,
      failedProbes: failedDbProbes,
      downtimeEventsCount,
      lastDowntimeAt,
      lastRecoveryAt,
    },
    http: {
      totalRequests,
      byStatusClass: {
        '2xx': status2xx,
        '3xx': status3xx,
        '4xx': status4xx,
        '5xx': status5xx,
      },
      errorRate5xxPercent,
      errorRate4xxPercent,
      avgResponseTimeMs,
      p95ResponseTimeMs,
      maxResponseTimeMs: Number(maxResponseTimeMs.toFixed(2)),
      slowRequestsCount,
    },
    security: {
      authSuccessCount,
      authFailureCount,
      authFailuresInWindow: authFailureTimestamps.length,
      accessDeniedCount,
      accessDeniedInWindow: accessDeniedTimestamps.length,
      rateLimitedCount,
      rateLimitedInWindow: rateLimitTimestamps.length,
    },
    database: {
      connected: isDbUp,
      lastPingMs: dbLastPingMs,
      errorCount: dbErrorCount,
    },
    operations: {
      salesCreated,
      salesCancelled,
      stockAdjustments,
      transfersCreated,
      purchaseOrdersReceived,
      userChanges,
    },
    thresholds: MONITORING_THRESHOLDS,
    activeAlerts,
    recentAlertEvents: [...recentAlertEvents],
  };
}
