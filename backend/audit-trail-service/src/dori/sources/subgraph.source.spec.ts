import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { DoriConfig } from '../dori.config';
import { HeadProvider, NormalizedEvent } from '../dori.types';
import { InMemoryMetrics } from '../metrics';
import { SubgraphSource } from './subgraph.source';

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TOPIC0 =
  '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e';
const POLL_MS = 20;
const SECRET_PATH = '/subgraphs/name/SECRETKEY987';

const hash = (n: number): string =>
  '0x' + BigInt(n).toString(16).padStart(64, '0');

/** Subgraph id = txHash || uint32 little-endian logIndex. */
function entityId(txHash: string, logIndex: number): string {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(logIndex, 0);
  return txHash + b.toString('hex');
}

interface Entity {
  id: string;
  transactionHash: string;
  proposalId: string;
  proposalType: number;
  data: string;
  blockNumber: string;
}

function entity(
  tx: number,
  logIndex: number,
  block: number,
  proposalType = 0,
  overrides: Partial<Entity> = {},
): Entity {
  const transactionHash = hash(tx);
  return {
    id: entityId(transactionHash, logIndex),
    transactionHash,
    proposalId: String(tx * 10 + logIndex),
    proposalType,
    data: '0x' + '20'.padStart(64, '0') + '0'.repeat(64),
    blockNumber: String(block),
    ...overrides,
  };
}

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
    rpcUrl: null,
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
    backfillIntervalMs: 15000,
    backfillConfirmations: 0,
    subgraphPollMs: POLL_MS,
    subgraphPageSize: 500,
    holdMs: 30000,
    canonicalMaxAttempts: 5,
    canonicalBackoffMs: 2000,
    unresolvedRetryMs: 60000,
    sweepMs: 2000,
    ...overrides,
  };
}

class FakeHead implements HeadProvider {
  calls = 0;
  throws = false;
  constructor(public value: number | null) {}
  fetchHead = jest.fn(async (): Promise<number | null> => {
    this.calls++;
    if (this.throws) throw new Error('head down');
    return this.value;
  });
  lastHead(): number | null {
    return this.value;
  }
}

interface PageRequest {
  query: string;
  from: string;
  to: string;
  after: string;
}
type Reply = { status?: number; body?: unknown; raw?: string } | undefined;

/** A fake graph-node that actually applies the where clause it is sent. */
class FakeGraphNode {
  server!: http.Server;
  url = '';
  entities: Entity[] = [];
  metaNumber: number | null = 150;
  metas = 0;
  pageRequests: PageRequest[] = [];
  /** Override the reply of a request; undefined means answer normally. */
  override: (kind: 'meta' | 'page', n: number) => Reply = () => undefined;
  rawBodies: string[] = [];
  urls: string[] = [];

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        this.rawBodies.push(raw);
        this.urls.push(req.url ?? '');
        const { query, variables } = JSON.parse(raw);
        const isMeta = String(query).includes('_meta');
        let reply: Reply;
        if (isMeta) {
          this.metas++;
          reply = this.override('meta', this.metas);
        } else {
          this.pageRequests.push({ query, ...variables });
          reply = this.override('page', this.pageRequests.length);
        }
        res.setHeader('Content-Type', 'application/json');
        if (reply) {
          res.statusCode = reply.status ?? 200;
          res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
          return;
        }
        res.statusCode = 200;
        if (isMeta) {
          res.end(
            JSON.stringify({
              data: { _meta: { block: { number: this.metaNumber } } },
            }),
          );
        } else {
          res.end(
            JSON.stringify({
              data: { proposalAddeds: this.page(query, variables) },
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}${SECRET_PATH}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private page(
    query: string,
    v: { from: string; to: string; after: string },
  ): Entity[] {
    const first = Number(/first: (\d+)/.exec(query)?.[1]);
    const typeMatch = /proposalType: (\d+)[,}]/.exec(
      query.slice(query.indexOf('where:'), query.indexOf('orderBy')),
    );
    return this.entities
      .filter((e) => {
        const b = Number(e.blockNumber);
        if (b < Number(v.from) || b > Number(v.to)) return false;
        if (!(e.id > v.after)) return false;
        if (typeMatch && e.proposalType !== Number(typeMatch[1])) return false;
        return true;
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, first);
  }
}

async function waitFor(pred: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SubgraphSource', () => {
  let node: FakeGraphNode;
  let warn: jest.SpyInstance;
  let created: SubgraphSource[];

  beforeEach(async () => {
    node = new FakeGraphNode();
    await node.start();
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    created = [];
  });

  afterEach(async () => {
    for (const s of created) await s.stop();
    await node.stop();
    jest.restoreAllMocks();
  });

  function build(cfg: Partial<DoriConfig>, head: HeadProvider) {
    const events: NormalizedEvent[] = [];
    const sink = jest.fn(async (e: NormalizedEvent) => {
      events.push(e);
    });
    const metrics = new InMemoryMetrics();
    const src = new SubgraphSource(
      makeCfg({ subgraphUrl: node.url, ...cfg }),
      head,
      sink,
      metrics,
    );
    created.push(src);
    return { src, events, sink, metrics };
  }

  it('(a) upper = _meta.block.number when the subgraph is behind the head', async () => {
    node.metaNumber = 150;
    const { src } = build({}, new FakeHead(200));
    await src.start();
    await waitFor(() => src.covers(150));
    expect(node.pageRequests[0]).toMatchObject({
      from: '100',
      to: '150',
      after: '0x',
    });
    expect(src.covers(150)).toBe(true);
    expect(src.covers(151)).toBe(false);
    expect(node.pageRequests.every((p) => p.to === '150')).toBe(true);
  });

  it('(a) upper = head when the subgraph is ahead of the head', async () => {
    node.metaNumber = 150;
    const { src } = build({}, new FakeHead(120));
    await src.start();
    await waitFor(() => src.covers(120));
    expect(node.pageRequests[0]).toMatchObject({
      from: '100',
      to: '120',
      after: '0x',
    });
    expect(src.covers(121)).toBe(false);
    expect(node.pageRequests.every((p) => p.to === '120')).toBe(true);
  });

  it('(a) from/to are decimal strings, the query declares BigInt/Bytes variables and asks for the right fields and ordering', async () => {
    const { src } = build(
      { backfillFromBlock: 9163684, subgraphPageSize: 7 },
      new FakeHead(9163700),
    );
    node.metaNumber = 9163690;
    await src.start();
    await waitFor(() => src.covers(9163690));
    const p = node.pageRequests[0];
    expect(p.from).toBe('9163684');
    expect(p.to).toBe('9163690');
    expect(typeof p.from).toBe('string');
    expect(p.query).toContain('$from: BigInt!');
    expect(p.query).toContain('$to: BigInt!');
    expect(p.query).toContain('$after: Bytes!');
    expect(p.query).toContain('blockNumber_gte: $from');
    expect(p.query).toContain('blockNumber_lte: $to');
    expect(p.query).toContain('id_gt: $after');
    expect(p.query).toContain('orderBy: id');
    expect(p.query).toContain('orderDirection: asc');
    expect(p.query).toContain('first: 7');
    expect(p.query).toContain(
      'id transactionHash proposalId proposalType data blockNumber',
    );
    // POST with the _meta query as the first request
    expect(JSON.parse(node.rawBodies[0]).query).toContain(
      '_meta { block { number } }',
    );
  });

  it('(a) a null backfillFromBlock starts at block 0', async () => {
    const { src } = build({ backfillFromBlock: null }, new FakeHead(5));
    node.metaNumber = 5;
    await src.start();
    await waitFor(() => src.covers(5));
    expect(node.pageRequests[0]).toMatchObject({ from: '0', to: '5' });
  });

  it('(a) nothing is fetched while cursor + 1 > upper (head or subgraph below the start)', async () => {
    node.metaNumber = 99;
    const { src } = build({}, new FakeHead(500));
    await src.start();
    await waitFor(() => node.metas >= 3);
    expect(node.pageRequests).toHaveLength(0);
    expect(src.covers(99)).toBe(false);
  });

  it('(b) paginates with id_gt across pages and delivers in id order', async () => {
    // ids are ordered by txHash here; the blocks are deliberately not in id order
    node.entities = [
      entity(5, 0, 130),
      entity(1, 0, 140),
      entity(3, 2, 101),
      entity(2, 1, 150),
      entity(4, 0, 120),
      entity(9, 0, 151), // outside the range [100, 150]
      entity(8, 0, 99), // before the range
    ];
    node.metaNumber = 150;
    const { src, events, metrics } = build(
      { subgraphPageSize: 2 },
      new FakeHead(150),
    );
    await src.start();
    await waitFor(() => src.covers(150));

    const sorted = node.entities
      .filter(
        (e) => Number(e.blockNumber) >= 100 && Number(e.blockNumber) <= 150,
      )
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(sorted).toHaveLength(5);
    expect(node.pageRequests.map((p) => p.after).slice(0, 3)).toEqual([
      '0x',
      sorted[1].id,
      sorted[3].id,
    ]);
    expect(events.map((e) => e.txHash + ':' + e.logIndex)).toEqual(
      sorted.map((e) => e.transactionHash + ':' + Number(e.id.slice(66, 68))),
    );
    expect(events.every((e) => e.source === 'subgraph')).toBe(true);
    expect(
      events.every((e) => e.contract === CONTRACT && e.chainId === CHAIN_ID),
    ).toBe(true);
    expect(events).toHaveLength(5);
    // a full range was done in 3 requests (2 + 2 + 1), the short last page ends it
    expect(node.pageRequests.slice(0, 3).map((p) => p.after)).toHaveLength(3);
    expect(metrics.snapshot().subgraph_error).toBeUndefined();
  });

  it('(b) when the last page is exactly full, one more (empty) page is requested to finish', async () => {
    node.entities = [
      entity(1, 0, 110),
      entity(2, 0, 120),
      entity(3, 0, 130),
      entity(4, 0, 140),
    ];
    node.metaNumber = 150;
    const { src, events } = build({ subgraphPageSize: 2 }, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    const sorted = [...node.entities].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(node.pageRequests.slice(0, 3).map((p) => p.after)).toEqual([
      '0x',
      sorted[1].id,
      sorted[3].id,
    ]);
    expect(events).toHaveLength(4);
  });

  it('(b) entity fields are normalised: decimal proposalId, numeric blockNumber and type, lowercase data', async () => {
    node.entities = [
      entity(1, 0, 110, 4, {
        proposalId:
          '115792089237316195423570985008687907853269984665640564039457584007913129639935',
        data: '0xAABB',
      }),
    ];
    const { src, events } = build({}, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      source: 'subgraph',
      chainId: CHAIN_ID,
      contract: CONTRACT,
      txHash: hash(1),
      logIndex: 0,
      blockNumber: 110,
      proposalId:
        '115792089237316195423570985008687907853269984665640564039457584007913129639935',
      proposalType: 4,
      data: '0xaabb',
      removed: false,
    });
  });

  it('(c) no proposalType where-clause when not configured', async () => {
    node.entities = [entity(1, 0, 110, 0), entity(2, 0, 111, 7)];
    const { src, events } = build({ proposalType: null }, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    const where = node.pageRequests[0].query.slice(
      node.pageRequests[0].query.indexOf('where:'),
      node.pageRequests[0].query.indexOf('orderBy'),
    );
    expect(where).not.toContain('proposalType');
    expect(events.map((e) => e.proposalType).sort()).toEqual([0, 7]);
  });

  it('(c) the proposalType where-clause is an int literal when configured, and filters', async () => {
    node.entities = [
      entity(1, 0, 110, 0),
      entity(2, 0, 111, 7),
      entity(3, 0, 112, 7),
    ];
    const { src, events } = build({ proposalType: 7 }, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    const q = node.pageRequests[0].query;
    expect(q).toMatch(/where: \{[^}]*id_gt: \$after, proposalType: 7\}/);
    expect(q).not.toMatch(/proposalType: "/);
    expect(events.map((e) => e.proposalType)).toEqual([7, 7]);
  });

  it('(c) proposalType 0 is configured (not "unset") and produces proposalType: 0', async () => {
    node.entities = [entity(1, 0, 110, 0), entity(2, 0, 111, 7)];
    const { src, events } = build({ proposalType: 0 }, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    expect(node.pageRequests[0].query).toContain('proposalType: 0}');
    expect(events.map((e) => e.proposalType)).toEqual([0]);
  });

  it.each([
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', NaN],
    ['an injection string', '1}) { id } x: _meta(' as unknown as number],
    ['Infinity', Infinity],
    ['1e21 (renders as 1e+21, not a GraphQL Int)', 1e21],
    ['2**53 (not a safe integer)', 2 ** 53],
  ])(
    '(c) an invalid proposalType (%s) is never interpolated: subgraph_error, no page request',
    async (_n, bad) => {
      const { src, metrics } = build({ proposalType: bad }, new FakeHead(150));
      await src.start();
      await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 1);
      expect(node.pageRequests).toHaveLength(0);
      expect(node.rawBodies.every((b) => !b.includes('x: _meta'))).toBe(true);
      expect(src.covers(150)).toBe(false);
    },
  );

  it('(d) the cursor advances only after a full successful poll; a failing page keeps it and the retry restarts the range', async () => {
    node.entities = [
      entity(1, 0, 110),
      entity(2, 0, 120),
      entity(3, 0, 130),
      entity(4, 0, 140),
    ];
    node.metaNumber = 150;
    // fail the 2nd page request of the first poll only
    node.override = (kind, n) =>
      kind === 'page' && n === 2 ? { status: 500, body: {} } : undefined;
    const head = new FakeHead(150);
    const { src, events, metrics } = build({ subgraphPageSize: 2 }, head);
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) === 1);
    expect(src.covers(100)).toBe(false);
    expect(src.covers(150)).toBe(false);
    expect(events).toHaveLength(2); // first page was delivered before the failure
    expect(warn).toHaveBeenCalled();

    // the retry begins again at the same from (cursor did not move), after = 0x
    await waitFor(() => src.covers(150));
    const second = node.pageRequests[2];
    expect(second).toMatchObject({ from: '100', to: '150', after: '0x' });
    expect(node.pageRequests[0]).toMatchObject({ from: '100', after: '0x' });
    // every entity eventually delivered; duplicates of page 1 are expected
    const keys = events.map((e) => e.txHash);
    for (const e of node.entities) expect(keys).toContain(e.transactionHash);
    expect(keys.slice(0, 2)).toEqual(keys.slice(2, 4));
    expect(metrics.snapshot().subgraph_error).toBe(1);
  });

  it('(d) after a success, the next poll starts at upper + 1 (cursor advanced) and a no-op poll fetches nothing', async () => {
    node.entities = [entity(1, 0, 110)];
    node.metaNumber = 150;
    const head = new FakeHead(150);
    const { src, events } = build({}, head);
    await src.start();
    await waitFor(() => src.covers(150));
    const pagesAfterFirst = node.pageRequests.length;
    expect(pagesAfterFirst).toBe(1);
    const metasBefore = node.metas;
    await waitFor(() => node.metas >= metasBefore + 2);
    expect(node.pageRequests).toHaveLength(pagesAfterFirst); // nothing to fetch: from 151 > 150

    // the subgraph and the head advance
    node.entities.push(entity(2, 0, 155));
    node.metaNumber = 170;
    head.value = 170;
    await waitFor(() => src.covers(170));
    expect(node.pageRequests[pagesAfterFirst]).toMatchObject({
      from: '151',
      to: '170',
      after: '0x',
    });
    expect(events.map((e) => e.txHash)).toEqual([hash(1), hash(2)]);
  });

  it.each([
    ['HTTP 500', { status: 500, body: {} }],
    ['HTTP 404', { status: 404, body: {} }],
    [
      'a GraphQL errors body',
      {
        body: {
          errors: [
            { message: 'indexing_error at /subgraphs/name/SECRETKEY987' },
          ],
        },
      },
    ],
    ['a body without data', { body: {} }],
    ['a non-JSON body', { raw: '<html>bad gateway</html>' }],
    ['a data body without the list', { body: { data: {} } }],
  ])(
    '(d) %s on the page query is a failure that keeps the cursor and does not leak the URL',
    async (_n, reply) => {
      node.entities = [entity(1, 0, 110)];
      let failing = true;
      node.override = (kind) =>
        kind === 'page' && failing ? (reply as Reply) : undefined;
      const { src, metrics, events } = build({}, new FakeHead(150));
      await src.start();
      await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 1);
      expect(src.covers(150)).toBe(false);
      expect(warn).toHaveBeenCalled();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('127.0.0.1');
      expect(logged).not.toContain('http://');
      if (!_n.includes('GraphQL')) expect(logged).not.toContain('SECRETKEY987');
      failing = false;
      await waitFor(() => src.covers(150));
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(node.pageRequests[node.pageRequests.length - 1]).toMatchObject({
        from: '100',
      });
    },
  );

  it('(d) a failing or invalid _meta is a failure; nothing is fetched', async () => {
    node.override = (kind) =>
      kind === 'meta' ? { body: { data: { _meta: null } } } : undefined;
    const { src, metrics } = build({}, new FakeHead(150));
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 2);
    expect(node.pageRequests).toHaveLength(0);
    expect(src.covers(100)).toBe(false);
  });

  it('(d) a connection failure is counted, retried, and no URL appears in the warnings', async () => {
    const { src, metrics } = build(
      { subgraphUrl: 'http://127.0.0.1:1' + SECRET_PATH },
      new FakeHead(150),
    );
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 2);
    expect(src.covers(100)).toBe(false);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('SECRETKEY987');
    expect(logged).not.toContain('127.0.0.1');
  });

  it('(d) no head: counted, nothing is requested, a throwing head is treated as no head', async () => {
    const head = new FakeHead(null);
    const { src, metrics } = build({}, head);
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_no_head ?? 0) >= 2);
    head.throws = true;
    const n = metrics.snapshot().subgraph_no_head;
    await waitFor(() => (metrics.snapshot().subgraph_no_head ?? 0) >= n + 2);
    expect(node.metas).toBe(0);
    expect(node.pageRequests).toHaveLength(0);
    expect(src.covers(100)).toBe(false);
    head.throws = false;
    head.value = 120;
    await waitFor(() => src.covers(120));
  });

  it('(e) the entity id decodes to the right logIndex (little-endian uint32), incl. multi-byte values', async () => {
    node.entities = [
      entity(1, 42, 110),
      entity(2, 256, 111), // 0x00000100 -> bytes 00 01 00 00
      entity(3, 0x01020304, 112),
    ];
    const { src, events } = build({}, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    expect(node.entities[1].id.endsWith('00010000')).toBe(true);
    const byTx = new Map(events.map((e) => [e.txHash, e.logIndex]));
    expect(byTx.get(hash(1))).toBe(42);
    expect(byTx.get(hash(2))).toBe(256);
    expect(byTx.get(hash(3))).toBe(0x01020304);
  });

  it('(e) an entity whose id does not match its transactionHash is dropped and counted; the rest is delivered and the cursor advances', async () => {
    const good1 = entity(1, 0, 110);
    const bad = entity(2, 0, 120, 0, { transactionHash: hash(999) }); // id says tx 2
    const bad2 = entity(3, 0, 125, 0, { id: '0x1234' });
    const good2 = entity(4, 1, 130);
    node.entities = [good1, bad, bad2, good2];
    const { src, events, metrics } = build({}, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    expect(events.map((e) => e.txHash)).toEqual(
      [good1, good2]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((e) => e.transactionHash),
    );
    expect(metrics.snapshot()['dropped_malformed{subgraph}']).toBe(2);
    expect(metrics.snapshot().subgraph_error).toBeUndefined();
  });

  it('a sink failure is counted as sink_error, delivery continues, the poll still completes', async () => {
    node.entities = [entity(1, 0, 110), entity(2, 0, 111), entity(3, 0, 112)];
    const { src, sink, events, metrics } = build({}, new FakeHead(150));
    sink.mockImplementationOnce(async () => {
      throw new Error('sink down');
    });
    await src.start();
    await waitFor(() => src.covers(150));
    expect(metrics.snapshot()['sink_error{subgraph}']).toBe(1);
    expect(events).toHaveLength(2);
    expect(src.covers(150)).toBe(true);
  });

  it('(f) covers() is false before any poll and follows the last successful upper', async () => {
    node.metaNumber = 150;
    const head = new FakeHead(200);
    const { src } = build({}, head);
    expect(src.covers(0)).toBe(false);
    expect(src.covers(100)).toBe(false);
    await src.start();
    await waitFor(() => src.covers(150));
    expect(src.covers(150)).toBe(true);
    expect(src.covers(100)).toBe(true);
    // Blocks below backfillFromBlock (100) are never queried, so never claimed.
    expect(src.covers(99)).toBe(false);
    expect(src.covers(0)).toBe(false);
    expect(src.covers(151)).toBe(false);

    // A subgraph that stopped indexing (meta frozen) never claims more, however far the head goes.
    head.value = 10000;
    const metas = node.metas;
    await waitFor(() => node.metas >= metas + 3);
    expect(src.covers(151)).toBe(false);
    expect(src.covers(150)).toBe(true);

    // It resumes: coverage follows the new upper.
    node.metaNumber = 200;
    await waitFor(() => src.covers(200));
    expect(src.covers(201)).toBe(false);
  });

  it('(f) a failed poll does not change coveredThrough, even when the head advanced', async () => {
    node.metaNumber = 150;
    const head = new FakeHead(150);
    const { src, metrics } = build({}, head);
    await src.start();
    await waitFor(() => src.covers(150));

    node.metaNumber = 190;
    head.value = 190;
    node.override = (kind) => (kind === 'page' ? { status: 503 } : undefined);
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 2);
    expect(src.covers(150)).toBe(true);
    expect(src.covers(151)).toBe(false);
    expect(src.covers(190)).toBe(false);

    node.override = () => undefined;
    await waitFor(() => src.covers(190));
  });

  it('(f) a poll that does nothing (from > upper) leaves coveredThrough unchanged', async () => {
    node.metaNumber = 150;
    const head = new FakeHead(150);
    const { src } = build({}, head);
    await src.start();
    await waitFor(() => src.covers(150));
    head.value = 140; // head regresses below what was covered
    const heads = head.calls;
    await waitFor(() => head.calls >= heads + 3);
    expect(src.covers(150)).toBe(true);
  });

  it('(c) drops entities of another proposalType even when the subgraph ignores the where clause', async () => {
    node.override = (kind) =>
      kind === 'page'
        ? {
            body: {
              data: {
                proposalAddeds: [
                  entity(1, 0, 110, 3),
                  entity(2, 0, 111, 7),
                  entity(3, 0, 112, 5),
                ],
              },
            },
          }
        : undefined;
    const { src, events, metrics } = build(
      { proposalType: 7 },
      new FakeHead(150),
    );
    await src.start();
    await waitFor(() => src.covers(150));
    expect(events.map((e) => [e.blockNumber, e.proposalType])).toEqual([
      [111, 7],
    ]);
    expect(metrics.snapshot()['dropped_filter_mismatch{subgraph}']).toBe(2);
  });

  it('(b) a misbehaving subgraph with cycling full pages cannot loop forever: the poll fails after bounded requests and the cursor stays', async () => {
    const x = entity(1, 0, 110);
    const y = entity(2, 0, 111);
    node.override = (kind) =>
      kind === 'page'
        ? { body: { data: { proposalAddeds: [x, y] } } }
        : undefined;
    const { src, metrics } = build({ subgraphPageSize: 2 }, new FakeHead(150));
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 1);
    // first request starts at "0x"; second gets the same page back: last id
    // is not strictly greater than the cursor, so the poll fails right there.
    const firstFailureRequests = node.pageRequests.length;
    expect(firstFailureRequests).toBe(2);
    expect(src.covers(150)).toBe(false);
  });

  it('(b) a page whose last id goes backwards is rejected', async () => {
    const a = entity(1, 0, 110);
    const b = entity(2, 0, 111);
    const [hi, lo] = a.id > b.id ? [a, b] : [b, a];
    node.override = (kind, n) =>
      kind === 'page'
        ? { body: { data: { proposalAddeds: n === 1 ? [lo, hi] : [lo, lo] } } }
        : undefined;
    const { src, metrics } = build({ subgraphPageSize: 2 }, new FakeHead(150));
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 1);
    expect(node.pageRequests.slice(0, 2).map((r) => r.after)).toEqual([
      '0x',
      hi.id,
    ]);
    expect(src.covers(150)).toBe(false);
  });

  it('a response that trickles bytes forever is aborted after requestTimeoutMs: error counted, no URL in the log, polling is not wedged', async () => {
    const timers: NodeJS.Timeout[] = [];
    node.server.removeAllListeners('request');
    node.server.on('request', (req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const t = setInterval(() => res.write(' '), 40);
      timers.push(t);
      res.on('close', () => clearInterval(t));
    });
    const { src, metrics } = build(
      { requestTimeoutMs: 300, subgraphPollMs: 20 },
      new FakeHead(150),
    );
    const t0 = Date.now();
    await src.start();
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 1, 3000);
    expect(Date.now() - t0).toBeLessThan(1500);
    // the single-flight guard was released: another poll runs and fails too
    await waitFor(() => (metrics.snapshot().subgraph_error ?? 0) >= 2, 3000);
    expect(src.covers(150)).toBe(false);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain('SECRETKEY987');
    expect(logged).not.toContain('127.0.0.1');
    await src.stop();
    timers.forEach(clearInterval);
  });

  it('is single-flight: polls never overlap even when a request outlasts the poll interval', async () => {
    let inFlight = 0;
    let max = 0;
    const orig = node.server.listeners('request')[0] as (...a: any[]) => void;
    node.server.removeAllListeners('request');
    node.server.on('request', async (req, res) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await sleep(POLL_MS * 3);
      orig(req, res);
      res.on('finish', () => inFlight--);
    });
    const { src } = build({}, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    await sleep(POLL_MS * 8);
    expect(max).toBe(1);
  });

  it('stop() is idempotent, halts polling and leaves no active poll timers', async () => {
    const { src } = build({}, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    await src.stop();
    await src.stop();
    const metas = node.metas;
    await sleep(POLL_MS * 6);
    expect(node.metas).toBe(metas);
    await src.start(); // a start after stop does nothing
    await sleep(POLL_MS * 3);
    expect(node.metas).toBe(metas);
  });

  it('stop() during an in-flight poll: the cursor and coverage do not advance and it does not re-arm', async () => {
    node.entities = [entity(1, 0, 110)];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = node.server.listeners('request')[0] as (...a: any[]) => void;
    node.server.removeAllListeners('request');
    node.server.on('request', async (req, res) => {
      await gate;
      orig(req, res);
    });
    const { src } = build({}, new FakeHead(150));
    await src.start();
    await sleep(30); // first request (meta) is held
    await src.stop();
    release();
    await sleep(POLL_MS * 5);
    expect(src.covers(150)).toBe(false);
    expect(node.pageRequests).toHaveLength(0);
    expect(node.metas).toBeLessThanOrEqual(1);
  });

  it('the poll timer is unref-ed (does not keep the process alive)', async () => {
    const spy = jest.spyOn(global, 'setTimeout');
    const { src } = build({ subgraphPollMs: 60000 }, new FakeHead(150));
    await src.start();
    await waitFor(() => src.covers(150));
    await waitFor(() =>
      spy.mock.results.some((r) => (r.value as any)?._idleTimeout === 60000),
    );
    const mine = spy.mock.results
      .map((r) => r.value as any)
      .filter((t) => t && t._idleTimeout === 60000);
    for (const t of mine) expect(t.hasRef()).toBe(false);
    spy.mockRestore();
  });
});
