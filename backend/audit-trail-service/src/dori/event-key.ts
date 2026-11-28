import { defaultAbiCoder } from '@ethersproject/abi';
import { concat } from '@ethersproject/bytes';
import { keccak256 } from '@ethersproject/keccak256';
import { NormalizedEvent } from './dori.types';

/** Domain separator of Eq. (5). */
export const EVENT_KEY_DOMAIN = 'DORI-EVENT-v1';

export interface EventKeyParts {
  chainId: string | number | bigint;
  /** Lowercase or valid-checksum 20-byte address. */
  contract: string;
  txHash: string;
  logIndex: number | bigint;
}

export interface DigestParts {
  blockNumber: number | bigint;
  txHash: string;
  logIndex: number | bigint;
  /** Decimal string, number or bigint. */
  proposalId: string | number | bigint;
  proposalType: number | bigint;
  /** 0x-hex of the log data. */
  data: string;
}

/**
 * EventKey, paper Eq. (5), with enc = ABI encoding:
 *
 *   keccak256( utf8("DORI-EVENT-v1") || abi.encode(uint256 chainId,
 *              address contract, bytes32 txHash, uint256 logIndex) )
 */
export function computeEventKey(parts: EventKeyParts): string {
  const encoded = defaultAbiCoder.encode(
    ['uint256', 'address', 'bytes32', 'uint256'],
    [
      toBigInt(parts.chainId),
      parts.contract.toLowerCase(),
      parts.txHash.toLowerCase(),
      toBigInt(parts.logIndex),
    ],
  );
  return keccak256(
    concat([Buffer.from(EVENT_KEY_DOMAIN, 'utf8'), encoded]),
  );
}

/**
 * Evidence digest:
 *
 *   keccak256( abi.encode(uint256 blockNumber, bytes32 txHash,
 *              uint256 logIndex, uint256 proposalId, uint256 proposalType,
 *              bytes32 keccak256(data)) )
 */
export function computeDigest(parts: DigestParts): string {
  const encoded = defaultAbiCoder.encode(
    ['uint256', 'bytes32', 'uint256', 'uint256', 'uint256', 'bytes32'],
    [
      toBigInt(parts.blockNumber),
      parts.txHash.toLowerCase(),
      toBigInt(parts.logIndex),
      toBigInt(parts.proposalId),
      toBigInt(parts.proposalType),
      keccak256(parts.data.toLowerCase()),
    ],
  );
  return keccak256(encoded);
}

/** EventKey and digest of a normalised event. */
export function evidenceOf(event: NormalizedEvent): {
  eventKey: string;
  digest: string;
} {
  return {
    eventKey: computeEventKey({
      chainId: event.chainId,
      contract: event.contract,
      txHash: event.txHash,
      logIndex: event.logIndex,
    }),
    digest: computeDigest(event),
  };
}

function toBigInt(value: string | number | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}
