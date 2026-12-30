import {
  KycExpiryReminderService,
  expiryReminderMessage,
} from './kyc-expiry-reminder.service';

function setup(
  opts: { claimed?: boolean; delivered?: boolean[]; ceypass?: boolean } = {},
) {
  const redis = {
    setIfAbsent: jest.fn().mockResolvedValue(opts.claimed ?? true),
  };
  const delivered = [...(opts.delivered ?? [])];
  const telegramLogger = {
    notifyUser: jest.fn(() => Promise.resolve(delivered.shift() ?? true)),
  };
  const service = new KycExpiryReminderService(
    {} as never,
    redis as never,
    telegramLogger as never,
    { isEnabled: () => opts.ceypass ?? false } as never,
  );
  const findDue = jest.spyOn(service, 'findDue').mockResolvedValue([
    { id: 'u1', expires_on: '2027-01-12', days_left: 30 },
    { id: 'u2', expires_on: '2027-01-01', days_left: 1 },
  ]);
  const markSent = jest.spyOn(service, 'markSent').mockResolvedValue(undefined);
  return { service, redis, telegramLogger, findDue, markSent };
}

describe('KycExpiryReminderService', () => {
  it('DMs every due member and records the date it was sent for', async () => {
    const { service, telegramLogger, markSent } = setup();
    await expect(service.sendDueReminders(0)).resolves.toEqual({
      sent: 2,
      failed: 0,
    });
    expect(telegramLogger.notifyUser).toHaveBeenCalledWith(
      'u1',
      expect.stringContaining('12 January 2027 (in 30 days)'),
    );
    expect(markSent).toHaveBeenCalledWith('u1', '2027-01-12');
    expect(markSent).toHaveBeenCalledWith('u2', '2027-01-01');
  });

  it('does not mark a failed DM, so the next run tries again', async () => {
    const { service, markSent } = setup({ delivered: [false, true] });
    await expect(service.sendDueReminders(0)).resolves.toEqual({
      sent: 1,
      failed: 1,
    });
    expect(markSent).toHaveBeenCalledTimes(1);
    expect(markSent).toHaveBeenCalledWith('u2', '2027-01-01');
  });

  it('runs once a day across instances', async () => {
    const { service, findDue } = setup({ claimed: false });
    await service.run();
    expect(findDue).not.toHaveBeenCalled();
  });

  it('sends nothing while CeyPass runs KYC (the stored Didit result is stale)', async () => {
    const { service, redis, findDue } = setup({ ceypass: true });
    await service.run();
    expect(redis.setIfAbsent).not.toHaveBeenCalled();
    expect(findDue).not.toHaveBeenCalled();
  });

  it('a failing run does not throw out of the cron', async () => {
    const { service, findDue } = setup();
    findDue.mockRejectedValue(new Error('db down'));
    await expect(service.run()).resolves.toBeUndefined();
  });
});

describe('expiryReminderMessage', () => {
  it('says today / tomorrow / in N days', () => {
    expect(expiryReminderMessage('2027-01-12', 0)).toContain('(today)');
    expect(expiryReminderMessage('2027-01-12', 1)).toContain('(tomorrow)');
    expect(expiryReminderMessage('2027-01-12', 12)).toContain('(in 12 days)');
  });
});
