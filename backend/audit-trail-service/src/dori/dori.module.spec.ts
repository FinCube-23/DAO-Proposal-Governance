import { Global, Module } from '@nestjs/common';
import { ConditionalModule, ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { isDoriEnabled, loadDoriConfig } from './dori.config';
import { DoriModule } from './dori.module';
import { DoriRepository } from './dori.repository';
import { DoriService } from './dori.service';
import { DORI_CONFIG } from './dori.tokens';

const VALID_ENV = {
  DORI_ENABLED: 'true',
  DORI_Q: '2',
  DORI_CHAIN_ID: '11155111',
  DORI_CONTRACT_ADDRESS: '0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf',
  DORI_TOPIC0:
    '0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e',
  DORI_PROPOSAL_TYPE: '0',
  DORI_SOURCES: 'ws,getlogs,subgraph',
  DORI_WS_URL: 'ws://127.0.0.1:1/replay',
  DORI_RPC_URL: 'http://127.0.0.1:1/replay',
  DORI_CANONICAL_RPC_URL: 'http://127.0.0.1:1/canonical',
  DORI_SUBGRAPH_URL: 'http://127.0.0.1:1/subgraph',
  DORI_BACKFILL_FROM_BLOCK: '8982308',
};

function fakeDbModule(query: jest.Mock) {
  @Global()
  @Module({
    providers: [{ provide: DataSource, useValue: { query } }],
    exports: [DataSource],
  })
  class FakeDbModule {}
  return FakeDbModule;
}

/** Sets process.env for one test (ConditionalModule reads process.env) and restores it. */
function useEnv(env: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('DORI_')) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) process.env[k] = v;
  }
  return () => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('DORI_')) delete process.env[key];
    }
    for (const [k, v] of Object.entries(saved)) {
      if (v !== undefined) process.env[k] = v;
    }
  };
}

/** The same wiring AppModule uses, on top of a config module that loads no file. */
function conditionalDori(extra: unknown[] = []) {
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      ...(extra as never[]),
      ConditionalModule.registerWhen(DoriModule, isDoriEnabled, {
        debug: false,
      }),
    ],
  }).compile();
}

describe('DoriModule behind ConditionalModule (as in AppModule)', () => {
  describe('disabled (the default)', () => {
    it.each([
      ['no DORI variables at all', {}],
      ['DORI_ENABLED unset', { DORI_Q: '2' }],
      ['DORI_ENABLED=false', { DORI_ENABLED: 'false' }],
      ['DORI_ENABLED empty', { DORI_ENABLED: '' }],
      ['DORI_ENABLED=1 (only "true" enables)', { DORI_ENABLED: '1' }],
      [
        'DORI_ENABLED=false with every other variable set',
        { ...VALID_ENV, DORI_ENABLED: 'false' },
      ],
      [
        'every variable set but DORI_ENABLED unset',
        { ...VALID_ENV, DORI_ENABLED: undefined },
      ],
    ])('no DORI provider resolves: %s', async (_name, env) => {
      const restore = useEnv(env);
      try {
        const moduleRef = await conditionalDori();

        expect(() => moduleRef.get(DoriService, { strict: false })).toThrow();
        expect(() =>
          moduleRef.get(DoriRepository, { strict: false }),
        ).toThrow();
        expect(() => moduleRef.get(DORI_CONFIG, { strict: false })).toThrow();
      } finally {
        restore();
      }
    });

    it('does not parse the configuration or touch the database', async () => {
      const query = jest.fn();
      const restore = useEnv({ DORI_Q: 'not-a-number' });
      try {
        const moduleRef = await conditionalDori([fakeDbModule(query)]);
        await moduleRef.init();
        expect(query).not.toHaveBeenCalled();
        await moduleRef.close();
      } finally {
        restore();
      }
    });

    it('would load the module for an unset variable with the string form (why AppModule passes a predicate)', async () => {
      const restore = useEnv({});
      try {
        const moduleRef = await Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
            fakeDbModule(jest.fn()),
            ConditionalModule.registerWhen(DoriModule, 'DORI_ENABLED', {
              debug: false,
            }),
          ],
        }).compile();
        expect(moduleRef.get(DoriService, { strict: false })).toBeDefined();
      } finally {
        restore();
      }
    });

    it('AppModule uses the predicate form, never the string form', () => {
      const source = readFileSync(join(__dirname, '../app.module.ts'), 'utf8');
      expect(source).toMatch(
        /ConditionalModule\.registerWhen\(\s*DoriModule,\s*isDoriEnabled\s*\)/,
      );
      expect(source).not.toMatch(/DoriModule\.register\(/);
    });
  });

  describe('enabled', () => {
    it('provides exactly the configuration, the repository and the service', async () => {
      const restore = useEnv(VALID_ENV);
      try {
        const moduleRef = await conditionalDori([fakeDbModule(jest.fn())]);
        // compile() only: lifecycle hooks do not run, nothing connects

        expect(moduleRef.get(DoriService, { strict: false })).toBeInstanceOf(
          DoriService,
        );
        expect(moduleRef.get(DoriRepository, { strict: false })).toBeInstanceOf(
          DoriRepository,
        );
        expect(
          moduleRef.get(DORI_CONFIG, { strict: false }).config.enabled,
        ).toBe(true);
      } finally {
        restore();
      }
    });

    it.each([['true'], ['TRUE'], [' true ']])(
      'DORI_ENABLED=%j enables it',
      async (value) => {
        const restore = useEnv({ ...VALID_ENV, DORI_ENABLED: value });
        try {
          const moduleRef = await conditionalDori([fakeDbModule(jest.fn())]);
          expect(moduleRef.get(DoriService, { strict: false })).toBeDefined();
        } finally {
          restore();
        }
      },
    );

    it('does not start, and does not throw, when the configuration is invalid', async () => {
      const query = jest.fn();
      const restore = useEnv({
        ...VALID_ENV,
        DORI_Q: '3',
        DORI_SOURCES: 'ws,getlogs',
      });
      try {
        const moduleRef = await conditionalDori([fakeDbModule(query)]);
        const service = moduleRef.get(DoriService, { strict: false });
        await expect(service.start()).resolves.toBe(false);
        expect(query).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    });

    it('does not start, and does not throw, when the dori_* tables are missing', async () => {
      const query = jest.fn().mockResolvedValue([{ n: 0 }]);
      const restore = useEnv(VALID_ENV);
      try {
        const moduleRef = await conditionalDori([fakeDbModule(query)]);
        const service = moduleRef.get(DoriService, { strict: false });
        await expect(service.start()).resolves.toBe(false);
        expect(query).toHaveBeenCalledTimes(1);
        await expect(service.stop()).resolves.toBeUndefined();
      } finally {
        restore();
      }
    });

    it('does not start, and does not throw, when the database cannot be reached', async () => {
      const query = jest
        .fn()
        .mockRejectedValue(new Error('connection refused'));
      const restore = useEnv(VALID_ENV);
      try {
        const moduleRef = await conditionalDori([fakeDbModule(query)]);
        const service = moduleRef.get(DoriService, { strict: false });
        await expect(service.start()).resolves.toBe(false);
      } finally {
        restore();
      }
    });
  });
});

describe('isDoriEnabled', () => {
  it.each([
    [{}, false],
    [{ DORI_ENABLED: '' }, false],
    [{ DORI_ENABLED: 'false' }, false],
    [{ DORI_ENABLED: '0' }, false],
    [{ DORI_ENABLED: 'yes' }, false],
    [{ DORI_ENABLED: 'true' }, true],
    [{ DORI_ENABLED: 'True' }, true],
  ])('%j -> %s', (env, expected) => {
    expect(isDoriEnabled(env)).toBe(expected);
  });
});

describe('loadDoriConfig', () => {
  it('is disabled and error-free for an empty environment', () => {
    const { config, errors } = loadDoriConfig({});
    expect(config.enabled).toBe(false);
    expect(errors).toEqual([]);
  });

  it('accepts a complete environment and falls back to the existing service variables', () => {
    const { config, errors } = loadDoriConfig({
      DORI_ENABLED: 'true',
      DORI_CHAIN_ID: '11155111',
      DAO_CONTRACT_ADDRESS: '0x5202CA1EDCBB5A8869D27AE02B5EC41F7F37FACF',
      PROPOSAL_TOPIC: VALID_ENV.DORI_TOPIC0,
      SUBGRAPH_QUERY_ENDPOINT: 'http://127.0.0.1:8000/subgraphs/name/x',
      DORI_SOURCES: 'subgraph',
      DORI_Q: '1',
      DORI_HEAD_RPC_URL: 'http://127.0.0.1:1/head',
      DORI_CANONICAL_RPC_URL: 'http://127.0.0.1:1/canonical',
    });
    expect(errors).toEqual([]);
    expect(config.contract).toBe('0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf');
    expect(config.subgraphUrl).toBe('http://127.0.0.1:8000/subgraphs/name/x');
  });

  it('never accepts the replay server as canonical by falling back to it', () => {
    const { config, errors } = loadDoriConfig({
      ...VALID_ENV,
      DORI_CANONICAL_RPC_URL: '',
    });
    expect(config.canonicalRpcUrl).toBeNull();
    expect(errors.join(' ')).toMatch(/DORI_CANONICAL_RPC_URL/);
  });

  it.each([
    [{ DORI_Q: '4' }, /DORI_Q/],
    [{ DORI_Q: '0' }, /DORI_Q/],
    [{ DORI_SOURCES: 'ws,carrier-pigeon' }, /unknown source/],
    [{ DORI_BACKFILL_FROM_BLOCK: '' }, /DORI_BACKFILL_FROM_BLOCK/],
    [
      { DORI_BACKFILL_FROM_BLOCK: '100', DORI_BACKFILL_TO_BLOCK: '50' },
      /DORI_BACKFILL_TO_BLOCK/,
    ],
    [{ DORI_CHAIN_ID: '' }, /DORI_CHAIN_ID/],
    [{ DORI_PROPOSAL_TYPE: 'zero' }, /DORI_PROPOSAL_TYPE/],
  ])('reports a problem for %j', (override, pattern) => {
    const { errors } = loadDoriConfig({ ...VALID_ENV, ...override });
    expect(errors.join(' ')).toMatch(pattern);
  });
});
