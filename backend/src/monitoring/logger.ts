import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface OperationalLogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  event: string;
  requestId?: string;
  method?: string;
  path?: string;
  statusCode?: number;
  durationMs?: number;
  message?: string;
  metadata?: Record<string, unknown>;
}

export interface LoggerConfig {
  level: LogLevel;
  logDir: string;
  fileName: string;
  maxBytes: number;
  maxFiles: number;
  enableConsole: boolean;
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

const SENSITIVE_KEY_PATTERN =
  /password|passwd|pwd|token|authorization|x-api-key|apikey|api_key|secret|credential|cookie|jwt|session|email|phone|telefono|taxid|ruc|dni|address|direccion/i;

const SENSITIVE_STRING_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /Bearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: 'Bearer [REDACTADO]' },
  { regex: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacement: '[JWT_REDACTADO]' },
  { regex: /scrypt\$[a-f0-9]+\$[a-f0-9]+/gi, replacement: '[HASH_REDACTADO]' },
  { regex: /mongodb(\+srv)?:\/\/[^\s"']+/gi, replacement: '[MONGODB_URI_REDACTADA]' },
];

function parseLogLevel(raw?: string): LogLevel {
  const normalized = (raw || 'INFO').trim().toUpperCase();
  if (normalized === 'WARN' || normalized === 'ERROR') {
    return normalized;
  }
  return 'INFO';
}

function defaultLogDir(): string {
  if (process.env.LOG_DIR?.trim()) {
    return resolve(process.env.LOG_DIR.trim());
  }
  const cwd = process.cwd();
  if (existsSync(join(cwd, 'backend', 'src'))) {
    return resolve(cwd, 'backend', 'logs');
  }
  return resolve(cwd, 'logs');
}

let config: LoggerConfig = {
  level: parseLogLevel(process.env.LOG_LEVEL),
  logDir: defaultLogDir(),
  fileName: process.env.LOG_FILE_NAME?.trim() || 'phantom-erp.log',
  maxBytes: Math.max(1024, Number(process.env.LOG_MAX_BYTES) || 5 * 1024 * 1024),
  maxFiles: Math.max(1, Number(process.env.LOG_MAX_FILES) || 5),
  enableConsole: process.env.LOG_CONSOLE !== 'false' && process.env.NODE_ENV !== 'test',
};

export function getLoggerConfig(): LoggerConfig {
  return { ...config };
}

export function configureLogger(overrides: Partial<LoggerConfig>): LoggerConfig {
  config = {
    ...config,
    ...overrides,
    maxBytes: Math.max(256, overrides.maxBytes ?? config.maxBytes),
    maxFiles: Math.max(1, overrides.maxFiles ?? config.maxFiles),
  };
  return getLoggerConfig();
}

export function sanitizeString(input: string): string {
  let result = input;
  for (const { regex, replacement } of SENSITIVE_STRING_PATTERNS) {
    result = result.replace(regex, replacement);
  }
  return result;
}

export function sanitizeLogData(value: unknown, depth = 0): unknown {
  if (depth > 5) {
    return '[PROFUNDIDAD_MAXIMA]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeLogData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        clean[key] = '[REDACTADO]';
      } else {
        clean[key] = sanitizeLogData(nested, depth + 1);
      }
    }
    return clean;
  }
  return String(value);
}

export function getActiveLogFilePath(): string {
  return join(config.logDir, config.fileName);
}

function rotateLogsIfNeeded(activeFile: string, incomingBytes: number): void {
  if (!existsSync(activeFile)) {
    return;
  }
  const currentSize = statSync(activeFile).size;
  if (currentSize + incomingBytes <= config.maxBytes) {
    return;
  }

  for (let i = config.maxFiles; i >= 1; i -= 1) {
    const source = i === 1 ? activeFile : `${activeFile}.${i - 1}`;
    const target = `${activeFile}.${i}`;
    if (!existsSync(source)) {
      continue;
    }
    if (i === config.maxFiles && existsSync(target)) {
      unlinkSync(target);
    }
    renameSync(source, target);
  }
}

export function logEvent(
  level: LogLevel,
  event: string,
  details: Omit<OperationalLogEntry, 'timestamp' | 'level' | 'service' | 'event'> = {}
): OperationalLogEntry | null {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[config.level]) {
    return null;
  }

  const entry: OperationalLogEntry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'phantom-erp-backend',
    event,
    ...(details.requestId ? { requestId: details.requestId } : {}),
    ...(details.method ? { method: details.method } : {}),
    ...(details.path ? { path: sanitizeString(details.path.split('?')[0]) } : {}),
    ...(details.statusCode !== undefined ? { statusCode: details.statusCode } : {}),
    ...(details.durationMs !== undefined ? { durationMs: Number(details.durationMs.toFixed(2)) } : {}),
    ...(details.message ? { message: sanitizeString(details.message) } : {}),
    ...(details.metadata
      ? { metadata: sanitizeLogData(details.metadata) as Record<string, unknown> }
      : {}),
  };

  const line = `${JSON.stringify(entry)}\n`;

  try {
    mkdirSync(config.logDir, { recursive: true });
    const activeFile = getActiveLogFilePath();
    rotateLogsIfNeeded(activeFile, Buffer.byteLength(line, 'utf8'));
    appendFileSync(activeFile, line, 'utf8');
  } catch (writeError) {
    console.error('[Monitoring-Logger] Error escribiendo log operativo:', writeError);
  }

  if (config.enableConsole) {
    if (level === 'ERROR') {
      console.error(line.trim());
    } else if (level === 'WARN') {
      console.warn(line.trim());
    } else {
      console.log(line.trim());
    }
  }

  return entry;
}

export const logger = {
  info: (
    event: string,
    details?: Omit<OperationalLogEntry, 'timestamp' | 'level' | 'service' | 'event'>
  ) => logEvent('INFO', event, details),
  warn: (
    event: string,
    details?: Omit<OperationalLogEntry, 'timestamp' | 'level' | 'service' | 'event'>
  ) => logEvent('WARN', event, details),
  error: (
    event: string,
    details?: Omit<OperationalLogEntry, 'timestamp' | 'level' | 'service' | 'event'>
  ) => logEvent('ERROR', event, details),
};

export function readOperationalLogs(options: {
  level?: LogLevel;
  event?: string;
  requestId?: string;
  limit?: number;
} = {}): {
  entries: OperationalLogEntry[];
  totalReturned: number;
  activeFile: string;
  rotatedFiles: string[];
} {
  const limit = Math.min(200, Math.max(1, options.limit || 50));
  const activeFile = getActiveLogFilePath();
  const rotatedFiles: string[] = [];
  for (let i = 1; i <= config.maxFiles; i += 1) {
    const candidate = `${activeFile}.${i}`;
    if (existsSync(candidate)) {
      rotatedFiles.push(`${config.fileName}.${i}`);
    }
  }

  const filesToRead = [activeFile, ...rotatedFiles.map((f) => join(config.logDir, f))];
  const collected: OperationalLogEntry[] = [];

  for (const file of filesToRead) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as OperationalLogEntry;
        if (options.level && parsed.level !== options.level) continue;
        if (options.event && !parsed.event.toLowerCase().includes(options.event.toLowerCase())) continue;
        if (options.requestId && parsed.requestId !== options.requestId) continue;
        collected.push(parsed);
        if (collected.length >= limit) {
          return {
            entries: collected,
            totalReturned: collected.length,
            activeFile: config.fileName,
            rotatedFiles,
          };
        }
      } catch {
        // Ignorar líneas malformadas
      }
    }
  }

  return {
    entries: collected,
    totalReturned: collected.length,
    activeFile: config.fileName,
    rotatedFiles,
  };
}
