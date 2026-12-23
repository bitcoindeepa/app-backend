import { ConsoleLogger, Injectable } from '@nestjs/common';
import { errorMessage } from '../../common/error-message';
import { KnexService } from './knex.service';

export type LogType = 'info' | 'warn' | 'error';

export const LOG_TABLE = 'log';

/** Failed writes are reported at most this often */
const REPORT_EVERY_MS = 60_000;

@Injectable()
export class DatabaseLoggerService {
  /**
   * The console, never Nest's Logger: the app's logger writes to this table,
   * so reporting a failed write through it fails again, and again (the process
   * ran out of memory within seconds of a shutdown closing the pool)
   */
  private readonly console = new ConsoleLogger(DatabaseLoggerService.name);
  private readonly tableName = LOG_TABLE;
  private lastReport = -Infinity;
  private unreported = 0;

  constructor(private readonly knexService: KnexService) {}

  async log(message: string, type: LogType = 'info'): Promise<void> {
    try {
      await this.knexService.knex(this.tableName).insert({
        text: message,
        type,
      });
    } catch (error) {
      this.reportFailure(error);
    }
  }

  private reportFailure(error: unknown): void {
    this.unreported++;
    const now = Date.now();
    if (now - this.lastReport < REPORT_EVERY_MS) return;
    this.console.error(
      `Failed to write ${this.unreported} log line(s) to database: ${errorMessage(error)}`,
    );
    this.lastReport = now;
    this.unreported = 0;
  }

  async info(message: string): Promise<void> {
    await this.log(message, 'info');
  }

  async warn(message: string): Promise<void> {
    await this.log(message, 'warn');
  }

  async error(message: string): Promise<void> {
    await this.log(message, 'error');
  }
}
