import { Logger } from '@nestjs/common';
import { DoriConfig } from './dori.config';
import {
  AdmissionRow,
  DoriStore,
  EventRow,
  ObservationRow,
} from './dori.store';
import {
  CanonicalResolver,
  CanonicalResult,
  DoriMetrics,
  EventSink,
  EventSource,
  NormalizedEvent,
  SourceId,
  StateChange,
  StateChangeListener,
} from './dori.types';
import { evidenceOf } from './event-key';

/** Due keys handled concurrently by one sweep. */
const SWEEP_CONCURRENCY = 8;
const SWEEP_BATCH = 100;

/**
 * Reconciles observations from all sources by EventKey and records the
 * outcome through the store. It publishes nothing and never throws into a
 * source, a timer or the host application.
 */
export class ReconcilerService {
  private readonly logger = new Logger(ReconcilerService.name);

  /** Per-key async mutex: the tail of each key's chain. */
  private readonly locks = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private sweeping: Promise<void> | null = null;
  private stopped = false;
  private readonly kickTimers = new Set<NodeJS.Timeout>();
  private readonly kickRuns = new Set<Promise<void>>();
  /** Keys with a canonical lookup in flight (the key lock is not held for it). */
  private readonly resolving = new Set<string>();
  /** Ingests that started and have not finished: stop() waits for them. */
  private readonly inflight = new Set<Promise<void>>();

  constructor(
    private readonly cfg: DoriConfig,
    private readonly store: DoriStore,
    private readonly canonical: CanonicalResolver,
    private readonly metrics: DoriMetrics,
    private readonly getSources: () => EventSource[],
    private readonly clock: () => number = Date.now,
    private readonly onChange: StateChangeListener | null = null,
  ) {}

  sink(): EventSink {
    return (e) => this.ingest(e);
  }

  start(): void {
    try {
      if (this.timer) return;
      this.stopped = false;
      this.timer = setInterval(() => {
        try {
          void this.sweep();
        } catch (err) {
          this.logError('sweep timer', err);
        }
      }, this.cfg.sweepMs);
      this.timer.unref?.();
    } catch (err) {
      this.logError('start', err);
    }
  }

  async stop(): Promise<void> {
    try {
      this.stopped = true;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      for (const t of this.kickTimers) clearTimeout(t);
      this.kickTimers.clear();
      // Flush: wait for every write that already started (ingests, canonical
      // resolutions, the running sweep). New work is refused once `stopped`
      // is set, so this converges; the loop covers work that was scheduled by
      // a run that was itself still in flight.
      for (;;) {
        const pending: Promise<void>[] = [...this.kickRuns, ...this.inflight];
        if (this.sweeping) pending.push(this.sweeping);
        if (pending.length === 0) break;
        await Promise.all(pending.map((p) => p.catch(() => undefined)));
      }
    } catch (err) {
      this.logError('stop', err);
    }
  }

  // ---------------------------------------------------------------- ingest

  async ingest(ev: NormalizedEvent): Promise<void> {
    // After stop() nothing is written: the database may be closing. The
    // observation is not lost, a restarted observer scans the range again
    // (observations are idempotent).
    if (this.stopped) {
      this.safeInc('ingest_after_stop', ev.source);
      return;
    }
    const run: Promise<void> = this.ingestOne(ev).finally(() =>
      this.inflight.delete(run),
    );
    this.inflight.add(run);
    await run;
  }

  private async ingestOne(ev: NormalizedEvent): Promise<void> {
    let kickKey: string | null = null;
    try {
      if (ev.contract !== this.cfg.contract) {
        this.metrics.inc('dropped_address_mismatch', ev.source);
        return;
      }
      if (ev.chainId !== this.cfg.chainId) {
        this.metrics.inc('dropped_chain_mismatch', ev.source);
        return;
      }
      const { eventKey, digest } = evidenceOf(ev);
      kickKey = await this.withLock(eventKey, () =>
        this.ingestLocked(ev, eventKey, digest),
      );
    } catch (err) {
      this.safeInc('ingest_error');
      this.logError('ingest', err);
      return;
    }
    if (kickKey) this.kickResolve(kickKey);
  }

  /** Returns the key to resolve once the lock is released, or null. */
  private async ingestLocked(
    ev: NormalizedEvent,
    eventKey: string,
    digest: string,
  ): Promise<string | null> {
    const now = new Date(this.clock());
    const { inserted } = await this.store.recordObservation(
      ev,
      eventKey,
      digest,
      now,
      this.cfg.holdMs,
    );
    this.metrics.inc('observation', ev.source);
    // A duplicate is still evaluated: a store call may have failed after the
    // first delivery committed the observation, and a re-poll is the only
    // retry that observation will ever get. Every step below is idempotent
    // (compare-and-set transitions, idempotent flag), so re-running is safe.
    if (!inserted) this.metrics.inc('duplicate_observation', ev.source);

    const row = await this.store.getEvent(eventKey);
    if (!row) {
      this.metrics.inc('ingest_error');
      this.logger.error(
        `event row missing after observation, key ${short(eventKey)}`,
      );
      return null;
    }

    if (row.state === 'REJECTED') {
      if (inserted) this.metrics.inc('observation_after_rejected');
      return null;
    }

    if (row.state === 'ADMITTED') {
      if (ev.removed) {
        if (inserted) this.metrics.inc('removed_after_admit');
        return null;
      }
      const adm = await this.store.getAdmission(eventKey);
      if (adm && digest !== adm.digest) {
        if (!adm.conflictAfterAdmit) {
          await this.store.flagConflictAfterAdmit(eventKey, now);
          this.logger.warn(
            `key ${short(eventKey)} saw a dissenting digest from ${ev.source} after admission`,
          );
          this.emit({
            eventKey,
            from: 'ADMITTED',
            to: 'ADMITTED',
            reason: 'conflict_after_admit',
            source: ev.source,
          });
        }
        if (inserted || !adm.conflictAfterAdmit)
          this.metrics.inc('conflict_after_admit');
      }
      return null;
    }

    // OBSERVED or CONFLICT
    if (ev.removed) {
      const ok = await this.store.transition(
        eventKey,
        ['OBSERVED', 'CONFLICT'],
        { state: 'REJECTED', rejectReason: 'removed', nextActionAt: null },
        now,
      );
      if (ok) {
        this.metrics.inc('rejected_removed');
        this.logger.log(
          `key ${short(eventKey)} REJECTED (removed by ${ev.source})`,
        );
        this.emit({
          eventKey,
          from: row.state,
          to: 'REJECTED',
          reason: 'removed',
          source: ev.source,
        });
      }
      return null;
    }

    const all = await this.store.listObservations(eventKey);
    const obs = all.filter((o) => !o.removed);
    const digests = new Set(obs.map((o) => o.digest));

    if (inserted && all.length === 1 && row.state === 'OBSERVED') {
      this.emit({
        eventKey,
        from: null,
        to: 'OBSERVED',
        source: ev.source,
      });
    }

    if (digests.size >= 2) {
      if (row.state === 'OBSERVED') {
        const ok = await this.store.transition(
          eventKey,
          ['OBSERVED'],
          {
            state: 'CONFLICT',
            conflictAt: row.conflictAt ?? now,
            nextActionAt: now,
          },
          now,
        );
        if (ok) {
          this.metrics.inc('conflict');
          this.logger.log(
            `key ${short(eventKey)} OBSERVED -> CONFLICT (digests differ)`,
          );
          this.emit({
            eventKey,
            from: 'OBSERVED',
            to: 'CONFLICT',
            reason: 'digest_conflict',
            source: ev.source,
          });
        }
      }
      return eventKey;
    }

    if (digests.size === 1) {
      const d = [...digests][0];
      const agreeing = new Set(
        obs.filter((o) => o.digest === d).map((o) => o.source),
      );
      if (agreeing.size >= this.cfg.q) {
        const observedSources = new Set(all.map((o) => o.source));
        const adm: AdmissionRow = {
          eventKey,
          digest: d,
          via: 'quorum',
          q: this.cfg.q,
          sources: [...agreeing].sort(),
          missingSources: this.missing(ev.blockNumber, observedSources),
          conflictAfterAdmit: false,
          canonicalResult: null,
          firstObservedAt: minObservedAt(obs, row),
          conflictAt: row.conflictAt,
          admittedAt: now,
        };
        const ok = await this.store.admit(
          eventKey,
          ['OBSERVED', 'CONFLICT'],
          adm,
        );
        if (ok) {
          this.metrics.inc('admitted_quorum');
          this.logger.log(
            `key ${short(eventKey)} ${row.state} -> ADMITTED via quorum (${adm.sources.join(',')})`,
          );
          this.emit({
            eventKey,
            from: row.state,
            to: 'ADMITTED',
            via: 'quorum',
            q: adm.q,
            sources: adm.sources,
            missingSources: adm.missingSources,
          });
        }
      }
    }
    return null;
  }

  // ----------------------------------------------------------------- sweep

  sweep(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    const run = this.sweepOnce()
      .catch((err) => {
        this.safeInc('sweep_error');
        this.logError('sweep', err);
      })
      .finally(() => {
        if (this.sweeping === run) this.sweeping = null;
      });
    this.sweeping = run;
    return run;
  }

  private async sweepOnce(): Promise<void> {
    if (this.stopped) return;
    const due = await this.store.dueEvents(new Date(this.clock()), SWEEP_BATCH);
    let next = 0;
    const worker = async (): Promise<void> => {
      // After stop() the remaining keys stay due in the store: nothing is lost.
      while (next < due.length && !this.stopped) {
        const row = due[next++];
        try {
          await this.sweepRow(row);
        } catch (err) {
          this.safeInc('sweep_error');
          this.logError(`sweep key ${short(row.eventKey)}`, err);
        }
      }
    };
    const n = Math.min(SWEEP_CONCURRENCY, due.length);
    await Promise.all(Array.from({ length: n }, () => worker()));
  }

  private async sweepRow(due: EventRow): Promise<void> {
    if (this.stopped) return;
    const shouldResolve = await this.withLock(due.eventKey, async () => {
      // The snapshot from dueEvents may be stale: look again under the lock.
      const row = await this.store.getEvent(due.eventKey);
      if (!row) return false;
      const now = new Date(this.clock());
      if (row.nextActionAt && row.nextActionAt > now) return false;
      if (row.state === 'OBSERVED') {
        const ok = await this.store.transition(
          row.eventKey,
          ['OBSERVED'],
          { state: 'CONFLICT', conflictAt: now, nextActionAt: now },
          now,
        );
        if (!ok) return false;
        this.metrics.inc('hold_expired');
        this.logger.log(
          `key ${short(row.eventKey)} OBSERVED -> CONFLICT (hold expired below q)`,
        );
        this.emit({
          eventKey: row.eventKey,
          from: 'OBSERVED',
          to: 'CONFLICT',
          reason: 'hold_expired',
        });
        return true;
      }
      return row.state === 'CONFLICT';
    });
    // The canonical call runs outside the key lock.
    if (shouldResolve) await this.resolveCore(due.eventKey);
  }

  // --------------------------------------------------------------- resolve

  /** Canonical lookup for a CONFLICT key. Never throws. */
  async resolveKey(eventKey: string): Promise<void> {
    try {
      await this.resolveCore(eventKey);
    } catch (err) {
      this.safeInc('resolve_error');
      this.logError(`resolve key ${short(eventKey)}`, err);
    }
  }

  /**
   * Three phases so that the key lock is never held across the network call:
   * (1) under the lock: check state and backoff, mark the key as resolving;
   * (2) no lock: canonical lookup, a throw becomes an 'error' result;
   * (3) under the lock: re-read the row and apply the result (every write is
   *     a compare-and-set against CONFLICT, so a key that moved meanwhile,
   *     e.g. to REJECTED by a removed log, is left alone).
   * Throws on store failures; resolveKey and the sweep catch.
   */
  private async resolveCore(eventKey: string): Promise<void> {
    const row = await this.withLock(eventKey, async () => {
      if (this.stopped || this.resolving.has(eventKey)) return null;
      const r = await this.store.getEvent(eventKey);
      if (!r || r.state !== 'CONFLICT') return null;
      if (r.nextActionAt && r.nextActionAt.getTime() > this.clock())
        return null;
      this.resolving.add(eventKey);
      return r;
    });
    if (!row) return;

    try {
      let res: CanonicalResult;
      try {
        res = await this.canonical.resolve({
          eventKey,
          chainId: row.chainId,
          contract: row.contract,
          txHash: row.txHash,
          logIndex: row.logIndex,
        });
      } catch (err) {
        this.safeInc('resolve_error');
        this.logError(`canonical resolve key ${short(eventKey)}`, err);
        res = { status: 'error', message: 'resolver threw' };
      }
      await this.withLock(eventKey, () => this.applyResult(eventKey, res));
    } finally {
      this.resolving.delete(eventKey);
    }
  }

  /** The caller holds the key lock. */
  private async applyResult(
    eventKey: string,
    res: CanonicalResult,
  ): Promise<void> {
    const row = await this.store.getEvent(eventKey);
    if (!row || row.state !== 'CONFLICT') return;
    try {
      await this.applyLocked(row, res);
    } catch (err) {
      // Do not leave the key hot: without a recorded backoff every sweep would
      // repeat the canonical call. Best effort, the original error wins.
      try {
        const attempts = row.attempts + 1;
        await this.store.transition(
          eventKey,
          ['CONFLICT'],
          {
            attempts,
            nextActionAt: new Date(this.clock() + this.retryDelay(attempts)),
          },
          new Date(this.clock()),
        );
      } catch {
        // the store is failing; the next sweep retries
      }
      throw err;
    }
  }

  private retryDelay(attempts: number): number {
    return attempts < this.cfg.canonicalMaxAttempts
      ? this.cfg.canonicalBackoffMs * Math.pow(2, attempts - 1)
      : this.cfg.unresolvedRetryMs;
  }

  private async applyLocked(
    row: EventRow,
    res: CanonicalResult,
  ): Promise<void> {
    const eventKey = row.eventKey;
    const now = new Date(this.clock());

    if (res.status === 'found') {
      const all = await this.store.listObservations(eventKey);
      const obs = all.filter((o) => !o.removed);
      const agreeing = new Set<SourceId>();
      const dissenting: { source: SourceId; digest: string }[] = [];
      const seen = new Set<string>();
      for (const o of obs) {
        if (o.digest === res.digest) {
          agreeing.add(o.source);
        } else if (!seen.has(`${o.source}:${o.digest}`)) {
          seen.add(`${o.source}:${o.digest}`);
          dissenting.push({ source: o.source, digest: o.digest });
        }
      }
      const adm: AdmissionRow = {
        eventKey,
        digest: res.digest,
        via: 'canonical',
        q: this.cfg.q,
        sources: [...agreeing].sort(),
        missingSources: this.missing(
          res.event.blockNumber,
          new Set(all.map((o) => o.source)),
        ),
        conflictAfterAdmit: false,
        canonicalResult: {
          status: 'found',
          digest: res.digest,
          blockNumber: res.event.blockNumber,
          attempts: row.attempts + 1,
          dissenting,
        },
        firstObservedAt: minObservedAt(obs, row),
        conflictAt: row.conflictAt ?? now,
        admittedAt: now,
      };
      const ok = await this.store.admit(eventKey, ['CONFLICT'], adm);
      if (ok) {
        this.metrics.inc('admitted_canonical');
        this.logger.log(
          `key ${short(eventKey)} CONFLICT -> ADMITTED via canonical (${adm.sources.length} agreeing, ${dissenting.length} dissenting)`,
        );
        this.emit({
          eventKey,
          from: 'CONFLICT',
          to: 'ADMITTED',
          via: 'canonical',
          q: adm.q,
          sources: adm.sources,
          missingSources: adm.missingSources,
        });
      }
      return;
    }

    if (res.status === 'absent') {
      const ok = await this.store.transition(
        eventKey,
        ['CONFLICT'],
        {
          state: 'REJECTED',
          rejectReason: res.reason,
          nextActionAt: null,
          attempts: row.attempts + 1,
        },
        now,
      );
      if (ok) {
        this.metrics.inc('rejected_canonical', res.reason);
        this.logger.log(
          `key ${short(eventKey)} CONFLICT -> REJECTED (${res.reason})`,
        );
        this.emit({
          eventKey,
          from: 'CONFLICT',
          to: 'REJECTED',
          reason: res.reason,
        });
      }
      return;
    }

    // no_receipt or error: retry later, never drop the key.
    const attempts = row.attempts + 1;
    const delay = this.retryDelay(attempts);
    if (attempts >= this.cfg.canonicalMaxAttempts) {
      this.metrics.inc('canonical_unresolved');
      this.logger.warn(
        `key ${short(eventKey)} unresolved after ${attempts} canonical attempts (${res.status}); slow retry`,
      );
    }
    const ok = await this.store.transition(
      eventKey,
      ['CONFLICT'],
      { attempts, nextActionAt: new Date(now.getTime() + delay) },
      now,
    );
    if (ok) {
      this.metrics.inc('canonical_retry');
      this.logger.debug(
        `key ${short(eventKey)} canonical ${res.status}, attempt ${attempts}, retry in ${delay} ms`,
      );
    }
  }

  // --------------------------------------------------------------- helpers

  /** Resolve asynchronously, outside the ingest await path. */
  private kickResolve(eventKey: string): void {
    if (this.stopped) return;
    try {
      const t = setTimeout(() => {
        this.kickTimers.delete(t);
        const run = this.resolveKey(eventKey)
          .catch(() => undefined)
          .finally(() => this.kickRuns.delete(run));
        this.kickRuns.add(run);
      }, 0);
      t.unref?.();
      this.kickTimers.add(t);
    } catch (err) {
      this.logError('kick', err);
    }
  }

  /** Sources that cover `block` but have not reported the key. */
  private missing(block: number, observed: Set<SourceId>): SourceId[] {
    let sources: EventSource[] = [];
    try {
      sources = this.getSources();
    } catch (err) {
      this.logError('getSources', err);
      return [];
    }
    const out = new Set<SourceId>();
    for (const s of sources) {
      if (observed.has(s.id)) continue;
      try {
        if (s.covers(block)) out.add(s.id);
      } catch (err) {
        this.logError(`covers (${s.id})`, err);
      }
    }
    return [...out].sort();
  }

  /** Serialises work on one key; different keys run concurrently. */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.locks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  /** Reports a state change to the listener; a failing listener never breaks the flow. */
  private emit(change: StateChange): void {
    if (!this.onChange) return;
    try {
      this.onChange(change);
    } catch (err) {
      this.logError('state change listener', err);
    }
  }

  private safeInc(name: string, source?: SourceId): void {
    try {
      this.metrics.inc(name, source);
    } catch {
      // metrics must never break the flow
    }
  }

  private logError(where: string, err: unknown): void {
    try {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`${where} failed: ${msg.slice(0, 300)}`);
    } catch {
      // logging must never break the flow
    }
  }
}

function short(eventKey: string): string {
  return eventKey.slice(0, 10);
}

function minObservedAt(obs: ObservationRow[], row: EventRow): Date {
  let min: Date | null = null;
  for (const o of obs) {
    if (min === null || o.observedAt < min) min = o.observedAt;
  }
  return min ?? row.firstSeenAt;
}
