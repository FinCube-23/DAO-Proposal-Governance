import { DoriMetrics } from './dori.types';

/** In-memory counters, keyed `name` and `name{source}`. */
export class InMemoryMetrics implements DoriMetrics {
  private readonly counters = new Map<string, number>();

  inc(name: string, source?: string, by = 1): void {
    const key = source ? `${name}{${source}}` : name;
    this.counters.set(key, (this.counters.get(key) ?? 0) + by);
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counters);
  }
}
