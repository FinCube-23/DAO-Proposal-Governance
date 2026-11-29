import { defaultAbiCoder } from '@ethersproject/abi';
import { NormalizedEvent, SourceId } from './dori.types';

/**
 * Normalisers that turn each source's payload into a NormalizedEvent.
 * Every function throws on malformed input; callers drop and count.
 */

/** logIndex and proposalType are stored in integer columns; proposalType is a uint8. */
export const MAX_LOG_INDEX = 2_147_483_647;
export const MAX_PROPOSAL_TYPE = 255;
/** Bounds what a hostile source can make the observer store per observation. */
export const MAX_DATA_BYTES = 65_536;

/** ABI head of a `bytes` value: offset word + length word. */
const ABI_BYTES_OVERHEAD = 64;

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_RE = /^0x([0-9a-fA-F]{2})*$/;

export interface NormalizeContext {
  chainId: string;
}

/** Subset of a JSON-RPC log object (eth_subscribe logs, eth_getLogs, receipt). */
export interface RpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string | number | null;
  transactionHash: string | null;
  logIndex: string | number | null;
  removed?: boolean;
}

/** Subset of a subgraph ProposalAdded entity. */
export interface SubgraphProposalAdded {
  id: string;
  transactionHash: string;
  proposalId: string;
  proposalType: number | string;
  data: string;
  blockNumber: string;
}

export function normalizeHash(value: string): string {
  if (typeof value !== 'string' || !HASH_RE.test(value)) {
    throw new Error(`invalid 32-byte hash: ${String(value).slice(0, 80)}`);
  }
  return value.toLowerCase();
}

export function normalizeAddress(value: string): string {
  if (typeof value !== 'string' || !ADDRESS_RE.test(value)) {
    throw new Error(`invalid address: ${String(value).slice(0, 80)}`);
  }
  return value.toLowerCase();
}

/**
 * `data` of a normalised event is the VALUE of the event's `bytes data`
 * parameter, the same thing the subgraph stores (`event.params.data`). An
 * RPC log carries it ABI-encoded (offset word, length word, padded payload),
 * so it is decoded here: hashing the raw log data would give every RPC source
 * a different digest than the subgraph for the very same event.
 *
 * Strict: the log data must be exactly the canonical encoding of one `bytes`
 * value, otherwise this throws and the caller drops and counts the log.
 */
export function decodeLogDataBytes(logData: string): string {
  const hex = normalizeHex(logData);
  // bound the work before decoding (payload + two words + padding)
  if ((hex.length - 2) / 2 > MAX_DATA_BYTES + ABI_BYTES_OVERHEAD + 32) {
    throw new Error('log data too large');
  }
  let decoded: string;
  try {
    [decoded] = defaultAbiCoder.decode(['bytes'], hex);
  } catch {
    throw new Error('log data is not an ABI-encoded bytes value');
  }
  if (defaultAbiCoder.encode(['bytes'], [decoded]).toLowerCase() !== hex) {
    throw new Error('log data is not the canonical encoding of a bytes value');
  }
  return normalizeHex(decoded);
}

/** Inverse of decodeLogDataBytes: what a node reports as `data` for a `bytes data` parameter. */
export function encodeLogDataBytes(data: string): string {
  return defaultAbiCoder.encode(['bytes'], [normalizeHex(data)]).toLowerCase();
}

export function normalizeHex(value: string): string {
  if (typeof value !== 'string' || !HEX_RE.test(value)) {
    throw new Error('invalid hex data');
  }
  return value.toLowerCase();
}

/**
 * Hex ("0x1a") or decimal ("26", 26) quantity to a safe integer.
 * Used for block numbers and log indexes.
 */
export function parseQuantity(value: string | number): number {
  const big = parseUint(value);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('quantity exceeds the safe integer range');
  }
  return Number(big);
}

/** Hex or decimal uint256 to a decimal string. */
export function parseUint256(value: string | number): string {
  return parseUint(value).toString(10);
}

function parseUint(value: string | number): bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error('invalid quantity');
    }
    return BigInt(value);
  }
  if (typeof value !== 'string') throw new Error('invalid quantity');
  if (/^0x[0-9a-fA-F]+$/.test(value) || /^[0-9]+$/.test(value)) {
    return BigInt(value);
  }
  throw new Error(`invalid quantity: ${value.slice(0, 80)}`);
}

/**
 * Subgraph entity id = txHash (32 bytes) || logIndex (uint32, little-endian),
 * as written by `transaction.hash.concatI32(logIndex)` in the mapping.
 */
export function decodeSubgraphId(id: string): {
  txHash: string;
  logIndex: number;
} {
  if (typeof id !== 'string' || !/^0x[0-9a-fA-F]{72}$/.test(id)) {
    throw new Error('invalid subgraph entity id (expected 36 bytes)');
  }
  const hex = id.slice(2).toLowerCase();
  const txHash = `0x${hex.slice(0, 64)}`;
  const logIndex = Buffer.from(hex.slice(64), 'hex').readUInt32LE(0);
  return { txHash, logIndex };
}

function withinBounds<
  T extends { logIndex: number; proposalType: number; data: string },
>(event: T): T {
  if (event.logIndex > MAX_LOG_INDEX) throw new Error('logIndex out of range');
  if (event.proposalType > MAX_PROPOSAL_TYPE) {
    throw new Error('proposalType does not fit in a uint8');
  }
  if ((event.data.length - 2) / 2 > MAX_DATA_BYTES)
    throw new Error('log data too large');
  return event;
}

/**
 * ProposalAdded(uint8 indexed proposalType, uint256 indexed proposalId, bytes data):
 * topics = [topic0, proposalType, proposalId]; log.data = abi.encode(bytes data).
 */
export function normalizeRpcLogBody(
  log: RpcLog,
  ctx: NormalizeContext,
): Omit<NormalizedEvent, 'source'> {
  if (
    log.blockNumber == null ||
    log.transactionHash == null ||
    log.logIndex == null
  ) {
    throw new Error('log is pending (no block number, tx hash or log index)');
  }
  if (!Array.isArray(log.topics) || log.topics.length < 3) {
    throw new Error('log has fewer than 3 topics');
  }
  return withinBounds({
    chainId: ctx.chainId,
    contract: normalizeAddress(log.address),
    txHash: normalizeHash(log.transactionHash),
    logIndex: parseQuantity(log.logIndex),
    blockNumber: parseQuantity(log.blockNumber),
    proposalId: parseUint256(normalizeHash(log.topics[2])),
    proposalType: parseQuantity(normalizeHash(log.topics[1])),
    data: decodeLogDataBytes(log.data),
    removed: log.removed === true,
  });
}

export function normalizeRpcLog(
  source: SourceId,
  log: RpcLog,
  ctx: NormalizeContext,
): NormalizedEvent {
  return { source, ...normalizeRpcLogBody(log, ctx) };
}

/**
 * `contract` is the configured contract: the subgraph has a single data source
 * and its entities do not carry the address.
 */
export function normalizeSubgraphEntity(
  entity: SubgraphProposalAdded,
  ctx: NormalizeContext & { contract: string },
): NormalizedEvent {
  const { txHash: idTxHash, logIndex } = decodeSubgraphId(entity.id);
  const txHash = normalizeHash(entity.transactionHash);
  if (txHash !== idTxHash) {
    throw new Error('subgraph entity id does not match its transactionHash');
  }
  return withinBounds({
    source: 'subgraph' as const,
    chainId: ctx.chainId,
    contract: normalizeAddress(ctx.contract),
    txHash,
    logIndex,
    blockNumber: parseQuantity(entity.blockNumber),
    proposalId: parseUint256(entity.proposalId),
    proposalType: parseQuantity(entity.proposalType),
    data: normalizeHex(entity.data),
    removed: false,
  });
}
