import axios from 'axios';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * Minimal JSON-RPC 2.0 client over HTTP. Error messages never contain the
 * URL (RPC URLs usually carry an API key).
 */
export class JsonRpcHttpClient {
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
  ) {}

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    let status: number;
    let body: any;
    try {
      const res = await axios.post(
        this.url,
        { jsonrpc: '2.0', id: this.nextId++, method, params },
        {
          // `timeout` alone is an idle timeout: a peer that trickles bytes can hold the
          // request open forever. The signal bounds the whole request.
          timeout: this.timeoutMs,
          signal: AbortSignal.timeout(this.timeoutMs),
          maxContentLength: MAX_RESPONSE_BYTES,
          headers: { 'Content-Type': 'application/json' },
          validateStatus: () => true,
        },
      );
      status = res.status;
      body = res.data;
    } catch (err: any) {
      // axios errors carry the request config (and URL); keep only the cause.
      throw new Error(`rpc ${method} failed: ${err?.code ?? 'request error'}`);
    }
    if (status < 200 || status >= 300) {
      throw new Error(`rpc ${method} failed: HTTP ${status}`);
    }
    if (body?.error) {
      const msg = String(body.error.message ?? 'rpc error').slice(0, 200);
      throw new Error(
        `rpc ${method} failed: ${body.error.code ?? ''} ${msg}`.trim(),
      );
    }
    if (body == null || !('result' in body)) {
      throw new Error(`rpc ${method} failed: malformed response`);
    }
    return body.result as T;
  }
}
