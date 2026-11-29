import { Logger } from '@nestjs/common';
import { DoriConfig } from '../dori.config';
import {
  DoriMetrics,
  EventSink,
  EventSource,
  HeadProvider,
  NormalizedEvent,
} from '../dori.types';
import { normalizeRpcLog, RpcLog } from '../normalize';
import { JsonRpcHttpClient } from '../rpc.client';

const toHex = (n: number): string => `0x${n.toString(16)}`;

const safeMessage = (err: unknown): string =>
  String((err as { message?: unknown })?.message ?? err).slice(0, 200);

/**
 * Periodic eth_getLogs backfill. Walks [watermark + 1, upper] in chunks of at
 * most `backfillMaxRange` blocks, one eth_getLogs call per chunk. The
 * watermark (in memory only) moves to a chunk end only after the whole chunk
 * was fetched and delivered.
 */
export class GetLogsBackfillSource implements EventSource {
  readonly id = 'getlogs' as const;

  private readonly logger = new Logger(GetLogsBackfillSource.name);

  private started = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private rerun = false;
  private mark: number | null = null;
  /** Bumped whenever the watermark is lowered, so a running walk restarts. */
  private epoch = 0;

  constructor(
    private readonly cfg: DoriConfig,
    private readonly rpc: Pick<JsonRpcHttpClient, 'call'>,
    private readonly head: HeadProvider,
    private readonly sink: EventSink,
    private readonly metrics: DoriMetrics,
  ) {}

  async start(): Promise<void> {
    try {
      if (this.started || this.stopped) return;
      this.started = true;
      void this.runTicks();
    } catch (err) {
      this.logger.warn(`getlogs start failed: ${safeMessage(err)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
  }

  watermark(): number | null {
    return this.mark;
  }

  covers(blockNumber: number): boolean {
    // Blocks below backfillFromBlock are never scanned, so they are never claimed.
    return (
      this.mark !== null &&
      blockNumber >= (this.cfg.backfillFromBlock ?? 0) &&
      blockNumber <= this.mark
    );
  }

  /**
   * Ask for a scan now. With `fromBlock`, the watermark is first lowered to
   * `fromBlock - 1` when it is higher (never raised), so that range is
   * scanned again; duplicates are harmless.
   */
  requestScan(fromBlock?: number): void {
    try {
      if (!this.started || this.stopped) return;
      if (
        fromBlock !== undefined &&
        Number.isSafeInteger(fromBlock) &&
        fromBlock >= 0 &&
        this.mark !== null
      ) {
        // Never below the configured backfill range: blocks before
        // backfillFromBlock are out of scope and are not scanned.
        const lowered = Math.max(
          fromBlock - 1,
          (this.cfg.backfillFromBlock ?? 0) - 1,
        );
        if (lowered < this.mark) {
          this.mark = lowered;
          this.epoch++;
        }
      }
      if (this.running) {
        this.rerun = true;
        return;
      }
      this.clearTimer();
      void this.runTicks();
    } catch (err) {
      this.logger.warn(`getlogs requestScan failed: ${safeMessage(err)}`);
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runTicks();
    }, this.cfg.backfillIntervalMs);
    this.timer.unref?.();
  }

  /** Single-flight tick loop; always re-arms the periodic timer. */
  private async runTicks(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      let again = true;
      while (again && !this.stopped) {
        this.rerun = false;
        const ok = await this.tick();
        again = ok && this.rerun;
      }
    } catch (err) {
      this.metrics.inc('getlogs_error');
      this.logger.warn(`getlogs tick failed: ${safeMessage(err)}`);
    } finally {
      this.running = false;
      this.rerun = false;
      this.schedule();
    }
  }

  /** One tick. Returns false when it ended because of a failure. */
  private async tick(): Promise<boolean> {
    let head: number | null = null;
    try {
      head = await this.head.fetchHead();
    } catch {
      head = null;
    }
    if (head === null || head === undefined) {
      this.metrics.inc('getlogs_no_head');
      return false;
    }

    const upper = Math.min(
      head - this.cfg.backfillConfirmations,
      this.cfg.backfillToBlock ?? Infinity,
    );

    let chunkStart = (this.mark ?? (this.cfg.backfillFromBlock ?? 0) - 1) + 1;
    while (chunkStart <= upper) {
      if (this.stopped) return true;
      const chunkEnd = Math.min(
        chunkStart + this.cfg.backfillMaxRange - 1,
        upper,
      );
      const epoch = this.epoch;
      try {
        await this.scanChunk(chunkStart, chunkEnd);
      } catch (err) {
        this.metrics.inc('getlogs_error');
        this.logger.warn(
          `eth_getLogs [${chunkStart}, ${chunkEnd}] failed: ${safeMessage(err)}`,
        );
        return false;
      }
      if (epoch !== this.epoch) {
        // The watermark was lowered meanwhile; restart from it.
        this.rerun = true;
        return true;
      }
      this.mark = chunkEnd;
      chunkStart = chunkEnd + 1;
    }
    return true;
  }

  /**
   * The HTTP client's timeout is an idle timeout: a peer that trickles bytes
   * can keep a call open forever and wedge the single-flight tick loop. Bound
   * the whole call here (the abandoned call is left to the client).
   */
  private callWithDeadline<T>(call: Promise<T>): Promise<T> {
    const deadlineMs = this.cfg.requestTimeoutMs * 3;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('eth_getLogs deadline exceeded')),
        deadlineMs,
      );
      timer.unref?.();
    });
    // The losing promise must not become an unhandled rejection.
    call.catch(() => undefined);
    return Promise.race([call, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  private async scanChunk(from: number, to: number): Promise<void> {
    const topics = [this.cfg.topic0];
    if (this.cfg.proposalType !== null) {
      topics.push(`0x${this.cfg.proposalType.toString(16).padStart(64, '0')}`);
    }
    const result = await this.callWithDeadline(
      this.rpc.call<unknown>('eth_getLogs', [
        {
          fromBlock: toHex(from),
          toBlock: toHex(to),
          address: this.cfg.contract,
          topics,
        },
      ]),
    );
    if (!Array.isArray(result)) {
      throw new Error('eth_getLogs returned a non-array result');
    }
    for (const raw of result) {
      let event: NormalizedEvent;
      try {
        event = normalizeRpcLog('getlogs', raw as RpcLog, {
          chainId: this.cfg.chainId,
        });
      } catch {
        this.metrics.inc('dropped_malformed', 'getlogs');
        continue;
      }
      // A node may ignore or loosen the topics filter: enforce it locally.
      const topic0 = (raw as RpcLog).topics[0];
      if (
        typeof topic0 !== 'string' ||
        topic0.toLowerCase() !== this.cfg.topic0 ||
        (this.cfg.proposalType !== null &&
          event.proposalType !== this.cfg.proposalType)
      ) {
        this.metrics.inc('dropped_filter_mismatch', 'getlogs');
        continue;
      }
      try {
        await this.sink(event);
      } catch (err) {
        this.metrics.inc('sink_error', 'getlogs');
        this.logger.warn(`sink failed: ${safeMessage(err)}`);
      }
    }
  }
}
