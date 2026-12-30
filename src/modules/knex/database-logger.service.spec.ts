import { ConsoleLogger, Logger } from '@nestjs/common';
import { DatabaseLoggerService } from './database-logger.service';
import { DatabaseSystemLogger } from './database-system-logger.service';
import type { KnexService } from './knex.service';

describe('DatabaseLoggerService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Logger.overrideLogger(false);
  });

  it('never writes about a failed write: no loop when the database is gone', async () => {
    const insert = jest
      .fn()
      .mockRejectedValue(new Error('Unable to acquire a connection'));
    const service = new DatabaseLoggerService({
      knex: () => ({ insert }),
    } as unknown as KnexService);
    const printed = jest
      .spyOn(ConsoleLogger.prototype, 'error')
      .mockImplementation(() => undefined);
    jest.spyOn(ConsoleLogger.prototype, 'log').mockImplementation(() => {});
    // As in main.ts: the app's logger is the one that writes to the database
    const app = new DatabaseSystemLogger();
    app.setDatabaseLogger(service);
    Logger.overrideLogger(app);

    for (let i = 0; i < 5; i++) new Logger('Test').log(`line ${i}`);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(insert).toHaveBeenCalledTimes(5);
    expect(printed).toHaveBeenCalledTimes(1);
  });
});
