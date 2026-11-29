import { DoriConfig, loadDoriConfig, redactUrl } from './dori.config';

/**
 * Schema of every DORI_* setting. loadDoriConfig knows how to parse and
 * range-check each value; this table adds what it cannot see by itself:
 *
 *  - the closed list of names (a typo such as DORI_HOLD_MS_ is an error, not a
 *    silently ignored default),
 *  - the shape of each value (URL scheme per variable),
 *
 * URL settings are secrets in practice (API keys travel in the path), so
 * describeConfig prints them as scheme and host only.
 *
 * The observer entry point runs validateDoriEnv before it boots anything. The
 * audit-trail service does not use it: there a bad configuration only keeps
 * the observer down.
 */
export type DoriSettingKind =
  | 'bool'
  | 'int'
  | 'string'
  | 'list'
  | 'address'
  | 'topic'
  | 'http-url'
  | 'ws-url';

export interface DoriSetting {
  kind: DoriSettingKind;
}

export const DORI_ENV_SCHEMA: Record<string, DoriSetting> = {
  DORI_ENABLED: { kind: 'bool' },
  DORI_TRACING: { kind: 'bool' },
  DORI_Q: { kind: 'int' },
  DORI_CHAIN_ID: { kind: 'int' },
  DORI_CONTRACT_ADDRESS: { kind: 'address' },
  DORI_TOPIC0: { kind: 'topic' },
  DORI_PROPOSAL_TYPE: { kind: 'int' },
  DORI_SOURCES: { kind: 'list' },
  DORI_WS_URL: { kind: 'ws-url' },
  DORI_RPC_URL: { kind: 'http-url' },
  DORI_HEAD_RPC_URL: { kind: 'http-url' },
  DORI_CANONICAL_RPC_URL: { kind: 'http-url' },
  DORI_SUBGRAPH_URL: { kind: 'http-url' },
  DORI_HEAD_POLL_MS: { kind: 'int' },
  DORI_REQUEST_TIMEOUT_MS: { kind: 'int' },
  DORI_WS_BOUND_BY_HEAD: { kind: 'bool' },
  DORI_WS_RECONNECT_MIN_MS: { kind: 'int' },
  DORI_WS_RECONNECT_MAX_MS: { kind: 'int' },
  DORI_WS_STALL_MS: { kind: 'int' },
  DORI_BACKFILL_FROM_BLOCK: { kind: 'int' },
  DORI_BACKFILL_TO_BLOCK: { kind: 'int' },
  DORI_BACKFILL_MAX_RANGE: { kind: 'int' },
  DORI_BACKFILL_INTERVAL_MS: { kind: 'int' },
  DORI_BACKFILL_CONFIRMATIONS: { kind: 'int' },
  DORI_SUBGRAPH_POLL_MS: { kind: 'int' },
  DORI_SUBGRAPH_PAGE_SIZE: { kind: 'int' },
  DORI_HOLD_MS: { kind: 'int' },
  DORI_CANONICAL_MAX_ATTEMPTS: { kind: 'int' },
  DORI_CANONICAL_BACKOFF_MS: { kind: 'int' },
  DORI_UNRESOLVED_RETRY_MS: { kind: 'int' },
  DORI_SWEEP_MS: { kind: 'int' },
};

type Env = Record<string, string | undefined>;

export interface ValidatedDoriEnv {
  config: DoriConfig;
  /** DORI_TRACING: OpenTelemetry in the observer process (default false). */
  tracing: boolean;
  errors: string[];
}

/**
 * Validates every DORI_* setting in `env`. Never throws: every problem is
 * returned, so the caller can print all of them at once.
 */
export function validateDoriEnv(env: Env = process.env): ValidatedDoriEnv {
  const errors: string[] = [];

  for (const name of Object.keys(env)) {
    if (!name.startsWith('DORI_') || name in DORI_ENV_SCHEMA) continue;
    const near = nearestName(name);
    errors.push(
      `${name} is not a DORI setting` +
        (near ? ` (did you mean ${near}?)` : ''),
    );
  }

  for (const [name, setting] of Object.entries(DORI_ENV_SCHEMA)) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const problem = shapeProblem(setting.kind, raw);
    if (problem) errors.push(`${name} ${problem}`);
  }

  const tracing = env.DORI_TRACING?.trim().toLowerCase() === 'true';

  const loaded = loadDoriConfig(env);
  for (const e of loaded.errors) {
    if (!errors.includes(e)) errors.push(e);
  }
  return { config: loaded.config, tracing, errors };
}

function shapeProblem(kind: DoriSettingKind, value: string): string | null {
  switch (kind) {
    case 'http-url':
      return urlProblem(value, ['http:', 'https:']);
    case 'ws-url':
      return urlProblem(value, ['ws:', 'wss:']);
    case 'bool':
      return /^(true|false)$/i.test(value) ? null : 'must be true or false';
    case 'address':
      return /^0x[0-9a-fA-F]{40}$/.test(value)
        ? null
        : 'must be a 20-byte hex address (0x + 40 hex digits)';
    case 'topic':
      return /^0x[0-9a-fA-F]{64}$/.test(value)
        ? null
        : 'must be a 32-byte hex topic (0x + 64 hex digits)';
    default:
      return null; // int, list, string: parsed and range-checked by loadDoriConfig
  }
}

function urlProblem(value: string, protocols: string[]): string | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return 'must be a valid URL';
  }
  if (!protocols.includes(u.protocol)) {
    return `must use ${protocols.map((p) => p.replace(':', '://')).join(' or ')}`;
  }
  return u.hostname ? null : 'must have a host';
}

function nearestName(name: string): string | null {
  let best: string | null = null;
  let bestDistance = 3; // accept at most two edits
  for (const known of Object.keys(DORI_ENV_SCHEMA)) {
    const d = editDistance(name, known);
    if (d < bestDistance) {
      best = known;
      bestDistance = d;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return row[b.length];
}

/**
 * The effective configuration as printed at start: every URL reduced to
 * scheme and host (RPC and subgraph URLs carry API keys in their path).
 */
export function describeConfig(
  config: DoriConfig,
  tracing: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    out[key] = key.endsWith('Url') ? redactUrl(value as string | null) : value;
  }
  out.tracing = tracing;
  return out;
}
