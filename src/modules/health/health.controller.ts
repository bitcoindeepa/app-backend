import { Controller, Get, Logger } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { KnexService } from '../knex/knex.service';
import { RedisService } from '../redis/redis.service';
import { errorMessage } from '../../common/error-message';

/** How long one dependency may take before readiness counts it as down. */
export const HEALTH_CHECK_TIMEOUT_MS = 3000;

/** What an anonymous caller sees for a dependency that is down. */
const UNAVAILABLE = { message: 'unavailable' } as const;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Both routes are public, so neither returns internals: no error text
 * (a DB error can name internal hosts), no environment, no memory/disk.
 *
 * - `GET /health/simple`: liveness. The process is up and serving HTTP.
 *   Railway and the Docker HEALTHCHECK use this, so a short DB or Redis
 *   outage doesn't fail a deploy or restart a healthy process.
 * - `GET /health`: readiness. Database and Redis answer, each within
 *   HEALTH_CHECK_TIMEOUT_MS; 503 otherwise. For uptime monitoring and alerts.
 */
@Controller('health')
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(
    private health: HealthCheckService,
    private healthIndicator: HealthIndicatorService,
    private knexService: KnexService,
    private redisService: RedisService,
  ) {}

  @Get()
  @HealthCheck()
  check() {
    return this.health.check([
      () =>
        this.dependency('database', async () => {
          await this.knexService.knex.raw('SELECT 1');
        }),
      () =>
        this.dependency('redis', async () => {
          if (!(await this.redisService.ping())) {
            throw new Error('ping failed');
          }
        }),
    ]);
  }

  @Get('simple')
  simple() {
    return { status: 'ok' };
  }

  private async dependency(key: string, probe: () => Promise<void>) {
    const indicator = this.healthIndicator.check(key);
    try {
      await withTimeout(probe(), HEALTH_CHECK_TIMEOUT_MS);
      return indicator.up();
    } catch (error) {
      this.logger.warn(`Health check: ${key} is down: ${errorMessage(error)}`);
      return indicator.down(UNAVAILABLE);
    }
  }
}
