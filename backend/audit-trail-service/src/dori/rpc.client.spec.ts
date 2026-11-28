import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { JsonRpcHttpClient } from './rpc.client';

type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: any,
) => void;

function startServer(
  handler: Handler,
): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => handler(req, res, raw ? JSON.parse(raw) : null));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}/v2/SECRET-API-KEY` });
    });
  });
}

/** Awaits a promise that must reject and returns the error. */
async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to reject');
}

describe('JsonRpcHttpClient', () => {
  let server: http.Server | undefined;
  let url: string;
  const openSockets = new Set<import('node:net').Socket>();

  const start = async (handler: Handler) => {
    ({ server, url } = await startServer(handler));
    server.on('connection', (s) => {
      openSockets.add(s);
      s.on('close', () => openSockets.delete(s));
    });
  };

  afterEach(async () => {
    openSockets.forEach((s) => s.destroy());
    if (server) await new Promise((r) => server.close(r));
    server = undefined;
  });

  it('sends a JSON-RPC 2.0 request and returns the result', async () => {
    let seen: any;
    await start((_req, res, body) => {
      seen = body;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x8bd3a4' }),
      );
    });
    const client = new JsonRpcHttpClient(url, 2000);
    await expect(client.call('eth_blockNumber', [])).resolves.toBe('0x8bd3a4');
    expect(seen).toMatchObject({
      jsonrpc: '2.0',
      method: 'eth_blockNumber',
      params: [],
    });
    expect(typeof seen.id).toBe('number');
  });

  it('returns a null result (eth_getTransactionReceipt of an unknown tx)', async () => {
    await start((_req, res, body) =>
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null })),
    );
    await expect(
      new JsonRpcHttpClient(url, 2000).call('eth_getTransactionReceipt', [
        '0x1',
      ]),
    ).resolves.toBeNull();
  });

  it.each([
    [
      'a JSON-RPC error object',
      200,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32005, message: 'rate limited' },
      }),
      /-32005 rate limited/,
    ],
    ['an HTTP error status', 429, 'slow down', /HTTP 429/],
    ['a malformed body', 200, '{"jsonrpc":"2.0","id":1}', /malformed response/],
  ])(
    'rejects on %s without leaking the URL',
    async (_name, status, body, pattern) => {
      await start((_req, res) => {
        res.statusCode = status;
        res.end(body);
      });
      const error = await failure(
        new JsonRpcHttpClient(url, 2000).call('eth_getLogs', []),
      );
      expect(error.message).toMatch(pattern);
      expect(error.message).not.toContain('SECRET-API-KEY');
      expect(error.message).not.toContain('127.0.0.1');
    },
  );

  it('does not leak the URL when the connection fails', async () => {
    const dead = new JsonRpcHttpClient(
      'http://127.0.0.1:1/v2/SECRET-API-KEY',
      2000,
    );
    const error = await failure(dead.call('eth_blockNumber', []));
    expect(error.message).toMatch(/^rpc eth_blockNumber failed: /);
    expect(error.message).not.toContain('SECRET-API-KEY');
  });

  it('bounds the WHOLE request: a peer that trickles bytes cannot hold it open', async () => {
    await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const timer = setInterval(() => res.write(' '), 30);
      res.on('close', () => clearInterval(timer));
    });
    const started = Date.now();
    const error = await failure(
      new JsonRpcHttpClient(url, 300).call('eth_blockNumber', []),
    );
    const elapsed = Date.now() - started;
    expect(error.message).toMatch(/^rpc eth_blockNumber failed: /);
    expect(error.message).not.toContain('SECRET-API-KEY');
    // an idle-only timeout (reset by every byte) would never fire; allow generous CI slack
    expect(elapsed).toBeLessThan(3000);
  });

  it('rejects a response larger than the cap instead of buffering it', async () => {
    await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      let sent = 0;
      const pump = () => {
        while (sent < 40) {
          sent++;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      pump();
    });
    const error = await failure(
      new JsonRpcHttpClient(url, 5000).call('eth_getLogs', []),
    );
    expect(error.message).toMatch(/^rpc eth_getLogs failed: /);
  });
});
