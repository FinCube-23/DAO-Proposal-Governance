import { emitJson, JsonLineLogger } from './json-logger';

describe('JSON line output', () => {
  let lines: string[];
  let spy: jest.SpyInstance;

  beforeEach(() => {
    lines = [];
    spy = jest.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string,
    ) => {
      lines.push(chunk);
      return true;
    }) as never);
  });
  afterEach(() => spy.mockRestore());

  it('emitJson writes exactly one parseable line with ts and event', () => {
    emitJson('ready', { q: 2 });
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('\n')).toBe(true);
    expect(lines[0].trim().split('\n')).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed).toMatchObject({ event: 'ready', q: 2 });
    expect(new Date(parsed.ts).toISOString()).toBe(parsed.ts);
  });

  it('a message with a newline stays on one line', () => {
    new JsonLineLogger().log('first\nsecond', 'Ctx');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).message).toBe('first\nsecond');
  });

  it('maps Nest levels and context', () => {
    const logger = new JsonLineLogger();
    logger.log('a', 'DoriService');
    logger.warn('b', 'DoriService');
    logger.error('c', 'stack text', 'DoriService');
    logger.fatal('d');
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.map((p) => [p.event, p.level, p.context, p.message])).toEqual(
      [
        ['log', 'info', 'DoriService', 'a'],
        ['log', 'warn', 'DoriService', 'b'],
        ['log', 'error', 'DoriService', 'c'],
        ['log', 'fatal', undefined, 'd'],
      ],
    );
  });

  it('serialises errors and objects without throwing', () => {
    const logger = new JsonLineLogger();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    logger.log(new Error('boom'));
    logger.log({ a: 1 });
    logger.log(cyclic);
    expect(lines.map((l) => JSON.parse(l).message)).toEqual([
      'boom',
      '{"a":1}',
      '[object Object]',
    ]);
  });
});
