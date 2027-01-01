import {
  originatorFromCeyPass,
  originatorFromDecision,
  OriginatorUnavailableError,
} from './originator';
import type { CeyPassKyc } from '../ceypass/ceypass-api.service';

describe('originatorFromDecision', () => {
  const id = (over: Record<string, unknown> = {}) => ({
    status: 'Approved',
    document_type: 'Identity Card',
    document_number: '199012345678',
    personal_number: null,
    date_of_birth: '1990-01-15',
    nationality: 'LKA',
    issuing_state: 'LKA',
    full_name: '  Nimal   Perera ',
    formatted_address: 'No. 5, Kandy Road, Kandy, Sri Lanka',
    ...over,
  });
  const decision = (over?: Record<string, unknown>) => ({
    status: 'Approved',
    id_verifications: [id(over)],
  });
  const profile = {
    address: 'No.1, Galle Road',
    city: 'Colombo',
    country: 'Sri Lanka',
  };

  it('builds the record from the approved ID', () => {
    expect(originatorFromDecision(decision(), 'sess-1', profile)).toEqual({
      customerType: 'INDIVIDUAL',
      fullName: 'Nimal Perera',
      dateOfBirth: '1990-01-15',
      idType: 'NIC',
      idNumber: '199012345678',
      nationality: 'LK',
      address: 'No. 5, Kandy Road, Kandy, Sri Lanka',
      cddStatus: 'VERIFIED',
      cddReference: 'sess-1',
    });
  });

  it('takes a passport and its nationality', () => {
    const o = originatorFromDecision(
      decision({
        document_type: 'Passport',
        document_number: 'N1234567',
        nationality: 'GBR',
      }),
      's',
      profile,
    );
    expect(o).toMatchObject({
      idType: 'PASSPORT',
      idNumber: 'N1234567',
      nationality: 'GB',
    });
  });

  it('takes the NIC number on a Sri Lankan driving licence', () => {
    const o = originatorFromDecision(
      decision({
        document_type: "Driver's License",
        document_number: 'B1234567',
        personal_number: '199012345678',
      }),
      's',
      profile,
    );
    expect(o).toMatchObject({ idType: 'NIC', idNumber: '199012345678' });
  });

  it('falls back to the profile address only when the ID has none', () => {
    const o = originatorFromDecision(
      decision({ formatted_address: null, address: null }),
      's',
      profile,
    );
    expect(o.address).toBe('No.1, Galle Road, Colombo, Sri Lanka');
  });

  it.each([
    [
      'an unapproved session',
      { status: 'Declined', id_verifications: [id()] },
      /Declined/,
    ],
    [
      'no ID result',
      { status: 'Approved', id_verifications: [] },
      /no ID result/,
    ],
    [
      'a document CeyPay does not take',
      decision({ document_type: 'Residence Permit' }),
      /NIC or passport/,
    ],
    [
      'an unknown nationality',
      decision({ nationality: 'XXX', issuing_state: null }),
      /nationality/,
    ],
    ['no date of birth', decision({ date_of_birth: null }), /date of birth/],
  ])('refuses %s', (_label, d, message) => {
    expect(() => originatorFromDecision(d, 's', profile)).toThrow(
      OriginatorUnavailableError,
    );
    expect(() => originatorFromDecision(d, 's', profile)).toThrow(message);
  });

  it.each(['In Review', 'Declined'])(
    'takes an ID check left %s when a reviewer approved the session',
    (status) => {
      const record = originatorFromDecision(
        decision({ status }),
        'sess-1',
        profile,
      );
      expect(record.fullName).toBe('Nimal Perera');
      expect(record.idNumber).toBe('199012345678');
    },
  );

  it('prefers the ID check Didit approved itself', () => {
    const d = {
      status: 'Approved',
      id_verifications: [
        id({ status: 'Declined', full_name: 'Someone Else' }),
        id(),
      ],
    };
    expect(originatorFromDecision(d, 's', profile).fullName).toBe(
      'Nimal Perera',
    );
  });

  it('still refuses a reviewed ID check missing what CeyPay needs', () => {
    expect(() =>
      originatorFromDecision(
        decision({ status: 'In Review', date_of_birth: null }),
        's',
        profile,
      ),
    ).toThrow(/date of birth/);
  });

  it('refuses a session Didit does not know', () => {
    expect(() => originatorFromDecision(null, 's', profile)).toThrow(
      /does not know/,
    );
  });
});

describe('originatorFromCeyPass', () => {
  const kyc = (over: Partial<CeyPassKyc> = {}): CeyPassKyc => ({
    linkId: 'lnk_AbCdEfGhIj',
    status: 'VERIFIED',
    verifiedAt: '2026-12-01T00:00:00.000Z',
    profile: {
      fullName: ' Nimal  Perera ',
      dateOfBirth: '1990-01-15',
      nationality: 'Sri Lanka',
      nationalityCode: 'LKA',
    },
    address: 'No. 5, Kandy Road, Kandy',
    document: { type: 'Identity Card', number: '199012345678' },
    ...over,
  });
  const profile = {
    address: 'No.1, Galle Road',
    city: 'Colombo',
    country: 'Sri Lanka',
  };

  it('builds the record from what CeyPass verified', () => {
    expect(originatorFromCeyPass(kyc(), profile)).toEqual({
      customerType: 'INDIVIDUAL',
      fullName: 'Nimal Perera',
      dateOfBirth: '1990-01-15',
      idType: 'NIC',
      idNumber: '199012345678',
      nationality: 'LK',
      address: 'No. 5, Kandy Road, Kandy',
      cddStatus: 'VERIFIED',
      cddReference: 'ceypass:lnk_AbCdEfGhIj',
    });
    const passport = originatorFromCeyPass(
      kyc({ document: { type: 'Passport', number: 'N1234567' } }),
      profile,
    );
    expect(passport).toMatchObject({
      idType: 'PASSPORT',
      idNumber: 'N1234567',
    });
  });

  it('takes a Sri Lankan identity card without a nationality code as Sri Lankan, and nothing else', () => {
    const record = (
      type: string,
      nationality: string | null,
      nationalityCode: string | null = null,
    ) =>
      originatorFromCeyPass(
        kyc({
          profile: {
            fullName: 'Nimal Perera',
            dateOfBirth: '1990-01-15',
            nationality,
            nationalityCode,
          },
          document: { type, number: '199012345678' },
        }),
        profile,
      );
    expect(record('Identity Card', 'Sri Lanka').nationality).toBe('LK');
    // A code that was read always wins, also one we can't map
    expect(record('Identity Card', 'Sri Lanka', 'IND').nationality).toBe('IN');
    expect(() => record('Identity Card', 'Sri Lanka', 'XXX')).toThrow(
      'nationality (XXX)',
    );
    // Elsewhere the issuing country isn't the holder's nationality
    for (const [type, country] of [
      ['Passport', 'Sri Lanka'],
      ['Residence Permit', 'Sri Lanka'],
      ['Identity Card', 'India'],
      ['Identity Card', null],
    ] as const) {
      expect(() => record(type, country)).toThrow('nationality (none)');
    }
  });

  it("uses the member's own address only when the ID has none", () => {
    const k = kyc();
    k.address = null;
    expect(originatorFromCeyPass(k, profile).address).toBe(
      'No.1, Galle Road, Colombo, Sri Lanka',
    );
  });

  it('refuses without a verified ID it may read, or with something missing', () => {
    expect(() =>
      originatorFromCeyPass(kyc({ status: 'PENDING' }), profile),
    ).toThrow('CeyPass KYC is PENDING');
    expect(() =>
      originatorFromCeyPass(kyc({ document: undefined }), profile),
    ).toThrow(OriginatorUnavailableError);
    const k = kyc();
    k.profile!.nationality = null;
    k.profile!.nationalityCode = null;
    k.profile!.dateOfBirth = null;
    expect(() => originatorFromCeyPass(k, profile)).toThrow(
      'missing: date of birth, nationality (none)',
    );
    expect(() =>
      originatorFromCeyPass(
        kyc({ document: { type: "Driver's License", number: 'B123' } }),
        profile,
      ),
    ).toThrow('no NIC or passport number');
  });
});
