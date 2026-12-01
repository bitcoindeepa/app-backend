import type { KnexService } from '../knex/knex.service';
import { TelegramLoggerService, userField } from './telegram-logger.service';
import {
  UserIdentityService,
  userBlockHtml,
  userLabel,
} from './user-identity.service';

/** A `user` table of `rows`, recording tg_username updates */
function fakeKnex(
  rows: { id: string; username: string | null; tg_username: string | null }[],
) {
  const updates: { id: string; tg_username: string }[] = [];
  const knex = jest.fn(() => {
    let id = '';
    const builder = {
      whereIn: (_c: string, ids: string[]) => ({
        select: () => Promise.resolve(rows.filter((r) => ids.includes(r.id))),
      }),
      where: (_c: string, value: string) => {
        id = value;
        return builder;
      },
      whereNull: () => builder,
      update: (patch: { tg_username: string }) => {
        updates.push({ id, ...patch });
        return Promise.resolve(1);
      },
    };
    return builder;
  });
  return { service: { knex } as unknown as KnexService, updates };
}

const getChat = (result: object | null, ok = true) =>
  Promise.resolve({
    ok,
    json: () => Promise.resolve(result ? { ok, result } : { ok: false }),
  });

describe('UserIdentityService', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = '123:abc';
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('uses the stored usernames without asking Telegram', async () => {
    const { service } = fakeKnex([
      { id: '1', username: 'yaka', tg_username: 'rayaanr' },
    ]);
    const found = await new UserIdentityService(service).resolve(['1']);
    expect(found.get('1')).toEqual({
      id: '1',
      telegram: 'rayaanr',
      app: 'yaka',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks the bot when no Telegram username is stored, and stores it', async () => {
    const { service, updates } = fakeKnex([
      { id: '6622984009', username: 'yaka', tg_username: null },
    ]);
    fetchMock.mockReturnValue(
      getChat({ type: 'private', username: 'yaka_tg' }),
    );
    const found = await new UserIdentityService(service).resolve([
      '6622984009',
    ]);
    expect(found.get('6622984009')?.telegram).toBe('yaka_tg');
    expect((fetchMock.mock.calls[0] as [string])[0]).toMatch(/\/getChat$/);
    expect(updates).toEqual([{ id: '6622984009', tg_username: 'yaka_tg' }]);
  });

  it('tells "no username" from "unknown", and remembers both', async () => {
    const { service } = fakeKnex([
      { id: '1', username: null, tg_username: null },
      { id: '2', username: null, tg_username: null },
    ]);
    fetchMock.mockImplementation((_url: string, init: { body: string }) =>
      (JSON.parse(init.body) as { chat_id: string }).chat_id === '1'
        ? getChat({ type: 'private' })
        : getChat(null, false),
    );
    const identities = new UserIdentityService(service);
    const found = await identities.resolve(['1', '2']);
    expect(found.get('1')?.telegram).toBeNull();
    expect(found.get('2')?.telegram).toBeUndefined();
    await identities.resolve(['1', '2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('user formatting', () => {
  it('is the same facts in a log block and in an alert row', () => {
    const identity = { id: '6622984009', telegram: 'yaka_tg', app: 'yaka' };
    expect(userBlockHtml(identity)).toBe(
      'Telegram: <a href="https://t.me/yaka_tg">yaka_tg</a>\nApp user: <code>yaka</code>\nUser ID: <b>#UID6622984009</b>',
    );
    expect(userLabel(identity)).toBe(
      'Telegram: yaka_tg · App user: yaka · #UID6622984009',
    );
    expect(userLabel({ id: '5', telegram: null, app: null })).toBe(
      'Telegram: no username · App user: not set · #UID5',
    );
  });

  it('logAlert turns a user field into the member label', async () => {
    process.env.LOG_GROUP_ID = '-100';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ result: { message_id: 1 } }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    const { service } = fakeKnex([
      { id: '196536622', username: 'kasun', tg_username: 'kasun_lk' },
    ]);
    await new TelegramLoggerService(new UserIdentityService(service)).logAlert(
      'Settlement',
      'x',
      { fields: [userField('196536622')] },
    );
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    expect(
      (JSON.parse(init.body) as { rich_message: { html: string } }).rich_message
        .html,
    ).toContain(
      '<td>Telegram: kasun_lk · App user: kasun · #UID196536622</td>',
    );
  });
});
