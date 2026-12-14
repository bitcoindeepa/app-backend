import { Controller, Get, Req } from '@nestjs/common';
import type { Request } from 'express';
import { AuthRateLimiter } from '../auth/auth-rate-limiter';
import { StatsService } from './stats.service';

/** Public numbers the app shows before anyone signs in */
@Controller('stats')
export class StatsController {
  constructor(
    private readonly stats: StatsService,
    private readonly rateLimiter: AuthRateLimiter,
  ) {}

  /** `{ count }`: everyone with a Bitcoin Deepa wallet (null until first known) */
  @Get('members')
  async members(@Req() req: Request): Promise<{ count: number | null }> {
    await this.rateLimiter.hit('stats', req.ip ?? 'unknown');
    return { count: await this.stats.memberCount() };
  }
}
