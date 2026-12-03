import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import apiRoutes from './routes';
import biRoutes from './biRoutes';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler';
import { loginRateLimit } from './loginRateLimit';
import { requestMonitorMiddleware } from './monitoring/requestMonitor';

export function createApp(): Express {
  const app = express();
  const allowedOrigin = process.env.FRONTEND_URL || 'http://localhost:5173';

  // Ocultar firma tecnológica del servidor (OWASP A05 / ZAP 10037)
  app.disable('x-powered-by');

  // Monitoreo operativo HTTP: correlación X-Request-Id, latencia y logs estructurados
  app.use(requestMonitorMiddleware);

  // Cabeceras HTTP de seguridad para todas las respuestas de la API
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    if (req.path.startsWith('/api')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
    }
    next();
  });

  app.use('/api/auth/login', loginRateLimit());

  // Middleware CORS nativo tipado con lista blanca estricta
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestOrigin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (requestOrigin && requestOrigin === allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, X-Request-Id');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Body parsers JSON y URL-encoded
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Endpoints de analítica e integración Power BI (/api/bi)
  app.use('/api/bi', biRoutes);

  // Endpoints RESTful montados bajo /api
  app.use('/api', apiRoutes);

  // Manejo de rutas inexistentes y errores globales
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
