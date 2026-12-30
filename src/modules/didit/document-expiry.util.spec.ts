import {
  documentExpiryFrom,
  isDateOnly,
  toDateOnly,
} from './document-expiry.util';

describe('documentExpiryFrom', () => {
  it('reads expiration_date from a V3 decision', () => {
    expect(
      documentExpiryFrom({
        id_verifications: [{ full_name: 'A B', expiration_date: '2031-06-02' }],
      }),
    ).toBe('2031-06-02');
  });

  it('reads the V2 id_verification object', () => {
    expect(
      documentExpiryFrom({
        id_verification: { expiration_date: '2030-01-15' },
      }),
    ).toBe('2030-01-15');
  });

  it('takes the earliest date when there are several documents', () => {
    expect(
      documentExpiryFrom({
        id_verifications: [
          { expiration_date: '2032-05-11' },
          { expiration_date: '2028-12-01' },
        ],
      }),
    ).toBe('2028-12-01');
  });

  it('uses only the documents Didit approved', () => {
    expect(
      documentExpiryFrom({
        id_verifications: [
          { status: 'Declined', expiration_date: '2026-01-01' },
          { status: 'Approved', expiration_date: '2027-01-20' },
        ],
      }),
    ).toBe('2027-01-20');
  });

  it('falls back to every document when none is marked approved', () => {
    expect(
      documentExpiryFrom({
        id_verifications: [
          { status: 'In Review', expiration_date: '2029-03-04' },
          { status: 'Declined', expiration_date: '2028-02-03' },
        ],
      }),
    ).toBe('2028-02-03');
  });

  it('ignores missing, malformed and impossible dates', () => {
    expect(
      documentExpiryFrom({
        id_verifications: [
          { expiration_date: null },
          { expiration_date: '02/06/2031' },
          { expiration_date: '2031-02-30' },
          null,
        ],
      }),
    ).toBeNull();
    expect(documentExpiryFrom(undefined)).toBeNull();
    expect(documentExpiryFrom({})).toBeNull();
  });
});

describe('isDateOnly', () => {
  it('accepts real calendar dates only', () => {
    expect(isDateOnly('2028-02-29')).toBe(true);
    expect(isDateOnly('2027-02-29')).toBe(false);
    expect(isDateOnly('2027-13-01')).toBe(false);
    expect(isDateOnly(20270101)).toBe(false);
  });
});

describe('toDateOnly', () => {
  it('formats a pg DATE (local midnight) as its own day', () => {
    expect(toDateOnly(new Date(2027, 0, 9))).toBe('2027-01-09');
  });

  it('passes strings through and keeps null', () => {
    expect(toDateOnly('2027-01-09')).toBe('2027-01-09');
    expect(toDateOnly(null)).toBeNull();
  });
});
