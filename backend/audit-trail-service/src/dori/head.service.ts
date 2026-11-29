import { Logger } from '@nestjs/common';
import { DoriConfig } from './dori.config';
import { DoriMetrics, HeadSource } from './dori.types';
import { parseQuantity } from './normalize';
import { JsonRpcHttpClient } from './rpc.client';

/**
 * The simulated (or real) chain head, read with eth_blockNumber. It bounds
 * every source. Failures are counted and swallowed: it never throws.
 */
export class HeadService implements HeadSource {
  private readonly logger = new Logger(HeadService.name);
  private head: number | null = null;
  private inflight: Promise<number | null> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly listeners: Array<(head: number) => void> = [];

  constructor(
    private readonly client: Pick<JsonRpcHttpClient, 'call'>,
    private readonly cfg: Pick<DoriConfig, 'headPollMs'>,
    private readonly metrics: DoriMetrics,
  ) {}

  fetchHead(): Promise<number | null> {
    if (this.inflight) return this.inflight;
    const p = this.doFetch().finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  lastHead(): number | null {
    return this.head;
  }

  onAdvance(listener: (head: number) => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    try {
      if (this.timer) return;
      this.fetchHead().catch(() => undefined);
      this.timer = setInterval(() => {
        try {
          this.fetchHead().catch(() => undefined);
        } catch {
          // never throw out of a timer callback
        }
      }, this.cfg.headPollMs);
    } catch (err: any) {
      this.logger.warn(`head start failed: ${err?.message ?? 'error'}`);
    }
  }

  stop(): void {
    try {
      if (this.timer) clearInterval(this.timer);
    } catch {
      // ignore
    }
    this.timer = null;
  }

  private async doFetch(): Promise<number | null> {
    let next: number;
    try {
      const raw = await this.client.call<string | number>(
        'eth_blockNumber',
        [],
      );
      next = parseQuantity(raw);
    } catch (err: any) {
      this.metrics.inc('head_error');
      this.logger.warn(
        `head fetch failed: ${String(err?.message ?? 'error').slice(0, 200)}`,
      );
      return null;
    }
    const advanced = this.head === null || next > this.head;
    this.head = next;
    if (advanced) {
      for (const listener of [...this.listeners]) {
        try {
          listener(next);
        } catch (err: any) {
          this.logger.warn(
            `head listener failed: ${String(err?.message ?? 'error').slice(0, 200)}`,
          );
        }
      }
    }
    return next;
  }
}
