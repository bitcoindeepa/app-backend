import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController, HEALTH_CHECK_TIMEOUT_MS } from './health.controller';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';

describe('HealthController', () => {
  let controller: HealthController;
  const raw = jest.fn();
  const ping = jest.fn();

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  beforeEach(async () => {
    raw.mockReset().mockResolvedValue([{ '?column?': 1 }]);
    ping.mockReset().mockResolvedValue(true);
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
      controllers: [HealthController],
      providers: [
        { provide: KnexService, useValue: { knex: { raw } } },
        { provide: RedisService, useValue: { ping } },
      ],
    }).compile();
    controller = moduleRef.get(HealthController);
  });

  afterEach(() => jest.useRealTimers());

  const failure = async () => {
    try {
      await controller.check();
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      return (error as ServiceUnavailableException).getResponse();
    }
    throw new Error('expected the check to fail');
  };

  it('is ready when the database and Redis answer, and checks nothing else', async () => {
    const result = await controller.check();
    expect(result.status).toBe('ok');
    expect(Object.keys(result.details).sort()).toEqual(['database', 'redis']);
  });

  it('answers 503 without the error text when the database is down', async () => {
    raw.mockRejectedValue(
      new Error('connect ECONNREFUSED 10.0.0.12:5432 user=bd_prod'),
    );
    const body = await failure();
    expect(body).toMatchObject({
      status: 'error',
      error: { database: { status: 'down', message: 'unavailable' } },
    });
    expect(JSON.stringify(body)).not.toMatch(
      /10\.0\.0\.12|ECONNREFUSED|bd_prod/,
    );
  });

  it('answers 503 when Redis does not answer PONG', async () => {
    ping.mockResolvedValue(false);
    expect(await failure()).toMatchObject({
      error: { redis: { status: 'down', message: 'unavailable' } },
    });
  });

  it('counts a dependency that hangs as down', async () => {
    jest.useFakeTimers();
    raw.mockReturnValue(new Promise(() => undefined));
    const result = failure();
    await jest.advanceTimersByTimeAsync(HEALTH_CHECK_TIMEOUT_MS);
    expect(await result).toMatchObject({
      error: { database: { status: 'down' } },
    });
  });

  it('liveness says only that the process is up', () => {
    expect(controller.simple()).toEqual({ status: 'ok' });
  });
});
