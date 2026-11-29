import { Logger } from '@nestjs/common';
import axios from 'axios';
import { DoriConfig } from '../dori.config';
import {
  DoriMetrics,
  EventSink,
  EventSource,
  HeadProvider,
  NormalizedEvent,
} from '../dori.types';
import { normalizeSubgraphEntity, SubgraphProposalAdded } from '../normalize';

const safeMessage = (err: unknown): string =>
  String((err as { message?: unknown })?.message ?? err).slice(0, 200);

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const ENTITY_ID_RE = /^0x[0-9a-fA-F]{72}$/;

const META_QUERY = '{ _meta { block { number } } }';

/**
 * Polls a local graph-node for ProposalAdded entities. The cursor (in memory)
 * is the last block fully fetched and delivered; `coveredThrough` is what the
 * source claims to cover, bounded by the subgraph's own indexed block.
 */
export class SubgraphSource implements EventSource {
  readonly id = 'subgraph' as const;

  private readonly logger = new Logger(SubgraphSource.name);

  private started = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private cursor: number;
  private coveredThrough: number | null = null;

  constructor(
    private readonly cfg: DoriConfig,
    private readonly head: HeadProvider,
    private readonly sink: EventSink,
    private readonly metrics: DoriMetrics,
  ) {
    this.cursor = (cfg.backfillFromBlock ?? 0) - 1;
  }

  async start(): Promise<void> {
    try {
      if (this.started || this.stopped) return;
      this.started = true;
      void this.poll();
    } catch (err) {
      this.logger.warn(`subgraph start failed: ${safeMessage(err)}`);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  covers(blockNumber: number): boolean {
    // Blocks below backfillFromBlock are never queried, so they are never claimed.
    return (
      this.coveredThrough !== null &&
      blockNumber >= (this.cfg.backfillFromBlock ?? 0) &&
      blockNumber <= this.coveredThrough
    );
  }

  private schedule(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, this.cfg.subgraphPollMs);
    this.timer.unref?.();
  }

  /** Single-flight poll; always re-arms the timer. */
  private async poll(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.pollOnce();
    } catch (err) {
      this.metrics.inc('subgraph_error');
      this.logger.warn(`subgraph poll failed: ${safeMessage(err)}`);
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  private async pollOnce(): Promise<void> {
    let head: number | null = null;
    try {
      head = await this.head.fetchHead();
    } catch {
      head = null;
    }
    if (head === null || head === undefined) {
      this.metrics.inc('subgraph_no_head');
      return;
    }

    const meta = await this.query<{ _meta?: { block?: { number?: unknown } } }>(
      META_QUERY,
    );
    const indexed = meta?._meta?.block?.number;
    if (typeof indexed !== 'number' || !Number.isSafeInteger(indexed)) {
      throw new Error('subgraph _meta.block.number is missing or invalid');
    }
    const upper = Math.min(head, indexed);
    const from = this.cursor + 1;
    if (from > upper) return;

    await this.fetchRange(from, upper);
    if (this.stopped) return;
    this.cursor = upper;
    this.coveredThrough = upper;
  }

  /** Fetches and delivers every page of [from, to]; throws on any failure. */
  private async fetchRange(from: number, to: number): Promise<void> {
    const pageSize = this.cfg.subgraphPageSize;
    const queryText = this.pageQuery(pageSize);
    let after = '0x';
    for (;;) {
      if (this.stopped) return;
      const data = await this.query<{ proposalAddeds?: unknown }>(queryText, {
        from: String(from),
        to: String(to),
        after,
      });
      const page = data?.proposalAddeds;
      if (!Array.isArray(page)) {
        throw new Error('subgraph response has no proposalAddeds list');
      }
      for (const entity of page) {
        let event: NormalizedEvent;
        try {
          event = normalizeSubgraphEntity(entity as SubgraphProposalAdded, {
            chainId: this.cfg.chainId,
            contract: this.cfg.contract,
          });
        } catch {
          this.metrics.inc('dropped_malformed', 'subgraph');
          continue;
        }
        if (
          this.cfg.proposalType !== null &&
          event.proposalType !== this.cfg.proposalType
        ) {
          this.metrics.inc('dropped_filter_mismatch', 'subgraph');
          continue;
        }
        try {
          await this.sink(event);
        } catch (err) {
          this.metrics.inc('sink_error', 'subgraph');
          this.logger.warn(`sink failed: ${safeMessage(err)}`);
        }
      }
      if (page.length < pageSize) return;
      const lastId = (page[page.length - 1] as { id?: unknown })?.id;
      // ids are fixed-length hex, so a strict lexicographic increase guarantees
      // the walk terminates even against a misbehaving subgraph.
      if (
        typeof lastId !== 'string' ||
        !ENTITY_ID_RE.test(lastId) ||
        lastId.toLowerCase() <= after
      ) {
        throw new Error('subgraph page cannot be continued (bad last id)');
      }
      after = lastId.toLowerCase();
    }
  }

  private pageQuery(pageSize: number): string {
    let typeFilter = '';
    if (this.cfg.proposalType !== null) {
      const t = this.cfg.proposalType;
      if (!Number.isSafeInteger(t) || t < 0) {
        throw new Error('proposalType must be a non-negative integer');
      }
      typeFilter = `, proposalType: ${t}`;
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new Error('subgraphPageSize must be a positive integer');
    }
    return (
      'query ($from: BigInt!, $to: BigInt!, $after: Bytes!) { ' +
      'proposalAddeds(where: {blockNumber_gte: $from, blockNumber_lte: $to, ' +
      `id_gt: $after${typeFilter}}, orderBy: id, orderDirection: asc, first: ${pageSize}) { ` +
      'id transactionHash proposalId proposalType data blockNumber } }'
    );
  }

  /** POSTs a GraphQL query. Errors never contain the URL. */
  private async query<T>(
    query: string,
    variables?: Record<string, string>,
  ): Promise<T> {
    let status: number;
    let body: any;
    try {
      const res = await axios.post(
        this.cfg.subgraphUrl as string,
        { query, ...(variables ? { variables } : {}) },
        {
          timeout: this.cfg.requestTimeoutMs,
          // axios' timeout is an idle timeout: bound the whole request too.
          signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
          maxContentLength: MAX_RESPONSE_BYTES,
          headers: { 'Content-Type': 'application/json' },
          validateStatus: () => true,
        },
      );
      status = res.status;
      body = res.data;
    } catch (err: any) {
      // axios errors carry the request config (and URL); keep only the cause.
      throw new Error(
        `subgraph request failed: ${err?.code ?? 'request error'}`,
      );
    }
    if (status < 200 || status >= 300) {
      throw new Error(`subgraph request failed: HTTP ${status}`);
    }
    if (body?.errors) {
      const first = Array.isArray(body.errors) ? body.errors[0] : body.errors;
      const msg = String(first?.message ?? 'graphql error').slice(0, 200);
      throw new Error(`subgraph query failed: ${msg}`);
    }
    if (body?.data == null) {
      throw new Error('subgraph query failed: malformed response');
    }
    return body.data as T;
  }
}
