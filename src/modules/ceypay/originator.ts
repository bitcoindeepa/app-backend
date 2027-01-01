import type { CeyPassKyc } from '../ceypass/ceypass-api.service';

/**
 * The originator record CeyPay keeps for each member we pay out to (its
 * aggregator `POST /v1/aggregator/user`). CeyPay must retain who the
 * customer is under the Travel Rule (FIU Sri Lanka CDD Rules No. 1 of 2026,
 * rule 83), so every user is posted with the identity Didit verified.
 *
 * Built from the member's Didit decision (`id_verifications[]`), never from
 * the Telegram profile, which the member controls. Only the address may
 * come from the profile, when the ID doesn't carry one.
 */

export type CeyPayIdType = 'NIC' | 'PASSPORT';

export interface CeyPayOriginator {
  customerType: 'INDIVIDUAL';
  fullName: string;
  /** YYYY-MM-DD */
  dateOfBirth: string;
  idType: CeyPayIdType;
  idNumber: string;
  /** ISO 3166-1 alpha-2 */
  nationality: string;
  address: string;
  cddStatus: 'VERIFIED';
  /** Where the KYC record is: the Didit session, or `ceypass:<link id>` */
  cddReference: string;
}

/** Why a member's originator record can't be built; shown to an admin. */
export class OriginatorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OriginatorUnavailableError';
  }
}

/** The member's own profile address, used only when the ID has none. */
export interface ProfileAddress {
  address?: string | null;
  city?: string | null;
  country?: string | null;
}

type IdVerification = Record<string, unknown>;

const text = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';

/**
 * ISO 3166-1 alpha-3 → alpha-2. Didit reads nationality as alpha-3; CeyPay
 * takes alpha-2. Our members are mostly Sri Lankan; the rest of the list
 * covers the passports we are likely to see. An unknown code is refused
 * rather than guessed.
 */
const ALPHA3_TO_ALPHA2: Record<string, string> = {
  LKA: 'LK',
  IND: 'IN',
  MDV: 'MV',
  PAK: 'PK',
  BGD: 'BD',
  NPL: 'NP',
  BTN: 'BT',
  GBR: 'GB',
  USA: 'US',
  CAN: 'CA',
  AUS: 'AU',
  NZL: 'NZ',
  IRL: 'IE',
  DEU: 'DE',
  FRA: 'FR',
  ITA: 'IT',
  ESP: 'ES',
  PRT: 'PT',
  NLD: 'NL',
  BEL: 'BE',
  CHE: 'CH',
  AUT: 'AT',
  SWE: 'SE',
  NOR: 'NO',
  DNK: 'DK',
  FIN: 'FI',
  POL: 'PL',
  CZE: 'CZ',
  GRC: 'GR',
  RUS: 'RU',
  UKR: 'UA',
  TUR: 'TR',
  ISR: 'IL',
  ARE: 'AE',
  SAU: 'SA',
  QAT: 'QA',
  KWT: 'KW',
  OMN: 'OM',
  BHR: 'BH',
  JOR: 'JO',
  CHN: 'CN',
  HKG: 'HK',
  TWN: 'TW',
  JPN: 'JP',
  KOR: 'KR',
  SGP: 'SG',
  MYS: 'MY',
  THA: 'TH',
  IDN: 'ID',
  PHL: 'PH',
  VNM: 'VN',
  KHM: 'KH',
  MMR: 'MM',
  ZAF: 'ZA',
  NGA: 'NG',
  KEN: 'KE',
  EGY: 'EG',
  BRA: 'BR',
  MEX: 'MX',
  ARG: 'AR',
};

function alpha2(code: unknown): string | null {
  const c = text(code).toUpperCase();
  if (/^[A-Z]{2}$/.test(c)) return c;
  return ALPHA3_TO_ALPHA2[c] ?? null;
}

/**
 * The ID result of an approved session (V3 `id_verifications[]`, V2
 * `id_verification`): one Didit approved itself if there is one, else the
 * first. A session a reviewer approved after manual review is `Approved`
 * as a whole while its ID check keeps the status that sent it to review
 * (`In Review`, `Declined`), so the session's decision is what counts here.
 * The caller only gets here for an `Approved` session, and the fields
 * CeyPay needs are still required.
 */
function approvedId(decision: Record<string, unknown>): IdVerification | null {
  const list = Array.isArray(decision.id_verifications)
    ? (decision.id_verifications as unknown[])
    : [];
  const candidates = [...list, decision.id_verification].filter(
    (v): v is IdVerification => !!v && typeof v === 'object',
  );
  return (
    candidates.find(
      (id) => id.status === undefined || id.status === 'Approved',
    ) ??
    candidates[0] ??
    null
  );
}

/**
 * CeyPay takes NIC or PASSPORT for an individual. A Sri Lankan driving
 * licence carries the holder's NIC number (`personal_number`), so it counts
 * as the NIC; any other document can't be posted.
 */
function identityDocument(id: IdVerification): {
  idType: CeyPayIdType;
  idNumber: string;
} {
  const type = text(id.document_type);
  const documentNumber = text(id.document_number);
  const personalNumber = text(id.personal_number);
  if (type === 'Passport' && documentNumber) {
    return { idType: 'PASSPORT', idNumber: documentNumber };
  }
  if (type === 'Identity Card' && (documentNumber || personalNumber)) {
    return { idType: 'NIC', idNumber: documentNumber || personalNumber };
  }
  if (
    type === "Driver's License" &&
    text(id.issuing_state) === 'LKA' &&
    personalNumber
  ) {
    return { idType: 'NIC', idNumber: personalNumber };
  }
  throw new OriginatorUnavailableError(
    `the verified document (${type || 'unknown type'}) has no NIC or passport number CeyPay accepts`,
  );
}

function addressOf(id: IdVerification, profile: ProfileAddress): string | null {
  const fromId = text(id.formatted_address) || text(id.address);
  if (fromId) return fromId;
  const fromProfile = [profile.address, profile.city, profile.country]
    .map(text)
    .filter(Boolean)
    .join(', ');
  return fromProfile || null;
}

/**
 * The originator record for a member, from their approved Didit decision.
 * Throws OriginatorUnavailableError naming what is missing.
 */
export function originatorFromDecision(
  decision: Record<string, unknown> | null,
  sessionId: string,
  profile: ProfileAddress,
): CeyPayOriginator {
  if (!decision) {
    throw new OriginatorUnavailableError('Didit does not know the KYC session');
  }
  if (decision.status !== 'Approved') {
    throw new OriginatorUnavailableError(
      `the Didit session is ${text(decision.status) || 'not approved'}`,
    );
  }
  const id = approvedId(decision);
  if (!id) {
    throw new OriginatorUnavailableError('the Didit session has no ID result');
  }

  const fullName =
    text(id.full_name) ||
    [text(id.first_name), text(id.last_name)].filter(Boolean).join(' ');
  const dateOfBirth = text(id.date_of_birth);
  const nationality = alpha2(id.nationality) ?? alpha2(id.issuing_state);
  const address = addressOf(id, profile);

  const missing = [
    !fullName && 'name',
    !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) && 'date of birth',
    !nationality && `nationality (${text(id.nationality) || 'none'})`,
    !address && 'address',
  ].filter(Boolean);
  if (missing.length) {
    throw new OriginatorUnavailableError(
      `the verified ID is missing: ${missing.join(', ')}`,
    );
  }

  return {
    customerType: 'INDIVIDUAL',
    fullName: fullName.slice(0, 255),
    dateOfBirth,
    ...identityDocument(id),
    nationality: nationality!,
    address: address!.slice(0, 500),
    cddStatus: 'VERIFIED',
    cddReference: sessionId,
  };
}

/**
 * CeyPass's nationality code, which is null when Didit read none off the
 * card. Its `nationality` is the issuing country's name, so it stands in only
 * for a Sri Lankan identity card: those are issued to citizens only.
 */
function ceyPassNationality(
  profile: NonNullable<CeyPassKyc['profile']>,
  document: NonNullable<CeyPassKyc['document']>,
): string | null {
  if (text(profile.nationalityCode)) return alpha2(profile.nationalityCode);
  const sriLankanId =
    text(document.type) === 'Identity Card' &&
    text(profile.nationality) === 'Sri Lanka';
  return sriLankanId ? 'LK' : null;
}

/**
 * The originator record for a member whose KYC CeyPass runs, from its
 * GET /v1/kyc (kyc.profile + kyc.document, and kyc.address; the ID number is
 * read for this call only, never stored). The address is the ID's, else the
 * profile's.
 * Throws OriginatorUnavailableError naming what is missing.
 */
export function originatorFromCeyPass(
  kyc: CeyPassKyc,
  profile: ProfileAddress,
): CeyPayOriginator {
  if (kyc.status !== 'VERIFIED') {
    throw new OriginatorUnavailableError(`CeyPass KYC is ${kyc.status}`);
  }
  if (!kyc.profile || !kyc.document) {
    throw new OriginatorUnavailableError(
      'the member has not allowed us to read their verified ID on CeyPass',
    );
  }
  const fullName = text(kyc.profile.fullName);
  const dateOfBirth = text(kyc.profile.dateOfBirth);
  const nationality = ceyPassNationality(kyc.profile, kyc.document);
  const address = addressOf(
    { formatted_address: kyc.address ?? null },
    profile,
  );
  const missing = [
    !fullName && 'name',
    !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) && 'date of birth',
    !nationality &&
      `nationality (${text(kyc.profile.nationalityCode) || 'none'})`,
    !address && 'address',
  ].filter(Boolean);
  if (missing.length) {
    throw new OriginatorUnavailableError(
      `the verified ID is missing: ${missing.join(', ')}`,
    );
  }
  return {
    customerType: 'INDIVIDUAL',
    fullName: fullName.slice(0, 255),
    dateOfBirth,
    ...identityDocument({
      document_type: kyc.document.type,
      document_number: kyc.document.number,
    }),
    nationality: nationality!,
    address: address!.slice(0, 500),
    cddStatus: 'VERIFIED',
    cddReference: `ceypass:${kyc.linkId}`,
  };
}
