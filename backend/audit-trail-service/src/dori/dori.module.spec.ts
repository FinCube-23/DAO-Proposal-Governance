import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { loadDoriConfig } from './dori.config';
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

describe('DoriModule.register', () => {
  describe('disabled (the default)', () => {
    it.each([
      ['no variables at all', {}],
      ['DORI_ENABLED unset', { DORI_Q: '2' }],
      ['DORI_ENABLED=false', { DORI_ENABLED: 'false' }],
      ['DORI_ENABLED empty', { DORI_ENABLED: '' }],
      ['DORI_ENABLED=1 (only "true" enables)', { DORI_ENABLED: '1' }],
      [
        'DORI_ENABLED=false with every other variable set',
        { ...VALID_ENV, DORI_ENABLED: 'false' },
      ],
    ])('no DORI provider resolves: %s', async (_name, env) => {
      const moduleRef = await Test.createTestingModule({
        imports: [DoriModule.register(env)],
      }).compile();

      expect(() => moduleRef.get(DoriService, { strict: false })).toThrow();
      expect(() => moduleRef.get(DoriRepository, { strict: false })).toThrow();
      expect(() => moduleRef.get(DORI_CONFIG, { strict: false })).toThrow();
    });

    it('returns a module without providers or imports', () => {
      const dynamic = DoriModule.register({});
      expect(dynamic.providers ?? []).toHaveLength(0);
      expect(dynamic.imports ?? []).toHaveLength(0);
    });

    it('reads process.env by default and treats an unset DORI_ENABLED as disabled', () => {
      const saved = process.env.DORI_ENABLED;
      delete process.env.DORI_ENABLED;
      try {
        expect(DoriModule.register().providers ?? []).toHaveLength(0);
      } finally {
        if (saved !== undefined) process.env.DORI_ENABLED = saved;
      }
    });
  });

  describe('enabled', () => {
    it('registers exactly the configuration, the repository and the service', async () => {
      const dynamic = DoriModule.register(VALID_ENV);
      expect(dynamic.providers).toHaveLength(3);
      expect(dynamic.imports ?? []).toHaveLength(0);

      const moduleRef = await Test.createTestingModule({
        imports: [fakeDbModule(jest.fn()), dynamic],
      }).compile(); // compile() only: lifecycle hooks do not run, nothing connects

      expect(moduleRef.get(DoriService, { strict: false })).toBeInstanceOf(
        DoriService,
      );
      expect(moduleRef.get(DoriRepository, { strict: false })).toBeInstanceOf(
        DoriRepository,
      );
    });

    it('does not start, and does not throw, when the configuration is invalid', async () => {
      const query = jest.fn();
      const moduleRef = await Test.createTestingModule({
        imports: [
          fakeDbModule(query),
          DoriModule.register({
            ...VALID_ENV,
            DORI_Q: '3',
            DORI_SOURCES: 'ws,getlogs',
          }),
        ],
      }).compile();

      const service = moduleRef.get(DoriService, { strict: false });
      await expect(service.start()).resolves.toBe(false);
      expect(query).not.toHaveBeenCalled();
    });

    it('does not start, and does not throw, when the dori_* tables are missing', async () => {
      const query = jest.fn().mockResolvedValue([{ n: 0 }]);
      const moduleRef = await Test.createTestingModule({
        imports: [fakeDbModule(query), DoriModule.register(VALID_ENV)],
      }).compile();

      const service = moduleRef.get(DoriService, { strict: false });
      await expect(service.start()).resolves.toBe(false);
      expect(query).toHaveBeenCalledTimes(1);
      await expect(service.stop()).resolves.toBeUndefined();
    });

    it('does not start, and does not throw, when the database cannot be reached', async () => {
      const query = jest
        .fn()
        .mockRejectedValue(new Error('connection refused'));
      const moduleRef = await Test.createTestingModule({
        imports: [fakeDbModule(query), DoriModule.register(VALID_ENV)],
      }).compile();

      const service = moduleRef.get(DoriService, { strict: false });
      await expect(service.start()).resolves.toBe(false);
    });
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
