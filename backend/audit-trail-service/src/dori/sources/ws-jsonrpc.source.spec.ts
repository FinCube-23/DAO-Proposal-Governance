import { Logger } from '@nestjs/common';
import { AddressInfo } from 'net';
import WebSocket = require('ws');
import { DoriConfig } from '../dori.config';
import { HeadSource, NormalizedEvent } from '../dori.types';
import { InMemoryMetrics } from '../metrics';
import { encodeLogDataBytes } from '../normalize';
import { WsJsonRpcSource } from './ws-jsonrpc.source';

jest.setTimeout(15000);

const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TOPIC0 =
  '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e';
const CHAIN_ID = '11155111';
const URL_SECRET = 'SECRETAPIKEY123';

// --- helpers ----------------------------------------------------------------

async function waitFor(
  cond: () => boolean,
  what: string,
  timeoutMs = 4000,
): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for: ${what}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pad32 = (n: number | bigint) => '0x' + n.toString(16).padStart(64, '0');

function mkLog(o: {
  block: number;
  logIndex?: number;
  proposalId?: number;
  type?: number;
  removed?: boolean;
  tx?: number;
  data?: string;
}): Record<string, unknown> {
  return {
    address: CONTRACT,
    topics: [TOPIC0, pad32(o.type ?? 1), pad32(o.proposalId ?? o.block)],
    // the node reports the bytes parameter ABI-encoded
    data: encodeLogDataBytes(o.data ?? '0xabcd'),
    blockNumber: '0x' + o.block.toString(16),
    transactionHash: pad32(o.tx ?? o.block),
    logIndex: '0x' + (o.logIndex ?? 0).toString(16),
    removed: o.removed ?? false,
  };
}

class FakeHead implements HeadSource {
  private listeners: Array<(h: number) => void> = [];
  /** If set, fetchHead() sets and returns it. */
  fetchResult: number | null = null;
  fetchHead = jest.fn(async (): Promise<number | null> => {
    if (this.fetchResult !== null) this.h = this.fetchResult;
    return this.fetchResult;
  });
  constructor(public h: number | null) {}
  lastHead(): number | null {
    return this.h;
  }
  onAdvance(l: (h: number) => void): void {
    this.listeners.push(l);
  }
  advance(h: number): void {
    this.h = h;
    for (const l of this.listeners) l(h);
  }
}

interface Conn {
  idx: number;
  ws: WebSocket;
  subId: string | null;
  closed: boolean;
}

class TestServer {
  wss!: WebSocket.Server;
  port = 0;
  conns: Conn[] = [];
  /** Every JSON message received from clients. */
  received: Array<{ conn: number; msg: any }> = [];
  /** Timestamps of each upgrade attempt (including rejected ones). */
  attempts: number[] = [];
  rejectUpgrades = 0;
  subscribeMode: 'ok' | 'error' | 'none' = 'ok';
  closeTimes: number[] = [];

  async start(opts: { autoPong?: boolean } = {}): Promise<void> {
    await new Promise<void>((resolve) => {
      this.wss = new WebSocket.Server({
        host: '127.0.0.1',
        port: 0,
        verifyClient: () => {
          this.attempts.push(Date.now());
          if (this.rejectUpgrades > 0) {
            this.rejectUpgrades--;
            return false;
          }
          return true;
        },
        ...(opts.autoPong === undefined ? {} : { autoPong: opts.autoPong }),
      } as any);
      this.wss.on('listening', () => resolve());
    });
    this.port = (this.wss.address() as AddressInfo).port;
    this.wss.on('connection', (ws: WebSocket) => {
      const conn: Conn = {
        idx: this.conns.length,
        ws,
        subId: null,
        closed: false,
      };
      this.conns.push(conn);
      ws.on('close', () => {
        conn.closed = true;
        this.closeTimes.push(Date.now());
      });
      ws.on('error', () => undefined);
      ws.on('message', (data: WebSocket.Data) => {
        let msg: any;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        this.received.push({ conn: conn.idx, msg });
        if (msg.method === 'eth_subscribe') {
          if (this.subscribeMode === 'ok') {
            conn.subId = `0xsub${conn.idx}`;
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: conn.subId,
              }),
            );
          } else if (this.subscribeMode === 'error') {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: 'nope' },
              }),
            );
          }
        }
      });
    });
  }

  url(): string {
    return `ws://127.0.0.1:${this.port}/v2/${URL_SECRET}`;
  }

  subscribes(): Array<{ conn: number; msg: any }> {
    return this.received.filter((r) => r.msg.method === 'eth_subscribe');
  }

  /** Sends a notification on a connection (default: the latest). */
  notify(
    log: Record<string, unknown>,
    opts: { conn?: number; sub?: string } = {},
  ) {
    const c = this.conns[opts.conn ?? this.conns.length - 1];
    c.ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: opts.sub ?? c.subId, result: log },
      }),
    );
  }

  sendRaw(raw: string, conn?: number) {
    this.conns[conn ?? this.conns.length - 1].ws.send(raw);
  }

  dropLatest(): void {
    this.conns[this.conns.length - 1].ws.terminate();
  }

  async stop(): Promise<void> {
    if (!this.wss) return;
    for (const c of this.conns) {
      try {
        c.ws.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

function baseConfig(
  server: TestServer,
  over: Partial<DoriConfig> = {},
): DoriConfig {
  return {
    enabled: true,
    q: 1,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    topic0: TOPIC0,
    proposalType: 1,
    sources: ['ws'],
    wsUrl: server.url(),
    rpcUrl: null,
    headRpcUrl: null,
    canonicalRpcUrl: null,
    subgraphUrl: null,
    headPollMs: 1000,
    requestTimeoutMs: 1000,
    wsBoundByHead: true,
    wsReconnectMinMs: 20,
    wsReconnectMaxMs: 80,
    wsStallMs: 0,
    backfillFromBlock: null,
    backfillToBlock: null,
    backfillMaxRange: 10,
    backfillIntervalMs: 1000,
    backfillConfirmations: 0,
    subgraphPollMs: 1000,
    subgraphPageSize: 500,
    holdMs: 30000,
    canonicalMaxAttempts: 5,
    canonicalBackoffMs: 100,
    unresolvedRetryMs: 1000,
    sweepMs: 1000,
    ...over,
  };
}

// --- suite ------------------------------------------------------------------

describe('WsJsonRpcSource', () => {
  let server: TestServer;
  let sources: WsJsonRpcSource[];
  let logLines: string[];

  beforeEach(async () => {
    server = new TestServer();
    sources = [];
    logLines = [];
    const capture = (message: unknown) => {
      logLines.push(String(message));
    };
    jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(capture);
  });

  afterEach(async () => {
    for (const s of sources) await s.stop();
    await server.stop();
    jest.restoreAllMocks();
  });

  interface Rig {
    source: WsJsonRpcSource;
    head: FakeHead;
    metrics: InMemoryMetrics;
    events: NormalizedEvent[];
    sink: jest.Mock;
    onGap: jest.Mock;
    cfg: DoriConfig;
  }

  async function makeRig(
    over: Partial<DoriConfig> = {},
    headStart: number | null = 100,
    sinkImpl?: (e: NormalizedEvent) => Promise<void>,
  ): Promise<Rig> {
    if (!server.wss) await server.start();
    const cfg = baseConfig(server, over);
    const head = new FakeHead(headStart);
    const metrics = new InMemoryMetrics();
    const events: NormalizedEvent[] = [];
    const sink = jest.fn(
      sinkImpl ??
        (async (e: NormalizedEvent) => {
          events.push(e);
        }),
    );
    const source = new WsJsonRpcSource(cfg, sink, head, metrics);
    const onGap = jest.fn();
    source.setOnGap(onGap);
    sources.push(source);
    return { source, head, metrics, events, sink, onGap, cfg };
  }

  /** Starts and waits for the server to have answered the first subscription. */
  async function startAndSubscribe(rig: Rig, expectedSubs = 1): Promise<void> {
    await rig.source.start();
    await waitFor(
      () => server.subscribes().length >= expectedSubs,
      `${expectedSubs} subscribe request(s)`,
    );
    // The reply is processed by the client right after it is sent.
    await waitFor(
      () => server.conns.some((c) => c.subId !== null),
      'server reply sent',
    );
    await sleep(10);
  }

  const counter = (rig: Rig, key: string) => rig.metrics.snapshot()[key] ?? 0;

  // (a) -----------------------------------------------------------------------

  describe('subscription request', () => {
    it('sends eth_subscribe with address, topic0 and the padded proposalType', async () => {
      const rig = await makeRig({ proposalType: 7 });
      await startAndSubscribe(rig);
      const sub = server.subscribes()[0].msg;
      expect(sub).toEqual({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_subscribe',
        params: ['logs', { address: CONTRACT, topics: [TOPIC0, pad32(7)] }],
      });
    });

    it('pads proposalType 0 and multi-digit hex correctly', async () => {
      const rig = await makeRig({ proposalType: 255 });
      await startAndSubscribe(rig);
      expect(server.subscribes()[0].msg.params[1].topics[1]).toBe(
        '0x' + '0'.repeat(62) + 'ff',
      );
    });

    it('sends only topic0 when proposalType is null', async () => {
      const rig = await makeRig({ proposalType: null });
      await startAndSubscribe(rig);
      expect(server.subscribes()[0].msg.params[1]).toEqual({
        address: CONTRACT,
        topics: [TOPIC0],
      });
    });

    it('proposalType 0 is a filter (not treated as absent)', async () => {
      const rig = await makeRig({ proposalType: 0 });
      await startAndSubscribe(rig);
      expect(server.subscribes()[0].msg.params[1].topics).toEqual([
        TOPIC0,
        pad32(0),
      ]);
    });

    it('a subscribe reply with an error counts ws_subscribe_error and goes through the reconnect path', async () => {
      const rig = await makeRig();
      server.subscribeMode = 'error';
      await rig.source.start();
      await waitFor(
        () => server.subscribes().length >= 3,
        '3 subscribe attempts',
      );
      expect(counter(rig, 'ws_subscribe_error')).toBeGreaterThanOrEqual(2);
      expect(counter(rig, 'ws_disconnect')).toBeGreaterThanOrEqual(2);
      expect(server.conns.length).toBeGreaterThanOrEqual(3);
      // Never confirmed: no gap, no coverage.
      expect(rig.onGap).not.toHaveBeenCalled();
      expect(rig.source.covers(100)).toBe(false);
    });
  });

  // (b) -----------------------------------------------------------------------

  describe('notifications', () => {
    it('normalises a notification and delivers it to the sink', async () => {
      const rig = await makeRig();
      await startAndSubscribe(rig);
      server.notify(
        mkLog({ block: 90, logIndex: 3, proposalId: 42, type: 1, tx: 9 }),
      );
      await waitFor(() => rig.events.length === 1, 'event delivered');
      expect(rig.events[0]).toEqual({
        source: 'ws',
        chainId: CHAIN_ID,
        contract: CONTRACT,
        txHash: pad32(9),
        logIndex: 3,
        blockNumber: 90,
        proposalId: '42',
        proposalType: 1,
        data: '0xabcd',
        removed: false,
      });
    });

    it('delivers removed:true logs with removed=true', async () => {
      const rig = await makeRig();
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 90, removed: true }));
      await waitFor(() => rig.events.length === 1, 'removed event');
      expect(rig.events[0].removed).toBe(true);
    });

    it('ignores notifications of other subscription ids', async () => {
      const rig = await makeRig();
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 91 }), { sub: '0xother' });
      server.notify(mkLog({ block: 92 }));
      await waitFor(() => rig.events.length === 1, 'own event');
      expect(rig.events.map((e) => e.blockNumber)).toEqual([92]);
      expect(counter(rig, 'dropped_malformed{ws}')).toBe(0);
    });

    it('counts unparsable frames and invalid logs as dropped_malformed and keeps going', async () => {
      const rig = await makeRig();
      await startAndSubscribe(rig);
      server.sendRaw('this is not json');
      server.sendRaw('[1,2,3]');
      server.sendRaw('null');
      // Valid envelope, but the log has only 2 topics.
      const bad: any = mkLog({ block: 93 });
      bad.topics = [TOPIC0, pad32(1)];
      server.notify(bad);
      // Pending log (null block number).
      const pending: any = mkLog({ block: 94 });
      pending.blockNumber = null;
      server.notify(pending);
      server.notify(mkLog({ block: 95 }));
      await waitFor(() => rig.events.length === 1, 'valid event after junk');
      expect(rig.events[0].blockNumber).toBe(95);
      expect(counter(rig, 'dropped_malformed{ws}')).toBe(5);
      expect(rig.sink).toHaveBeenCalledTimes(1);
    });

    it('delivers sequentially in arrival order and never overlaps sink calls', async () => {
      let active = 0;
      let maxActive = 0;
      const order: number[] = [];
      const rig = await makeRig({}, 100, async (e) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await sleep(e.blockNumber === 90 ? 40 : 1);
        order.push(e.blockNumber);
        active--;
      });
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 90 }));
      server.notify(mkLog({ block: 91 }));
      server.notify(mkLog({ block: 92 }));
      await waitFor(() => order.length === 3, 'three events');
      expect(order).toEqual([90, 91, 92]);
      expect(maxActive).toBe(1);
    });

    it('a failing sink is counted as sink_error and does not stop delivery', async () => {
      let n = 0;
      const delivered: number[] = [];
      const rig = await makeRig({}, 100, async (e) => {
        n++;
        if (n === 1) throw new Error('sink down');
        delivered.push(e.blockNumber);
      });
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 90 }));
      server.notify(mkLog({ block: 91 }));
      await waitFor(() => delivered.length === 1, 'second event');
      expect(delivered).toEqual([91]);
      expect(counter(rig, 'sink_error{ws}')).toBe(1);
    });

    it('a synchronously throwing sink is also contained', async () => {
      const rig = await makeRig({}, 100);
      // Replace the sink behaviour with one that throws synchronously.
      const throwing = new WsJsonRpcSource(
        rig.cfg,
        (() => {
          throw new Error('sync sink');
        }) as any,
        rig.head,
        rig.metrics,
      );
      sources.push(throwing);
      await throwing.start();
      await waitFor(() => server.subscribes().length === 1, 'subscribed');
      await waitFor(() => server.conns[0]?.subId !== null, 'reply');
      await sleep(10);
      server.notify(mkLog({ block: 90 }));
      await waitFor(() => counter(rig, 'sink_error{ws}') === 1, 'sink_error');
    });
  });

  // (c) -----------------------------------------------------------------------

  describe('head bound', () => {
    it('parks an event above the head and releases it when the head advances', async () => {
      const rig = await makeRig({ wsBoundByHead: true }, 100);
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 105 }));
      server.notify(mkLog({ block: 100 })); // processed after 105, delivered at once
      await waitFor(() => rig.events.length === 1, 'event at head');
      expect(rig.events.map((e) => e.blockNumber)).toEqual([100]);

      rig.head.advance(104);
      await sleep(20);
      expect(rig.events.map((e) => e.blockNumber)).toEqual([100]);

      rig.head.advance(105);
      await waitFor(() => rig.events.length === 2, 'released event');
      expect(rig.events.map((e) => e.blockNumber)).toEqual([100, 105]);
    });

    it('releases parked events in arrival order and keeps the ones still above the head', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 103 }));
      server.notify(mkLog({ block: 102 }));
      server.notify(mkLog({ block: 110 }));
      server.notify(mkLog({ block: 100 }));
      await waitFor(() => rig.events.length === 1, 'sentinel');

      rig.head.advance(103);
      await waitFor(() => rig.events.length === 3, 'two released');
      expect(rig.events.map((e) => e.blockNumber)).toEqual([100, 103, 102]);

      rig.head.advance(110);
      await waitFor(() => rig.events.length === 4, 'last released');
      expect(rig.events.map((e) => e.blockNumber)).toEqual([
        100, 103, 102, 110,
      ]);
    });

    it('does not deliver a parked event twice', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 101 }));
      server.notify(mkLog({ block: 100 }));
      await waitFor(() => rig.events.length === 1, 'sentinel');
      rig.head.advance(101);
      rig.head.advance(102);
      rig.head.advance(103);
      await waitFor(() => rig.events.length === 2, 'released');
      await sleep(30);
      expect(rig.events.map((e) => e.blockNumber)).toEqual([100, 101]);
    });

    it('delivers immediately with wsBoundByHead=false, even above the head', async () => {
      const rig = await makeRig({ wsBoundByHead: false }, 100);
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 500 }));
      await waitFor(() => rig.events.length === 1, 'immediate delivery');
      expect(rig.events[0].blockNumber).toBe(500);
    });

    it('parks every event while the head is unknown', async () => {
      const rig = await makeRig({}, null);
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 5 }));
      server.notify(mkLog({ block: 6 }));
      await sleep(40);
      expect(rig.events).toHaveLength(0);
      rig.head.advance(5);
      await waitFor(() => rig.events.length === 1, 'released at 5');
      expect(rig.events[0].blockNumber).toBe(5);
      rig.head.advance(6);
      await waitFor(() => rig.events.length === 2, 'released at 6');
    });

    it('drops the oldest parked event and counts ws_held_overflow beyond 10000', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      const total = 10003;
      for (let i = 0; i < total; i++) {
        server.notify(mkLog({ block: 1000 + i, tx: 1000 + i }));
      }
      // Sentinel at the head: frames are handled in order.
      server.notify(mkLog({ block: 100, tx: 99999 }));
      await waitFor(() => rig.events.length === 1, 'sentinel', 15000);
      expect(counter(rig, 'ws_held_overflow')).toBe(3);
      rig.head.advance(1000 + total);
      await waitFor(
        () => rig.events.length === 1 + 10000,
        'all parked released',
        15000,
      );
      // The three oldest (1000..1002) were dropped.
      expect(rig.events[1].blockNumber).toBe(1003);
      expect(rig.events[rig.events.length - 1].blockNumber).toBe(
        1000 + total - 1,
      );
    });
  });

  // (d) -----------------------------------------------------------------------

  describe('reconnect and gap', () => {
    it('does not call onGap on the first connect, but does on every resubscription with lastSeenBlock', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      expect(rig.onGap).not.toHaveBeenCalled();

      rig.head.advance(110);
      server.notify(mkLog({ block: 105 }));
      await waitFor(() => rig.events.length === 1, 'event 105');
      expect(rig.onGap).not.toHaveBeenCalled();

      server.dropLatest();
      await waitFor(() => server.subscribes().length === 2, 'resubscribed');
      await waitFor(() => rig.onGap.mock.calls.length === 1, 'onGap #1');
      // lastSeenBlock before the resubscription: highest event, not the new head.
      expect(rig.onGap).toHaveBeenLastCalledWith(105);
      expect(counter(rig, 'ws_disconnect')).toBe(1);
      expect(server.subscribes()[1].msg).toEqual(server.subscribes()[0].msg);

      // After the resubscription lastSeenBlock = head at subscription (110).
      rig.head.advance(120);
      server.dropLatest();
      await waitFor(() => rig.onGap.mock.calls.length === 2, 'onGap #2');
      expect(rig.onGap).toHaveBeenLastCalledWith(110);
      expect(counter(rig, 'ws_disconnect')).toBe(2);
    });

    it('delivers events on the new connection and ignores the old subscription id', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      server.dropLatest();
      await waitFor(() => server.subscribes().length === 2, 'resubscribed');
      await waitFor(() => rig.onGap.mock.calls.length === 1, 'gap');
      server.notify(mkLog({ block: 99 }), { sub: '0xsub0' }); // stale id on the new connection
      server.notify(mkLog({ block: 98 }));
      await waitFor(() => rig.events.length === 1, 'event on new connection');
      expect(rig.events[0].blockNumber).toBe(98);
    });

    it('one drop leads to exactly one reconnect (no duplicate timers)', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      server.dropLatest();
      await waitFor(() => server.conns.length === 2, 'second connection');
      await sleep(250); // far more than min/max backoff
      expect(server.conns.length).toBe(2);
      expect(server.attempts.length).toBe(2);
      expect(counter(rig, 'ws_disconnect')).toBe(1);
    });

    it('survives a throwing onGap callback', async () => {
      const rig = await makeRig({}, 100);
      rig.onGap.mockImplementation(() => {
        throw new Error('gap handler broke');
      });
      await startAndSubscribe(rig);
      server.dropLatest();
      await waitFor(() => rig.onGap.mock.calls.length === 1, 'onGap called');
      await waitFor(() => server.subscribes().length === 2, 'resubscribed');
      server.notify(mkLog({ block: 99 }));
      await waitFor(() => rig.events.length === 1, 'still delivering');
    });

    it('works without an onGap callback registered', async () => {
      if (!server.wss) await server.start();
      const head = new FakeHead(100);
      const events: NormalizedEvent[] = [];
      const source = new WsJsonRpcSource(
        baseConfig(server),
        async (e) => {
          events.push(e);
        },
        head,
        new InMemoryMetrics(),
      );
      sources.push(source);
      await source.start();
      await waitFor(
        () => server.conns[0]?.subId !== null && server.conns.length > 0,
        'sub',
      );
      server.dropLatest();
      await waitFor(() => server.subscribes().length === 2, 'resub');
      await waitFor(() => server.conns[1]?.subId != null, 'reply');
      server.notify(mkLog({ block: 99 }));
      await waitFor(() => events.length === 1, 'delivery');
    });

    it('backs off exponentially (min doubling up to max) while the server refuses connections', async () => {
      const rig = await makeRig(
        { wsReconnectMinMs: 30, wsReconnectMaxMs: 100 },
        100,
      );
      server.rejectUpgrades = 5;
      await rig.source.start();
      await waitFor(() => server.attempts.length >= 6, '6 attempts');
      const gaps = server.attempts
        .slice(1, 6)
        .map((t, i) => t - server.attempts[i]);
      // expected delays 30, 60, 100, 100, 100 (timers never fire early; allow 3ms clock skew)
      const expected = [30, 60, 100, 100, 100];
      gaps.forEach((g, i) => expect(g).toBeGreaterThanOrEqual(expected[i] - 3));
      // doubling is visible: the third gap is much larger than the first.
      expect(gaps[2]).toBeGreaterThan(gaps[0]);
      expect(counter(rig, 'ws_disconnect')).toBeGreaterThanOrEqual(5);
      // The 6th attempt was accepted: connected and subscribed.
      await waitFor(
        () => server.subscribes().length === 1,
        'finally subscribed',
      );
      expect(rig.onGap).not.toHaveBeenCalled(); // still the FIRST confirmed subscription
    });

    it('resets the backoff to the minimum after a confirmed subscription', async () => {
      const rig = await makeRig(
        { wsReconnectMinMs: 30, wsReconnectMaxMs: 2000 },
        100,
      );
      server.rejectUpgrades = 3; // delays 30, 60, 120 -> backoff now 240
      await rig.source.start();
      await waitFor(() => server.subscribes().length === 1, 'subscribed');
      await sleep(15);
      const dropAt = Date.now();
      server.dropLatest();
      await waitFor(() => server.attempts.length === 5, 'reconnect attempt');
      const delay = server.attempts[4] - dropAt;
      expect(delay).toBeGreaterThanOrEqual(25);
      expect(delay).toBeLessThan(200); // would be >= 240 without the reset
    });

    it('does not log the URL (it may carry an API key)', async () => {
      const rig = await makeRig({}, 100);
      server.rejectUpgrades = 1;
      await startAndSubscribe(rig);
      server.dropLatest();
      await waitFor(() => rig.onGap.mock.calls.length === 1, 'cycle');
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) {
        expect(line).not.toContain(URL_SECRET);
        expect(line).not.toContain('/v2/');
      }
    });

    it('a synchronous failure of the WebSocket constructor is contained and retried', async () => {
      const rig = await makeRig({ wsUrl: 'not a url' }, 100);
      await expect(rig.source.start()).resolves.toBeUndefined();
      await waitFor(
        () => counter(rig, 'ws_disconnect') >= 3,
        'repeated reconnect attempts',
      );
      expect(server.attempts.length).toBe(0);
      expect(rig.source.covers(100)).toBe(false);
      await rig.source.stop();
    });

    it('a refused connection (nothing listening) is retried with backoff', async () => {
      const rig = await makeRig({}, 100);
      // Take the port of a server that is no longer listening.
      const deadPort = server.port;
      await server.stop();
      const dead = new WsJsonRpcSource(
        { ...rig.cfg, wsUrl: `ws://127.0.0.1:${deadPort}/v2/${URL_SECRET}` },
        rig.sink as any,
        rig.head,
        rig.metrics,
      );
      sources.push(dead);
      await dead.start();
      await waitFor(
        () => counter(rig, 'ws_disconnect') >= 3,
        'repeated reconnect attempts',
      );
      await dead.stop();
      server.wss = undefined as any; // already closed: skip the second close in afterEach
    });
  });

  // (e) -----------------------------------------------------------------------

  describe('stall detection', () => {
    it('calls onGap immediately on a stall, then reconnects (server never answers pings)', async () => {
      await server.start({ autoPong: false });
      const rig = await makeRig({ wsStallMs: 60 }, 100);
      let connsAtGap = -1;
      let stallAtGap = -1;
      rig.onGap.mockImplementation(() => {
        if (connsAtGap === -1) {
          connsAtGap = server.conns.length;
          stallAtGap = counter(rig, 'ws_stall');
        }
      });
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 95 }));
      await waitFor(() => rig.events.length === 1, 'event 95');

      await waitFor(() => rig.onGap.mock.calls.length >= 1, 'onGap by stall');
      // Gap fired with the lastSeenBlock, BEFORE the reconnect was made.
      expect(rig.onGap.mock.calls[0][0]).toBe(100);
      expect(connsAtGap).toBe(1);
      expect(stallAtGap).toBe(1);

      await waitFor(() => server.conns.length >= 2, 'reconnected');
      await waitFor(() => server.subscribes().length >= 2, 'resubscribed');
      expect(counter(rig, 'ws_stall')).toBeGreaterThanOrEqual(1);
      expect(counter(rig, 'ws_disconnect')).toBeGreaterThanOrEqual(1);
      await waitFor(() => server.conns[0].closed, 'old socket terminated');
    });

    it('does not report a stall when the server answers pings (autoPong) on an idle socket', async () => {
      const rig = await makeRig({ wsStallMs: 60 }, 100);
      await startAndSubscribe(rig);
      await sleep(400); // > 6 stall periods of pure silence apart from pongs
      expect(counter(rig, 'ws_stall')).toBe(0);
      expect(server.conns.length).toBe(1);
      expect(rig.onGap).not.toHaveBeenCalled();
    });

    it('wsStallMs=0 disables stall detection (no pings, no stall)', async () => {
      await server.start({ autoPong: false });
      const rig = await makeRig({ wsStallMs: 0 }, 100);
      await startAndSubscribe(rig);
      await sleep(300);
      expect(counter(rig, 'ws_stall')).toBe(0);
      expect(server.conns.length).toBe(1);
      expect(rig.onGap).not.toHaveBeenCalled();
    });

    it('incoming notifications count as liveness even if pongs are missing', async () => {
      await server.start({ autoPong: false });
      const rig = await makeRig({ wsStallMs: 100 }, 100);
      await startAndSubscribe(rig);
      let n = 0;
      const timer = setInterval(() => {
        try {
          server.notify(mkLog({ block: 90, tx: ++n }));
        } catch {
          // connection may be gone
        }
      }, 20);
      try {
        await sleep(450);
      } finally {
        clearInterval(timer);
      }
      expect(counter(rig, 'ws_stall')).toBe(0);
      expect(server.conns.length).toBe(1);
    });
  });

  // (f) -----------------------------------------------------------------------

  describe('stop', () => {
    it('closes the socket and never reconnects', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      await rig.source.stop();
      await waitFor(() => server.conns[0].closed, 'server sees the close');
      await sleep(200);
      expect(server.conns.length).toBe(1);
      expect(server.attempts.length).toBe(1);
    });

    it('stop() while a reconnect is pending cancels it', async () => {
      const rig = await makeRig(
        { wsReconnectMinMs: 150, wsReconnectMaxMs: 300 },
        100,
      );
      await startAndSubscribe(rig);
      server.dropLatest();
      await waitFor(
        () => counter(rig, 'ws_disconnect') === 1,
        'disconnect seen',
      );
      expect((rig.source as any).reconnectTimer).not.toBeNull();
      await rig.source.stop();
      expect((rig.source as any).reconnectTimer).toBeNull();
      await sleep(350);
      expect(server.conns.length).toBe(1);
      expect(server.attempts.length).toBe(1);
    });

    it('stop() right after start() (still connecting) leaves nothing behind', async () => {
      const rig = await makeRig({}, 100);
      await rig.source.start();
      await rig.source.stop();
      await sleep(150);
      expect(server.subscribes().length).toBeLessThanOrEqual(1);
      expect(rig.onGap).not.toHaveBeenCalled();
      // Any connection that was made must have been closed.
      await waitFor(
        () => server.conns.every((c) => c.closed),
        'all conns closed',
      );
      expect(server.attempts.length).toBeLessThanOrEqual(1);
    });

    it('is idempotent and start() after stop() is a no-op', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      await rig.source.stop();
      await expect(rig.source.stop()).resolves.toBeUndefined();
      await rig.source.start();
      await sleep(100);
      expect(server.conns.length).toBe(1);
    });

    it('stop() before start() does not throw and prevents a later start', async () => {
      if (!server.wss) await server.start();
      const rig = await makeRig({}, 100);
      await rig.source.stop();
      await rig.source.start();
      await sleep(80);
      expect(server.attempts.length).toBe(0);
    });

    it('stop() clears the parked queue: a later head advance delivers nothing', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 150 }));
      server.notify(mkLog({ block: 100 }));
      await waitFor(() => rig.events.length === 1, 'sentinel');
      await rig.source.stop();
      rig.head.advance(200);
      await sleep(40);
      expect(rig.events.map((e) => e.blockNumber)).toEqual([100]);
    });

    it('stop() waits for an in-flight sink call (bounded)', async () => {
      let finished = false;
      let started = false;
      const rig = await makeRig({}, 100, async () => {
        started = true;
        await sleep(120);
        finished = true;
      });
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 90 }));
      await waitFor(() => started, 'sink started');
      await rig.source.stop();
      expect(finished).toBe(true);
    });

    it('stop() is bounded when the sink hangs', async () => {
      const rig = await makeRig(
        {},
        100,
        () => new Promise<void>(() => undefined),
      );
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 90 }));
      await waitFor(() => rig.sink.mock.calls.length === 1, 'sink called');
      const t0 = Date.now();
      await rig.source.stop();
      expect(Date.now() - t0).toBeLessThan(4000);
    });

    it('a stall timer does not survive stop()', async () => {
      await server.start({ autoPong: false });
      const rig = await makeRig({ wsStallMs: 60 }, 100);
      await startAndSubscribe(rig);
      expect((rig.source as any).stallTimer).not.toBeNull();
      await rig.source.stop();
      expect((rig.source as any).stallTimer).toBeNull();
      await sleep(250);
      expect(counter(rig, 'ws_stall')).toBe(0);
      expect(rig.onGap).not.toHaveBeenCalled();
      expect(server.conns.length).toBe(1);
    });
  });

  // (g) -----------------------------------------------------------------------

  describe('covers()', () => {
    it('is false before the first confirmed subscription', async () => {
      const rig = await makeRig({}, 100);
      expect(rig.source.covers(50)).toBe(false);
      expect(rig.source.covers(100)).toBe(false);
    });

    it('is false after start() until the subscription is confirmed', async () => {
      const rig = await makeRig({}, 100);
      server.subscribeMode = 'none'; // the server never answers
      await rig.source.start();
      await waitFor(() => server.subscribes().length === 1, 'subscribe sent');
      await sleep(30);
      expect(rig.source.covers(100)).toBe(false);
    });

    it('covers [startBlock, head] where startBlock is the head at the first confirmed subscription', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      expect(rig.source.covers(99)).toBe(false);
      expect(rig.source.covers(100)).toBe(true);
      expect(rig.source.covers(101)).toBe(false); // above the head
      rig.head.advance(150);
      expect(rig.source.covers(101)).toBe(true);
      expect(rig.source.covers(150)).toBe(true);
      expect(rig.source.covers(151)).toBe(false);
    });

    it('is false while the head is unknown', async () => {
      const rig = await makeRig({}, 100);
      await startAndSubscribe(rig);
      expect(rig.source.covers(100)).toBe(true);
      rig.head.h = null;
      expect(rig.source.covers(100)).toBe(false);
    });

    it('keeps startBlock fixed across reconnects and keeps claiming coverage during a gap', async () => {
      const rig = await makeRig(
        { wsReconnectMinMs: 300, wsReconnectMaxMs: 300 },
        100,
      );
      await startAndSubscribe(rig);
      rig.head.advance(180);
      server.dropLatest();
      await waitFor(() => counter(rig, 'ws_disconnect') === 1, 'dropped');
      // Disconnected, not yet reconnected: still claims coverage up to the head.
      expect(rig.source.covers(150)).toBe(true);
      expect(rig.source.covers(180)).toBe(true);
      await waitFor(() => rig.onGap.mock.calls.length === 1, 'resubscribed');
      rig.head.advance(300);
      // The second subscription happened at head 180 but startBlock stays 100.
      expect(rig.source.covers(100)).toBe(true);
      expect(rig.source.covers(99)).toBe(false);
      expect(rig.source.covers(300)).toBe(true);
    });

    it('uses head.fetchHead() for the subscription head when lastHead() is null', async () => {
      const rig = await makeRig({}, null);
      rig.head.fetchResult = 77;
      await startAndSubscribe(rig);
      await waitFor(() => rig.source.covers(77), 'covers after fetch');
      expect(rig.head.fetchHead).toHaveBeenCalled();
      expect(rig.source.covers(76)).toBe(false);
    });

    it('falls back to the highest event block (0 if none) when the head cannot be fetched', async () => {
      const rig = await makeRig({ wsBoundByHead: false }, null);
      await startAndSubscribe(rig);
      expect((rig.source as any).startBlock).toBe(0);
      rig.head.advance(50);
      expect(rig.source.covers(0)).toBe(true);
      expect(rig.source.covers(50)).toBe(true);
      expect(rig.source.covers(51)).toBe(false);
    });
  });

  // (h) review fixes ----------------------------------------------------------

  describe('hardening', () => {
    it('enforces topic0 and proposalType locally (filter parity with getlogs)', async () => {
      const rig = await makeRig({ wsBoundByHead: false }, 100);
      await startAndSubscribe(rig);
      const wrongType = mkLog({ block: 50, type: 2, tx: 1 });
      const wrongTopic = mkLog({ block: 51, tx: 2 });
      (wrongTopic.topics as string[])[0] = pad32(0xdead);
      server.notify(wrongType);
      server.notify(wrongTopic);
      server.notify(mkLog({ block: 52, tx: 3 }));
      await waitFor(() => rig.events.length === 1, 'in-scope event');
      expect(rig.events[0].blockNumber).toBe(52);
      expect(counter(rig, 'dropped_filter_mismatch{ws}')).toBe(2);
    });

    it('accepts any proposalType (and an upper-case topic0) when proposalType is null', async () => {
      const rig = await makeRig(
        { wsBoundByHead: false, proposalType: null },
        100,
      );
      await startAndSubscribe(rig);
      const log = mkLog({ block: 50, type: 7 });
      (log.topics as string[])[0] = TOPIC0.toUpperCase().replace('0X', '0x');
      server.notify(log);
      await waitFor(() => rig.events.length === 1, 'event');
      expect(counter(rig, 'dropped_filter_mismatch{ws}')).toBe(0);
    });

    it('never logs the URL when the WebSocket constructor throws (ws embeds it in the message)', async () => {
      const rig = await makeRig(
        { wsUrl: `wss://ho st.example/v2/${URL_SECRET}` },
        100,
      );
      await rig.source.start();
      await waitFor(
        () => counter(rig, 'ws_disconnect') >= 2,
        'constructor failures',
      );
      await rig.source.stop();
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) {
        expect(line).not.toContain(URL_SECRET);
        expect(line).not.toContain('/v2/');
      }
    });

    it('times out an eth_subscribe that is never answered and reconnects', async () => {
      const rig = await makeRig({ requestTimeoutMs: 150 }, 100);
      server.subscribeMode = 'none';
      await rig.source.start();
      await waitFor(
        () => server.subscribes().length >= 2,
        'a second subscribe attempt after the timeout',
      );
      expect(counter(rig, 'ws_subscribe_error')).toBeGreaterThanOrEqual(1);
      expect(counter(rig, 'ws_disconnect')).toBeGreaterThanOrEqual(1);
      expect(rig.source.covers(100)).toBe(false);
      await rig.source.stop();
      expect((rig.source as any).subscribeTimer).toBeNull();
    });

    it('a confirmed subscription cancels the subscribe timeout', async () => {
      const rig = await makeRig({ requestTimeoutMs: 100 }, 100);
      await startAndSubscribe(rig);
      expect((rig.source as any).subscribeTimer).toBeNull();
      await sleep(250);
      expect(counter(rig, 'ws_subscribe_error')).toBe(0);
      expect(server.conns.length).toBe(1);
    });

    it('bounds the delivery backlog when the sink hangs (ws_delivery_overflow)', async () => {
      const rig = await makeRig(
        { wsBoundByHead: false },
        100,
        () => new Promise<void>(() => undefined),
      );
      await startAndSubscribe(rig);
      const total = 10005;
      for (let i = 0; i < total; i++) {
        server.notify(mkLog({ block: 1 + (i % 90), tx: i + 1 }));
      }
      await waitFor(
        () => counter(rig, 'ws_delivery_overflow') >= 5,
        'overflow',
        15000,
      );
      expect((rig.source as any).pending).toBeLessThanOrEqual(10000);
      await rig.source.stop();
    });

    it('does not start queued sink calls after stop()', async () => {
      const rig = await makeRig({ wsBoundByHead: false }, 100, async () => {
        await sleep(100);
      });
      await startAndSubscribe(rig);
      server.notify(mkLog({ block: 50, tx: 1 }));
      server.notify(mkLog({ block: 51, tx: 2 }));
      server.notify(mkLog({ block: 52, tx: 3 }));
      await waitFor(() => rig.sink.mock.calls.length === 1, 'first sink call');
      await rig.source.stop();
      await sleep(300);
      expect(rig.sink.mock.calls.length).toBe(1);
    });

    it('closes the socket on an oversized frame and reconnects (maxPayload)', async () => {
      const rig = await makeRig({ wsBoundByHead: false }, 100);
      await startAndSubscribe(rig);
      server.sendRaw(JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024) }));
      await waitFor(() => server.subscribes().length >= 2, 'resubscribed');
      expect(counter(rig, 'ws_disconnect')).toBeGreaterThanOrEqual(1);
      server.notify(mkLog({ block: 60 }));
      await waitFor(() => rig.events.length === 1, 'event after reconnect');
    });
  });
});
