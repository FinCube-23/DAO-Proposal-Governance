import { LoggerService } from '@nestjs/common';

type Fields = Record<string, unknown>;

/** Writes one JSON object per line on stdout. */
export function emitJson(event: string, fields: Fields = {}): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    event,
    ...fields,
  });
  process.stdout.write(line + '\n');
}

/**
 * Nest logger that keeps stdout machine-readable: every message becomes one
 * JSON line (`event: "log"`), so the whole observer output can be piped
 * through jq.
 */
export class JsonLineLogger implements LoggerService {
  log(message: unknown, ...rest: unknown[]): void {
    this.write('info', message, rest);
  }
  error(message: unknown, ...rest: unknown[]): void {
    this.write('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]): void {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]): void {
    this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]): void {
    this.write('verbose', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]): void {
    this.write('fatal', message, rest);
  }

  private write(level: string, message: unknown, rest: unknown[]): void {
    // Nest passes the context as the last string argument; an error() with a
    // stack passes it before the context.
    const strings = rest.filter((r): r is string => typeof r === 'string');
    const context =
      strings.length > 0 ? strings[strings.length - 1] : undefined;
    emitJson('log', {
      level,
      context,
      message: typeof message === 'string' ? message : safeString(message),
    });
  }
}

function safeString(value: unknown): string {
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
