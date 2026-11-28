import {
  EVENT_KEY_DOMAIN,
  computeDigest,
  computeEventKey,
  evidenceOf,
} from './event-key';
import { NormalizedEvent } from './dori.types';

// js-sha3 is a transitive package; it is used here only as an independent
// keccak implementation to cross-check the ethers-based production code.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { keccak256: sha3Keccak256 } = require('js-sha3');

const CHAIN_ID = '11155111';
const CONTRACT = '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf';
const TX_HASH =
  '0x327b2b2883cbf6caefffebe5fe31f3135964c527c04f08e5470410f23e41512b';
const TX_HASH_2 =
  '0x0c20c3e90c4022ac5443426f4f4d23f2456b4fab8ea0f500c70d43a9a52596ba';

const GOLDEN_KEY =
  '0x6fbdd8fe116993f0644a2fb0a40979fa9d582a72912b6c407f8e80a434cf51f3';
const GOLDEN_DIGEST =
  '0x46232f444d7afc060fc283acd14b1118f466db19cf9cf3515d0d68313bab0036';

// ---- independent, hand-built reference encoders (no ethers) -------------

const word = (n: bigint | number | string): string =>
  BigInt(n).toString(16).padStart(64, '0');
const addrWord = (a: string): string =>
  a.slice(2).toLowerCase().padStart(64, '0');
const bare = (h: string): string => h.slice(2).toLowerCase();
const keccakHex = (hex: string): string =>
  sha3Keccak256(Buffer.from(hex, 'hex')) as string;

function refKey(
  chainId: string,
  contract: string,
  txHash: string,
  logIndex: number,
  withDomain = true,
): string {
  const domain = withDomain
    ? Buffer.from('DORI-EVENT-v1', 'utf8').toString('hex')
    : '';
  return (
    '0x' +
    keccakHex(
      domain +
        word(chainId) +
        addrWord(contract) +
        bare(txHash) +
        word(logIndex),
    )
  );
}

function refDigest(
  blockNumber: number,
  txHash: string,
  logIndex: number,
  proposalId: string,
  proposalType: number,
  data: string,
): string {
  return (
    '0x' +
    keccakHex(
      word(blockNumber) +
        bare(txHash) +
        word(logIndex) +
        word(proposalId) +
        word(proposalType) +
        keccakHex(bare(data)),
    )
  );
}

/** EIP-55 checksum, computed with js-sha3. */
function toChecksum(address: string): string {
  const lower = address.slice(2).toLowerCase();
  const hash = sha3Keccak256(lower) as string;
  let out = '0x';
  for (let i = 0; i < lower.length; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

const keyBase = {
  chainId: CHAIN_ID,
  contract: CONTRACT,
  txHash: TX_HASH,
  logIndex: 42,
};

const digestBase = {
  blockNumber: 8982349,
  txHash: TX_HASH,
  logIndex: 42,
  proposalId: '1' as string | number | bigint,
  proposalType: 0,
  data: '0x',
};

describe('EventKey (Eq. 5)', () => {
  it('uses the documented domain separator', () => {
    expect(EVENT_KEY_DOMAIN).toBe('DORI-EVENT-v1');
  });

  it('matches the golden vector', () => {
    expect(computeEventKey(keyBase)).toBe(GOLDEN_KEY);
  });

  it('matches the independent hand-built encoding for the golden input', () => {
    expect(refKey(CHAIN_ID, CONTRACT, TX_HASH, 42)).toBe(GOLDEN_KEY);
  });

  it('matches a second independently built vector (other chain, contract, tx, index)', () => {
    const contract = '0x00000000000000000000000000000000000000ff';
    const expected = refKey('1', contract, TX_HASH_2, 180);
    // hard-coded value computed once with js-sha3 in a throwaway script
    expect(expected).toBe(
      '0xb3a7082c8d68cad08171c8c5835a7f1eb765f170c38caabecd45c538d7a6a61b',
    );
    expect(
      computeEventKey({
        chainId: '1',
        contract,
        txHash: TX_HASH_2,
        logIndex: 180,
      }),
    ).toBe(expected);
  });

  it('accepts chainId and logIndex as number or bigint', () => {
    expect(computeEventKey({ ...keyBase, chainId: 11155111 })).toBe(GOLDEN_KEY);
    expect(computeEventKey({ ...keyBase, chainId: 11155111n })).toBe(
      GOLDEN_KEY,
    );
    expect(computeEventKey({ ...keyBase, logIndex: 42n })).toBe(GOLDEN_KEY);
  });

  it('is the same for checksummed and lowercase contract', () => {
    const checksummed = toChecksum(CONTRACT);
    expect(checksummed).not.toBe(CONTRACT); // the test really uses mixed case
    expect(computeEventKey({ ...keyBase, contract: checksummed })).toBe(
      GOLDEN_KEY,
    );
    expect(
      computeEventKey({
        ...keyBase,
        contract: CONTRACT.toUpperCase().replace('0X', '0x'),
      }),
    ).toBe(GOLDEN_KEY);
  });

  it('is the same for uppercase and lowercase txHash', () => {
    const upper = '0x' + TX_HASH.slice(2).toUpperCase();
    expect(upper).not.toBe(TX_HASH);
    expect(computeEventKey({ ...keyBase, txHash: upper })).toBe(GOLDEN_KEY);
  });

  describe('changes when any input changes', () => {
    const variants: Array<[string, Partial<typeof keyBase>]> = [
      ['chainId', { chainId: '11155112' }],
      ['contract', { contract: '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37fad0' }],
      ['txHash', { txHash: TX_HASH_2 }],
      ['logIndex', { logIndex: 43 }],
    ];
    it.each(variants)('%s', (_name, patch) => {
      const changed = computeEventKey({ ...keyBase, ...patch });
      expect(changed).not.toBe(GOLDEN_KEY);
      expect(changed).toMatch(/^0x[0-9a-f]{64}$/);
    });

    it('a single flipped nibble of the txHash changes the key', () => {
      const flipped = TX_HASH.slice(0, -1) + 'c';
      expect(computeEventKey({ ...keyBase, txHash: flipped })).not.toBe(
        GOLDEN_KEY,
      );
    });
  });

  it('depends on the domain separator', () => {
    const noDomain = refKey(CHAIN_ID, CONTRACT, TX_HASH, 42, false);
    expect(noDomain).not.toBe(GOLDEN_KEY);
    expect(computeEventKey(keyBase)).not.toBe(noDomain);
  });
});

describe('evidence digest', () => {
  it('matches the golden vector', () => {
    expect(computeDigest(digestBase)).toBe(GOLDEN_DIGEST);
  });

  it('matches the independent hand-built encoding for the golden input', () => {
    expect(refDigest(8982349, TX_HASH, 42, '1', 0, '0x')).toBe(GOLDEN_DIGEST);
  });

  it('matches independent vectors with data and a uint256 above 2^53 / at 2^256-1', () => {
    const maxUint =
      '115792089237316195423570985008687907853269984665640564039457584007913129639935';
    const data = '0x' + 'ab'.repeat(33);
    const d2 = refDigest(18446744073709, TX_HASH_2, 180, maxUint, 3, data);
    expect(d2).toBe(
      '0x6806b65dcb8aa779b79a60ca126164f4e545bce0c29709001da2b851fda08c4e',
    );
    expect(
      computeDigest({
        blockNumber: 18446744073709,
        txHash: TX_HASH_2,
        logIndex: 180,
        proposalId: maxUint,
        proposalType: 3,
        data,
      }),
    ).toBe(d2);

    const d3 = refDigest(
      5,
      TX_HASH_2,
      0,
      '9007199254740993',
      255,
      '0xdeadbeef',
    );
    expect(d3).toBe(
      '0x5479952373ad64cb23e7bd28c7a428c3790a77afbdd920e35b38b5d26fb37a8e',
    );
    expect(
      computeDigest({
        blockNumber: 5,
        txHash: TX_HASH_2,
        logIndex: 0,
        proposalId: '9007199254740993',
        proposalType: 255,
        data: '0xdeadbeef',
      }),
    ).toBe(d3);
  });

  it('accepts proposalId as decimal string, number or bigint', () => {
    expect(computeDigest({ ...digestBase, proposalId: 1 })).toBe(GOLDEN_DIGEST);
    expect(computeDigest({ ...digestBase, proposalId: 1n })).toBe(
      GOLDEN_DIGEST,
    );
  });

  it('ignores txHash and data letter case', () => {
    const upperTx = '0x' + TX_HASH.slice(2).toUpperCase();
    expect(computeDigest({ ...digestBase, txHash: upperTx })).toBe(
      GOLDEN_DIGEST,
    );
    const lower = computeDigest({ ...digestBase, data: '0xdeadbeef' });
    expect(computeDigest({ ...digestBase, data: '0xDEADBEEF' })).toBe(lower);
  });

  describe('changes when any of its six inputs changes', () => {
    const variants: Array<[string, Partial<typeof digestBase>]> = [
      ['blockNumber', { blockNumber: 8982350 }],
      ['txHash', { txHash: TX_HASH_2 }],
      ['logIndex', { logIndex: 43 }],
      ['proposalId', { proposalId: '2' }],
      ['proposalType', { proposalType: 1 }],
      ['data', { data: '0x00' }],
    ];
    it.each(variants)('%s', (_name, patch) => {
      const changed = computeDigest({ ...digestBase, ...patch });
      expect(changed).not.toBe(GOLDEN_DIGEST);
      expect(changed).toMatch(/^0x[0-9a-f]{64}$/);
    });

    it('data that differs by one byte', () => {
      const a = computeDigest({ ...digestBase, data: '0xaabb' });
      const b = computeDigest({ ...digestBase, data: '0xaabc' });
      expect(a).not.toBe(b);
    });
  });
});

describe('evidenceOf', () => {
  const event: NormalizedEvent = {
    source: 'ws',
    chainId: CHAIN_ID,
    contract: CONTRACT,
    txHash: TX_HASH,
    logIndex: 42,
    blockNumber: 8982349,
    proposalId: '1',
    proposalType: 0,
    data: '0x',
    removed: false,
  };

  it('equals computeEventKey and computeDigest', () => {
    const ev = evidenceOf(event);
    expect(ev.eventKey).toBe(computeEventKey(keyBase));
    expect(ev.digest).toBe(computeDigest(digestBase));
    expect(ev).toEqual({ eventKey: GOLDEN_KEY, digest: GOLDEN_DIGEST });
  });

  it('does not depend on source or removed', () => {
    const base = evidenceOf(event);
    expect(evidenceOf({ ...event, source: 'subgraph' })).toEqual(base);
    expect(evidenceOf({ ...event, source: 'getlogs', removed: true })).toEqual(
      base,
    );
  });

  it('digest changes with the event payload but the key does not', () => {
    const base = evidenceOf(event);
    const other = evidenceOf({ ...event, data: '0x01' });
    expect(other.eventKey).toBe(base.eventKey);
    expect(other.digest).not.toBe(base.digest);
  });

  it('key changes with the event position but not with the payload', () => {
    const base = evidenceOf(event);
    const other = evidenceOf({ ...event, logIndex: 43 });
    expect(other.eventKey).not.toBe(base.eventKey);
  });
});
