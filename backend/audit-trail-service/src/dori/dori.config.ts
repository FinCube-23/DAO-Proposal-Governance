import { SOURCE_IDS, SourceId } from './dori.types';

/**
 * Typed configuration of the DORI observer, read from DORI_* variables.
 * Parsing never throws: problems come back in `errors`, and the observer
 * refuses to start when `enabled` and `errors` is not empty.
 */
export interface DoriConfig {
  enabled: boolean;
  /** Admission quorum: distinct sources that must agree (1, 2 or 3). */
  q: number;
  chainId: string;
  /** Lowercase contract address. */
  contract: string;
  /** Lowercase 32-byte event signature topic. */
  topic0: string;
  /** Filter applied identically to WS topics, eth_getLogs topics and the subgraph. */
  proposalType: number | null;
  sources: SourceId[];

  wsUrl: string | null;
  /** Serves eth_getLogs (the replay server in experiments). */
  rpcUrl: string | null;
  /** Serves eth_blockNumber; the simulated head that bounds every source. */
  headRpcUrl: string | null;
  /** Serves eth_getTransactionReceipt. Never the replay server. */
  canonicalRpcUrl: string | null;
  subgraphUrl: string | null;

  headPollMs: number;
  requestTimeoutMs: number;

  wsBoundByHead: boolean;
  wsReconnectMinMs: number;
  wsReconnectMaxMs: number;
  /** 0 disables stall detection. */
  wsStallMs: number;

  backfillFromBlock: number | null;
  backfillToBlock: number | null;
  backfillMaxRange: number;
  backfillIntervalMs: number;
  backfillConfirmations: number;

  subgraphPollMs: number;
  subgraphPageSize: number;

  /** An OBSERVED key older than this with fewer than q sources goes to canonical. */
  holdMs: number;
  /** Canonical attempts before a key is flagged unresolved (slow retry). */
  canonicalMaxAttempts: number;
  /** Base of the exponential canonical backoff (x2 per attempt). */
  canonicalBackoffMs: number;
  unresolvedRetryMs: number;
  sweepMs: number;
}

export interface LoadedDoriConfig {
  config: DoriConfig;
  errors: string[];
}

type Env = Record<string, string | undefined>;

/**
 * The one switch of the observer: only the literal "true" (any case) enables
 * it. Unset, empty, "false" and anything else keep it off. Used by
 * ConditionalModule in AppModule, whose built-in string form would LOAD the
 * module when the variable is unset (it only skips on "false").
 */
export function isDoriEnabled(env: Env = process.env): boolean {
  return env.DORI_ENABLED?.trim().toLowerCase() === 'true';
}

export function loadDoriConfig(env: Env = process.env): LoadedDoriConfig {
  const errors: string[] = [];
  const str = (name: string, fallbackName?: string): string | null => {
    const raw = env[name] ?? (fallbackName ? env[fallbackName] : undefined);
    const value = raw?.trim();
    return value ? value : null;
  };
  const int = (
    name: string,
    def: number,
    min: number,
    max = Number.MAX_SAFE_INTEGER,
  ): number => {
    const raw = env[name]?.trim();
    if (!raw) return def;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      errors.push(`${name} must be an integer in [${min}, ${max}]`);
      return def;
    }
    return n;
  };
  const optInt = (name: string, min: number): number | null => {
    const raw = env[name]?.trim();
    if (!raw) return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      errors.push(`${name} must be an integer >= ${min}`);
      return null;
    }
    return n;
  };
  const bool = (name: string, def: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return def;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    errors.push(`${name} must be true or false`);
    return def;
  };

  const enabled = isDoriEnabled(env);

  const sourcesRaw = (str('DORI_SOURCES') ?? SOURCE_IDS.join(','))
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const sources: SourceId[] = [];
  for (const s of sourcesRaw) {
    if (!(SOURCE_IDS as readonly string[]).includes(s)) {
      errors.push(`DORI_SOURCES has an unknown source: ${s}`);
    } else if (!sources.includes(s as SourceId)) {
      sources.push(s as SourceId);
    }
  }

  const rpcUrl = str('DORI_RPC_URL');
  const config: DoriConfig = {
    enabled,
    q: int('DORI_Q', 2, 1, 3),
    chainId: str('DORI_CHAIN_ID') ?? '',
    contract: (
      str('DORI_CONTRACT_ADDRESS', 'DAO_CONTRACT_ADDRESS') ?? ''
    ).toLowerCase(),
    topic0: (str('DORI_TOPIC0', 'PROPOSAL_TOPIC') ?? '').toLowerCase(),
    proposalType: optInt('DORI_PROPOSAL_TYPE', 0),
    sources,
    wsUrl: str('DORI_WS_URL'),
    rpcUrl,
    headRpcUrl: str('DORI_HEAD_RPC_URL') ?? rpcUrl,
    canonicalRpcUrl: str('DORI_CANONICAL_RPC_URL'),
    subgraphUrl: str('DORI_SUBGRAPH_URL', 'SUBGRAPH_QUERY_ENDPOINT'),
    headPollMs: int('DORI_HEAD_POLL_MS', 1000, 100),
    requestTimeoutMs: int('DORI_REQUEST_TIMEOUT_MS', 10000, 100),
    wsBoundByHead: bool('DORI_WS_BOUND_BY_HEAD', true),
    wsReconnectMinMs: int('DORI_WS_RECONNECT_MIN_MS', 1000, 10),
    wsReconnectMaxMs: int('DORI_WS_RECONNECT_MAX_MS', 30000, 10),
    wsStallMs: int('DORI_WS_STALL_MS', 30000, 0),
    backfillFromBlock: optInt('DORI_BACKFILL_FROM_BLOCK', 0),
    backfillToBlock: optInt('DORI_BACKFILL_TO_BLOCK', 0),
    backfillMaxRange: int('DORI_BACKFILL_MAX_RANGE', 10, 1),
    backfillIntervalMs: int('DORI_BACKFILL_INTERVAL_MS', 15000, 100),
    backfillConfirmations: int('DORI_BACKFILL_CONFIRMATIONS', 0, 0),
    subgraphPollMs: int('DORI_SUBGRAPH_POLL_MS', 5000, 100),
    subgraphPageSize: int('DORI_SUBGRAPH_PAGE_SIZE', 500, 1, 1000),
    holdMs: int('DORI_HOLD_MS', 30000, 0),
    canonicalMaxAttempts: int('DORI_CANONICAL_MAX_ATTEMPTS', 5, 1),
    canonicalBackoffMs: int('DORI_CANONICAL_BACKOFF_MS', 2000, 0),
    unresolvedRetryMs: int('DORI_UNRESOLVED_RETRY_MS', 60000, 100),
    sweepMs: int('DORI_SWEEP_MS', 2000, 100),
  };

  if (enabled) validateEnabled(config, errors);
  return { config, errors };
}

function validateEnabled(c: DoriConfig, errors: string[]): void {
  if (!/^[0-9]+$/.test(c.chainId))
    errors.push('DORI_CHAIN_ID is required (decimal)');
  if (!/^0x[0-9a-f]{40}$/.test(c.contract)) {
    errors.push(
      'DORI_CONTRACT_ADDRESS (or DAO_CONTRACT_ADDRESS) must be a 20-byte address',
    );
  }
  if (!/^0x[0-9a-f]{64}$/.test(c.topic0)) {
    errors.push('DORI_TOPIC0 (or PROPOSAL_TOPIC) must be a 32-byte topic');
  }
  if (c.sources.length === 0) errors.push('DORI_SOURCES is empty');
  if (c.q > c.sources.length) {
    errors.push(
      `DORI_Q (${c.q}) exceeds the number of enabled sources (${c.sources.length})`,
    );
  }
  if (!c.headRpcUrl)
    errors.push(
      'DORI_HEAD_RPC_URL (or DORI_RPC_URL) is required: the head bounds every source',
    );
  if (!c.canonicalRpcUrl)
    errors.push('DORI_CANONICAL_RPC_URL is required for the canonical lookup');
  if (c.sources.includes('ws') && !c.wsUrl)
    errors.push('DORI_WS_URL is required for the ws source');
  if (c.sources.includes('getlogs')) {
    if (!c.rpcUrl)
      errors.push('DORI_RPC_URL is required for the getlogs source');
    if (c.backfillFromBlock === null)
      errors.push(
        'DORI_BACKFILL_FROM_BLOCK is required for the getlogs source',
      );
  }
  if (c.sources.includes('subgraph') && !c.subgraphUrl) {
    errors.push(
      'DORI_SUBGRAPH_URL (or SUBGRAPH_QUERY_ENDPOINT) is required for the subgraph source',
    );
  }
  if (c.wsReconnectMinMs > c.wsReconnectMaxMs) {
    errors.push(
      'DORI_WS_RECONNECT_MIN_MS must not exceed DORI_WS_RECONNECT_MAX_MS',
    );
  }
  if (
    c.backfillFromBlock !== null &&
    c.backfillToBlock !== null &&
    c.backfillToBlock < c.backfillFromBlock
  ) {
    errors.push(
      'DORI_BACKFILL_TO_BLOCK must not be below DORI_BACKFILL_FROM_BLOCK',
    );
  }
}

/**
 * RPC and subgraph URLs usually carry an API key in the path. Anything that
 * is logged or stored goes through this: scheme and host only.
 */
export function redactUrl(url: string | null | undefined): string {
  if (!url) return '(unset)';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '(invalid url)';
  }
}
