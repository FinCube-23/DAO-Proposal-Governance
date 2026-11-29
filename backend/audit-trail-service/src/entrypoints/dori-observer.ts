/**
 * Entry point of the DORI observer as a process of its own:
 *
 *   node -r ts-node/register src/entrypoints/dori-observer.ts      (dev image)
 *   node dist/entrypoints/dori-observer.js                         (prod image)
 *
 * It boots a minimal Nest application context: the database connection and
 * DoriModule, nothing else. No HTTP server, no AMQP, no schedulers, and no
 * OpenTelemetry unless DORI_TRACING=true.
 *
 * Output is JSON lines on stdout: `config` (effective configuration, URLs
 * reduced to scheme and host, git commit, EventKey version), `ready`, one
 * `state_change` per EventKey transition, `stopping` and `stopped` on
 * SIGTERM/SIGINT after the pending writes are flushed. Exit codes: 0 clean
 * stop, 1 runtime failure, 2 invalid configuration.
 */
import { execSync } from 'child_process';
import { NestFactory } from '@nestjs/core';
import { config as loadDotenv } from 'dotenv';
import { DoriService } from '../dori/dori.service';
import { describeConfig, validateDoriEnv } from '../dori/dori.env-schema';
import { EVENT_KEY_DOMAIN } from '../dori/event-key';
import { StateChange } from '../dori/dori.types';
import { createObserverModule } from './dori-observer.module';
import { emitJson, JsonLineLogger } from './json-logger';

function gitCommit(): string {
  const fromEnv = process.env.GIT_COMMIT?.trim();
  if (fromEnv) return fromEnv;
  try {
    return execSync('git rev-parse --short HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    })
      .toString()
      .trim();
  } catch {
    return 'unknown'; // no git in the image and no GIT_COMMIT passed in
  }
}

async function main(): Promise<void> {
  // Same precedence as ConfigModule: real environment first, .env as fallback,
  // so that validation below sees what the application will see.
  loadDotenv({ path: '.env' });

  const { config, tracing, errors } = validateDoriEnv(process.env);
  if (process.env.DORI_ENABLED?.trim().toLowerCase() !== 'true') {
    errors.unshift(
      'DORI_ENABLED must be true for the observer entry point (set it in the observer env file)',
    );
  }
  if (errors.length > 0) {
    emitJson('config_invalid', { errors });
    process.stderr.write(
      `dori-observer: invalid configuration, not starting:\n${errors
        .map((e) => `  - ${e}`)
        .join('\n')}\n`,
    );
    process.exit(2);
  }

  if (tracing) {
    // Loaded only on request: it starts the OpenTelemetry SDK on import.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../tracing');
  }

  emitJson('config', {
    service: 'dori-observer',
    gitCommit: gitCommit(),
    eventKeyVersion: EVENT_KEY_DOMAIN,
    config: describeConfig(config, tracing),
  });

  const logger = new JsonLineLogger();
  const app = await NestFactory.createApplicationContext(
    createObserverModule((change: StateChange) =>
      emitJson('state_change', { ...change }),
    ),
    { logger },
  );
  const service = app.get(DoriService);

  // Idle timers inside the observer are unref'd on purpose; this one keeps the
  // process alive if every socket is down.
  const keepAlive = setInterval(() => undefined, 1 << 30);

  let stopping = false;
  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    emitJson('stopping', { reason });
    let code = exitCode;
    try {
      // onModuleDestroy -> DoriService.stop(): sources stop, then the
      // reconciler waits for every write in flight; the database closes after.
      await app.close();
    } catch (err) {
      code = 1;
      emitJson('error', { where: 'shutdown', message: errorMessage(err) });
    }
    clearInterval(keepAlive);
    emitJson('stopped', { exitCode: code, counters: service.counters() });
    process.exit(code);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('uncaughtException', (err) => {
    emitJson('fatal', {
      kind: 'uncaughtException',
      message: errorMessage(err),
    });
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    emitJson('fatal', {
      kind: 'unhandledRejection',
      message: errorMessage(reason),
    });
    void shutdown('unhandledRejection', 1);
  });

  if (!(await service.ready())) {
    // DoriService already logged why (configuration, missing tables).
    emitJson('not_ready', {
      message:
        'the observer did not start; see the preceding log lines (missing dori_* tables? run the migration)',
    });
    await shutdown('not_ready', 1);
    return;
  }
  emitJson('ready', { q: config.q, sources: config.sources });
}

function errorMessage(err: unknown): string {
  return String((err as { message?: unknown })?.message ?? err).slice(0, 300);
}

main().catch((err) => {
  emitJson('fatal', { kind: 'startup', message: errorMessage(err) });
  process.exit(1);
});
