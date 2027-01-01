import { resolveContact, type StoredContact } from './member-contact.service';
import type { CeyPassKyc, CeyPassUser } from './ceypass-api.service';

const stored = (over: Partial<StoredContact> = {}): StoredContact => ({
  first_name: 'Telegram',
  last_name: 'Name',
  email: 'old@example.com',
  phone: '+94771234567',
  address: null,
  city: null,
  country: null,
  ...over,
});
const user = (over: Partial<CeyPassUser> = {}): CeyPassUser => ({
  linkId: 'lnk_abcdefgh',
  email: 'nimal@example.com',
  name: 'Nimal Perera',
  picture: null,
  sharesProfile: true,
  ...over,
});
const kyc = (over: Partial<CeyPassKyc> = {}): CeyPassKyc => ({
  linkId: 'lnk_abcdefgh',
  status: 'VERIFIED',
  verifiedAt: null,
  address: '12 Galle Road, Colombo 03',
  ...over,
});

describe('resolveContact', () => {
  it('takes name, email and the ID address from CeyPass, the phone from us', () => {
    expect(resolveContact(stored(), user(), kyc())).toEqual({
      first_name: 'Nimal',
      last_name: 'Perera',
      email: 'nimal@example.com',
      phone: '+94771234567',
      address: '12 Galle Road, Colombo 03',
      city: 'Colombo 03',
      country: 'Sri Lanka',
      missing: [],
    });
  });

  it('never falls back to our old email', () => {
    expect(
      resolveContact(stored(), user({ email: null }), kyc()).missing,
    ).toEqual(['email']);
  });

  it('uses the typed address only until CeyPass has one', () => {
    const typed = stored({ address: '5 Temple Road', city: 'Kandy' });
    expect(resolveContact(typed, user(), kyc({ address: null }))).toMatchObject(
      {
        address: '5 Temple Road',
        city: 'Kandy',
      },
    );
    // Not verified yet: its address isn't the ID's
    expect(
      resolveContact(typed, user(), kyc({ status: 'PENDING' })).address,
    ).toBe('5 Temple Road');
    expect(resolveContact(typed, user(), kyc()).address).toBe(
      '12 Galle Road, Colombo 03',
    );
  });

  it('asks for the phone, and for an address without a city', () => {
    expect(
      resolveContact(
        stored({ phone: null }),
        user(),
        kyc({ address: 'One line only' }),
      ).missing,
    ).toEqual(['phone', 'address']);
  });

  it('keeps our name when CeyPass has none, and our columns while it is off', () => {
    expect(resolveContact(stored(), user({ name: null }), kyc())).toMatchObject(
      {
        first_name: 'Telegram',
        last_name: 'Name',
      },
    );
    expect(
      resolveContact(stored({ address: 'x road', city: 'Galle' }), null, null),
    ).toMatchObject({
      email: 'old@example.com',
      address: 'x road',
      missing: [],
    });
  });
});
