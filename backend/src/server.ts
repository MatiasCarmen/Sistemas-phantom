import 'dotenv/config';
import { createApp } from './app';
import { db } from './dataStore';
import { assertSecurityConfig } from './security';
import { getConfiguredDatabaseName, pingMongoDatabase } from './mongo';
import { logger } from './monitoring/logger';

async function startServer() {
  assertSecurityConfig();
  await db.initialize();

  const app = createApp();
  const PORT = Number(process.env.PORT || 3000);
  const probeIntervalMs = Math.max(5000, Number(process.env.HEALTH_CHECK_INTERVAL_MS) || 30000);

  // Sonda periódica proactiva para detectar caída de MongoDB sin esperar consultas manuales
  const healthProbe = setInterval(() => {
    void pingMongoDatabase();
  }, probeIntervalMs);
  healthProbe.unref();

  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info('system.server.started', {
      message: 'Servidor Phantom ERP inicializado',
      metadata: { port: PORT, database: getConfiguredDatabaseName(), healthProbeIntervalMs: probeIntervalMs },
    });
  });

  const shutdown = (signal: string) => {
    clearInterval(healthProbe);
    logger.info('system.server.shutdown', {
      message: 'Apagado controlado del servidor',
      metadata: { signal },
    });
    server.close(() => {
      void db.close();
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error('system.server.startup_error', {
    message: `Error crítico al iniciar el servidor: ${message}`,
  });
  process.exit(1);
});
