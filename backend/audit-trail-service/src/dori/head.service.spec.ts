import { HeadService } from './head.service';
import { InMemoryMetrics } from './metrics';

type CallFn = (method: string, params: unknown[]) => Promise<any>;

function makeClient(impl: CallFn) {
  const call = jest.fn(impl);
  return { call: call as any, mock: call };
}

function makeService(impl: CallFn, headPollMs = 100) {
  const client = makeClient(impl);
  const metrics = new InMemoryMetrics();
  const svc = new HeadService(client, { headPollMs }, metrics);
  return { svc, client, metrics };
}

describe('HeadService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('fetchHead', () => {
    it('returns null before any fetch', () => {
      const { svc } = makeService(async () => '0x1');
      expect(svc.lastHead()).toBeNull();
    });

    it('calls eth_blockNumber, parses the quantity and stores it', async () => {
      const { svc, client } = makeService(async () => '0x2a');
      await expect(svc.fetchHead()).resolves.toBe(42);
      expect(svc.lastHead()).toBe(42);
      expect(client.mock).toHaveBeenCalledWith('eth_blockNumber', []);
    });

    it('accepts a decimal number result too', async () => {
      const { svc } = makeService(async () => 17);
      await expect(svc.fetchHead()).resolves.toBe(17);
    });

    it('on an RPC failure counts head_error, returns null and keeps the previous head', async () => {
      let fail = false;
      const { svc, metrics } = makeService(async () => {
        if (fail) throw new Error('boom');
        return '0x5';
      });
      await svc.fetchHead();
      fail = true;
      await expect(svc.fetchHead()).resolves.toBeNull();
      expect(metrics.snapshot().head_error).toBe(1);
      expect(svc.lastHead()).toBe(5);
    });

    it('on an unparsable result counts head_error and returns null', async () => {
      const { svc, metrics } = makeService(async () => 'not-a-number');
      await expect(svc.fetchHead()).resolves.toBeNull();
      expect(metrics.snapshot().head_error).toBe(1);
      expect(svc.lastHead()).toBeNull();
    });

    it('never throws, even if the client throws synchronously', async () => {
      const client: any = {
        call: () => {
          throw new Error('sync');
        },
      };
      const metrics = new InMemoryMetrics();
      const svc = new HeadService(client, { headPollMs: 100 }, metrics);
      await expect(svc.fetchHead()).resolves.toBeNull();
      expect(metrics.snapshot().head_error).toBe(1);
    });
  });

  describe('onAdvance', () => {
    it('calls listeners on the first head and on every increase only', async () => {
      const heads = ['0xa', '0xa', '0xb', '0xb', '0xc'];
      let i = 0;
      const { svc } = makeService(async () => heads[i++]);
      const seen: number[] = [];
      svc.onAdvance((h) => seen.push(h));
      for (let n = 0; n < heads.length; n++) await svc.fetchHead();
      expect(seen).toEqual([10, 11, 12]);
    });

    it('accepts a lower head as the new lastHead without calling listeners', async () => {
      const heads = ['0x14', '0x0f', '0x10'];
      let i = 0;
      const { svc } = makeService(async () => heads[i++]);
      const seen: number[] = [];
      svc.onAdvance((h) => seen.push(h));
      await svc.fetchHead();
      expect(seen).toEqual([20]);
      await expect(svc.fetchHead()).resolves.toBe(15);
      expect(svc.lastHead()).toBe(15);
      expect(seen).toEqual([20]);
      // 16 is above the new lastHead (15): it is an advance relative to it.
      await svc.fetchHead();
      expect(svc.lastHead()).toBe(16);
      expect(seen).toEqual([20, 16]);
    });

    it('does not call listeners on failure', async () => {
      const { svc } = makeService(async () => {
        throw new Error('x');
      });
      const listener = jest.fn();
      svc.onAdvance(listener);
      await svc.fetchHead();
      expect(listener).not.toHaveBeenCalled();
    });

    it('isolates a throwing listener from the others and from fetchHead', async () => {
      const { svc } = makeService(async () => '0x3');
      const bad = jest.fn(() => {
        throw new Error('listener boom');
      });
      const good = jest.fn();
      svc.onAdvance(bad);
      svc.onAdvance(good);
      await expect(svc.fetchHead()).resolves.toBe(3);
      expect(bad).toHaveBeenCalledWith(3);
      expect(good).toHaveBeenCalledWith(3);
      expect(svc.lastHead()).toBe(3);
    });

    it('has lastHead already updated when listeners run', async () => {
      const { svc } = makeService(async () => '0x9');
      let observed: number | null = null;
      svc.onAdvance(() => {
        observed = svc.lastHead();
      });
      await svc.fetchHead();
      expect(observed).toBe(9);
    });
  });

  describe('single flight', () => {
    it('shares one in-flight request between concurrent callers', async () => {
      let release!: (v: string) => void;
      const { svc, client } = makeService(
        () => new Promise<string>((resolve) => (release = resolve)),
      );
      const listener = jest.fn();
      svc.onAdvance(listener);
      const a = svc.fetchHead();
      const b = svc.fetchHead();
      const c = svc.fetchHead();
      expect(client.mock).toHaveBeenCalledTimes(1);
      release('0x7');
      await expect(Promise.all([a, b, c])).resolves.toEqual([7, 7, 7]);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('starts a new request after the previous one settled (success and failure)', async () => {
      let n = 0;
      const { svc, client } = makeService(async () => {
        n++;
        if (n === 1) throw new Error('first fails');
        return '0x1' + n;
      });
      await expect(svc.fetchHead()).resolves.toBeNull();
      await expect(svc.fetchHead()).resolves.toBe(0x12);
      await expect(svc.fetchHead()).resolves.toBe(0x13);
      expect(client.mock).toHaveBeenCalledTimes(3);
    });
  });

  describe('start / stop', () => {
    it('fetches immediately, then polls every headPollMs, and stops polling after stop()', async () => {
      jest.useFakeTimers();
      let n = 0;
      const { svc, client } = makeService(
        async () => `0x${(++n).toString(16)}`,
        100,
      );
      const seen: number[] = [];
      svc.onAdvance((h) => seen.push(h));

      svc.start();
      expect(client.mock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(0);
      expect(svc.lastHead()).toBe(1);

      await jest.advanceTimersByTimeAsync(100);
      expect(client.mock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(200);
      expect(client.mock).toHaveBeenCalledTimes(4);
      expect(seen).toEqual([1, 2, 3, 4]);

      svc.stop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(client.mock).toHaveBeenCalledTimes(4);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('start() is idempotent: one timer only', async () => {
      jest.useFakeTimers();
      const { svc, client } = makeService(async () => '0x1', 100);
      svc.start();
      svc.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(client.mock).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(1);
      svc.stop();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('swallows errors from the initial and the periodic fetch', async () => {
      jest.useFakeTimers();
      const { svc, metrics } = makeService(async () => {
        throw new Error('down');
      }, 100);
      svc.start();
      await jest.advanceTimersByTimeAsync(350);
      expect(metrics.snapshot().head_error).toBe(4);
      expect(svc.lastHead()).toBeNull();
      svc.stop();
    });

    it('stop() is idempotent and safe before start()', () => {
      const { svc } = makeService(async () => '0x1');
      expect(() => {
        svc.stop();
        svc.stop();
      }).not.toThrow();
    });

    it('can be started again after stop()', async () => {
      jest.useFakeTimers();
      const { svc, client } = makeService(async () => '0x1', 100);
      svc.start();
      await jest.advanceTimersByTimeAsync(0);
      svc.stop();
      svc.start();
      await jest.advanceTimersByTimeAsync(100);
      expect(client.mock.mock.calls.length).toBeGreaterThanOrEqual(3);
      svc.stop();
    });
  });
});
