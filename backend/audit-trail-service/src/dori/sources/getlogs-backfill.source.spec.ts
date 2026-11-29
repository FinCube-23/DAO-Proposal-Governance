import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { DoriConfig } from '../dori.config';
import { HeadProvider, NormalizedEvent } from '../dori.types';
import { InMemoryMetrics } from '../metrics';
import { JsonRpcHttpClient } from '../rpc.client';
import { GetLogsBackfillSource } from './getlogs-backfill.source';

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TOPIC0 =
  '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e';
const INTERVAL = 15000;

const pad32 = (n: number): string =>
  '0x' + BigInt(n).toString(16).padStart(64, '0');

function makeCfg(overrides: Partial<DoriConfig> = {}): DoriConfig {
  return {
    enabled: true,
    q: 2,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    topic0: TOPIC0,
    proposalType: null,
    sources: ['ws', 'getlogs', 'subgraph'],
    wsUrl: null,
    rpcUrl: 'http://127.0.0.1:1/secret-key',
    headRpcUrl: null,
    canonicalRpcUrl: null,
    subgraphUrl: null,
    headPollMs: 1000,
    requestTimeoutMs: 2000,
    wsBoundByHead: true,
    wsReconnectMinMs: 1000,
    wsReconnectMaxMs: 30000,
    wsStallMs: 0,
    backfillFromBlock: 100,
    backfillToBlock: null,
    backfillMaxRange: 10,
    backfillIntervalMs: INTERVAL,
    backfillConfirmations: 0,
    subgraphPollMs: 5000,
    subgraphPageSize: 500,
    holdMs: 30000,
    canonicalMaxAttempts: 5,
    canonicalBackoffMs: 2000,
    unresolvedRetryMs: 60000,
    sweepMs: 2000,
    ...overrides,
  };
}

/** A realistic eth_getLogs log of ProposalAdded(type, id, ""). */
function rpcLog(
  block: number,
  logIndex: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    address: CONTRACT,
    topics: [TOPIC0, pad32(0), pad32(block * 1000 + logIndex)],
    data: '0x' + '20'.padStart(64, '0') + '0'.repeat(64),
    blockNumber: '0x' + block.toString(16),
    transactionHash: pad32(block * 1000 + logIndex + 7),
    logIndex: '0x' + logIndex.toString(16),
    removed: false,
    ...overrides,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Range {
  from: number;
  to: number;
}
interface GetLogsFilter {
  fromBlock: string;
  toBlock: string;
  address: string;
  topics: string[];
}

/** A jest fake for the rpc client; records every eth_getLogs filter. */
class FakeRpc {
  filters: GetLogsFilter[] = [];
  methods: string[] = [];
  /** Per-call behaviour; default returns []. */
  handler: (filter: GetLogsFilter, n: number) => Promise<unknown> | unknown =
    () => [];
  inFlight = 0;
  maxInFlight = 0;

  call = jest.fn(async (method: string, params: unknown[] = []) => {
    this.methods.push(method);
    const filter = params[0] as GetLogsFilter;
    this.filters.push(filter);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      return await this.handler(filter, this.filters.length);
    } finally {
      this.inFlight--;
    }
  });

  ranges(): Range[] {
    return this.filters.map((f) => ({
      from: parseInt(f.fromBlock, 16),
      to: parseInt(f.toBlock, 16),
    }));
  }
}

class FakeHead implements HeadProvider {
  value: number | null;
  calls = 0;
  inFlight = 0;
  maxInFlight = 0;
  delayMs = 0;
  throws = false;
  constructor(value: number | null) {
    this.value = value;
  }
  fetchHead = jest.fn(async (): Promise<number | null> => {
    this.calls++;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.delayMs > 0) {
        await new Promise((r) => setTimeout(r, this.delayMs));
      }
      if (this.throws) throw new Error('head down');
      return this.value;
    } finally {
      this.inFlight--;
    }
  });
  lastHead(): number | null {
    return this.value;
  }
}

describe('GetLogsBackfillSource', () => {
  let warn: jest.SpyInstance;
  let sources: GetLogsBackfillSource[];

  beforeEach(() => {
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    sources = [];
  });

  afterEach(async () => {
    for (const s of sources) await s.stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function build(
    cfgOverrides: Partial<DoriConfig>,
    rpc: { call: (...args: any[]) => Promise<any> },
    head: HeadProvider,
  ) {
    const events: NormalizedEvent[] = [];
    const sink = jest.fn(async (e: NormalizedEvent) => {
      events.push(e);
    });
    const metrics = new InMemoryMetrics();
    const src = new GetLogsBackfillSource(
      makeCfg(cfgOverrides),
      rpc,
      head,
      sink,
      metrics,
    );
    sources.push(src);
    return { src, events, sink, metrics };
  }

  const flush = () => jest.advanceTimersByTimeAsync(0);

  describe('with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    it('(a) chunks 100..125 with maxRange 10 into [100-109],[110-119],[120-125]', async () => {
      const rpc = new FakeRpc();
      const { src, metrics } = build({}, rpc, new FakeHead(125));
      expect(src.watermark()).toBeNull();
      await src.start();
      await flush();
      expect(rpc.ranges()).toEqual([
        { from: 100, to: 109 },
        { from: 110, to: 119 },
        { from: 120, to: 125 },
      ]);
      expect(rpc.methods.every((m) => m === 'eth_getLogs')).toBe(true);
      expect(src.watermark()).toBe(125);
      expect(metrics.snapshot().getlogs_error).toBeUndefined();
    });

    it('(a) uses the first tick right after start (no initial delay) and then the interval', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(105);
      const { src } = build({}, rpc, head);
      await src.start();
      await flush();
      expect(head.calls).toBe(1);
      await jest.advanceTimersByTimeAsync(INTERVAL - 1);
      expect(head.calls).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(head.calls).toBe(2);
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(head.calls).toBe(3);
    });

    it('(a) sends minimal 0x-hex quantities, the contract address and topic0', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { backfillFromBlock: 9163684, backfillMaxRange: 100 },
        rpc,
        new FakeHead(9163684 + 2),
      );
      await src.start();
      await flush();
      expect(rpc.filters).toEqual([
        {
          fromBlock: '0x8bd3a4',
          toBlock: '0x8bd3a6',
          address: CONTRACT,
          topics: [TOPIC0],
        },
      ]);
    });

    it('treats a null backfillFromBlock as 0', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { backfillFromBlock: null, backfillMaxRange: 100 },
        rpc,
        new FakeHead(5),
      );
      await src.start();
      await flush();
      expect(rpc.filters).toHaveLength(1);
      expect(rpc.filters[0].fromBlock).toBe('0x0');
      expect(rpc.filters[0].toBlock).toBe('0x5');
    });

    it('does nothing when start > upper (head below the start block)', async () => {
      const rpc = new FakeRpc();
      const { src } = build({}, rpc, new FakeHead(99));
      await src.start();
      await flush();
      expect(rpc.call).not.toHaveBeenCalled();
      expect(src.watermark()).toBeNull();
    });

    it('(b) the watermark advances only on success: failing 2nd chunk leaves 109, next tick resumes at 110', async () => {
      const rpc = new FakeRpc();
      rpc.handler = (_f, n) => {
        if (n === 2) throw new Error('boom');
        return [];
      };
      const { src, metrics } = build({}, rpc, new FakeHead(125));
      await src.start();
      await flush();
      expect(rpc.ranges()).toEqual([
        { from: 100, to: 109 },
        { from: 110, to: 119 },
      ]);
      expect(src.watermark()).toBe(109);
      expect(metrics.snapshot().getlogs_error).toBe(1);
      expect(warn).toHaveBeenCalled();
      expect(src.covers(109)).toBe(true);
      expect(src.covers(110)).toBe(false);

      rpc.handler = () => [];
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(rpc.ranges().slice(2)).toEqual([
        { from: 110, to: 119 },
        { from: 120, to: 125 },
      ]);
      expect(src.watermark()).toBe(125);
    });

    it('(b) a failed chunk (rpc error) does not advance even when earlier logs were already delivered', async () => {
      const rpc = new FakeRpc();
      rpc.handler = (f) =>
        parseInt(f.fromBlock, 16) === 100
          ? [rpcLog(101, 0)]
          : Promise.reject(new Error('x'));
      const { src, events } = build({}, rpc, new FakeHead(125));
      await src.start();
      await flush();
      expect(events.map((e) => e.blockNumber)).toEqual([101]);
      expect(src.watermark()).toBe(109);
    });

    it('(b) a non-array eth_getLogs result is a failure and does not advance', async () => {
      const rpc = new FakeRpc();
      rpc.handler = () => ({ not: 'an array' });
      const { src, metrics } = build({}, rpc, new FakeHead(125));
      await src.start();
      await flush();
      expect(src.watermark()).toBeNull();
      expect(metrics.snapshot().getlogs_error).toBe(1);
      expect(rpc.filters).toHaveLength(1);
    });

    it('(b) a sink failure is counted as sink_error, delivery continues and the chunk completes', async () => {
      const rpc = new FakeRpc();
      rpc.handler = (f) =>
        parseInt(f.fromBlock, 16) === 100
          ? [rpcLog(101, 0), rpcLog(102, 0), rpcLog(103, 0)]
          : [];
      const { src, sink, events, metrics } = build({}, rpc, new FakeHead(109));
      sink.mockImplementationOnce(async () => {
        throw new Error('sink down');
      });
      await src.start();
      await flush();
      expect(metrics.snapshot()['sink_error{getlogs}']).toBe(1);
      expect(events.map((e) => e.blockNumber)).toEqual([102, 103]);
      expect(src.watermark()).toBe(109);
    });

    it('(c) upper is head - confirmations when that is smaller than backfillToBlock', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { backfillConfirmations: 5, backfillToBlock: 150 },
        rpc,
        new FakeHead(120),
      );
      await src.start();
      await flush();
      expect(rpc.ranges()).toEqual([
        { from: 100, to: 109 },
        { from: 110, to: 115 },
      ]);
      expect(src.watermark()).toBe(115);
    });

    it('(c) upper is backfillToBlock when that is smaller than head - confirmations', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { backfillConfirmations: 5, backfillToBlock: 112 },
        rpc,
        new FakeHead(500),
      );
      await src.start();
      await flush();
      expect(rpc.ranges()).toEqual([
        { from: 100, to: 109 },
        { from: 110, to: 112 },
      ]);
      expect(src.watermark()).toBe(112);
      // Later ticks never go past backfillToBlock either.
      await jest.advanceTimersByTimeAsync(INTERVAL * 3);
      expect(rpc.filters).toHaveLength(2);
    });

    it('(c) follows a rising head, scanning only the new blocks', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(109);
      const { src } = build({ backfillConfirmations: 2 }, rpc, head);
      await src.start();
      await flush();
      expect(rpc.ranges()).toEqual([{ from: 100, to: 107 }]);
      head.value = 125;
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(rpc.ranges().slice(1)).toEqual([
        { from: 108, to: 117 },
        { from: 118, to: 123 },
      ]);
      expect(src.watermark()).toBe(123);
    });

    it('(c) no head: counted, nothing scanned, next tick retries; a throwing head is treated as no head', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(null);
      const { src, metrics } = build({}, rpc, head);
      await src.start();
      await flush();
      expect(metrics.snapshot().getlogs_no_head).toBe(1);
      expect(rpc.call).not.toHaveBeenCalled();
      head.throws = true;
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(metrics.snapshot().getlogs_no_head).toBe(2);
      head.throws = false;
      head.value = 104;
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(rpc.ranges()).toEqual([{ from: 100, to: 104 }]);
    });

    it('(d) includes the 32-byte padded proposalType topic when configured', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { proposalType: 3, backfillMaxRange: 100 },
        rpc,
        new FakeHead(110),
      );
      await src.start();
      await flush();
      expect(rpc.filters[0].topics).toEqual([
        TOPIC0,
        '0x' + '0'.repeat(63) + '3',
      ]);
      expect(rpc.filters[0].topics[1]).toHaveLength(66);
    });

    it('(d) a configured proposalType of 0 still adds the topic (0 is not "unset")', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { proposalType: 0, backfillMaxRange: 100 },
        rpc,
        new FakeHead(110),
      );
      await src.start();
      await flush();
      expect(rpc.filters[0].topics).toEqual([TOPIC0, '0x' + '0'.repeat(64)]);
    });

    it('(d) a multi-digit proposalType is left-padded hex', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { proposalType: 255, backfillMaxRange: 100 },
        rpc,
        new FakeHead(110),
      );
      await src.start();
      await flush();
      expect(rpc.filters[0].topics[1]).toBe('0x' + '0'.repeat(62) + 'ff');
    });

    it('(d) the proposalType topic is absent when not configured', async () => {
      const rpc = new FakeRpc();
      const { src } = build(
        { proposalType: null, backfillMaxRange: 100 },
        rpc,
        new FakeHead(110),
      );
      await src.start();
      await flush();
      expect(rpc.filters[0].topics).toEqual([TOPIC0]);
    });

    it('(e) requestScan runs a tick immediately, without waiting for the interval, and keeps the chain going', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(109);
      const { src } = build({}, rpc, head);
      await src.start();
      await flush();
      expect(rpc.filters).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);

      head.value = 112;
      await jest.advanceTimersByTimeAsync(1000); // far from the interval
      src.requestScan();
      await flush();
      expect(rpc.ranges().slice(1)).toEqual([{ from: 110, to: 112 }]);
      expect(src.watermark()).toBe(112);

      // The old pending timer was replaced: next periodic tick is a full
      // interval after the requested one, not the original schedule.
      expect(jest.getTimerCount()).toBe(1);
      const callsBefore = head.calls;
      await jest.advanceTimersByTimeAsync(INTERVAL - 1);
      expect(head.calls).toBe(callsBefore);
      await jest.advanceTimersByTimeAsync(1);
      expect(head.calls).toBe(callsBefore + 1);
    });

    it('(e) requestScan(fromBlock) lowers the watermark to fromBlock-1 and rescans from there', async () => {
      const rpc = new FakeRpc();
      const { src, events } = build({}, rpc, new FakeHead(125));
      rpc.handler = (f) =>
        parseInt(f.fromBlock, 16) === 110 ? [rpcLog(111, 3)] : [];
      await src.start();
      await flush();
      expect(src.watermark()).toBe(125);
      events.length = 0;
      rpc.filters = [];

      src.requestScan(110);
      // lowered synchronously, before the tick completes
      expect(src.watermark()).toBe(109);
      await flush();
      expect(rpc.ranges()).toEqual([
        { from: 110, to: 119 },
        { from: 120, to: 125 },
      ]);
      expect(events.map((e) => e.blockNumber)).toEqual([111]);
      expect(src.watermark()).toBe(125);
    });

    it('(e) requestScan never raises the watermark', async () => {
      const rpc = new FakeRpc();
      const { src } = build({}, rpc, new FakeHead(125));
      await src.start();
      await flush();
      expect(src.watermark()).toBe(125);
      rpc.filters = [];

      src.requestScan(500);
      expect(src.watermark()).toBe(125);
      await flush();
      src.requestScan(126); // fromBlock - 1 === watermark: not lower
      expect(src.watermark()).toBe(125);
      await flush();
      src.requestScan(126_000_000);
      await flush();
      expect(src.watermark()).toBe(125);
      expect(rpc.filters).toHaveLength(0);
    });

    it('(e) requestScan with a fromBlock is ignored for the watermark while it is still null', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(null);
      const { src } = build({}, rpc, head);
      await src.start();
      await flush();
      expect(src.watermark()).toBeNull();
      head.value = 104;
      src.requestScan(50);
      await flush();
      expect(rpc.ranges()).toEqual([{ from: 100, to: 104 }]);
      expect(src.watermark()).toBe(104);
    });

    it('(e) lowering the watermark during a running tick: the walk restarts from the lowered watermark and never raises it', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(125);
      const { src } = build({}, rpc, head);
      await src.start();
      await flush();
      expect(src.watermark()).toBe(125);
      rpc.filters = [];

      head.value = 145;
      const gate = deferred<unknown[]>();
      rpc.handler = (_f, n) => (n === 1 ? gate.promise : []);
      await jest.advanceTimersByTimeAsync(INTERVAL); // tick 2 starts, chunk 126-135 in flight
      expect(rpc.ranges()).toEqual([{ from: 126, to: 135 }]);

      src.requestScan(110);
      expect(src.watermark()).toBe(109);
      gate.resolve([]);
      await flush();
      // The in-flight chunk's end (135) must not overwrite the lowered mark.
      expect(rpc.ranges().slice(1)).toEqual([
        { from: 110, to: 119 },
        { from: 120, to: 129 },
        { from: 130, to: 139 },
        { from: 140, to: 145 },
      ]);
      expect(src.watermark()).toBe(145);
      expect(rpc.maxInFlight).toBe(1);
    });

    it('(f) single-flight: overlapping requestScan calls never run two ticks concurrently, and cause exactly one more tick', async () => {
      const rpc = new FakeRpc();
      rpc.handler = async () => {
        await new Promise((r) => setTimeout(r, 50));
        return [];
      };
      const head = new FakeHead(105);
      head.delayMs = 10;
      const { src } = build({}, rpc, head);
      await src.start();
      // tick 1 is in the head fetch
      src.requestScan();
      src.requestScan();
      await jest.advanceTimersByTimeAsync(20); // into the eth_getLogs call
      src.requestScan();
      src.requestScan();
      await jest.advanceTimersByTimeAsync(30);
      src.requestScan();
      await jest.advanceTimersByTimeAsync(1000);

      expect(head.maxInFlight).toBe(1);
      expect(rpc.maxInFlight).toBe(1);
      // tick 1 + exactly one follow-up tick, however many requests arrived
      expect(head.calls).toBe(2);
      expect(rpc.filters).toHaveLength(1); // second tick had nothing new to scan
      expect(src.watermark()).toBe(105);

      // and the periodic chain is still alive
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(head.calls).toBe(3);
    });

    it('(f) the periodic timer never fires a tick while one is still running', async () => {
      const rpc = new FakeRpc();
      const gate = deferred<unknown[]>();
      rpc.handler = () => gate.promise;
      const head = new FakeHead(105);
      // a huge request timeout keeps the call deadline out of this scenario
      const { src } = build({ requestTimeoutMs: 1e8 }, rpc, head);
      await src.start();
      await jest.advanceTimersByTimeAsync(INTERVAL * 5);
      // setTimeout chain: no periodic timer is scheduled while the tick is in
      // flight (the single timer left is the call deadline)
      expect(head.calls).toBe(1);
      expect(rpc.filters).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(1);
      gate.resolve([]);
      await flush();
      expect(jest.getTimerCount()).toBe(1);
      expect(src.watermark()).toBe(105);
    });

    it('(g) drops a malformed log and counts it; valid logs are delivered in order with source getlogs', async () => {
      const rpc = new FakeRpc();
      rpc.handler = (f) =>
        parseInt(f.fromBlock, 16) === 100
          ? [
              rpcLog(101, 0),
              rpcLog(102, 5, { topics: [TOPIC0, pad32(0)] }), // too few topics
              rpcLog(103, 1),
              rpcLog(104, 2, { transactionHash: '0x1234' }), // bad hash
              null,
              rpcLog(105, 9, { blockNumber: null }), // pending
              rpcLog(106, 4),
            ]
          : [rpcLog(111, 0, { removed: true })];
      const { src, events, metrics } = build({}, rpc, new FakeHead(119));
      await src.start();
      await flush();
      expect(events.map((e) => [e.blockNumber, e.logIndex, e.source])).toEqual([
        [101, 0, 'getlogs'],
        [103, 1, 'getlogs'],
        [106, 4, 'getlogs'],
        [111, 0, 'getlogs'],
      ]);
      expect(events[0]).toMatchObject({
        chainId: CHAIN_ID,
        contract: CONTRACT,
        proposalType: 0,
        removed: false,
      });
      expect(events[3].removed).toBe(true);
      expect(metrics.snapshot()['dropped_malformed{getlogs}']).toBe(4);
      expect(src.watermark()).toBe(119);
    });

    it('(e) requestScan never lowers the watermark below backfillFromBlock - 1: blocks before the configured range are not rescanned', async () => {
      const rpc = new FakeRpc();
      const { src } = build({ backfillFromBlock: 100 }, rpc, new FakeHead(125));
      await src.start();
      await flush();
      expect(src.watermark()).toBe(125);
      rpc.filters = [];

      src.requestScan(0);
      expect(src.watermark()).toBe(99);
      await flush();
      expect(rpc.ranges()[0]).toEqual({ from: 100, to: 109 });
      expect(rpc.ranges().every((r) => r.from >= 100)).toBe(true);
      expect(src.watermark()).toBe(125);

      // a fromBlock below the range clamps to the floor again
      rpc.filters = [];
      src.requestScan(40);
      expect(src.watermark()).toBe(99);
      await flush();
      expect(rpc.ranges()[0]).toEqual({ from: 100, to: 109 });
      expect(rpc.ranges().every((r) => r.from >= 100)).toBe(true);
    });

    it('(e) with a null backfillFromBlock the floor is block 0 (watermark never below -1)', async () => {
      const rpc = new FakeRpc();
      const { src } = build({ backfillFromBlock: null }, rpc, new FakeHead(15));
      await src.start();
      await flush();
      expect(src.watermark()).toBe(15);
      src.requestScan(0);
      expect(src.watermark()).toBe(-1);
      await flush();
      expect(rpc.ranges().slice(-2)).toEqual([
        { from: 0, to: 9 },
        { from: 10, to: 15 },
      ]);
    });

    it('drops logs the node returned despite the filter (other topic0 / other proposalType), counts them and keeps the rest', async () => {
      const rpc = new FakeRpc();
      const OTHER_TOPIC = '0x' + 'ab'.repeat(32);
      rpc.handler = () => [
        rpcLog(101, 0, { topics: [OTHER_TOPIC, pad32(7), pad32(1)] }),
        rpcLog(102, 0, { topics: [TOPIC0, pad32(3), pad32(2)] }), // other type
        rpcLog(103, 0, {
          topics: [
            TOPIC0.toUpperCase().replace('0X', '0x'),
            pad32(7),
            pad32(3),
          ],
        }),
        rpcLog(104, 0, { topics: [TOPIC0, pad32(7), pad32(4)] }),
      ];
      const { src, events, metrics } = build(
        { proposalType: 7 },
        rpc,
        new FakeHead(109),
      );
      await src.start();
      await flush();
      expect(events.map((e) => e.blockNumber)).toEqual([103, 104]);
      expect(events.every((e) => e.proposalType === 7)).toBe(true);
      expect(metrics.snapshot()['dropped_filter_mismatch{getlogs}']).toBe(2);
      expect(src.watermark()).toBe(109);
    });

    it('without a configured proposalType any type is accepted but a foreign topic0 is still dropped', async () => {
      const rpc = new FakeRpc();
      rpc.handler = () => [
        rpcLog(101, 0, {
          topics: ['0x' + 'cd'.repeat(32), pad32(1), pad32(1)],
        }),
        rpcLog(102, 0, { topics: [TOPIC0, pad32(9), pad32(2)] }),
      ];
      const { src, events, metrics } = build(
        { proposalType: null },
        rpc,
        new FakeHead(109),
      );
      await src.start();
      await flush();
      expect(events.map((e) => [e.blockNumber, e.proposalType])).toEqual([
        [102, 9],
      ]);
      expect(metrics.snapshot()['dropped_filter_mismatch{getlogs}']).toBe(1);
    });

    it('an eth_getLogs call that never settles is abandoned after the deadline: error counted, watermark kept, the next tick retries', async () => {
      const rpc = new FakeRpc();
      rpc.handler = (_f, n) => (n === 1 ? new Promise(() => undefined) : []);
      const { src, metrics } = build(
        { requestTimeoutMs: 2000 },
        rpc,
        new FakeHead(105),
      );
      await src.start();
      await jest.advanceTimersByTimeAsync(5900);
      expect(metrics.snapshot().getlogs_error ?? 0).toBe(0);
      await jest.advanceTimersByTimeAsync(200);
      expect(metrics.snapshot().getlogs_error).toBe(1);
      expect(src.watermark()).toBeNull();
      expect(JSON.stringify(warn.mock.calls)).toContain('deadline');
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(src.watermark()).toBe(105);
      // the deadline timer does not outlive the call
      await src.stop();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('(g) the sink is awaited: the next log is not delivered before the previous sink call settles', async () => {
      const rpc = new FakeRpc();
      rpc.handler = () => [rpcLog(101, 0), rpcLog(102, 0)];
      const { src, sink } = build(
        { backfillMaxRange: 100 },
        rpc,
        new FakeHead(110),
      );
      const gate = deferred<void>();
      sink.mockImplementationOnce(() => gate.promise);
      await src.start();
      await flush();
      expect(sink).toHaveBeenCalledTimes(1);
      expect(src.watermark()).toBeNull(); // chunk not complete yet
      gate.resolve();
      await flush();
      expect(sink).toHaveBeenCalledTimes(2);
      expect(src.watermark()).toBe(110);
    });

    it('(h) covers() is false while the watermark is null and true up to the watermark inclusive', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(null);
      const { src } = build({}, rpc, head);
      expect(src.covers(0)).toBe(false);
      expect(src.covers(100)).toBe(false);
      await src.start();
      await flush();
      expect(src.watermark()).toBeNull();
      expect(src.covers(100)).toBe(false);

      head.value = 119;
      await jest.advanceTimersByTimeAsync(INTERVAL);
      expect(src.watermark()).toBe(119);
      expect(src.covers(119)).toBe(true);
      expect(src.covers(100)).toBe(true);
      // Blocks below backfillFromBlock (100) are never scanned, so never claimed.
      expect(src.covers(99)).toBe(false);
      expect(src.covers(0)).toBe(false);
      expect(src.covers(120)).toBe(false);
      expect(src.covers(Number.MAX_SAFE_INTEGER)).toBe(false);

      src.requestScan(105);
      expect(src.covers(105)).toBe(false);
      expect(src.covers(104)).toBe(true);
      await flush();
      expect(src.covers(119)).toBe(true);
    });

    it('(i) stop() leaves no pending timers and no further ticks', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(105);
      const { src } = build({}, rpc, head);
      await src.start();
      await flush();
      expect(jest.getTimerCount()).toBe(1);
      await src.stop();
      expect(jest.getTimerCount()).toBe(0);
      await src.stop(); // idempotent
      expect(jest.getTimerCount()).toBe(0);
      const calls = head.calls;
      await jest.advanceTimersByTimeAsync(INTERVAL * 10);
      expect(head.calls).toBe(calls);
      src.requestScan();
      src.requestScan(100);
      await flush();
      expect(head.calls).toBe(calls);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('(i) stop() during an in-flight tick: the tick stops at the chunk boundary and never re-arms', async () => {
      const rpc = new FakeRpc();
      const gate = deferred<unknown[]>();
      rpc.handler = (_f, n) => (n === 1 ? gate.promise : []);
      const { src } = build({}, rpc, new FakeHead(125));
      await src.start();
      await flush();
      expect(rpc.filters).toHaveLength(1);
      await src.stop();
      gate.resolve([]);
      await flush();
      expect(rpc.filters).toHaveLength(1); // no 2nd chunk
      expect(jest.getTimerCount()).toBe(0);
      await jest.advanceTimersByTimeAsync(INTERVAL * 5);
      expect(rpc.filters).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('(i) stop() during an in-flight tick with a pending requestScan does not run another tick', async () => {
      const rpc = new FakeRpc();
      const gate = deferred<unknown[]>();
      rpc.handler = (_f, n) => (n === 1 ? gate.promise : []);
      const head = new FakeHead(105);
      const { src } = build({}, rpc, head);
      await src.start();
      await flush();
      src.requestScan();
      await src.stop();
      gate.resolve([]);
      await flush();
      expect(head.calls).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('(i) stop() during the head fetch: nothing is scanned and nothing re-armed', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(125);
      head.delayMs = 100;
      const { src } = build({}, rpc, head);
      await src.start();
      await jest.advanceTimersByTimeAsync(10);
      await src.stop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(rpc.call).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('start() is idempotent and a start after stop does nothing; requestScan before start is ignored', async () => {
      const rpc = new FakeRpc();
      const head = new FakeHead(105);
      const { src } = build({}, rpc, head);
      src.requestScan();
      await flush();
      expect(head.calls).toBe(0);
      await src.start();
      await src.start();
      await flush();
      expect(head.calls).toBe(1);
      await src.stop();
      await src.start();
      await flush();
      expect(head.calls).toBe(1);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('against a real JsonRpcHttpClient and a fake RPC server on 127.0.0.1', () => {
    let server: http.Server;
    let baseUrl: string;
    let requests: { method: string; params: any[]; url: string }[];
    let respond: (body: any, n: number) => { status?: number; json?: unknown };

    beforeEach(async () => {
      requests = [];
      respond = () => ({ json: [] });
      server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const body = JSON.parse(raw);
          requests.push({
            method: body.method,
            params: body.params,
            url: req.url ?? '',
          });
          const r = respond(body, requests.length);
          res.statusCode = r.status ?? 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            r.json === undefined
              ? ''
              : JSON.stringify(
                  r.status && r.status >= 400
                    ? r.json
                    : { jsonrpc: '2.0', id: body.id, result: r.json },
                ),
          );
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2/SECRETAPIKEY123`;
    });

    afterEach(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    });

    async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
      const t0 = Date.now();
      while (!pred()) {
        if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
        await new Promise((r) => setTimeout(r, 5));
      }
    }

    it('timers are unref-ed: neither the periodic timer nor any other timer keeps the process alive', async () => {
      const spy = jest.spyOn(global, 'setTimeout');
      const rpc = new JsonRpcHttpClient(baseUrl, 2000);
      const { src } = build(
        { backfillIntervalMs: 60000 },
        rpc,
        new FakeHead(105),
      );
      await src.start();
      await waitFor(() => src.watermark() === 105);
      await waitFor(() =>
        spy.mock.results.some((r) => (r.value as any)?._idleTimeout === 60000),
      );
      const mine = spy.mock.results
        .map((r) => r.value as any)
        .filter((t) => t && t._idleTimeout === 60000);
      expect(mine.length).toBeGreaterThan(0);
      for (const t of mine) expect(t.hasRef()).toBe(false);
      spy.mockRestore();
      await src.stop();
    });

    it('chunks over real HTTP and delivers ordered events', async () => {
      respond = (body) => {
        const f = body.params[0];
        const from = parseInt(f.fromBlock, 16);
        return from === 100
          ? { json: [rpcLog(100, 1), rpcLog(105, 0)] }
          : { json: [rpcLog(from, 0)] };
      };
      const rpc = new JsonRpcHttpClient(baseUrl, 2000);
      const { src, events } = build(
        { proposalType: 0 },
        rpc,
        new FakeHead(125),
      );
      await src.start();
      await waitFor(() => src.watermark() === 125);
      expect(requests.map((r) => r.method)).toEqual([
        'eth_getLogs',
        'eth_getLogs',
        'eth_getLogs',
      ]);
      expect(
        requests.map((r) => [r.params[0].fromBlock, r.params[0].toBlock]),
      ).toEqual([
        ['0x64', '0x6d'],
        ['0x6e', '0x77'],
        ['0x78', '0x7d'],
      ]);
      expect(requests[0].params[0].topics).toEqual([TOPIC0, pad32(0)]);
      expect(requests[0].params[0].address).toBe(CONTRACT);
      expect(events.map((e) => [e.blockNumber, e.logIndex])).toEqual([
        [100, 1],
        [105, 0],
        [110, 0],
        [120, 0],
      ]);
      await src.stop();
    });

    it('an HTTP error keeps the watermark and the warning does not leak the URL or API key', async () => {
      respond = (_b, n) =>
        n === 2 ? { status: 500, json: { error: 'no' } } : { json: [] };
      const rpc = new JsonRpcHttpClient(baseUrl, 2000);
      const { src, metrics } = build({}, rpc, new FakeHead(125));
      await src.start();
      await waitFor(() => (metrics.snapshot().getlogs_error ?? 0) === 1);
      expect(src.watermark()).toBe(109);
      expect(warn).toHaveBeenCalled();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('SECRETAPIKEY123');
      expect(logged).not.toContain('127.0.0.1');
      expect(logged).not.toContain('http://');
      await src.stop();
    });

    it('an empty / malformed response body is a failure and does not advance', async () => {
      respond = () => ({ status: 200, json: undefined });
      const rpc = new JsonRpcHttpClient(baseUrl, 2000);
      const { src, metrics } = build({}, rpc, new FakeHead(125));
      await src.start();
      await waitFor(() => (metrics.snapshot().getlogs_error ?? 0) === 1);
      expect(src.watermark()).toBeNull();
      await src.stop();
    });
  });
});
