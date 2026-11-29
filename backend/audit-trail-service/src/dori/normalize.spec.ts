import {
  MAX_DATA_BYTES,
  MAX_LOG_INDEX,
  MAX_PROPOSAL_TYPE,
  RpcLog,
  SubgraphProposalAdded,
  decodeLogDataBytes,
  decodeSubgraphId,
  encodeLogDataBytes,
  normalizeAddress,
  normalizeHash,
  normalizeHex,
  normalizeRpcLog,
  normalizeRpcLogBody,
  normalizeSubgraphEntity,
  parseQuantity,
  parseUint256,
} from './normalize';
import { evidenceOf } from './event-key';

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const CONTRACT_CHECKSUM = '0x5202CA1eDcBB5a8869D27AE02B5ec41F7f37fACF';
const TOPIC0 =
  '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e';
const TX_HASH =
  '0x327b2b2883cbf6caefffebe5fe31f3135964c527c04f08e5470410f23e41512b';
const TX_HASH_2 =
  '0x0c20c3e90c4022ac5443426f4f4d23f2456b4fab8ea0f500c70d43a9a52596ba';
const REAL_ID_1 = `${TX_HASH}2a000000`;
const REAL_ID_2 = `${TX_HASH_2}b4000000`;

const ctx = { chainId: CHAIN_ID };

const pad32 = (n: bigint | number): string =>
  '0x' + BigInt(n).toString(16).padStart(64, '0');

/** A realistic eth_getLogs / eth_subscription log of ProposalAdded(0, 1, ""). */
function rpcLog(overrides: Partial<RpcLog> = {}): RpcLog {
  return {
    address: CONTRACT,
    topics: [TOPIC0, pad32(0), pad32(1)],
    // abi.encode(bytes("")) = offset 0x20, length 0
    data: '0x' + '20'.padStart(64, '0') + '0'.repeat(64),
    blockNumber: '0x8910cd',
    transactionHash: TX_HASH,
    logIndex: '0x2a',
    removed: false,
    ...overrides,
  };
}

describe('normalizeHash / normalizeAddress / normalizeHex', () => {
  it('lowercases an uppercase hash', () => {
    const upper = '0x' + TX_HASH.slice(2).toUpperCase();
    expect(normalizeHash(upper)).toBe(TX_HASH);
  });

  it.each([
    ['short hash', '0x1234'],
    ['63 hex chars', '0x' + 'a'.repeat(63)],
    ['65 hex chars', '0x' + 'a'.repeat(65)],
    ['no 0x prefix', 'a'.repeat(64)],
    ['non-hex', '0x' + 'g'.repeat(64)],
    ['empty', ''],
  ])('normalizeHash rejects %s', (_n, v) => {
    expect(() => normalizeHash(v)).toThrow();
  });

  it('normalizeHash rejects non-strings', () => {
    expect(() => normalizeHash(undefined as any)).toThrow();
    expect(() => normalizeHash(5 as any)).toThrow();
  });

  it('lowercases a checksummed address and rejects bad ones', () => {
    expect(normalizeAddress(CONTRACT_CHECKSUM)).toBe(CONTRACT);
    expect(normalizeAddress(CONTRACT)).toBe(CONTRACT);
    expect(() => normalizeAddress('0x1234')).toThrow();
    expect(() => normalizeAddress('0x' + 'z'.repeat(40))).toThrow();
    expect(() => normalizeAddress(CONTRACT + '00')).toThrow();
  });

  it('normalizeHex lowercases, accepts empty data, rejects odd length and non-hex', () => {
    expect(normalizeHex('0xDEADBEEF')).toBe('0xdeadbeef');
    expect(normalizeHex('0x')).toBe('0x');
    expect(() => normalizeHex('0xabc')).toThrow();
    expect(() => normalizeHex('0xzz')).toThrow();
    expect(() => normalizeHex('deadbeef')).toThrow();
  });
});

describe('parseQuantity / parseUint256', () => {
  it('hex and decimal quantities give equal results', () => {
    expect(parseQuantity('0x1a')).toBe(26);
    expect(parseQuantity('26')).toBe(26);
    expect(parseQuantity(26)).toBe(26);
    expect(parseQuantity('0x1A')).toBe(26);
    expect(parseQuantity('0x0')).toBe(0);
    expect(parseQuantity('0')).toBe(0);
    expect(parseQuantity(0)).toBe(0);
    expect(parseQuantity('0x8910cd')).toBe(parseQuantity('8982733'));
  });

  it('accepts Number.MAX_SAFE_INTEGER and rejects the next integer', () => {
    expect(parseQuantity(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(parseQuantity('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => parseQuantity('9007199254740992')).toThrow();
    expect(() => parseQuantity('0x20000000000000')).toThrow();
    expect(() => parseQuantity(2 ** 53)).toThrow();
  });

  it.each([
    ['negative number', -1],
    ['negative string', '-1'],
    ['fraction', 1.5],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['non-hex string', 'hello'],
    ['bare 0x', '0x'],
    ['empty', ''],
    ['hex with non-hex digit', '0x1g'],
    ['decimal with exponent', '1e3'],
    ['padded with spaces', ' 5'],
  ])('rejects %s', (_n, v) => {
    expect(() => parseQuantity(v as any)).toThrow();
    expect(() => parseUint256(v as any)).toThrow();
  });

  it('rejects null, undefined and objects', () => {
    expect(() => parseQuantity(null as any)).toThrow();
    expect(() => parseQuantity(undefined as any)).toThrow();
    expect(() => parseQuantity({} as any)).toThrow();
  });

  it('parseUint256 gives a decimal string and keeps a uint256 above 2^53 exact', () => {
    expect(parseUint256('0x1a')).toBe('26');
    expect(parseUint256('26')).toBe('26');
    expect(parseUint256(26)).toBe('26');
    const above = '9007199254740993'; // 2^53 + 1, not representable as a double
    expect(parseUint256(above)).toBe(above);
    expect(parseUint256('0x20000000000001')).toBe(above);
    const max = (2n ** 256n - 1n).toString();
    expect(parseUint256(max)).toBe(max);
    expect(parseUint256('0x' + 'f'.repeat(64))).toBe(max);
  });
});

describe('decodeSubgraphId', () => {
  it('decodes the real id with logIndex 42', () => {
    expect(decodeSubgraphId(REAL_ID_1)).toEqual({
      txHash: TX_HASH,
      logIndex: 42,
    });
  });

  it('decodes the real id with logIndex 180', () => {
    expect(decodeSubgraphId(REAL_ID_2)).toEqual({
      txHash: TX_HASH_2,
      logIndex: 180,
    });
  });

  it('is LITTLE-endian over the last four bytes', () => {
    expect(decodeSubgraphId(`${TX_HASH}00010000`).logIndex).toBe(256);
    expect(decodeSubgraphId(`${TX_HASH}01000000`).logIndex).toBe(1);
    expect(decodeSubgraphId(`${TX_HASH}00000001`).logIndex).toBe(16777216);
    expect(decodeSubgraphId(`${TX_HASH}00000000`).logIndex).toBe(0);
    expect(decodeSubgraphId(`${TX_HASH}02010000`).logIndex).toBe(0x0102);
    // top bit set: must stay an unsigned number
    expect(decodeSubgraphId(`${TX_HASH}ffffffff`).logIndex).toBe(4294967295);
  });

  it('lowercases an uppercase id', () => {
    const upper = '0x' + REAL_ID_1.slice(2).toUpperCase();
    expect(decodeSubgraphId(upper)).toEqual({ txHash: TX_HASH, logIndex: 42 });
  });

  it.each([
    ['32 bytes only (a bare txHash)', TX_HASH],
    ['35 bytes', REAL_ID_1.slice(0, -2)],
    ['37 bytes', REAL_ID_1 + '00'],
    ['empty', ''],
    ['no 0x prefix', REAL_ID_1.slice(2)],
    ['non-hex', '0x' + 'g'.repeat(72)],
  ])('rejects wrong length or format: %s', (_n, id) => {
    expect(() => decodeSubgraphId(id)).toThrow();
  });

  it('rejects non-strings', () => {
    expect(() => decodeSubgraphId(undefined as any)).toThrow();
  });
});

describe('normalizeRpcLog / normalizeRpcLogBody', () => {
  it('normalises a realistic log', () => {
    const ev = normalizeRpcLog('ws', rpcLog(), ctx);
    expect(ev).toEqual({
      source: 'ws',
      chainId: CHAIN_ID,
      contract: CONTRACT,
      txHash: TX_HASH,
      logIndex: 42,
      blockNumber: 8982733,
      proposalId: '1',
      proposalType: 0,
      data: '0x', // the VALUE of the bytes parameter, not the ABI-encoded log data
      removed: false,
    });
  });

  it('passes the source through', () => {
    expect(normalizeRpcLog('getlogs', rpcLog(), ctx).source).toBe('getlogs');
    expect(normalizeRpcLog('subgraph', rpcLog(), ctx).source).toBe('subgraph');
  });

  it('normalizeRpcLogBody has no source', () => {
    const body = normalizeRpcLogBody(rpcLog(), ctx);
    expect('source' in body).toBe(false);
    expect(body.txHash).toBe(TX_HASH);
  });

  it('hex vs decimal quantities in the log give equal results', () => {
    const hex = normalizeRpcLog('ws', rpcLog(), ctx);
    const dec = normalizeRpcLog(
      'ws',
      rpcLog({ blockNumber: '8982733', logIndex: '42' }),
      ctx,
    );
    const num = normalizeRpcLog(
      'ws',
      rpcLog({ blockNumber: 8982733, logIndex: 42 }),
      ctx,
    );
    expect(dec).toEqual(hex);
    expect(num).toEqual(hex);
  });

  it('checksummed vs lowercase address, uppercase hashes and data are lowercased', () => {
    const base = normalizeRpcLog('ws', rpcLog(), ctx);
    const messy = normalizeRpcLog(
      'ws',
      rpcLog({
        address: CONTRACT_CHECKSUM,
        transactionHash: '0x' + TX_HASH.slice(2).toUpperCase(),
        topics: [
          TOPIC0.toUpperCase().replace('0X', '0x'),
          pad32(0).toUpperCase().replace('0X', '0x'),
          pad32(1).toUpperCase().replace('0X', '0x'),
        ],
        data: '0x' + ('20'.padStart(64, '0') + '0'.repeat(64)).toUpperCase(),
      }),
      ctx,
    );
    expect(messy).toEqual(base);
  });

  it('keeps a uint256 proposalId above 2^53 exact as a decimal string', () => {
    const id = 2n ** 64n + 12345n;
    const ev = normalizeRpcLog(
      'ws',
      rpcLog({ topics: [TOPIC0, pad32(0), pad32(id)] }),
      ctx,
    );
    expect(ev.proposalId).toBe(id.toString());
    const max = 2n ** 256n - 1n;
    expect(
      normalizeRpcLog(
        'ws',
        rpcLog({ topics: [TOPIC0, pad32(0), pad32(max)] }),
        ctx,
      ).proposalId,
    ).toBe(max.toString());
  });

  it('reads proposalType from topic 1', () => {
    expect(
      normalizeRpcLog(
        'ws',
        rpcLog({ topics: [TOPIC0, pad32(7), pad32(1)] }),
        ctx,
      ).proposalType,
    ).toBe(7);
  });

  it('records removed logs', () => {
    expect(normalizeRpcLog('ws', rpcLog({ removed: true }), ctx).removed).toBe(
      true,
    );
    expect(
      normalizeRpcLog('ws', rpcLog({ removed: undefined }), ctx).removed,
    ).toBe(false);
  });

  it('empty bytes (abi.encode of "") normalise to 0x; raw 0x is not a valid encoding', () => {
    expect(normalizeRpcLog('ws', rpcLog(), ctx).data).toBe('0x');
    expect(() => normalizeRpcLog('ws', rpcLog({ data: '0x' }), ctx)).toThrow(
      /ABI-encoded bytes/,
    );
  });

  it.each([
    ['null blockNumber (pending)', { blockNumber: null }],
    ['null transactionHash (pending)', { transactionHash: null }],
    ['null logIndex (pending)', { logIndex: null }],
    ['two topics', { topics: [TOPIC0, pad32(0)] }],
    ['no topics', { topics: [] }],
    ['topics not an array', { topics: undefined as any }],
    ['short tx hash', { transactionHash: '0x1234' }],
    ['non-hex tx hash', { transactionHash: '0x' + 'x'.repeat(64) }],
    ['short topic', { topics: [TOPIC0, pad32(0), '0x01'] }],
    ['negative logIndex', { logIndex: -1 }],
    ['unsafe blockNumber', { blockNumber: '0x20000000000000' }],
    ['non-hex blockNumber', { blockNumber: 'latest' }],
    ['bad address', { address: '0x1234' }],
    ['bad data', { data: '0xzz' }],
  ] as Array<[string, Partial<RpcLog>]>)('throws on %s', (_n, patch) => {
    expect(() => normalizeRpcLog('ws', rpcLog(patch), ctx)).toThrow();
    expect(() => normalizeRpcLogBody(rpcLog(patch), ctx)).toThrow();
  });
});

describe('normalizeSubgraphEntity', () => {
  const sctx = { chainId: CHAIN_ID, contract: CONTRACT };
  const entity = (
    o: Partial<SubgraphProposalAdded> = {},
  ): SubgraphProposalAdded => ({
    id: REAL_ID_1,
    transactionHash: TX_HASH,
    proposalId: '1',
    proposalType: 0,
    data: '0x',
    blockNumber: '8982733',
    ...o,
  });

  it('happy path uses the configured contract', () => {
    expect(normalizeSubgraphEntity(entity(), sctx)).toEqual({
      source: 'subgraph',
      chainId: CHAIN_ID,
      contract: CONTRACT,
      txHash: TX_HASH,
      logIndex: 42,
      blockNumber: 8982733,
      proposalId: '1',
      proposalType: 0,
      data: '0x',
      removed: false,
    });
  });

  it('lowercases a checksummed configured contract', () => {
    expect(
      normalizeSubgraphEntity(entity(), {
        ...sctx,
        contract: CONTRACT_CHECKSUM,
      }).contract,
    ).toBe(CONTRACT);
  });

  it('proposalType as Int or as string gives the same result', () => {
    const asInt = normalizeSubgraphEntity(entity({ proposalType: 2 }), sctx);
    const asStr = normalizeSubgraphEntity(entity({ proposalType: '2' }), sctx);
    expect(asInt.proposalType).toBe(2);
    expect(asStr).toEqual(asInt);
  });

  it('keeps a huge BigInt proposalId exact', () => {
    const id = (2n ** 200n + 1n).toString();
    expect(
      normalizeSubgraphEntity(entity({ proposalId: id }), sctx).proposalId,
    ).toBe(id);
  });

  it('decodes the logIndex of the second real id', () => {
    const ev = normalizeSubgraphEntity(
      entity({ id: REAL_ID_2, transactionHash: TX_HASH_2 }),
      sctx,
    );
    expect(ev.logIndex).toBe(180);
    expect(ev.txHash).toBe(TX_HASH_2);
  });

  it('accepts an uppercase transactionHash that matches the id', () => {
    const ev = normalizeSubgraphEntity(
      entity({ transactionHash: '0x' + TX_HASH.slice(2).toUpperCase() }),
      sctx,
    );
    expect(ev.txHash).toBe(TX_HASH);
  });

  it('rejects an id that does not match transactionHash', () => {
    expect(() =>
      normalizeSubgraphEntity(entity({ transactionHash: TX_HASH_2 }), sctx),
    ).toThrow(/does not match/);
  });

  it.each([
    ['bad id length', { id: TX_HASH }],
    ['bad transactionHash', { transactionHash: '0x12' }],
    ['non-numeric blockNumber', { blockNumber: 'abc' }],
    ['non-numeric proposalId', { proposalId: 'abc' }],
    ['non-numeric proposalType', { proposalType: 'abc' }],
    ['bad data', { data: 'nothex' }],
  ] as Array<[string, Partial<SubgraphProposalAdded>]>)(
    'throws on %s',
    (_n, patch) => {
      expect(() => normalizeSubgraphEntity(entity(patch), sctx)).toThrow();
    },
  );

  it('rejects an invalid configured contract', () => {
    expect(() =>
      normalizeSubgraphEntity(entity(), { ...sctx, contract: '0x12' }),
    ).toThrow();
  });
});

describe('cross-source agreement', () => {
  // Real event on Sepolia (block 8982349, logIndex 42, tx 0x327b...512b): the
  // node reports the log data ABI-encoded (96 bytes), the subgraph stores the
  // decoded bytes parameter (20 bytes, an address).
  const REAL_LOG_DATA =
    '0x' +
    '20'.padStart(64, '0') +
    '14'.padStart(64, '0') +
    '8152f498e91df80be19a28c83d8596f59fba80bd' +
    '0'.repeat(24);
  const REAL_PARAM = '0x8152f498e91df80be19a28c83d8596f59fba80bd';
  const REAL_TX =
    '0x327b2b2883cbf6caefffebe5fe31f3135964c527c04f08e5470410f23e41512b';

  const realLog = (): RpcLog =>
    rpcLog({
      topics: [TOPIC0, pad32(0), pad32(1)],
      data: REAL_LOG_DATA,
      transactionHash: REAL_TX,
      blockNumber: '8982349',
      logIndex: '42',
    });
  const realEntity = (): SubgraphProposalAdded => ({
    id: `${REAL_TX}2a000000`,
    transactionHash: REAL_TX,
    proposalId: '1',
    proposalType: '0',
    data: REAL_PARAM,
    blockNumber: '8982349',
  });

  it('an RPC log and the subgraph entity of the same real event share EventKey AND digest', () => {
    const fromRpc = normalizeRpcLog('ws', realLog(), ctx);
    const fromGraph = normalizeSubgraphEntity(realEntity(), {
      chainId: CHAIN_ID,
      contract: CONTRACT,
    });
    expect(fromRpc.data).toBe(REAL_PARAM);
    expect(fromGraph.data).toBe(REAL_PARAM);
    expect(evidenceOf(fromGraph)).toEqual(evidenceOf(fromRpc));
  });

  it('hashing the raw log data instead would have split them (the bug this guards against)', () => {
    const fromGraph = normalizeSubgraphEntity(realEntity(), {
      chainId: CHAIN_ID,
      contract: CONTRACT,
    });
    const raw = evidenceOf({ ...fromGraph, data: REAL_LOG_DATA });
    expect(raw.eventKey).toBe(evidenceOf(fromGraph).eventKey);
    expect(raw.digest).not.toBe(evidenceOf(fromGraph).digest);
  });

  it('ws, getlogs and canonical normalisation agree', () => {
    const a = normalizeRpcLog('ws', realLog(), ctx);
    const b = normalizeRpcLog('getlogs', realLog(), ctx);
    const body = normalizeRpcLogBody(realLog(), ctx);
    expect(evidenceOf(a)).toEqual(evidenceOf(b));
    // the canonical lookup builds its event from the body (no source)
    expect({ ...a, source: undefined }).toEqual({ ...body, source: undefined });
  });
});

describe('decodeLogDataBytes / encodeLogDataBytes', () => {
  it.each([
    ['0x'],
    ['0xab'],
    ['0x' + 'cd'.repeat(32)],
    ['0x' + 'ef'.repeat(33)],
  ])('round-trips %s', (value) => {
    expect(decodeLogDataBytes(encodeLogDataBytes(value))).toBe(value);
  });

  const good = encodeLogDataBytes('0xabcd');
  it.each([
    ['empty', '0x'],
    ['a single word', '0x' + '20'.padStart(64, '0')],
    ['truncated payload', good.slice(0, good.length - 2)],
    ['trailing garbage', good + '00'],
    ['non-zero padding', good.slice(0, good.length - 2) + '01'],
    ['wrong offset', '0x' + '40'.padStart(64, '0') + good.slice(66)],
    [
      'length beyond the data',
      '0x' + '20'.padStart(64, '0') + 'ff'.padStart(64, '0') + '00'.repeat(32),
    ],
    ['not hex', '0xzz'],
  ])('rejects %s', (_name, value) => {
    expect(() => decodeLogDataBytes(value)).toThrow();
  });
});

describe('storage bounds (integer columns, bounded payload)', () => {
  const sctx = { chainId: CHAIN_ID, contract: CONTRACT };
  const entity = (
    o: Partial<SubgraphProposalAdded> = {},
  ): SubgraphProposalAdded => ({
    id: REAL_ID_1,
    transactionHash: TX_HASH,
    proposalId: '1',
    proposalType: 0,
    data: '0x',
    blockNumber: '8982733',
    ...o,
  });
  const idWithLogIndexLE = (hex8: string) => `${TX_HASH}${hex8}`;

  it('accepts the largest logIndex that fits an integer column', () => {
    expect(
      normalizeRpcLog(
        'ws',
        rpcLog({ logIndex: '0x' + MAX_LOG_INDEX.toString(16) }),
        ctx,
      ).logIndex,
    ).toBe(MAX_LOG_INDEX);
    expect(MAX_LOG_INDEX).toBe(2 ** 31 - 1);
  });

  it('rejects a logIndex above the integer range, from a log and from a subgraph id', () => {
    expect(() =>
      normalizeRpcLog('ws', rpcLog({ logIndex: '0x80000000' }), ctx),
    ).toThrow(/logIndex/);
    // little-endian ffffffff = 4294967295, which readUInt32LE decodes fine but no column can hold
    expect(decodeSubgraphId(idWithLogIndexLE('ffffffff')).logIndex).toBe(
      4294967295,
    );
    expect(() =>
      normalizeSubgraphEntity(
        entity({ id: idWithLogIndexLE('ffffffff') }),
        sctx,
      ),
    ).toThrow(/logIndex/);
  });

  it('accepts proposalType 255 and rejects 256 (uint8)', () => {
    expect(
      normalizeRpcLog(
        'ws',
        rpcLog({ topics: [TOPIC0, pad32(MAX_PROPOSAL_TYPE), pad32(1)] }),
        ctx,
      ).proposalType,
    ).toBe(255);
    expect(() =>
      normalizeRpcLog(
        'ws',
        rpcLog({ topics: [TOPIC0, pad32(256), pad32(1)] }),
        ctx,
      ),
    ).toThrow(/uint8/);
    expect(() =>
      normalizeSubgraphEntity(entity({ proposalType: 256 }), sctx),
    ).toThrow(/uint8/);
  });

  it('bounds the log data a source can make the observer store', () => {
    const ok = '0x' + 'ab'.repeat(MAX_DATA_BYTES);
    const tooBig = '0x' + 'ab'.repeat(MAX_DATA_BYTES + 1);
    expect(
      normalizeRpcLog('ws', rpcLog({ data: encodeLogDataBytes(ok) }), ctx).data,
    ).toBe(ok);
    expect(() =>
      normalizeRpcLog('ws', rpcLog({ data: encodeLogDataBytes(tooBig) }), ctx),
    ).toThrow(/too large/);
    // a log far beyond the bound is refused before it is decoded
    expect(() =>
      normalizeRpcLog(
        'ws',
        rpcLog({ data: '0x' + '00'.repeat(MAX_DATA_BYTES * 4) }),
        ctx,
      ),
    ).toThrow(/too large/);
    expect(() =>
      normalizeSubgraphEntity(entity({ data: tooBig }), sctx),
    ).toThrow(/too large/);
  });
});
