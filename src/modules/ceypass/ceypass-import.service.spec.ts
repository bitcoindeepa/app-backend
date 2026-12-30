import type { CeyPassApiService } from './ceypass-api.service';
import { CeyPassImportService } from './ceypass-import.service';
import { pushImports } from './ceypass-import';
import type { KnexService } from '../knex/knex.service';
import type { RedisService } from '../redis/redis.service';
import type { DiditService } from '../didit/didit.service';
import type { R2StorageService } from '../storage/r2-storage.service';
import type { TelegramLoggerService } from '../telegram-logger/telegram-logger.service';
import type { CeyPassKycService } from './ceypass-kyc.service';

jest.mock('./ceypass-import', () => ({ pushImports: jest.fn() }));
const push = pushImports as jest.MockedFunction<typeof pushImports>;

describe('CeyPassImportService', () => {
  const setup = (
    opts: { enabled?: boolean; due?: boolean; alertDue?: boolean } = {},
  ) => {
    push.mockReset().mockResolvedValue({
      kyc: 'attached',
      banks: [],
      retryLater: false,
      notices: [],
    });
    const api = { isEnabled: jest.fn().mockReturnValue(opts.enabled ?? true) };
    const redis = {
      setIfAbsent: jest.fn((key: string) =>
        Promise.resolve(
          key.startsWith('dca:alert:')
            ? (opts.alertDue ?? true)
            : (opts.due ?? true),
        ),
      ),
    };
    const telegramLogger = { logAlert: jest.fn().mockResolvedValue(undefined) };
    const service = new CeyPassImportService(
      api as unknown as CeyPassApiService,
      { knex: {} } as unknown as KnexService,
      redis as unknown as RedisService,
      {} as DiditService,
      {} as R2StorageService,
      telegramLogger as unknown as TelegramLoggerService,
      {} as CeyPassKycService,
    );
    return { service, redis, telegramLogger };
  };

  it('pushes at connect and starts the retry hour', async () => {
    const { service, redis } = setup();
    await service.push('m1');
    expect(push).toHaveBeenCalledWith(expect.anything(), 'm1');
    expect(redis.setIfAbsent).toHaveBeenCalledWith(
      'dca:ceypass-import-push:m1',
      3600,
    );
  });

  it('does nothing while CeyPass is off', async () => {
    const { service } = setup({ enabled: false });
    await service.push('m1');
    await service.retryPending('m1');
    expect(push).not.toHaveBeenCalled();
  });

  it('retries at most hourly', async () => {
    const { service } = setup({ due: false });
    await service.retryPending('m1');
    expect(push).not.toHaveBeenCalled();

    const due = setup();
    await due.service.retryPending('m1');
    expect(push).toHaveBeenCalledWith(expect.anything(), 'm1');
  });

  it('never throws (our DB failing, Redis failing)', async () => {
    const { service, redis } = setup();
    push.mockRejectedValue(new Error('db down'));
    await expect(service.push('m1')).resolves.toBeUndefined();
    redis.setIfAbsent.mockRejectedValue(new Error('redis down'));
    await expect(service.retryPending('m1')).resolves.toBeUndefined();
  });

  it('alerts a conflict, at most hourly per kind', async () => {
    const { service, telegramLogger } = setup();
    push.mockResolvedValue({
      kyc: 'conflict',
      banks: [],
      retryLater: false,
      notices: [{ code: 'kyc_conflict', message: 'conflict' }],
    });
    await service.push('m1');
    expect(telegramLogger.logAlert).toHaveBeenCalledWith(
      'CeyPass',
      expect.stringContaining('conflict'),
      expect.objectContaining({
        level: 'stopped',
        fields: expect.arrayContaining([['User', 'm1', 'user']]),
      }),
    );

    const quiet = setup({ alertDue: false });
    push.mockResolvedValue({
      kyc: 'conflict',
      banks: [],
      retryLater: false,
      notices: [{ code: 'kyc_conflict', message: 'conflict' }],
    });
    await quiet.service.push('m2');
    expect(quiet.telegramLogger.logAlert).not.toHaveBeenCalled();
  });
});
