import { readFileSync } from 'fs';
import { join } from 'path';
import {
  describeConfig,
  DORI_ENV_SCHEMA,
  validateDoriEnv,
} from './dori.env-schema';

const SECRET_PATH = 'v2/SuperSecretApiKey123';

const VALID = {
  DORI_ENABLED: 'true',
  DORI_Q: '2',
  DORI_CHAIN_ID: '11155111',
  DORI_CONTRACT_ADDRESS: '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf',
  DORI_TOPIC0:
    '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e',
  DORI_PROPOSAL_TYPE: '0',
  DORI_WS_URL: 'ws://host.docker.internal:8546',
  DORI_RPC_URL: 'http://host.docker.internal:8545',
  DORI_HEAD_RPC_URL: 'http://host.docker.internal:8545',
  DORI_CANONICAL_RPC_URL: `https://eth-sepolia.g.alchemy.com/${SECRET_PATH}`,
  DORI_SUBGRAPH_URL: 'http://fincube-graph-node:8000/subgraphs/name/x',
  DORI_BACKFILL_FROM_BLOCK: '8982308',
};

describe('validateDoriEnv', () => {
  it('accepts a complete environment', () => {
    const { errors, config, tracing } = validateDoriEnv(VALID);
    expect(errors).toEqual([]);
    expect(config.enabled).toBe(true);
    expect(tracing).toBe(false); // DORI_TRACING defaults to false
  });

  it('DORI_TRACING=true turns tracing on, anything but true/false is an error', () => {
    expect(validateDoriEnv({ ...VALID, DORI_TRACING: 'true' }).tracing).toBe(
      true,
    );
    expect(validateDoriEnv({ ...VALID, DORI_TRACING: 'false' }).tracing).toBe(
      false,
    );
    expect(
      validateDoriEnv({ ...VALID, DORI_TRACING: 'yes' }).errors.join(' '),
    ).toMatch(/DORI_TRACING must be true or false/);
  });

  it('rejects an unknown DORI_ variable and suggests the nearest name', () => {
    const { errors } = validateDoriEnv({ ...VALID, DORI_HOLD_MSS: '5' });
    expect(errors).toEqual([
      'DORI_HOLD_MSS is not a DORI setting (did you mean DORI_HOLD_MS?)',
    ]);
  });

  it('an unknown name with no near match gets no suggestion', () => {
    const { errors } = validateDoriEnv({
      ...VALID,
      DORI_COMPLETELY_OTHER: '1',
    });
    expect(errors).toEqual(['DORI_COMPLETELY_OTHER is not a DORI setting']);
  });

  it('ignores variables that do not start with DORI_', () => {
    expect(
      validateDoriEnv({ ...VALID, DORIAN: 'x', OTHER: '1' }).errors,
    ).toEqual([]);
  });

  it.each([
    [{ DORI_WS_URL: 'http://x:1' }, /DORI_WS_URL must use ws:\/\/ or wss:\/\//],
    [
      { DORI_RPC_URL: 'ws://x:1' },
      /DORI_RPC_URL must use http:\/\/ or https:\/\//,
    ],
    [
      { DORI_CANONICAL_RPC_URL: 'not a url' },
      /DORI_CANONICAL_RPC_URL must be a valid URL/,
    ],
    [{ DORI_SUBGRAPH_URL: 'ftp://x/y' }, /DORI_SUBGRAPH_URL must use/],
    [
      { DORI_CONTRACT_ADDRESS: '0x1234' },
      /DORI_CONTRACT_ADDRESS must be a 20-byte/,
    ],
    [{ DORI_TOPIC0: '0x1234' }, /DORI_TOPIC0 must be a 32-byte/],
    [{ DORI_ENABLED: 'maybe' }, /DORI_ENABLED must be true or false/],
    [
      { DORI_WS_BOUND_BY_HEAD: '1' },
      /DORI_WS_BOUND_BY_HEAD must be true or false/,
    ],
    [{ DORI_Q: '4' }, /DORI_Q/],
    [{ DORI_BACKFILL_FROM_BLOCK: '' }, /DORI_BACKFILL_FROM_BLOCK/],
  ])('reports %j', (override, pattern) => {
    expect(
      validateDoriEnv({ ...VALID, ...override }).errors.join('\n'),
    ).toMatch(pattern);
  });

  it('reports every problem at once, without duplicates', () => {
    const { errors } = validateDoriEnv({
      ...VALID,
      DORI_Q: '9',
      DORI_TYPO: '1',
      DORI_WS_URL: 'http://x',
    });
    expect(errors).toHaveLength(3);
    expect(new Set(errors).size).toBe(errors.length);
  });

  it('never throws, whatever the input', () => {
    expect(() =>
      validateDoriEnv({
        DORI_ENABLED: 'true',
        DORI_Q: '\u0000',
        DORI_X: undefined,
      }),
    ).not.toThrow();
  });
});

describe('describeConfig', () => {
  it('prints URLs as scheme and host only: no path, no key', () => {
    const { config, tracing } = validateDoriEnv(VALID);
    const printed = JSON.stringify(describeConfig(config, tracing));
    expect(printed).not.toContain(SECRET_PATH);
    expect(printed).toContain('https://eth-sepolia.g.alchemy.com/…');
    expect(printed).toContain('ws://host.docker.internal:8546/…');
    expect(describeConfig(config, true).tracing).toBe(true);
  });

  it('shows the effective values, defaults included', () => {
    const { config, tracing } = validateDoriEnv(VALID);
    const d = describeConfig(config, tracing);
    expect(d.q).toBe(2);
    expect(d.holdMs).toBe(30000);
    expect(d.sources).toEqual(['ws', 'getlogs', 'subgraph']);
  });

  it('marks unset URLs as unset', () => {
    const { config } = validateDoriEnv({ DORI_ENABLED: 'true' });
    expect(describeConfig(config, false).wsUrl).toBe('(unset)');
  });
});

describe('schema stays in step with the code and the docs', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

  it('lists exactly the DORI_ variables dori.config.ts reads, plus DORI_TRACING', () => {
    const used = new Set(read('dori.config.ts').match(/\bDORI_[A-Z0-9_]+\b/g));
    used.add('DORI_TRACING');
    expect([...used].sort()).toEqual(Object.keys(DORI_ENV_SCHEMA).sort());
  });

  it('documents every setting in .env.example', () => {
    const example = read('../../.env.example');
    for (const name of Object.keys(DORI_ENV_SCHEMA)) {
      expect(example).toMatch(new RegExp(`^${name}=`, 'm'));
    }
  });
});
