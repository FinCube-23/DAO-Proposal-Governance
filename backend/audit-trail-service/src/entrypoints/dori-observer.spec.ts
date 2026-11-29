import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Runs the real entry point as a child process. Only the configuration gate
 * is exercised here: with an invalid configuration the process must exit 2
 * with a clear message before it connects to anything, so no database or
 * network is needed. The boot path is covered by the smoke run
 * (npm run dori:observer:smoke).
 */
const ROOT = join(__dirname, '../..');
const ENTRY = join(ROOT, 'src/entrypoints/dori-observer.ts');
const REGISTER = require.resolve('ts-node/register/transpile-only');

const VALID = {
  DORI_ENABLED: 'true',
  DORI_CHAIN_ID: '11155111',
  DORI_CONTRACT_ADDRESS: '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf',
  DORI_TOPIC0:
    '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e',
  DORI_WS_URL: 'ws://127.0.0.1:1/ws',
  DORI_RPC_URL: 'http://127.0.0.1:1/rpc',
  DORI_CANONICAL_RPC_URL: 'https://example.invalid/v2/TopSecretKey',
  DORI_SUBGRAPH_URL: 'http://127.0.0.1:1/sg',
  DORI_BACKFILL_FROM_BLOCK: '1',
};

describe('dori-observer entry point: configuration gate', () => {
  let cwd: string;
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'dori-entry-')); // no .env here
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  function run(env: Record<string, string>) {
    const result = spawnSync(process.execPath, ['-r', REGISTER, ENTRY], {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        TS_NODE_PROJECT: join(ROOT, 'tsconfig.json'),
        ...env,
      },
      encoding: 'utf8',
      timeout: 90_000,
    });
    const lines = result.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l)); // every stdout line must be JSON
    return { ...result, lines };
  }

  it('exits 2 and names every problem when the configuration is invalid', () => {
    const r = run({
      ...VALID,
      DORI_Q: '9',
      DORI_HOLD_MSS: '5',
      DORI_WS_URL: 'http://x:1',
    });
    expect(r.status).toBe(2);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0].event).toBe('config_invalid');
    expect(r.lines[0].errors.join('\n')).toMatch(
      /DORI_HOLD_MSS is not a DORI setting/,
    );
    expect(r.lines[0].errors.join('\n')).toMatch(/DORI_Q/);
    expect(r.lines[0].errors.join('\n')).toMatch(/DORI_WS_URL must use ws/);
    expect(r.stderr).toMatch(/invalid configuration, not starting/);
    expect(r.stderr).toMatch(/DORI_HOLD_MSS/);
  }, 120_000);

  it('refuses to run without DORI_ENABLED=true and says where to set it', () => {
    const rest: Record<string, string> = { ...VALID };
    delete rest.DORI_ENABLED;
    const r = run(rest);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/DORI_ENABLED must be true/);
    expect(r.lines.map((l) => l.event)).toEqual(['config_invalid']);
  }, 120_000);

  it('does not print the configuration line (and so no secret) when it refuses to start', () => {
    const r = run({ ...VALID, DORI_Q: '9' });
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).not.toContain('TopSecretKey');
    expect(r.lines.some((l) => l.event === 'config')).toBe(false);
  }, 120_000);
});
