import { isCeyPassRequired } from './ceypass-required';

describe('isCeyPassRequired', () => {
  const saved = {
    id: process.env.CEYPASS_CLIENT_ID,
    key: process.env.CEYPASS_API_KEY,
  };
  const set = (id?: string, key?: string) => {
    if (id === undefined) delete process.env.CEYPASS_CLIENT_ID;
    else process.env.CEYPASS_CLIENT_ID = id;
    if (key === undefined) delete process.env.CEYPASS_API_KEY;
    else process.env.CEYPASS_API_KEY = key;
  };
  afterEach(() => set(saved.id, saved.key));

  it('is on only with both the client ID and the API key', () => {
    set('bd-client', 'kid.sk_test');
    expect(isCeyPassRequired()).toBe(true);
  });

  it('is off with a client ID alone (sign-in only, the login reports off)', () => {
    set('bd-client', undefined);
    expect(isCeyPassRequired()).toBe(false);
  });

  it('is off with an API key alone or nothing', () => {
    set(undefined, 'kid.sk_test');
    expect(isCeyPassRequired()).toBe(false);
    set(undefined, undefined);
    expect(isCeyPassRequired()).toBe(false);
  });
});
