import { Logger } from '@nestjs/common';
import { DoriConfig } from './dori.config';
import {
  CanonicalRequest,
  CanonicalResolver,
  CanonicalResult,
  DoriMetrics,
} from './dori.types';
import { computeDigest, computeEventKey } from './event-key';
import { normalizeRpcLogBody, parseQuantity, RpcLog } from './normalize';
import { JsonRpcHttpClient } from './rpc.client';

interface RpcReceipt {
  status?: string | null;
  blockNumber?: string | number | null;
  transactionHash?: string | null;
  logs?: RpcLog[] | null;
}

/**
 * Settles a CONFLICT key with eth_getTransactionReceipt against the canonical
 * RPC (never the replay server). Never throws: every failure is a result.
 */
export class CanonicalResolverImpl implements CanonicalResolver {
  private readonly logger = new Logger(CanonicalResolverImpl.name);

  constructor(
    private readonly rpc: Pick<JsonRpcHttpClient, 'call'>,
    private readonly cfg: DoriConfig,
    private readonly metrics: DoriMetrics,
  ) {}

  async resolve(req: CanonicalRequest): Promise<CanonicalResult> {
    let receipt: RpcReceipt | null;
    try {
      receipt = await this.rpc.call<RpcReceipt | null>(
        'eth_getTransactionReceipt',
        [req.txHash],
      );
    } catch (err) {
      this.metrics.inc('canonical_error');
      const message = errorMessage(err);
      this.logger.warn(
        `canonical lookup failed for key ${req.eventKey.slice(0, 10)}: ${message}`,
      );
      return { status: 'error', message };
    }

    try {
      return this.interpret(req, receipt);
    } catch (err) {
      // Anything unexpected in a malformed receipt is a definitive mismatch.
      this.logger.warn(
        `canonical receipt for key ${req.eventKey.slice(0, 10)} is malformed: ${errorMessage(err)}`,
      );
      return { status: 'absent', reason: 'log_mismatch' };
    }
  }

  private interpret(
    req: CanonicalRequest,
    receipt: RpcReceipt | null,
  ): CanonicalResult {
    if (receipt === null || receipt === undefined) {
      return { status: 'no_receipt' };
    }
    if (typeof receipt !== 'object') {
      return { status: 'absent', reason: 'log_mismatch' };
    }
    if (receipt.status === '0x0') {
      return { status: 'absent', reason: 'reverted' };
    }

    const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
    const log = logs.find((l) => hasLogIndex(l, req.logIndex));
    if (!log) return { status: 'absent', reason: 'log_missing' };

    if (
      lower(log.address) !== this.cfg.contract ||
      lower(log.topics?.[0]) !== this.cfg.topic0 ||
      lower(log.transactionHash) !== lower(req.txHash)
    ) {
      return { status: 'absent', reason: 'log_mismatch' };
    }

    let event;
    try {
      event = normalizeRpcLogBody(
        {
          ...log,
          blockNumber: log.blockNumber ?? receipt.blockNumber ?? null,
          removed: false,
        },
        { chainId: this.cfg.chainId },
      );
    } catch {
      return { status: 'absent', reason: 'log_mismatch' };
    }

    if (
      this.cfg.proposalType !== null &&
      event.proposalType !== this.cfg.proposalType
    ) {
      return { status: 'absent', reason: 'out_of_scope' };
    }

    const key = computeEventKey({
      chainId: event.chainId,
      contract: event.contract,
      txHash: event.txHash,
      logIndex: event.logIndex,
    });
    if (key !== req.eventKey) {
      return { status: 'absent', reason: 'log_mismatch' };
    }

    return { status: 'found', digest: computeDigest(event), event };
  }
}

function hasLogIndex(log: RpcLog, logIndex: number): boolean {
  if (!log || log.logIndex === null || log.logIndex === undefined) return false;
  try {
    return parseQuantity(log.logIndex) === logIndex;
  } catch {
    return false;
  }
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/** Error text without anything that could be a URL (it may carry an API key). */
function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '(url)').slice(0, 300);
}
