/**
 * Shared types for the DORI observer (multi-source event observation and
 * reconciliation). Everything here is plain TypeScript: no Nest, no I/O.
 */

/** The three observation sources. */
export type SourceId = 'ws' | 'getlogs' | 'subgraph';

export const SOURCE_IDS: readonly SourceId[] = ['ws', 'getlogs', 'subgraph'];

/**
 * One log, normalised so that all three sources can be compared.
 *
 * - `contract` is what the source reported (lowercase). The subgraph has a
 *   single data source, so it reports the configured contract.
 * - `txHash` is lowercase 0x + 64 hex.
 * - `proposalId` is a decimal string (uint256).
 * - `data` is lowercase 0x-hex.
 * - `removed` is true only for logs a node retracted (reorg).
 */
export interface NormalizedEvent {
  source: SourceId;
  chainId: string;
  contract: string;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  proposalId: string;
  proposalType: number;
  data: string;
  removed: boolean;
}

/** Receives every normalised observation. Must never throw into a source. */
export type EventSink = (event: NormalizedEvent) => Promise<void>;

/** An observation source. `start` and `stop` never throw. */
export interface EventSource {
  readonly id: SourceId;
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * True when this source claims it should already have reported an event in
   * `blockNumber`. Absence of a report is only a "missing source" for blocks
   * the source covers.
   */
  covers(blockNumber: number): boolean;
}

/** Simulated or real chain head. Bounds every source. */
export interface HeadProvider {
  /** Fetches the head now. Returns null when it cannot be determined. */
  fetchHead(): Promise<number | null>;
  /** The last successfully fetched head, or null if none yet. */
  lastHead(): number | null;
}

/** A HeadProvider whose advances can be subscribed to (the WS source releases held events on them). */
export interface HeadSource extends HeadProvider {
  onAdvance(listener: (head: number) => void): void;
}

/** In-memory counters. Names are free-form, e.g. `dropped_address_mismatch`. */
export interface DoriMetrics {
  inc(name: string, source?: SourceId | string, by?: number): void;
  snapshot(): Record<string, number>;
}

export type EventState = 'OBSERVED' | 'ADMITTED' | 'CONFLICT' | 'REJECTED';

export type AdmissionVia = 'quorum' | 'canonical';

/** What the canonical lookup is asked about. */
export interface CanonicalRequest {
  eventKey: string;
  chainId: string;
  contract: string;
  txHash: string;
  logIndex: number;
}

/**
 * Outcome of eth_getTransactionReceipt against the canonical RPC.
 * - found: the log exists at (contract, logIndex) in a successful tx; `event`
 *   is built from the receipt and `digest` is its evidence digest.
 * - absent: definitive "no such event" (reverted tx, no such log, log of a
 *   different event, out-of-scope proposal type). The key is REJECTED.
 * - no_receipt: the node returned null. May be lag, so it is retried.
 * - error: transport or RPC error. Retried.
 */
export type CanonicalResult =
  | {
      status: 'found';
      digest: string;
      /** Built from the receipt log; it is not an observation of any source. */
      event: Omit<NormalizedEvent, 'source'>;
    }
  | {
      status: 'absent';
      reason: 'reverted' | 'log_missing' | 'log_mismatch' | 'out_of_scope';
    }
  | { status: 'no_receipt' }
  | { status: 'error'; message: string };

export interface CanonicalResolver {
  resolve(request: CanonicalRequest): Promise<CanonicalResult>;
}

/**
 * One state change of an EventKey, reported to an optional listener (the
 * observer entry point prints one JSON line per change). `from` is null for
 * the first observation of a key. A key that is already ADMITTED reports
 * ADMITTED -> ADMITTED with reason `conflict_after_admit` when a dissenting
 * digest arrives afterwards.
 */
export interface StateChange {
  eventKey: string;
  from: EventState | null;
  to: EventState;
  /** digest_conflict | hold_expired | removed | conflict_after_admit | a canonical absent reason */
  reason?: string;
  via?: AdmissionVia;
  q?: number;
  /** The source whose observation caused the change, when one did. */
  source?: SourceId;
  /** Sources that agree on the admitted digest. */
  sources?: SourceId[];
  missingSources?: SourceId[];
}

export type StateChangeListener = (change: StateChange) => void;
