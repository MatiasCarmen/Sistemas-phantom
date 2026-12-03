import { createApp } from '../../backend/src/app';
import { db } from '../../backend/src/dataStore';
import { assertSecurityConfig } from '../../backend/src/security';

async function main() {
  const uri = process.env.MONGODB_URI ?? '';
  const database = process.env.MONGODB_DATABASE ?? '';
  if (!/^mongodb:\/\/127\.0\.0\.1:37\d{3}$/.test(uri) ||
      !/^phantom_(?:lab|recovery)_[a-f0-9]{12}$/.test(database)) {
    throw new Error('El servidor de ensayo requiere una base local aislada.');
  }
  assertSecurityConfig();
  await db.initialize();
  createApp().listen(Number(process.env.PORT), '127.0.0.1');
}

main().catch(() => { process.exitCode = 1; });
