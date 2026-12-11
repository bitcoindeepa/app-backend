import { CeyPassApiError, type CeyPassApiService } from './ceypass-api.service';
import { CeyPassImportService } from './ceypass-import.service';
import type { KnexService } from '../knex/knex.service';
import type { RedisService } from '../redis/redis.service';

describe('CeyPassImportService', () => {
  const setup = (opts: { enabled?: boolean; due?: boolean } = {}) => {
    const api = {
      isEnabled: jest.fn().mockReturnValue(opts.enabled ?? true),
      claimImport: jest
        .fn()
        .mockResolvedValue({ claimed: true, kyc: true, bankAccounts: 1 }),
    };
    const update = jest.fn().mockResolvedValue(1);
    const first = jest
      .fn()
      .mockResolvedValue({ ceypass_link_id: 'lnk_AbCdEfGhIjKl' });
    const query: Record<string, jest.Mock> = {};
    for (const m of ['where', 'whereNotNull', 'whereNull']) {
      query[m] = jest.fn(() => query);
    }
    query.update = update;
    query.first = first;
    const knex = { knex: jest.fn(() => query) };
    const redis = {
      setIfAbsent: jest.fn().mockResolvedValue(opts.due ?? true),
    };
    const service = new CeyPassImportService(
      api as unknown as CeyPassApiService,
      knex as unknown as KnexService,
      redis as unknown as RedisService,
    );
    return { service, api, update, first, redis };
  };

  it('claims and records the answer', async () => {
    const { service, api, update } = setup();
    await service.claim('lnk_AbCdEfGhIjKl', 'm1');
    expect(api.claimImport).toHaveBeenCalledWith('lnk_AbCdEfGhIjKl', 'm1');
    expect(update).toHaveBeenCalledWith({
      ceypass_import_claimed_at: expect.any(Date),
    });
  });

  it('never throws, and records nothing, when CeyPass fails', async () => {
    const { service, api, update } = setup();
    api.claimImport.mockRejectedValue(new CeyPassApiError(0, 'timeout', 'x'));
    await expect(service.claim('lnk_x', 'm1')).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
  });

  it('does nothing while the CeyPass API is off', async () => {
    const { service, api, redis } = setup({ enabled: false });
    await service.claim('lnk_x', 'm1');
    await service.retryPending('m1');
    expect(api.claimImport).not.toHaveBeenCalled();
    expect(redis.setIfAbsent).not.toHaveBeenCalled();
  });

  it('retries a pending member at most hourly', async () => {
    const { service, api, redis } = setup({ due: false });
    await service.retryPending('m1');
    expect(api.claimImport).not.toHaveBeenCalled();
    redis.setIfAbsent.mockResolvedValue(true);
    await service.retryPending('m1');
    expect(redis.setIfAbsent).toHaveBeenCalledWith(
      'dca:ceypass-import-claim:m1',
      3600,
    );
    expect(api.claimImport).toHaveBeenCalledWith('lnk_AbCdEfGhIjKl', 'm1');
  });

  it('does not retry a member with nothing pending', async () => {
    const { service, api, first } = setup();
    first.mockResolvedValue(undefined);
    await service.retryPending('m1');
    expect(api.claimImport).not.toHaveBeenCalled();
  });
});
