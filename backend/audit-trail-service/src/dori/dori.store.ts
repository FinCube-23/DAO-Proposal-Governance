import {
  AdmissionVia,
  EventState,
  NormalizedEvent,
  SourceId,
} from './dori.types';

/**
 * Persistence contract of the DORI observer. Implemented with raw SQL by
 * DoriRepository and by an in-memory fake in the tests. All timestamps are
 * passed in (`now`) so the reconciler controls time.
 *
 * Tables: dori_observations, dori_events, dori_admissions.
 */

/** dori_events: one row per EventKey, carries the state. */
export interface EventRow {
  eventKey: string;
  chainId: string;
  contract: string;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  /** Decimal string. */
  proposalId: string;
  proposalType: number;
  state: EventState;
  /** Digest from the canonical lookup, once known. */
  canonicalDigest: string | null;
  /** Why the key is REJECTED (removed, reverted, log_missing, ...); null otherwise. */
  rejectReason: string | null;
  /** Canonical lookups attempted so far. */
  attempts: number;
  /** When the sweep should look at this key next; null when settled. */
  nextActionAt: Date | null;
  firstSeenAt: Date;
  /** First time two digests (or a short hold) put the key in CONFLICT. */
  conflictAt: Date | null;
  updatedAt: Date;
}

/** dori_observations: one row per (eventKey, source, digest, removed). */
export interface ObservationRow {
  eventKey: string;
  source: SourceId;
  digest: string;
  removed: boolean;
  blockNumber: number;
  observedAt: Date;
}

/** dori_admissions: one row per admitted EventKey. */
export interface AdmissionRow {
  eventKey: string;
  digest: string;
  via: AdmissionVia;
  q: number;
  /** Sources whose observation matched the admitted digest. */
  sources: SourceId[];
  /** Enabled sources that covered the block but had not reported, at admission time. */
  missingSources: SourceId[];
  /** A dissenting digest arrived after the key was admitted. */
  conflictAfterAdmit: boolean;
  /** The canonical result (JSON) when the key went through a canonical lookup. */
  canonicalResult: Record<string, unknown> | null;
  firstObservedAt: Date;
  conflictAt: Date | null;
  admittedAt: Date;
}

/** Fields `transition` may change; undefined means "leave as is". */
export interface EventPatch {
  state?: EventState;
  canonicalDigest?: string | null;
  rejectReason?: string | null;
  attempts?: number;
  nextActionAt?: Date | null;
  conflictAt?: Date | null;
}

export interface DoriStore {
  /**
   * Atomically inserts the dori_events row (state OBSERVED, first_seen_at =
   * now, next_action_at = now + holdMs) if the key is new, and inserts the
   * observation if (eventKey, source, digest, removed) is new.
   * `inserted` is false for a duplicate observation.
   */
  recordObservation(
    event: NormalizedEvent,
    eventKey: string,
    digest: string,
    now: Date,
    holdMs: number,
  ): Promise<{ inserted: boolean }>;

  getEvent(eventKey: string): Promise<EventRow | null>;

  listObservations(eventKey: string): Promise<ObservationRow[]>;

  getAdmission(eventKey: string): Promise<AdmissionRow | null>;

  /**
   * Compare-and-set: applies `patch` only if the row's current state is in
   * `from`. Returns false when the guard did not match.
   */
  transition(
    eventKey: string,
    from: EventState[],
    patch: EventPatch,
    now: Date,
  ): Promise<boolean>;

  /**
   * In ONE database transaction: if the row's state is in `from`, set it to
   * ADMITTED (with next_action_at = null and canonicalDigest from the
   * admission when via is canonical) and insert the admission row. Returns
   * false, writing nothing, when the guard did not match.
   */
  admit(
    eventKey: string,
    from: EventState[],
    admission: AdmissionRow,
  ): Promise<boolean>;

  /**
   * Sets conflict_after_admit = true on the admission, and conflict_at = now
   * if it was null. Idempotent. The event state stays ADMITTED.
   */
  flagConflictAfterAdmit(eventKey: string, now: Date): Promise<void>;

  /** Keys in OBSERVED or CONFLICT whose next_action_at <= now, oldest first. */
  dueEvents(now: Date, limit: number): Promise<EventRow[]>;
}
