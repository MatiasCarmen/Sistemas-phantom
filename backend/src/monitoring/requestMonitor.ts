import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { logger, type LogLevel } from './logger';
import { MONITORING_THRESHOLDS, recordHttpRequest } from './metrics';

export interface MonitoredRequest extends Request {
  requestId?: string;
}

const SAFE_REQUEST_ID = /^[a-zA-Z0-9._-]{8,64}$/;

export function getRequestId(req: Request): string {
  return (req as MonitoredRequest).requestId || 'unknown';
}

export function requestMonitorMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingId = req.header('x-request-id')?.trim();
  const requestId = incomingId && SAFE_REQUEST_ID.test(incomingId) ? incomingId : randomUUID();
  (req as MonitoredRequest).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedNs = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
    const statusCode = res.statusCode;
    const cleanPath = (req.originalUrl || req.url || '/').split('?')[0];

    recordHttpRequest(statusCode, durationMs);

    let level: LogLevel = 'INFO';
    let event = 'http.request.completed';

    if (statusCode >= 500) {
      level = 'ERROR';
      event = 'http.request.server_error';
    } else if (durationMs >= MONITORING_THRESHOLDS.slowRequestErrorMs) {
      level = 'ERROR';
      event = 'http.request.critical_latency';
    } else if (durationMs >= MONITORING_THRESHOLDS.slowRequestWarnMs) {
      level = 'WARN';
      event = 'http.request.slow';
    } else if (statusCode === 401 || statusCode === 403 || statusCode === 429) {
      level = 'WARN';
      event = 'http.request.rejected';
    }

    logger[level.toLowerCase() as 'info' | 'warn' | 'error'](event, {
      requestId,
      method: req.method,
      path: cleanPath,
      statusCode,
      durationMs,
    });
  });

  next();
}
