import { DoriConfig, loadDoriConfig } from './dori.config';
import {
  AdmissionRow,
  DoriStore,
  EventPatch,
  EventRow,
  ObservationRow,
} from './dori.store';
import {
  CanonicalRequest,
  CanonicalResult,
  EventSource,
  EventState,
  NormalizedEvent,
  SourceId,
  StateChange,
} from './dori.types';
import { computeDigest, evidenceOf } from './event-key';
import { InMemoryMetrics } from './metrics';
import { ReconcilerService } from './reconciler.service';

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TX_HASH = '0x' + 'ab'.repeat(32);
const BLOCK = 8982349;
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

// ------------------------------------------------------------------ fixtures

function ev(
  source: SourceId,
  overrides: Partial<NormalizedEvent> = {},
): NormalizedEvent {
  return {
    source,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    txHash: TX_HASH,
    logIndex: 42,
    blockNumber: BLOCK,
    proposalId: '1',
    proposalType: 0,
    data: '0x',
    removed: false,
    ...overrides,
  };
}

/** Same EventKey, different digest. */
const dissent = (source: SourceId, overrides: Partial<NormalizedEvent> = {}) =>
  ev(source, { proposalId: '2', ...overrides });

const KEY = evidenceOf(ev('ws')).eventKey;
const DIGEST = evidenceOf(ev('ws')).digest;
const DIGEST_B = evidenceOf(dissent('ws')).digest;

function cfgWith(overrides: Partial<DoriConfig> = {}): DoriConfig {
  const { config } = loadDoriConfig({});
  return {
    ...config,
    q: 2,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    topic0: '0x' + 'cd'.repeat(32),
    proposalType: null,
    holdMs: 30000,
    sweepMs: 2000,
    canonicalMaxAttempts: 3,
    canonicalBackoffMs: 1000,
    unresolvedRetryMs: 60000,
    ...overrides,
  };
}

interface FakeSource extends EventSource {
  covered: boolean;
  coversCalls: number[];
}

function fakeSource(id: SourceId, covered = true): FakeSource {
  const s: FakeSource = {
    id,
    covered,
    coversCalls: [],
    start: async () => undefined,
    stop: async () => undefined,
    covers(b: number) {
      s.coversCalls.push(b);
      return s.covered;
    },
  };
  return s;
}

const foundResult = (e: NormalizedEvent): CanonicalResult => {
  const body: Omit<NormalizedEvent, 'source'> & { source?: unknown } = { ...e };
  delete body.source; // a canonical event is not an observation of any source
  return { status: 'found', digest: computeDigest(e), event: body };
};

// ----------------------------------------------------------------- fake store

/** Lets concurrent callers interleave, which exposes missing locking. */
const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

class FakeStore implements DoriStore {
  events = new Map<string, EventRow>();
  observations: ObservationRow[] = [];
  admissions = new Map<string, AdmissionRow>();
  admitCalls = 0;
  failOn: string | null = null;

  private check(method: string): void {
    if (this.failOn === method)
      throw new Error(`fake store failure in ${method}`);
  }

  async recordObservation(
    event: NormalizedEvent,
    eventKey: string,
    digest: string,
    now: Date,
    holdMs: number,
  ): Promise<{ inserted: boolean }> {
    this.check('recordObservation');
    await tick();
    if (!this.events.has(eventKey)) {
      this.events.set(eventKey, {
        eventKey,
        chainId: event.chainId,
        contract: event.contract,
        txHash: event.txHash,
        logIndex: event.logIndex,
        blockNumber: event.blockNumber,
        proposalId: event.proposalId,
        proposalType: event.proposalType,
        state: 'OBSERVED',
        canonicalDigest: null,
        rejectReason: null,
        attempts: 0,
        nextActionAt: new Date(now.getTime() + holdMs),
        firstSeenAt: now,
        conflictAt: null,
        updatedAt: now,
      });
    }
    const dup = this.observations.some(
      (o) =>
        o.eventKey === eventKey &&
        o.source === event.source &&
        o.digest === digest &&
        o.removed === event.removed,
    );
    if (dup) return { inserted: false };
    this.observations.push({
      eventKey,
      source: event.source,
      digest,
      removed: event.removed,
      blockNumber: event.blockNumber,
      observedAt: now,
    });
    return { inserted: true };
  }

  async getEvent(eventKey: string): Promise<EventRow | null> {
    this.check('getEvent');
    await tick();
    const r = this.events.get(eventKey);
    return r ? { ...r } : null;
  }

  async listObservations(eventKey: string): Promise<ObservationRow[]> {
    this.check('listObservations');
    await tick();
    return this.observations
      .filter((o) => o.eventKey === eventKey)
      .map((o) => ({ ...o }));
  }

  async getAdmission(eventKey: string): Promise<AdmissionRow | null> {
    this.check('getAdmission');
    await tick();
    const a = this.admissions.get(eventKey);
    return a ? { ...a } : null;
  }

  async transition(
    eventKey: string,
    from: EventState[],
    patch: EventPatch,
    now: Date,
  ): Promise<boolean> {
    this.check('transition');
    await tick();
    const r = this.events.get(eventKey);
    if (!r || !from.includes(r.state)) return false;
    for (const k of Object.keys(patch) as (keyof EventPatch)[]) {
      if (patch[k] !== undefined) (r as any)[k] = patch[k];
    }
    r.updatedAt = now;
    return true;
  }

  async admit(
    eventKey: string,
    from: EventState[],
    admission: AdmissionRow,
  ): Promise<boolean> {
    this.check('admit');
    this.admitCalls++;
    await tick();
    const r = this.events.get(eventKey);
    if (!r || !from.includes(r.state)) return false;
    if (this.admissions.has(eventKey)) return false;
    r.state = 'ADMITTED';
    r.nextActionAt = null;
    if (admission.via === 'canonical') r.canonicalDigest = admission.digest;
    this.admissions.set(eventKey, { ...admission });
    return true;
  }

  async flagConflictAfterAdmit(eventKey: string, now: Date): Promise<void> {
    this.check('flagConflictAfterAdmit');
    await tick();
    const a = this.admissions.get(eventKey);
    if (!a) return;
    a.conflictAfterAdmit = true;
    if (a.conflictAt === null) a.conflictAt = now;
  }

  async dueEvents(now: Date, limit: number): Promise<EventRow[]> {
    this.check('dueEvents');
    await tick();
    return [...this.events.values()]
      .filter(
        (r) =>
          (r.state === 'OBSERVED' || r.state === 'CONFLICT') &&
          r.nextActionAt !== null &&
          r.nextActionAt.getTime() <= now.getTime(),
      )
      .sort((a, b) => a.firstSeenAt.getTime() - b.firstSeenAt.getTime())
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  // test helpers
  row(key = KEY): EventRow {
    const r = this.events.get(key);
    if (!r) throw new Error('no row');
    return r;
  }
  adm(key = KEY): AdmissionRow {
    const a = this.admissions.get(key);
    if (!a) throw new Error('no admission');
    return a;
  }
}

// ------------------------------------------------------------------ harness

interface Harness {
  cfg: DoriConfig;
  store: FakeStore;
  metrics: InMemoryMetrics;
  sources: FakeSource[];
  resolve: jest.Mock<Promise<CanonicalResult>, [CanonicalRequest]>;
  rec: ReconcilerService;
}

function harness(
  cfgOverrides: Partial<DoriConfig> = {},
  resolveImpl?: (req: CanonicalRequest) => Promise<CanonicalResult>,
): Harness {
  const cfg = cfgWith(cfgOverrides);
  const store = new FakeStore();
  const metrics = new InMemoryMetrics();
  const sources = [
    fakeSource('ws'),
    fakeSource('getlogs'),
    fakeSource('subgraph'),
  ];
  const resolve = jest.fn(
    resolveImpl ?? (async () => ({ status: 'no_receipt' }) as CanonicalResult),
  );
  const rec = new ReconcilerService(
    cfg,
    store,
    { resolve },
    metrics,
    () => sources,
  );
  return { cfg, store, metrics, sources, resolve, rec };
}

const flush = (): Promise<void> => jest.advanceTimersByTimeAsync(0);
const advance = (ms: number): Promise<void> =>
  jest.advanceTimersByTimeAsync(ms);

describe('ReconcilerService', () => {
  let h: Harness;

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
  });

  afterEach(async () => {
    if (h) await h.rec.stop();
    jest.useRealTimers();
  });

  // ---------------------------------------------------------------- quorum

  describe('quorum 2', () => {
    it('one source alone stays OBSERVED; a second agreeing source admits via quorum', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await flush();
      expect(h.store.row().state).toBe('OBSERVED');
      expect(h.store.admissions.size).toBe(0);
      expect(h.store.row().nextActionAt).toEqual(new Date(T0 + h.cfg.holdMs));

      await h.rec.ingest(ev('getlogs'));
      await flush();
      const row = h.store.row();
      expect(row.state).toBe('ADMITTED');
      expect(row.nextActionAt).toBeNull();
      const adm = h.store.adm();
      expect(adm).toMatchObject({
        eventKey: KEY,
        digest: DIGEST,
        via: 'quorum',
        q: 2,
        sources: ['getlogs', 'ws'],
        missingSources: ['subgraph'],
        conflictAfterAdmit: false,
        canonicalResult: null,
        conflictAt: null,
        admittedAt: new Date(T0),
      });
      expect(adm.firstObservedAt).toEqual(new Date(T0));
      expect(h.metrics.snapshot().admitted_quorum).toBe(1);
      expect(h.resolve).not.toHaveBeenCalled();
    });

    it('the sink forwards to ingest', async () => {
      h = harness();
      const sink = h.rec.sink();
      await sink(ev('ws'));
      await sink(ev('subgraph'));
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().sources).toEqual(['subgraph', 'ws']);
    });

    it('q=3 needs all three sources', async () => {
      h = harness({ q: 3 });
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      expect(h.store.row().state).toBe('OBSERVED');
      await h.rec.ingest(ev('subgraph'));
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().missingSources).toEqual([]);
    });

    it('an observation after the key moved to CONFLICT by hold expiry can still reach q', async () => {
      h = harness({}, async () => ({ status: 'no_receipt' }));
      await h.rec.ingest(ev('ws'));
      await advance(h.cfg.holdMs);
      await h.rec.sweep();
      expect(h.store.row().state).toBe('CONFLICT');
      const conflictAt = h.store.row().conflictAt;
      expect(conflictAt).not.toBeNull();

      await h.rec.ingest(ev('getlogs'));
      await flush();
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().via).toBe('quorum');
      expect(h.store.adm().conflictAt).toEqual(conflictAt);
    });
  });

  // --------------------------------------------------------- hold -> canonical

  describe('hold expiry', () => {
    it('single source: hold expires -> CONFLICT -> canonical found -> admitted via canonical', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.ingest(ev('ws'));
      h.rec.start();
      await advance(h.cfg.holdMs - 1);
      expect(h.store.row().state).toBe('OBSERVED');
      expect(h.resolve).not.toHaveBeenCalled();

      await advance(1 + h.cfg.sweepMs);
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.resolve).toHaveBeenCalledTimes(1);
      expect(h.resolve).toHaveBeenCalledWith({
        eventKey: KEY,
        chainId: CHAIN_ID,
        contract: CONTRACT,
        txHash: TX_HASH,
        logIndex: 42,
      });
      const adm = h.store.adm();
      expect(adm).toMatchObject({
        digest: DIGEST,
        via: 'canonical',
        q: 2,
        sources: ['ws'],
        missingSources: ['getlogs', 'subgraph'],
        conflictAfterAdmit: false,
        canonicalResult: {
          status: 'found',
          digest: DIGEST,
          blockNumber: BLOCK,
          attempts: 1,
          dissenting: [],
        },
      });
      expect(adm.conflictAt).not.toBeNull();
      expect(adm.firstObservedAt).toEqual(new Date(T0));
      expect(h.store.row().canonicalDigest).toBe(DIGEST);
      const snap = h.metrics.snapshot();
      expect(snap.hold_expired).toBe(1);
      expect(snap.admitted_canonical).toBe(1);
    });

    it('the sweep does nothing before the hold deadline', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await advance(h.cfg.holdMs - 1);
      await h.rec.sweep();
      expect(h.store.row().state).toBe('OBSERVED');
      expect(h.metrics.snapshot().hold_expired).toBeUndefined();
    });
  });

  // -------------------------------------------------------------- conflict

  describe('digest conflict', () => {
    it('two sources disagree -> CONFLICT -> canonical picks one; agreeing and dissenting are recorded', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      // the canonical lookup is kicked outside ingest's await path
      expect(h.store.row().state).toBe('CONFLICT');
      expect(h.store.row().conflictAt).toEqual(new Date(T0));
      expect(h.metrics.snapshot().conflict).toBe(1);

      await flush();
      expect(h.store.row().state).toBe('ADMITTED');
      const adm = h.store.adm();
      expect(adm.via).toBe('canonical');
      expect(adm.digest).toBe(DIGEST);
      expect(adm.sources).toEqual(['ws']);
      expect(adm.canonicalResult).toMatchObject({
        status: 'found',
        digest: DIGEST,
        attempts: 1,
        dissenting: [{ source: 'getlogs', digest: DIGEST_B }],
      });
      expect(adm.conflictAt).toEqual(new Date(T0));
      expect(adm.missingSources).toEqual(['subgraph']);
    });

    it('canonical wins even when no source matched it', async () => {
      const third = ev('ws', { proposalId: '3' });
      h = harness({}, async () => foundResult(third));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await flush();
      const adm = h.store.adm();
      expect(adm.digest).toBe(computeDigest(third));
      expect(adm.sources).toEqual([]);
      expect((adm.canonicalResult as any).dissenting).toEqual([
        { source: 'ws', digest: DIGEST },
        { source: 'getlogs', digest: DIGEST_B },
      ]);
    });

    it('a third source agreeing with one of two digests still goes through canonical (strict rule)', async () => {
      h = harness({}, async () => foundResult(dissent('ws')));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await h.rec.ingest(dissent('subgraph'));
      await flush();
      expect(h.store.adm().via).toBe('canonical');
      expect(h.store.adm().digest).toBe(DIGEST_B);
      expect(h.store.adm().sources).toEqual(['getlogs', 'subgraph']);
      expect((h.store.adm().canonicalResult as any).dissenting).toEqual([
        { source: 'ws', digest: DIGEST },
      ]);
    });

    it('ingest does not wait for the canonical network call', async () => {
      let release: (r: CanonicalResult) => void = () => undefined;
      h = harness({}, () => new Promise<CanonicalResult>((r) => (release = r)));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      // ingest resolved although the canonical lookup has not
      expect(h.store.row().state).toBe('CONFLICT');
      expect(h.resolve).not.toHaveBeenCalled();
      await flush();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      expect(h.store.row().state).toBe('CONFLICT');
      release({ status: 'absent', reason: 'log_missing' });
      await flush();
      expect(h.store.row().state).toBe('REJECTED');
    });

    it('the same source reporting two digests also conflicts', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('ws'));
      await flush();
      expect(h.store.adm().via).toBe('canonical');
      expect((h.store.adm().canonicalResult as any).dissenting).toEqual([
        { source: 'ws', digest: DIGEST_B },
      ]);
    });
  });

  // --------------------------------------------------------------- phantom

  describe('canonical absent', () => {
    it.each([
      'log_missing',
      'reverted',
      'log_mismatch',
      'out_of_scope',
    ] as const)(
      'phantom key (%s) -> REJECTED with rejectReason',
      async (reason) => {
        h = harness({}, async () => ({ status: 'absent', reason }));
        await h.rec.ingest(ev('ws'));
        await h.rec.ingest(dissent('getlogs'));
        await flush();
        const row = h.store.row();
        expect(row.state).toBe('REJECTED');
        expect(row.rejectReason).toBe(reason);
        expect(row.nextActionAt).toBeNull();
        expect(row.attempts).toBe(1);
        expect(h.store.admissions.size).toBe(0);
        expect(h.metrics.snapshot()[`rejected_canonical{${reason}}`]).toBe(1);

        // a REJECTED key is never swept again
        await advance(10 * h.cfg.sweepMs);
        await h.rec.sweep();
        expect(h.resolve).toHaveBeenCalledTimes(1);
      },
    );
  });

  // ---------------------------------------------------------------- retries

  describe('canonical retries', () => {
    it.each(['no_receipt', 'error'] as const)(
      '%s: retries with 1x, 2x, 4x backoff, stays CONFLICT, slows down, then a found result admits',
      async (status) => {
        let calls = 0;
        const FOUND_AT = 5;
        h = harness({}, async () => {
          calls++;
          if (calls >= FOUND_AT) return foundResult(ev('ws'));
          return status === 'no_receipt'
            ? { status: 'no_receipt' }
            : { status: 'error', message: 'boom' };
        });
        // maxAttempts 3, backoff 1000, unresolved 60000
        await h.rec.ingest(ev('ws'));
        await advance(h.cfg.holdMs);
        const t1 = Date.now();
        await h.rec.sweep(); // hold expires, attempt 1
        const conflictAt = h.store.row().conflictAt;
        expect(conflictAt).toEqual(new Date(t1));
        expect(h.resolve).toHaveBeenCalledTimes(1);
        expect(h.store.row().state).toBe('CONFLICT');
        expect(h.store.row().attempts).toBe(1);
        expect(h.store.row().nextActionAt).toEqual(new Date(t1 + 1000));

        // not before nextActionAt
        await advance(999);
        await h.rec.sweep();
        expect(h.resolve).toHaveBeenCalledTimes(1);
        expect(h.store.row().attempts).toBe(1);

        await advance(1);
        const t2 = Date.now();
        await h.rec.sweep(); // attempt 2
        expect(h.resolve).toHaveBeenCalledTimes(2);
        expect(h.store.row().attempts).toBe(2);
        expect(h.store.row().nextActionAt).toEqual(new Date(t2 + 2000));

        await advance(2000);
        const t3 = Date.now();
        await h.rec.sweep(); // attempt 3 == maxAttempts: unresolved, slow retry
        expect(h.resolve).toHaveBeenCalledTimes(3);
        expect(h.store.row().state).toBe('CONFLICT');
        expect(h.store.row().attempts).toBe(3);
        expect(h.store.row().nextActionAt).toEqual(new Date(t3 + 60000));
        expect(h.metrics.snapshot().canonical_unresolved).toBe(1);

        await advance(59999);
        await h.rec.sweep();
        expect(h.resolve).toHaveBeenCalledTimes(3);

        await advance(1);
        const t4 = Date.now();
        await h.rec.sweep(); // attempt 4, still unresolved
        expect(h.resolve).toHaveBeenCalledTimes(4);
        expect(h.store.row().state).toBe('CONFLICT');
        expect(h.store.row().attempts).toBe(4);
        expect(h.store.row().nextActionAt).toEqual(new Date(t4 + 60000));
        expect(h.metrics.snapshot().canonical_unresolved).toBe(2);

        await advance(60000);
        await h.rec.sweep(); // attempt 5: found
        expect(h.resolve).toHaveBeenCalledTimes(5);
        expect(h.store.row().state).toBe('ADMITTED');
        expect(h.store.adm().via).toBe('canonical');
        expect((h.store.adm().canonicalResult as any).attempts).toBe(5);
        // the original conflict time survives the retries
        expect(h.store.adm().conflictAt).toEqual(conflictAt);
        expect(h.metrics.snapshot().canonical_retry).toBe(4);
      },
    );

    it('a canonical resolver that throws is treated as an error result: backoff, no hot loop', async () => {
      h = harness({}, async () => {
        throw new Error('resolver exploded');
      });
      await h.rec.ingest(ev('ws'));
      await advance(h.cfg.holdMs);
      const t1 = Date.now();
      await expect(h.rec.sweep()).resolves.toBeUndefined();
      expect(h.store.row().state).toBe('CONFLICT');
      expect(h.store.row().attempts).toBe(1);
      expect(h.store.row().nextActionAt).toEqual(new Date(t1 + 1000));
      expect(h.metrics.snapshot().resolve_error).toBe(1);
      expect(h.metrics.snapshot().sweep_error).toBeUndefined();
      // within the backoff the next sweep does not call again
      await h.rec.sweep();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      await advance(1000);
      await h.rec.sweep();
      expect(h.resolve).toHaveBeenCalledTimes(2);
      expect(h.store.row().attempts).toBe(2);
    });

    it('a store failure while applying a canonical result still records a backoff', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.ingest(ev('ws'));
      await advance(h.cfg.holdMs);
      h.store.failOn = 'admit';
      const t1 = Date.now();
      await h.rec.sweep();
      h.store.failOn = null;
      expect(h.metrics.snapshot().sweep_error).toBe(1);
      expect(h.store.row().state).toBe('CONFLICT');
      expect(h.store.row().attempts).toBe(1);
      expect(h.store.row().nextActionAt).toEqual(new Date(t1 + 1000));
      await h.rec.sweep(); // inside the backoff: no new canonical call
      expect(h.resolve).toHaveBeenCalledTimes(1);
      await advance(1000);
      await h.rec.sweep();
      expect(h.store.row().state).toBe('ADMITTED');
    });

    it('a kick into a CONFLICT key that is in backoff does not call canonical again', async () => {
      h = harness({}, async () => ({ status: 'no_receipt' }));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await flush();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      expect(h.store.row().nextActionAt!.getTime()).toBeGreaterThan(Date.now());
      // a third observation kicks the key again, but the backoff holds
      await h.rec.ingest(ev('subgraph'));
      await flush();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      expect(h.store.row().attempts).toBe(1);
    });

    it('a canonical result for a key that moved on meanwhile is discarded', async () => {
      let release: (r: CanonicalResult) => void = () => undefined;
      h = harness({}, () => new Promise<CanonicalResult>((r) => (release = r)));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await flush(); // lookup in flight
      await h.rec.ingest(ev('ws', { removed: true }));
      expect(h.store.row().state).toBe('REJECTED');
      release(foundResult(ev('ws')));
      await flush();
      expect(h.store.row().state).toBe('REJECTED');
      expect(h.store.admissions.size).toBe(0);
    });

    it('the sweep respects nextActionAt of a CONFLICT key written by ingest', async () => {
      h = harness({}, async () => ({ status: 'no_receipt' }));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await flush();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      await h.rec.sweep();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      await advance(1000);
      await h.rec.sweep();
      expect(h.resolve).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------- late observations

  describe('observation after admission', () => {
    async function admitted(): Promise<void> {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      expect(h.store.row().state).toBe('ADMITTED');
    }

    it('same digest from a third source: no flag', async () => {
      await admitted();
      await h.rec.ingest(ev('subgraph'));
      expect(h.store.adm().conflictAfterAdmit).toBe(false);
      expect(h.store.adm().conflictAt).toBeNull();
      expect(h.store.adm().sources).toEqual(['getlogs', 'ws']);
      expect(h.store.admitCalls).toBe(1);
      expect(h.metrics.snapshot().conflict_after_admit).toBeUndefined();
    });

    it('different digest: flagged, state stays ADMITTED, digest unchanged', async () => {
      await admitted();
      await advance(5000);
      await h.rec.ingest(dissent('subgraph'));
      await flush();
      expect(h.store.row().state).toBe('ADMITTED');
      const adm = h.store.adm();
      expect(adm.conflictAfterAdmit).toBe(true);
      expect(adm.conflictAt).toEqual(new Date(T0 + 5000));
      expect(adm.digest).toBe(DIGEST);
      expect(h.metrics.snapshot().conflict_after_admit).toBe(1);
      expect(h.resolve).not.toHaveBeenCalled();
    });

    it('a removed log after admission is ignored', async () => {
      await admitted();
      await h.rec.ingest(ev('ws', { removed: true }));
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().conflictAfterAdmit).toBe(false);
      expect(h.metrics.snapshot().removed_after_admit).toBe(1);
    });

    it('the sweep never touches an admitted key', async () => {
      await admitted();
      await advance(10 * h.cfg.holdMs);
      await h.rec.sweep();
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.resolve).not.toHaveBeenCalled();
    });
  });

  // ------------------------------------------------------------- duplicates

  describe('duplicate observation', () => {
    it('is idempotent: no second admission, counter incremented', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('ws'));
      expect(h.store.row().state).toBe('OBSERVED');
      expect(h.store.observations).toHaveLength(1);
      await h.rec.ingest(ev('getlogs'));
      await h.rec.ingest(ev('getlogs'));
      await h.rec.ingest(ev('ws'));
      expect(h.store.admitCalls).toBe(1);
      const snap = h.metrics.snapshot();
      expect(snap['duplicate_observation{ws}']).toBe(2);
      expect(snap['duplicate_observation{getlogs}']).toBe(1);
      expect(snap['observation{ws}']).toBe(3);
      expect(snap['observation{getlogs}']).toBe(2);
      expect(snap.admitted_quorum).toBe(1);
    });
  });

  // ------------------------------------------- redelivery repairs failures

  describe('redelivery after a failed store call', () => {
    it('q=1: a dissent whose flag write failed is flagged when it is redelivered', async () => {
      h = harness({ q: 1 });
      await h.rec.ingest(ev('ws'));
      h.store.failOn = 'flagConflictAfterAdmit';
      await h.rec.ingest(dissent('getlogs'));
      h.store.failOn = null;
      expect(h.store.adm().conflictAfterAdmit).toBe(false);
      expect(h.metrics.snapshot().ingest_error).toBe(1);

      await h.rec.ingest(dissent('getlogs')); // the re-poll: a duplicate
      expect(h.store.adm().conflictAfterAdmit).toBe(true);
      expect(h.metrics.snapshot().duplicate_observation).toBeUndefined();
      expect(h.metrics.snapshot()['duplicate_observation{getlogs}']).toBe(1);
      expect(h.metrics.snapshot().conflict_after_admit).toBe(1);

      // further re-polls neither write nor count again
      const flag = jest.spyOn(h.store, 'flagConflictAfterAdmit');
      await h.rec.ingest(dissent('getlogs'));
      expect(flag).not.toHaveBeenCalled();
      expect(h.metrics.snapshot().conflict_after_admit).toBe(1);
    });

    it('q=2: an admission that failed is completed when the observation is redelivered', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      h.store.failOn = 'admit';
      await h.rec.ingest(ev('getlogs'));
      h.store.failOn = null;
      expect(h.store.row().state).toBe('OBSERVED');

      await h.rec.ingest(ev('getlogs'));
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().via).toBe('quorum');
      expect(h.store.adm().sources).toEqual(['getlogs', 'ws']);
      expect(h.metrics.snapshot().admitted_quorum).toBe(1);
    });

    it('a removed log whose rejection failed is rejected when it is redelivered', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      h.store.failOn = 'transition';
      await h.rec.ingest(ev('ws', { removed: true }));
      h.store.failOn = null;
      expect(h.store.row().state).toBe('OBSERVED');

      await h.rec.ingest(ev('ws', { removed: true }));
      expect(h.store.row().state).toBe('REJECTED');
      expect(h.store.row().rejectReason).toBe('removed');
      expect(h.metrics.snapshot().rejected_removed).toBe(1);
    });

    it('a duplicate of a rejected or removed observation is not counted as a late observation', async () => {
      h = harness();
      await h.rec.ingest(ev('ws', { removed: true }));
      await h.rec.ingest(ev('ws', { removed: true }));
      expect(h.metrics.snapshot().observation_after_rejected).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------- q=1

  describe('q=1', () => {
    it('admits on the first observation; a dissenting one sets conflictAfterAdmit and conflictAt, state unchanged', async () => {
      h = harness({ q: 1 });
      await h.rec.ingest(ev('ws'));
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm()).toMatchObject({
        via: 'quorum',
        q: 1,
        sources: ['ws'],
        missingSources: ['getlogs', 'subgraph'],
        conflictAfterAdmit: false,
        conflictAt: null,
      });

      await advance(1234);
      await h.rec.ingest(dissent('getlogs'));
      await flush();
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().conflictAfterAdmit).toBe(true);
      expect(h.store.adm().conflictAt).toEqual(new Date(T0 + 1234));
      expect(h.store.adm().digest).toBe(DIGEST);
      // the dissenting observation is stored
      expect(
        h.store.observations.filter((o) => o.digest === DIGEST_B),
      ).toHaveLength(1);
      expect(h.resolve).not.toHaveBeenCalled();
    });

    it('a duplicate of the first observation does not re-admit', async () => {
      h = harness({ q: 1 });
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('ws'));
      expect(h.store.admitCalls).toBe(1);
    });
  });

  // ----------------------------------------------------------------- missing

  describe('missing sources', () => {
    it('a source that does not cover the block is not counted; one that does is', async () => {
      h = harness();
      const subgraph = h.sources.find((s) => s.id === 'subgraph')!;
      subgraph.covered = false;
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      expect(h.store.adm().missingSources).toEqual([]);
      expect(subgraph.coversCalls).toContain(BLOCK);

      const second = { txHash: '0x' + 'cd'.repeat(32) };
      subgraph.covered = true;
      await h.rec.ingest(ev('ws', second));
      await h.rec.ingest(ev('getlogs', second));
      const key2 = evidenceOf(ev('ws', second)).eventKey;
      expect(h.store.adm(key2).missingSources).toEqual(['subgraph']);
    });

    it('a source that already observed the key is never missing', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      await h.rec.ingest(ev('subgraph'));
      expect(h.store.adm().missingSources).toEqual(['subgraph']); // snapshot at admission
      // q=3, all three present
      const h3 = harness({ q: 3 });
      await h3.rec.ingest(ev('ws'));
      await h3.rec.ingest(ev('getlogs'));
      await h3.rec.ingest(ev('subgraph'));
      expect(h3.store.adm().missingSources).toEqual([]);
      h = h3;
    });

    it('canonical admission uses the canonical block for coverage', async () => {
      h = harness({}, async () => foundResult(ev('ws', { blockNumber: 100 })));
      h.sources.forEach((s) => {
        s.covers = (b: number) => b >= 100;
      });
      await h.rec.ingest(ev('ws', { blockNumber: 50 }));
      await h.rec.ingest(dissent('getlogs', { blockNumber: 50 }));
      await flush();
      expect(h.store.adm().via).toBe('canonical');
      expect(h.store.adm().missingSources).toEqual(['subgraph']);
    });

    it('a throwing covers() does not break admission', async () => {
      h = harness();
      h.sources[2].covers = () => {
        throw new Error('covers broke');
      };
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.store.adm().missingSources).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ drops

  describe('dropped observations', () => {
    it('wrong address is dropped and counted', async () => {
      h = harness();
      await h.rec.ingest(ev('ws', { contract: '0x' + '11'.repeat(20) }));
      expect(h.store.events.size).toBe(0);
      expect(h.store.observations).toHaveLength(0);
      expect(h.metrics.snapshot()['dropped_address_mismatch{ws}']).toBe(1);
      expect(h.metrics.snapshot().observation).toBeUndefined();
    });

    it('wrong chain is dropped and counted', async () => {
      h = harness();
      await h.rec.ingest(ev('getlogs', { chainId: '1' }));
      expect(h.store.events.size).toBe(0);
      expect(h.metrics.snapshot()['dropped_chain_mismatch{getlogs}']).toBe(1);
    });
  });

  // ---------------------------------------------------------------- removed

  describe('removed logs', () => {
    it('a removed log for a key that is not admitted -> REJECTED(removed)', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('ws', { removed: true }));
      const row = h.store.row();
      expect(row.state).toBe('REJECTED');
      expect(row.rejectReason).toBe('removed');
      expect(row.nextActionAt).toBeNull();
      expect(h.metrics.snapshot().rejected_removed).toBe(1);
      // removed observations are stored
      expect(h.store.observations.some((o) => o.removed)).toBe(true);
    });

    it('a removed log as the first observation of a key -> REJECTED', async () => {
      h = harness();
      await h.rec.ingest(ev('ws', { removed: true }));
      expect(h.store.row().state).toBe('REJECTED');
    });

    it('a removed log for a CONFLICT key -> REJECTED and never resolved', async () => {
      h = harness({}, async () => ({ status: 'no_receipt' }));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await h.rec.ingest(ev('ws', { removed: true }));
      await flush();
      expect(h.store.row().state).toBe('REJECTED');
      expect(h.store.row().rejectReason).toBe('removed');
      // the kick scheduled before the removal finds a REJECTED key
      expect(h.resolve).not.toHaveBeenCalled();
      await advance(60000);
      await h.rec.sweep();
      expect(h.store.row().state).toBe('REJECTED');
      expect(h.resolve).not.toHaveBeenCalled();
    });

    it('removed observations do not count toward the quorum', async () => {
      h = harness({ q: 2 });
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs', { removed: true }));
      expect(h.store.row().state).toBe('REJECTED');
      expect(h.store.admissions.size).toBe(0);
    });

    it('an observation after REJECTED is ignored', async () => {
      h = harness();
      await h.rec.ingest(ev('ws', { removed: true }));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      expect(h.store.row().state).toBe('REJECTED');
      expect(h.store.admissions.size).toBe(0);
      expect(h.metrics.snapshot().observation_after_rejected).toBe(2);
    });
  });

  // ---------------------------------------------------------- serialisation

  describe('per-key serialisation', () => {
    it('two concurrent ingests of the same key admit exactly once', async () => {
      h = harness();
      await Promise.all([h.rec.ingest(ev('ws')), h.rec.ingest(ev('getlogs'))]);
      expect(h.store.admitCalls).toBe(1);
      expect(h.store.row().state).toBe('ADMITTED');
      expect(h.metrics.snapshot().admitted_quorum).toBe(1);
    });

    it('many concurrent ingests of the same key admit exactly once', async () => {
      h = harness({ q: 1 });
      await Promise.all(
        [ev('ws'), ev('getlogs'), ev('subgraph'), ev('ws')].map((e) =>
          h.rec.ingest(e),
        ),
      );
      expect(h.store.admitCalls).toBe(1);
      expect(h.metrics.snapshot().admitted_quorum).toBe(1);
    });

    it('a concurrent sweep and ingest for the same key do not double-handle it', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.ingest(ev('ws'));
      await advance(h.cfg.holdMs);
      await Promise.all([h.rec.sweep(), h.rec.ingest(ev('getlogs'))]);
      await flush();
      expect(h.store.admitCalls).toBe(1);
      expect(h.store.row().state).toBe('ADMITTED');
    });

    it('the key lock is not held across the canonical call: ingest for the same key returns', async () => {
      let release: (r: CanonicalResult) => void = () => undefined;
      h = harness({}, () => new Promise<CanonicalResult>((r) => (release = r)));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await flush();
      expect(h.resolve).toHaveBeenCalledTimes(1);

      let done = false;
      void h.rec.ingest(ev('subgraph')).then(() => {
        done = true;
      });
      await advance(5000);
      expect(done).toBe(true);
      expect(
        h.store.observations.filter((o) => o.source === 'subgraph'),
      ).toHaveLength(1);
      // a second lookup for the same key is not started while one is in flight
      await h.rec.sweep();
      expect(h.resolve).toHaveBeenCalledTimes(1);
      release({ status: 'no_receipt' });
      await flush();
    });

    it('different keys run concurrently (one key blocked in canonical does not block another)', async () => {
      let release: (r: CanonicalResult) => void = () => undefined;
      h = harness({}, (req) =>
        req.txHash === TX_HASH
          ? new Promise<CanonicalResult>((r) => {
              release = r;
            })
          : Promise.resolve({ status: 'no_receipt' } as CanonicalResult),
      );
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await flush(); // key 1 resolve in flight and blocked
      expect(h.resolve).toHaveBeenCalledTimes(1);

      await h.rec.ingest(ev('ws', { txHash: '0x' + 'ee'.repeat(32) }));
      await h.rec.ingest(ev('getlogs', { txHash: '0x' + 'ee'.repeat(32) }));
      const key2 = evidenceOf(
        ev('ws', { txHash: '0x' + 'ee'.repeat(32) }),
      ).eventKey;
      expect(h.store.row(key2).state).toBe('ADMITTED');

      release(foundResult(ev('ws')));
      await flush();
      expect(h.store.row().state).toBe('ADMITTED');
    });
  });

  // ----------------------------------------------------------- robustness

  describe('failures never escape', () => {
    it.each([
      'recordObservation',
      'getEvent',
      'listObservations',
      'getAdmission',
      'transition',
      'admit',
      'flagConflictAfterAdmit',
    ])('ingest does not throw when store.%s throws', async (method) => {
      h = harness({ q: method === 'transition' ? 2 : 1 });
      // get the key into a state where the failing method is reached
      if (method === 'getAdmission' || method === 'flagConflictAfterAdmit') {
        await h.rec.ingest(ev('ws'));
      }
      if (method === 'transition') {
        await h.rec.ingest(ev('ws'));
        return await expectNoThrowWith(method, () =>
          h.rec.ingest(ev('getlogs', { removed: true })),
        );
      }
      const e =
        method === 'getAdmission' || method === 'flagConflictAfterAdmit'
          ? dissent('getlogs')
          : ev('getlogs');
      await expectNoThrowWith(method, () => h.rec.ingest(e));
    });

    async function expectNoThrowWith(
      method: string,
      fn: () => Promise<void>,
    ): Promise<void> {
      h.store.failOn = method;
      const before = h.metrics.snapshot().ingest_error ?? 0;
      await expect(fn()).resolves.toBeUndefined();
      expect(h.metrics.snapshot().ingest_error ?? 0).toBe(before + 1);
      h.store.failOn = null;
    }

    it('a failed ingest does not wedge the key lock', async () => {
      h = harness();
      h.store.failOn = 'recordObservation';
      await h.rec.ingest(ev('ws'));
      h.store.failOn = null;
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('getlogs'));
      expect(h.store.row().state).toBe('ADMITTED');
    });

    it('ingest does not throw on a malformed event', async () => {
      h = harness();
      await expect(
        h.rec.ingest(ev('ws', { txHash: 'not-a-hash' })),
      ).resolves.toBeUndefined();
      expect(h.metrics.snapshot().ingest_error).toBe(1);
    });

    it('sweep does not throw when the store throws', async () => {
      h = harness();
      h.store.failOn = 'dueEvents';
      await expect(h.rec.sweep()).resolves.toBeUndefined();
      expect(h.metrics.snapshot().sweep_error).toBe(1);
    });

    it('a failing row does not stop the sweep of other rows', async () => {
      h = harness({}, async (req) => {
        if (req.txHash === TX_HASH) throw new Error('bad one');
        return foundResult(ev('ws', { txHash: req.txHash }));
      });
      const other = '0x' + 'ee'.repeat(32);
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(ev('ws', { txHash: other }));
      await advance(h.cfg.holdMs);
      await h.rec.sweep();
      expect(h.store.row().state).toBe('CONFLICT');
      expect(
        h.store.row(evidenceOf(ev('ws', { txHash: other })).eventKey).state,
      ).toBe('ADMITTED');
    });

    it('the timer callback never throws out when the store throws', async () => {
      h = harness();
      h.store.failOn = 'dueEvents';
      h.rec.start();
      await expect(advance(3 * h.cfg.sweepMs)).resolves.toBeUndefined();
      expect(h.metrics.snapshot().sweep_error).toBeGreaterThanOrEqual(1);
    });

    it('a throwing metrics object does not let ingest throw', async () => {
      h = harness();
      (h.metrics as any).inc = () => {
        throw new Error('metrics broke');
      };
      await expect(h.rec.ingest(ev('ws'))).resolves.toBeUndefined();
    });
  });

  // ------------------------------------------------------------ lifecycle

  describe('start / stop / sweep', () => {
    it('sweep is single-flight', async () => {
      h = harness();
      await h.rec.ingest(ev('ws'));
      await advance(h.cfg.holdMs);
      const dueSpy = jest.spyOn(h.store, 'dueEvents');
      const a = h.rec.sweep();
      const b = h.rec.sweep();
      expect(a).toBe(b);
      await a;
      expect(dueSpy).toHaveBeenCalledTimes(1);
      await h.rec.sweep();
      expect(dueSpy).toHaveBeenCalledTimes(2);
    });

    it('start is idempotent and sweeps every sweepMs', async () => {
      h = harness();
      const dueSpy = jest.spyOn(h.store, 'dueEvents');
      h.rec.start();
      h.rec.start();
      await advance(h.cfg.sweepMs * 3);
      expect(dueSpy).toHaveBeenCalledTimes(3);
    });

    it('stop clears the timer and waits for an in-flight sweep', async () => {
      let release: (r: CanonicalResult) => void = () => undefined;
      h = harness({}, () => new Promise<CanonicalResult>((r) => (release = r)));
      await h.rec.ingest(ev('ws'));
      h.rec.start();
      await advance(h.cfg.holdMs + h.cfg.sweepMs);
      expect(h.resolve).toHaveBeenCalledTimes(1);

      let stopped = false;
      const p = h.rec.stop().then(() => {
        stopped = true;
      });
      await flush();
      expect(stopped).toBe(false); // sweep still in flight
      release(foundResult(ev('ws')));
      await p;
      expect(stopped).toBe(true);
      expect(h.store.row().state).toBe('ADMITTED');

      // no more sweeps after stop
      const dueSpy = jest.spyOn(h.store, 'dueEvents');
      await advance(10 * h.cfg.sweepMs);
      expect(dueSpy).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('stop does not let an in-flight sweep work through the remaining due keys', async () => {
      h = harness(
        {},
        () =>
          new Promise<CanonicalResult>((r) =>
            setTimeout(() => r({ status: 'no_receipt' }), 200),
          ),
      );
      const hashes = Array.from(
        { length: 30 },
        (_, i) => '0x' + i.toString(16).padStart(64, '0'),
      );
      for (const txHash of hashes) await h.rec.ingest(ev('ws', { txHash }));
      await advance(h.cfg.holdMs);
      const sweeping = h.rec.sweep();
      await advance(50); // first batch of lookups in flight
      const inFlight = h.resolve.mock.calls.length;
      expect(inFlight).toBeGreaterThan(0);
      expect(inFlight).toBeLessThan(hashes.length);
      const stopping = h.rec.stop();
      await advance(5000);
      await Promise.all([sweeping, stopping]);
      expect(h.resolve.mock.calls.length).toBe(inFlight);
      // the untouched keys are still due, so a restarted sweep picks them up
      const due = await h.store.dueEvents(new Date(Date.now()), 100);
      expect(due.length).toBeGreaterThan(0);
    });

    it('after stop, ingest writes nothing, counts the drop and schedules no timer', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.stop();
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      expect(h.store.events.size).toBe(0);
      expect(h.store.observations).toHaveLength(0);
      expect(h.metrics.snapshot()['ingest_after_stop{ws}']).toBe(1);
      expect(h.metrics.snapshot()['ingest_after_stop{getlogs}']).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
      await advance(1000);
      expect(h.resolve).not.toHaveBeenCalled();
    });

    it('stop waits for an ingest whose write is in flight, and that write lands', async () => {
      h = harness();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((r) => (release = r));
      const original = h.store.recordObservation.bind(h.store);
      jest
        .spyOn(h.store, 'recordObservation')
        .mockImplementation(async (...args) => {
          await gate;
          return original(...args);
        });

      const ingesting = h.rec.ingest(ev('ws'));
      await flush();
      expect(h.store.observations).toHaveLength(0);

      let stopped = false;
      const stopping = h.rec.stop().then(() => {
        stopped = true;
      });
      await flush();
      expect(stopped).toBe(false); // the write has not finished

      release();
      await Promise.all([ingesting, stopping]);
      expect(stopped).toBe(true);
      expect(h.store.observations).toHaveLength(1);
      expect(h.store.row().state).toBe('OBSERVED');
    });

    it('the kick timer is unref-ed', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      const unref = jest.fn();
      const orig = global.setTimeout;
      const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((
        fn: any,
        ms: any,
      ) => {
        const t = orig(fn, ms);
        const realUnref = t.unref?.bind(t);
        (t as any).unref = () => {
          unref();
          return realUnref?.();
        };
        return t;
      }) as any);
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      spy.mockRestore();
      expect(unref).toHaveBeenCalled();
    });

    it('stop without start, and stop twice, are harmless', async () => {
      h = harness();
      await expect(h.rec.stop()).resolves.toBeUndefined();
      await expect(h.rec.stop()).resolves.toBeUndefined();
    });

    it('stop cancels a pending canonical kick', async () => {
      h = harness({}, async () => foundResult(ev('ws')));
      await h.rec.ingest(ev('ws'));
      await h.rec.ingest(dissent('getlogs'));
      await h.rec.stop(); // kick timer not yet fired
      await advance(1000);
      expect(h.resolve).not.toHaveBeenCalled();
      expect(h.store.row().state).toBe('CONFLICT');
    });

    it('timers are unref-ed so they do not keep the process alive', async () => {
      h = harness();
      const unref = jest.fn();
      const orig = global.setInterval;
      const spy = jest.spyOn(global, 'setInterval').mockImplementation(((
        fn: any,
        ms: any,
      ) => {
        const t = orig(fn, ms);
        const realUnref = t.unref?.bind(t);
        (t as any).unref = () => {
          unref();
          return realUnref?.();
        };
        return t;
      }) as any);
      h.rec.start();
      spy.mockRestore();
      expect(unref).toHaveBeenCalled();
    });
  });
});

describe('ReconcilerService state-change listener', () => {
  let rec: ReconcilerService;
  let store: FakeStore;
  let changes: StateChange[];
  let resolve: jest.Mock<Promise<CanonicalResult>, [CanonicalRequest]>;

  function build(
    cfgOverrides: Partial<DoriConfig> = {},
    listener: (c: StateChange) => void = (c) => changes.push(c),
  ): void {
    const cfg = cfgWith(cfgOverrides);
    store = new FakeStore();
    changes = [];
    resolve = jest.fn<Promise<CanonicalResult>, [CanonicalRequest]>(
      async () => ({ status: 'no_receipt' }) as CanonicalResult,
    );
    const sources = [
      fakeSource('ws'),
      fakeSource('getlogs'),
      fakeSource('subgraph'),
    ];
    rec = new ReconcilerService(
      cfg,
      store,
      { resolve },
      new InMemoryMetrics(),
      () => sources,
      Date.now,
      listener,
    );
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
  });
  afterEach(async () => {
    await rec.stop();
    jest.useRealTimers();
  });

  it('first observation, then quorum admission', async () => {
    build();
    await rec.ingest(ev('ws'));
    await rec.ingest(ev('getlogs'));
    expect(changes).toEqual([
      { eventKey: KEY, from: null, to: 'OBSERVED', source: 'ws' },
      {
        eventKey: KEY,
        from: 'OBSERVED',
        to: 'ADMITTED',
        via: 'quorum',
        q: 2,
        sources: ['getlogs', 'ws'],
        missingSources: ['subgraph'],
      },
    ]);
  });

  it('a duplicate observation reports nothing', async () => {
    build();
    await rec.ingest(ev('ws'));
    await rec.ingest(ev('ws'));
    expect(changes).toHaveLength(1);
  });

  it('digest conflict, then canonical admission', async () => {
    build();
    resolve.mockImplementation(async () => foundResult(ev('ws')));
    await rec.ingest(ev('ws'));
    await rec.ingest(dissent('getlogs'));
    await advance(1);
    expect(changes.map((c) => [c.from, c.to, c.reason ?? c.via])).toEqual([
      [null, 'OBSERVED', undefined],
      ['OBSERVED', 'CONFLICT', 'digest_conflict'],
      ['CONFLICT', 'ADMITTED', 'canonical'],
    ]);
  });

  it('hold expiry, then canonical rejection of a phantom key', async () => {
    build();
    resolve.mockImplementation(
      async () =>
        ({ status: 'absent', reason: 'log_missing' }) as CanonicalResult,
    );
    await rec.ingest(ev('ws'));
    rec.start();
    await advance(cfgWith().holdMs + cfgWith().sweepMs);
    expect(changes.map((c) => [c.from, c.to, c.reason])).toEqual([
      [null, 'OBSERVED', undefined],
      ['OBSERVED', 'CONFLICT', 'hold_expired'],
      ['CONFLICT', 'REJECTED', 'log_missing'],
    ]);
  });

  it('q=1: admission, then a dissent is reported as conflict_after_admit once', async () => {
    build({ q: 1 });
    await rec.ingest(ev('ws'));
    await rec.ingest(dissent('getlogs'));
    await rec.ingest(dissent('getlogs')); // redelivery: already flagged
    expect(changes.map((c) => [c.from, c.to, c.reason ?? c.via])).toEqual([
      [null, 'OBSERVED', undefined],
      ['OBSERVED', 'ADMITTED', 'quorum'],
      ['ADMITTED', 'ADMITTED', 'conflict_after_admit'],
    ]);
    expect(changes[2].source).toBe('getlogs');
  });

  it('a removed log rejects an unadmitted key', async () => {
    build();
    await rec.ingest(ev('ws'));
    await rec.ingest(ev('getlogs', { removed: true }));
    expect(changes.map((c) => [c.from, c.to, c.reason])).toEqual([
      [null, 'OBSERVED', undefined],
      ['OBSERVED', 'REJECTED', 'removed'],
    ]);
  });

  it('a throwing listener never breaks reconciliation', async () => {
    build({}, () => {
      throw new Error('listener bug');
    });
    await rec.ingest(ev('ws'));
    await rec.ingest(ev('getlogs'));
    expect(store.row().state).toBe('ADMITTED');
  });

  it('runs without a listener', async () => {
    build();
    rec = new ReconcilerService(
      cfgWith(),
      store,
      { resolve },
      new InMemoryMetrics(),
      () => [],
    );
    await rec.ingest(ev('ws'));
    expect(store.row().state).toBe('OBSERVED');
  });
});
