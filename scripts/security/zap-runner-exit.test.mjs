import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Script } from 'node:vm';

const source = readFileSync(new URL('./run-owasp-zap-full.mjs', import.meta.url), 'utf8');
const start = source.indexOf('    const zapStartedAt =');
const end = source.indexOf('  } finally {', start);
const entry = source.indexOf('run().catch(');
assert.ok(start >= 0 && end > start && entry > end, 'La sección de salida del runner debe estar disponible');

const program = new Script(
  'async function run() {\n' + source.slice(start, end) + '\n}\n' + source.slice(entry),
);

const cases = [
  { name: 'propaga un código de salida no cero de ZAP', zapCode: 2, expectedCode: 2 },
  { name: 'registra fallo si ZAP termina por señal', zapCode: null, signal: 'SIGTERM', expectedCode: 1 },
  { name: 'registra fallo si ZAP no puede iniciarse', spawnError: true, expectedCode: 1 },
  { name: 'rechaza informes anteriores a esta ejecución', stale: true, expectedCode: 1 },
  { name: 'rechaza una ejecución sin el informe HTML', missingHtml: true, expectedCode: 1 },
  { name: 'acepta ambos informes de una ejecución exitosa', expectedCode: undefined, expectedReads: 1 },
];

for (const scenario of cases) {
  test(scenario.name, async () => {
    const process = {};
    let reportReads = 0;
    const startedAt = 100;
    await program.runInNewContext({
      process,
      console: { log() {}, error() {} },
      Date: { now: () => startedAt },
      ZAP_BAT: 'zap-simulado',
      zapHomeDir: 'perfil-simulado',
      planPath: 'plan-simulado',
      REPORTS_FINAL_DIR: 'reportes-simulados',
      join,
      spawn() {
        const child = new EventEmitter();
        queueMicrotask(() => {
          if (scenario.spawnError) {
            child.emit('error', new Error('No se pudo iniciar el proceso simulado'));
            return;
          }
          const code = 'zapCode' in scenario ? scenario.zapCode : 0;
          child.emit('close', code, scenario.signal);
        });
        return child;
      },
      statSync(file) {
        if (scenario.missingHtml && file.endsWith('.html')) return undefined;
        return { mtimeMs: scenario.stale ? startedAt - 1 : startedAt + 1 };
      },
      readFileSync() {
        reportReads += 1;
        return '{"site":[]}';
      },
    });
    assert.equal(process.exitCode, scenario.expectedCode);
    assert.equal(reportReads, scenario.expectedReads ?? 0);
  });
}
