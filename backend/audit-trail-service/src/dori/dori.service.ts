import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CanonicalResolverImpl } from './canonical.resolver';
import { redactUrl } from './dori.config';
import {
  DORI_CONFIG,
  DORI_STATE_LISTENER,
  DoriConfigProvider,
} from './dori.tokens';
import { DoriMetrics, EventSource, StateChangeListener } from './dori.types';
import { DoriRepository } from './dori.repository';
import { HeadService } from './head.service';
import { InMemoryMetrics } from './metrics';
import { ReconcilerService } from './reconciler.service';
import { JsonRpcHttpClient } from './rpc.client';
import { GetLogsBackfillSource } from './sources/getlogs-backfill.source';
import { SubgraphSource } from './sources/subgraph.source';
import { WsJsonRpcSource } from './sources/ws-jsonrpc.source';

const METRICS_LOG_INTERVAL_MS = 60_000;

/**
 * Composition root of the DORI observer. Registered only when DORI_ENABLED is
 * true (see DoriModule). It owns its own clients and timers, writes
 * only to the dori_* tables and publishes nothing. start() never throws: a
 * misconfigured or failing observer logs and stays down, it never takes the
 * host application with it.
 */
@Injectable()
export class DoriService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DoriService.name);
  private metrics: DoriMetrics = new InMemoryMetrics();
  private head: HeadService | null = null;
  private reconciler: ReconcilerService | null = null;
  private sources: EventSource[] = [];
  private metricsTimer: NodeJS.Timeout | null = null;
  private started = false;
  private starting: Promise<boolean> | null = null;

  constructor(
    @Inject(DORI_CONFIG) private readonly loaded: DoriConfigProvider,
    private readonly repository: DoriRepository,
    private readonly dataSource: DataSource,
    @Optional()
    @Inject(DORI_STATE_LISTENER)
    private readonly stateListener: StateChangeListener | null = null,
  ) {}

  /** Runs after every module is initialised; deliberately not awaited so a slow RPC never delays boot. */
  onApplicationBootstrap(): void {
    this.starting = this.start();
  }

  /**
   * Resolves with the outcome of the start begun at bootstrap (true: running,
   * false: refused or failed, already logged). Never rejects.
   */
  ready(): Promise<boolean> {
    return this.starting ?? Promise.resolve(this.started);
  }

  /** Counter snapshot (in memory), also available after stop(). */
  counters(): Record<string, number> {
    return this.metrics.snapshot();
  }

  async start(): Promise<boolean> {
    try {
      if (this.started) return true;
      const { config: cfg, errors } = this.loaded;
      if (errors.length > 0) {
        this.logger.error(
          `DORI is enabled but not started, configuration problems: ${errors.join('; ')}`,
        );
        return false;
      }
      if (!(await this.tablesExist())) {
        this.logger.error(
          'DORI is enabled but not started: dori_* tables are missing. Run the migration (npm run typeorm:migrate).',
        );
        return false;
      }

      const rpcClient = (url: string) =>
        new JsonRpcHttpClient(url, cfg.requestTimeoutMs);
      this.head = new HeadService(rpcClient(cfg.headRpcUrl), cfg, this.metrics);
      const canonical = new CanonicalResolverImpl(
        rpcClient(cfg.canonicalRpcUrl),
        cfg,
        this.metrics,
      );
      this.reconciler = new ReconcilerService(
        cfg,
        this.repository,
        canonical,
        this.metrics,
        () => this.sources,
        Date.now,
        this.stateListener,
      );
      const sink = this.reconciler.sink();

      let ws: WsJsonRpcSource | null = null;
      let getlogs: GetLogsBackfillSource | null = null;
      if (cfg.sources.includes('ws')) {
        ws = new WsJsonRpcSource(cfg, sink, this.head, this.metrics);
        this.sources.push(ws);
      }
      if (cfg.sources.includes('getlogs')) {
        getlogs = new GetLogsBackfillSource(
          cfg,
          rpcClient(cfg.rpcUrl),
          this.head,
          sink,
          this.metrics,
        );
        this.sources.push(getlogs);
      }
      if (cfg.sources.includes('subgraph')) {
        this.sources.push(
          new SubgraphSource(cfg, this.head, sink, this.metrics),
        );
      }
      // Backfill immediately after a WebSocket reconnect or stall, from the last seen block.
      if (ws && getlogs) {
        ws.setOnGap((lastSeenBlock) => getlogs.requestScan(lastSeenBlock));
      }

      this.logger.log(
        `DORI starting: q=${cfg.q} sources=${cfg.sources.join(',')} chain=${cfg.chainId} ` +
          `contract=${cfg.contract} proposalType=${cfg.proposalType ?? 'any'} ` +
          `ws=${redactUrl(cfg.wsUrl)} rpc=${redactUrl(cfg.rpcUrl)} head=${redactUrl(cfg.headRpcUrl)} ` +
          `canonical=${redactUrl(cfg.canonicalRpcUrl)} subgraph=${redactUrl(cfg.subgraphUrl)}`,
      );

      this.head.start();
      this.reconciler.start();
      for (const source of this.sources) await source.start();

      this.metricsTimer = setInterval(() => {
        try {
          this.logger.log(
            `DORI counters ${JSON.stringify(this.metrics.snapshot())}`,
          );
        } catch {
          /* never throw out of a timer */
        }
      }, METRICS_LOG_INTERVAL_MS);
      this.metricsTimer.unref();

      this.started = true;
      return true;
    } catch (error) {
      this.logger.error(
        `DORI failed to start: ${(error as Error)?.message ?? error}`,
      );
      await this.stop();
      return false;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  /** Stops every timer and connection. Idempotent, never throws. */
  async stop(): Promise<void> {
    try {
      if (this.metricsTimer) clearInterval(this.metricsTimer);
      this.metricsTimer = null;
      for (const source of this.sources) {
        try {
          await source.stop();
        } catch (error) {
          this.logger.warn(
            `DORI source ${source.id} did not stop cleanly: ${(error as Error)?.message}`,
          );
        }
      }
      this.sources = [];
      await this.reconciler?.stop();
      this.reconciler = null;
      this.head?.stop();
      this.head = null;
      this.started = false;
    } catch (error) {
      this.logger.warn(
        `DORI stop failed: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  private async tablesExist(): Promise<boolean> {
    try {
      const rows = await this.dataSource.query(
        `SELECT count(*)::int AS n FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name IN ('dori_events', 'dori_observations', 'dori_admissions')`,
      );
      return Number(rows?.[0]?.n) === 3;
    } catch {
      return false;
    }
  }
}
