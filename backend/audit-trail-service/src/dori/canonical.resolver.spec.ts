import { CanonicalResolverImpl } from './canonical.resolver';
import { DoriConfig, loadDoriConfig } from './dori.config';
import { NormalizedEvent } from './dori.types';
import { computeDigest, computeEventKey } from './event-key';
import { InMemoryMetrics } from './metrics';
import { encodeLogDataBytes, RpcLog } from './normalize';

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TOPIC0 = '0x' + 'ab'.repeat(32);
const TX_HASH = '0x' + '12'.repeat(32);
const OTHER_TX = '0x' + '34'.repeat(32);
const SECRET_URL = 'https://rpc.example.org/v2/SECRETKEY123';

const pad32 = (n: number | bigint): string =>
  '0x' + BigInt(n).toString(16).padStart(64, '0');

function makeCfg(overrides: Partial<DoriConfig> = {}): DoriConfig {
  const { config } = loadDoriConfig({});
  return {
    ...config,
    chainId: CHAIN_ID,
    contract: CONTRACT,
    topic0: TOPIC0,
    proposalType: null,
    ...overrides,
  };
}

function makeLog(overrides: Partial<RpcLog> = {}): RpcLog {
  return {
    address: CONTRACT,
    topics: [TOPIC0, pad32(0), pad32(1)],
    data: encodeLogDataBytes('0x'),
    blockNumber: '0x88000d',
    transactionHash: TX_HASH,
    logIndex: '0x2a',
    removed: false,
    ...overrides,
  };
}

function makeReceipt(logs: RpcLog[], extra: Record<string, unknown> = {}) {
  return {
    status: '0x1',
    blockNumber: '0x88000d',
    transactionHash: TX_HASH,
    logs,
    ...extra,
  };
}

const REQ = {
  eventKey: computeEventKey({
    chainId: CHAIN_ID,
    contract: CONTRACT,
    txHash: TX_HASH,
    logIndex: 42,
  }),
  chainId: CHAIN_ID,
  contract: CONTRACT,
  txHash: TX_HASH,
  logIndex: 42,
};

function setup(
  result: unknown | (() => never),
  cfgOverrides: Partial<DoriConfig> = {},
) {
  const call = jest.fn(async () => {
    if (typeof result === 'function') (result as () => never)();
    return result;
  });
  const metrics = new InMemoryMetrics();
  const resolver = new CanonicalResolverImpl(
    { call } as any,
    makeCfg(cfgOverrides),
    metrics,
  );
  return { call, metrics, resolver };
}

describe('CanonicalResolverImpl', () => {
  it('calls eth_getTransactionReceipt with the tx hash', async () => {
    const { call, resolver } = setup(makeReceipt([makeLog()]));
    await resolver.resolve(REQ);
    expect(call).toHaveBeenCalledWith('eth_getTransactionReceipt', [TX_HASH]);
  });

  it('found: event and digest equal computeDigest of the log, key matches', async () => {
    const data = '0xdeadbeef';
    const { resolver } = setup(
      makeReceipt([
        makeLog({ logIndex: '0x1', transactionHash: TX_HASH }),
        makeLog({
          data: encodeLogDataBytes(data),
          topics: [TOPIC0, pad32(0), pad32(7)],
        }),
      ]),
    );
    const res = await resolver.resolve(REQ);
    const expected: Omit<NormalizedEvent, 'source'> = {
      chainId: CHAIN_ID,
      contract: CONTRACT,
      txHash: TX_HASH,
      logIndex: 42,
      blockNumber: 0x88000d,
      proposalId: '7',
      proposalType: 0,
      data,
      removed: false,
    };
    expect(res).toEqual({
      status: 'found',
      digest: computeDigest(expected),
      event: expected,
    });
    if (res.status !== 'found') throw new Error('unreachable');
    expect(
      computeEventKey({
        chainId: res.event.chainId,
        contract: res.event.contract,
        txHash: res.event.txHash,
        logIndex: res.event.logIndex,
      }),
    ).toBe(REQ.eventKey);
  });

  it('found: treats a receipt without a status field as successful', async () => {
    const { resolver } = setup({ blockNumber: '0x88000d', logs: [makeLog()] });
    expect((await resolver.resolve(REQ)).status).toBe('found');
  });

  it('found: uses the receipt block number when the log lacks one', async () => {
    const { resolver } = setup(
      makeReceipt([makeLog({ blockNumber: null })], { blockNumber: '0x10' }),
    );
    const res = await resolver.resolve(REQ);
    expect(res.status).toBe('found');
    if (res.status === 'found') expect(res.event.blockNumber).toBe(16);
  });

  it('found: normalises mixed-case address, topic0 and tx hash', async () => {
    const { resolver } = setup(
      makeReceipt([
        makeLog({
          address: CONTRACT.toUpperCase().replace('0X', '0x'),
          topics: [
            TOPIC0.toUpperCase().replace('0X', '0x'),
            pad32(0),
            pad32(1),
          ],
          transactionHash: TX_HASH.toUpperCase().replace('0X', '0x'),
        }),
      ]),
    );
    expect((await resolver.resolve(REQ)).status).toBe('found');
  });

  it('found: proposalType filter equal to the log is in scope', async () => {
    const { resolver } = setup(makeReceipt([makeLog()]), { proposalType: 0 });
    expect((await resolver.resolve(REQ)).status).toBe('found');
  });

  it('reverted: status 0x0', async () => {
    const { resolver } = setup(makeReceipt([makeLog()], { status: '0x0' }));
    expect(await resolver.resolve(REQ)).toEqual({
      status: 'absent',
      reason: 'reverted',
    });
  });

  it.each([
    ['no logs at all', []],
    ['only other log indexes', [makeLog({ logIndex: '0x2b' })]],
  ])('log_missing: %s', async (_n, logs) => {
    const { resolver } = setup(makeReceipt(logs as RpcLog[]));
    expect(await resolver.resolve(REQ)).toEqual({
      status: 'absent',
      reason: 'log_missing',
    });
  });

  it('log_missing: receipt without a logs array', async () => {
    const { resolver } = setup({ status: '0x1', blockNumber: '0x1' });
    expect(await resolver.resolve(REQ)).toEqual({
      status: 'absent',
      reason: 'log_missing',
    });
  });

  it.each([
    ['wrong address', makeLog({ address: '0x' + '99'.repeat(20) })],
    [
      'wrong topic0',
      makeLog({ topics: ['0x' + 'cd'.repeat(32), pad32(0), pad32(1)] }),
    ],
    ['different tx hash', makeLog({ transactionHash: OTHER_TX })],
    ['missing tx hash', makeLog({ transactionHash: null })],
    ['too few topics', makeLog({ topics: [TOPIC0, pad32(0)] })],
    ['malformed data', makeLog({ data: '0xzz' })],
  ])('log_mismatch: %s', async (_n, log) => {
    const { resolver } = setup(makeReceipt([log]));
    expect(await resolver.resolve(REQ)).toEqual({
      status: 'absent',
      reason: 'log_mismatch',
    });
  });

  it('log_mismatch: the requested key differs from the log it points at', async () => {
    const { resolver } = setup(makeReceipt([makeLog()]));
    const res = await resolver.resolve({
      ...REQ,
      eventKey: '0x' + '00'.repeat(32),
    });
    expect(res).toEqual({ status: 'absent', reason: 'log_mismatch' });
  });

  it('log_mismatch: a non-object receipt does not throw', async () => {
    const { resolver } = setup('garbage');
    expect(await resolver.resolve(REQ)).toEqual({
      status: 'absent',
      reason: 'log_mismatch',
    });
  });

  it('out_of_scope: proposal type differs from DORI_PROPOSAL_TYPE', async () => {
    const { resolver } = setup(
      makeReceipt([makeLog({ topics: [TOPIC0, pad32(3), pad32(1)] })]),
      { proposalType: 0 },
    );
    expect(await resolver.resolve(REQ)).toEqual({
      status: 'absent',
      reason: 'out_of_scope',
    });
  });

  it('no_receipt: null result', async () => {
    const { resolver, metrics } = setup(null);
    expect(await resolver.resolve(REQ)).toEqual({ status: 'no_receipt' });
    expect(metrics.snapshot().canonical_error).toBeUndefined();
  });

  it('error: the call throws; message has no URL; canonical_error counted', async () => {
    const { resolver, metrics } = setup(() => {
      throw new Error(`connect ECONNREFUSED to ${SECRET_URL} failed`);
    });
    const res = await resolver.resolve(REQ);
    expect(res.status).toBe('error');
    if (res.status !== 'error') throw new Error('unreachable');
    expect(res.message).not.toContain('SECRETKEY123');
    expect(res.message).not.toContain('https://');
    expect(res.message).not.toContain('rpc.example.org');
    expect(res.message).toContain('ECONNREFUSED');
    expect(metrics.snapshot().canonical_error).toBe(1);
  });

  it('error: a non-Error rejection is handled and the message is capped', async () => {
    const call = jest.fn(async () => {
      throw 'x'.repeat(1000);
    });
    const metrics = new InMemoryMetrics();
    const resolver = new CanonicalResolverImpl(
      { call } as any,
      makeCfg(),
      metrics,
    );
    const res = await resolver.resolve(REQ);
    expect(res.status).toBe('error');
    if (res.status === 'error')
      expect(res.message.length).toBeLessThanOrEqual(300);
  });
});
