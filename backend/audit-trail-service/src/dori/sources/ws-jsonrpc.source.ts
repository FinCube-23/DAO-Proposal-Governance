import { Logger } from '@nestjs/common';
import WebSocket = require('ws');
import { DoriConfig, redactUrl } from '../dori.config';
import {
  DoriMetrics,
  EventSink,
  EventSource,
  HeadSource,
  NormalizedEvent,
} from '../dori.types';
import { normalizeRpcLog, RpcLog } from '../normalize';

const MAX_HELD = 10000;
const MAX_PENDING = 10000;
const MAX_PAYLOAD = 4 * 1024 * 1024;
const STOP_DRAIN_MS = 2000;
const SUBSCRIBE_ID = 1;

/**
 * Source 'ws': an eth_subscribe("logs") subscription on a JSON-RPC WebSocket.
 * Reconnects with a deterministic exponential backoff, detects stalls with
 * ping/pong, and reports gaps through `onGap`. Nothing here throws.
 */
export class WsJsonRpcSource implements EventSource {
  readonly id = 'ws' as const;
  private readonly logger = new Logger(WsJsonRpcSource.name);

  private onGap: ((lastSeenBlock: number) => void) | null = null;
  private started = false;
  private stopped = false;
  private advanceRegistered = false;

  private socket: WebSocket | null = null;
  private subId: string | null = null;
  private everSubscribed = false;
  private startBlock: number | null = null;
  private highestBlock = 0;
  private lastSeenBlock = 0;

  private backoffMs: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private subscribeTimer: NodeJS.Timeout | null = null;
  private lastFrameAt = 0;

  private chain: Promise<void> = Promise.resolve();
  private pending = 0;
  private held: NormalizedEvent[] = [];

  constructor(
    private readonly cfg: DoriConfig,
    private readonly sink: EventSink,
    private readonly head: HeadSource,
    private readonly metrics: DoriMetrics,
  ) {
    this.backoffMs = cfg.wsReconnectMinMs;
  }

  setOnGap(cb: (lastSeenBlock: number) => void): void {
    this.onGap = cb;
  }

  async start(): Promise<void> {
    try {
      if (this.started || this.stopped) return;
      this.started = true;
      if (!this.advanceRegistered) {
        this.advanceRegistered = true;
        this.head.onAdvance((h) => this.releaseHeld(h));
      }
      this.connect();
    } catch (err: any) {
      this.logger.warn(`ws start failed: ${errMessage(err)}`);
    }
  }

  async stop(): Promise<void> {
    try {
      if (this.stopped) return;
      this.stopped = true;
      this.clearReconnectTimer();
      this.clearStallTimer();
      this.clearSubscribeTimer();
      const ws = this.socket;
      this.socket = null;
      this.subId = null;
      if (ws) this.detachAndKill(ws, true);
      this.held = [];
      await this.drain();
      this.logger.log(`ws source stopped (${redactUrl(this.cfg.wsUrl)})`);
    } catch (err: any) {
      this.logger.warn(`ws stop failed: ${errMessage(err)}`);
    }
  }

  covers(blockNumber: number): boolean {
    const head = this.head.lastHead();
    return (
      this.startBlock !== null &&
      head !== null &&
      blockNumber >= this.startBlock &&
      blockNumber <= head
    );
  }

  // --- connection -----------------------------------------------------------

  private connect(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.cfg.wsUrl, {
        handshakeTimeout: this.cfg.requestTimeoutMs,
        maxPayload: MAX_PAYLOAD,
      });
    } catch (err: any) {
      // The ws error message embeds the full address (API key): never log it.
      this.logger.warn(
        `ws connect failed (${redactUrl(this.cfg.wsUrl)}): ${String(err?.name ?? 'error').slice(0, 50)}`,
      );
      this.metrics.inc('ws_disconnect');
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;
    this.subId = null;
    this.logger.log(`ws connecting to ${redactUrl(this.cfg.wsUrl)}`);

    ws.on('open', () => this.guard(() => this.onOpen(ws)));
    ws.on('message', (data) => this.guard(() => this.onMessage(ws, data)));
    ws.on('pong', () => this.guard(() => this.touch(ws)));
    ws.on('ping', () => this.guard(() => this.touch(ws)));
    ws.on('close', () => this.guard(() => this.handleDown(ws, 'close')));
    ws.on('error', (err: any) =>
      this.guard(() => this.handleDown(ws, `error ${err?.code ?? ''}`.trim())),
    );
  }

  private onOpen(ws: WebSocket): void {
    if (ws !== this.socket) return;
    this.lastFrameAt = Date.now();
    this.logger.log(`ws connected to ${redactUrl(this.cfg.wsUrl)}`);
    this.startStallTimer(ws);

    const topics: string[] = [this.cfg.topic0];
    if (this.cfg.proposalType !== null) {
      topics.push('0x' + this.cfg.proposalType.toString(16).padStart(64, '0'));
    }
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: SUBSCRIBE_ID,
        method: 'eth_subscribe',
        params: ['logs', { address: this.cfg.contract, topics }],
      }),
    );
    this.armSubscribeTimer(ws);
  }

  /** A server that never answers eth_subscribe must not leave us waiting forever. */
  private armSubscribeTimer(ws: WebSocket): void {
    this.clearSubscribeTimer();
    this.subscribeTimer = setTimeout(
      () =>
        this.guard(() => {
          this.subscribeTimer = null;
          if (ws !== this.socket || this.stopped || this.subId !== null) return;
          this.metrics.inc('ws_subscribe_error');
          this.logger.warn(
            `ws subscribe timed out (${redactUrl(this.cfg.wsUrl)})`,
          );
          this.handleDown(ws, 'subscribe_timeout');
        }),
      this.cfg.requestTimeoutMs,
    );
  }

  private clearSubscribeTimer(): void {
    if (this.subscribeTimer) clearTimeout(this.subscribeTimer);
    this.subscribeTimer = null;
  }

  private onMessage(ws: WebSocket, data: WebSocket.Data): void {
    if (ws !== this.socket) return;
    this.touch(ws);

    let msg: any;
    try {
      msg = JSON.parse(rawToString(data));
    } catch {
      this.metrics.inc('dropped_malformed', 'ws');
      return;
    }
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      this.metrics.inc('dropped_malformed', 'ws');
      return;
    }

    if (msg.id === SUBSCRIBE_ID && this.subId === null) {
      if (msg.error || typeof msg.result !== 'string') {
        this.metrics.inc('ws_subscribe_error');
        this.logger.warn(`ws subscribe failed (${redactUrl(this.cfg.wsUrl)})`);
        this.handleDown(ws, 'subscribe_error');
        return;
      }
      this.subId = msg.result;
      this.clearSubscribeTimer();
      void this.onSubscribed();
      return;
    }

    if (msg.method === 'eth_subscription') {
      const params = msg.params;
      if (!params || this.subId === null || params.subscription !== this.subId)
        return;
      let event: NormalizedEvent;
      try {
        event = normalizeRpcLog('ws', params.result as RpcLog, {
          chainId: this.cfg.chainId,
        });
      } catch {
        this.metrics.inc('dropped_malformed', 'ws');
        return;
      }
      // A node may ignore or loosen the subscription filter: enforce it locally.
      const topic0 = (params.result as RpcLog).topics[0];
      if (
        typeof topic0 !== 'string' ||
        topic0.toLowerCase() !== this.cfg.topic0 ||
        (this.cfg.proposalType !== null &&
          event.proposalType !== this.cfg.proposalType)
      ) {
        this.metrics.inc('dropped_filter_mismatch', 'ws');
        return;
      }
      this.accept(event);
    }
  }

  private async onSubscribed(): Promise<void> {
    try {
      this.backoffMs = this.cfg.wsReconnectMinMs;
      const subsequent = this.everSubscribed;
      this.everSubscribed = true;
      // What the ws had seen before this (re)subscription: the gap starts here.
      const gapFrom = this.lastSeenBlock;

      let headAtSub = this.head.lastHead();
      if (headAtSub === null) {
        try {
          headAtSub = await this.head.fetchHead();
        } catch {
          headAtSub = null;
        }
      }
      if (this.stopped) return;
      const base = headAtSub ?? this.highestBlock;
      if (this.startBlock === null) this.startBlock = base;
      this.lastSeenBlock = Math.max(
        this.lastSeenBlock,
        base,
        this.highestBlock,
      );
      this.logger.log(
        `ws subscription confirmed (${redactUrl(this.cfg.wsUrl)})${subsequent ? ', resubscribed' : ''}`,
      );

      if (subsequent) this.fireGap(gapFrom);
    } catch (err: any) {
      this.logger.warn(
        `ws subscription bookkeeping failed: ${errMessage(err)}`,
      );
    }
  }

  private handleDown(ws: WebSocket, reason: string): void {
    if (ws !== this.socket) return;
    this.socket = null;
    this.subId = null;
    this.clearStallTimer();
    this.clearSubscribeTimer();
    this.detachAndKill(ws, false);
    if (this.stopped) return;
    this.metrics.inc('ws_disconnect');
    this.logger.warn(
      `ws disconnected (${redactUrl(this.cfg.wsUrl)}): ${reason}`,
    );
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(this.backoffMs, this.cfg.wsReconnectMaxMs);
    this.backoffMs = Math.min(this.backoffMs * 2, this.cfg.wsReconnectMaxMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.guard(() => this.connect());
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  // --- stall detection ------------------------------------------------------

  private touch(ws: WebSocket): void {
    if (ws === this.socket) this.lastFrameAt = Date.now();
  }

  private startStallTimer(ws: WebSocket): void {
    this.clearStallTimer();
    const stallMs = this.cfg.wsStallMs;
    if (!(stallMs > 0)) return;
    this.stallTimer = setInterval(
      () =>
        this.guard(() => {
          if (ws !== this.socket || this.stopped) return;
          if (Date.now() - this.lastFrameAt > stallMs) {
            this.metrics.inc('ws_stall');
            this.logger.warn(
              `ws stalled (${redactUrl(this.cfg.wsUrl)}), reconnecting`,
            );
            this.fireGap(this.lastSeenBlock);
            this.handleDown(ws, 'stall');
            return;
          }
          try {
            ws.ping();
          } catch {
            // socket not open: the close/error handler takes over
          }
        }),
      Math.max(1, Math.floor(stallMs / 2)),
    );
  }

  private clearStallTimer(): void {
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
  }

  private fireGap(lastSeen: number): void {
    const cb = this.onGap;
    if (!cb) return;
    try {
      cb(lastSeen);
    } catch (err: any) {
      this.logger.warn(`ws onGap callback failed: ${errMessage(err)}`);
    }
  }

  // --- delivery -------------------------------------------------------------

  private accept(event: NormalizedEvent): void {
    if (event.blockNumber > this.highestBlock)
      this.highestBlock = event.blockNumber;
    if (event.blockNumber > this.lastSeenBlock)
      this.lastSeenBlock = event.blockNumber;

    if (this.cfg.wsBoundByHead) {
      const head = this.head.lastHead();
      if (head === null || event.blockNumber > head) {
        if (this.held.length >= MAX_HELD) {
          this.held.shift();
          this.metrics.inc('ws_held_overflow');
        }
        this.held.push(event);
        return;
      }
    }
    this.deliver(event);
  }

  private releaseHeld(head: number): void {
    try {
      if (this.stopped || this.held.length === 0) return;
      const release: NormalizedEvent[] = [];
      const keep: NormalizedEvent[] = [];
      for (const e of this.held)
        (e.blockNumber <= head ? release : keep).push(e);
      this.held = keep;
      for (const e of release) this.deliver(e);
    } catch (err: any) {
      this.logger.warn(`ws release failed: ${errMessage(err)}`);
    }
  }

  private deliver(event: NormalizedEvent): void {
    if (this.stopped) return;
    if (this.pending >= MAX_PENDING) {
      // A hung sink must not make the backlog grow without bound.
      this.metrics.inc('ws_delivery_overflow');
      return;
    }
    this.pending++;
    this.chain = this.chain.then(async () => {
      try {
        if (this.stopped) return;
        await this.sink(event);
      } catch {
        this.metrics.inc('sink_error', 'ws');
      } finally {
        this.pending--;
      }
    });
  }

  private async drain(): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        this.chain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STOP_DRAIN_MS);
        }),
      ]);
    } catch {
      // chain never rejects; ignore
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // --- helpers --------------------------------------------------------------

  private detachAndKill(ws: WebSocket, graceful: boolean): void {
    try {
      ws.removeAllListeners();
      // A late 'error' with no listener would throw out of the emitter.
      ws.on('error', () => undefined);
    } catch {
      // ignore
    }
    try {
      if (graceful && ws.readyState === WebSocket.OPEN) ws.close(1000);
    } catch {
      // ignore
    }
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch (err: any) {
      this.logger.warn(`ws handler failed: ${errMessage(err)}`);
    }
  }
}

function errMessage(err: any): string {
  return String(err?.message ?? 'error').slice(0, 200);
}

function rawToString(data: WebSocket.Data): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}
