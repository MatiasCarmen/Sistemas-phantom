import type { Request, Response, NextFunction } from 'express';

export interface HttpError extends Error {
  statusCode?: number;
}

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({
    success: false,
    error: 'Ruta no encontrada',
  });
}

export function errorHandler(
  err: HttpError,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  const isSyntaxError = err instanceof SyntaxError && 'body' in err;
  const statusCode = isSyntaxError
    ? 400
    : err.statusCode && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  const internalMessage = err.message || 'Error interno del servidor';
  console.error(`[ERP-Backend Error] ${statusCode}: ${internalMessage}`);

  const clientMessage = isSyntaxError
    ? 'Cuerpo JSON malformado'
    : statusCode >= 500
      ? 'Error interno del servidor'
      : internalMessage;

  res.status(statusCode).json({
    success: false,
    error: clientMessage,
  });
}
