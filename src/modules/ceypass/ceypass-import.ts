import type { Knex } from 'knex';
import { CeyPassApiError, type CeyPassApiService } from './ceypass-api.service';
import { DiditShareError, type DiditService } from '../didit/didit.service';
import type { R2StorageService } from '../storage/r2-storage.service';
import { BankAccountStatus } from '../bank-account/bank-account.constants';
import { KycStatus } from '../user/enums/kyc-status.enum';

/** CeyPass takes a statement up to this size */
export const MAX_STATEMENT_BYTES = 8 * 1024 * 1024;

/**
 * What a push needs. A Knex (not KnexService) and plain services, so the
 * backfill script runs it without Nest.
 */
export interface ImportPushDeps {
  knex: Knex;
  ceypass: Pick<CeyPassApiService, 'importKyc' | 'importBankAccount'>;
  didit: Pick<DiditService, 'createShareToken'>;
  storage: Pick<R2StorageService, 'getObject'>;
  /** CeyPass's Didit application (CEYPASS_DIDIT_APP_ID): share tokens are for it */
  diditAppId: string | undefined;
  log: (message: string) => void;
  /**
   * Whether CeyPass holds a verified identity for the member now (read live:
   * our `kyc_*` columns no longer follow CeyPass). Lets their bank accounts
   * go after they verified on CeyPass themselves. Leave out to rely on the
   * recorded answers only (the script).
   */
  verifiedOnCeyPass?: (member: MemberRow) => Promise<boolean>;
  /** Our KYC push was attached: forget any cached CeyPass KYC read */
  kycAttached?: (linkId: string) => Promise<void>;
}

/**
 * Something a human should look at: a conflict, a refusal, our setup. The
 * service alerts on these (hourly per code), the script prints them.
 */
export interface ImportNotice {
  code: string;
  message: string;
}

export interface ImportPushResult {
  /** Recorded on the member, or null when there was nothing to push */
  kyc: string | null;
  /** Each bank account handled this time: our id and what was recorded */
  banks: { id: string; result: string }[];
  /** Something wasn't final (CeyPass/Didit/R2 down, setup missing): push again later */
  retryLater: boolean;
  notices: ImportNotice[];
}

export interface MemberRow {
  id: string;
  ceypass_link_id: string | null;
  /** `needs_reconnect` / `on_hold`: CeyPass won't take anything for the link */
  ceypass_state: string | null;
  retired_at: Date | null;
  kyc_status: string | null;
  kyc_provider: string | null;
  kyc_session_id: string | null;
  ceypass_kyc_import: string | null;
}

interface BankRow {
  id: string;
  bank_code: number;
  account_number: string;
  account_name: string;
  statement_key: string;
  reviewed_at: Date | null;
}

/**
 * CeyPass refusals that can change on their own: the member's CeyPass email
 * isn't confirmed yet, their link is dead or on hold (the call also checks
 * the link's status, so `ceypass_state` holds the push until they connect
 * again or the hold ends), or CeyPass's setup (its Didit workflow) is
 * missing. Not recorded: pushed again hourly. The setup ones are also alerted.
 */
const RETRY_LATER_CODES = new Set([
  'email_not_confirmed',
  'link_not_found',
  'user_suspended',
]);
/**
 * Setup on CeyPass's side not done yet: its Didit workflow, our product's
 * `can_import_verification` permission, or the import endpoints themselves
 * (a CeyPass without them answers a bare 404: `missing_endpoint`). Retried,
 * never recorded, so a push that goes out before CeyPass is ready loses
 * nothing.
 */
const SETUP_CODES = new Set([
  'workflow_required',
  'no_workflow',
  'import_not_allowed',
  'missing_endpoint',
]);

/** CeyPass's code; a 404 with none (not one of its answers) = no such endpoint */
const ceypassCode = (error: unknown) =>
  error instanceof CeyPassApiError
    ? error.status === 404 && error.code === 'error'
      ? 'missing_endpoint'
      : error.code
    : undefined;

/** Answers that only change with time: never recorded, pushed again later */
const retryable = (error: unknown): boolean => {
  if (error instanceof CeyPassApiError || error instanceof DiditShareError) {
    const code = ceypassCode(error);
    return (
      error.status === 0 ||
      error.status === 429 ||
      error.status >= 500 ||
      code === 'not_configured' ||
      (code !== undefined &&
        (RETRY_LATER_CODES.has(code) || SETUP_CODES.has(code)))
    );
  }
  return true; // anything unexpected (R2, our DB): try again later
};

/** A setup problem on CeyPass's side: alerted (config), then retried */
const setupNotice = (error: unknown): ImportNotice | null => {
  const code = ceypassCode(error);
  return code !== undefined && SETUP_CODES.has(code)
    ? {
        code: `ceypass_setup:${code}`,
        message: `CeyPass can't take imports yet (${describe(error)}): its setup needs fixing; retried hourly`,
      }
    : null;
};

const describe = (error: unknown): string =>
  error instanceof CeyPassApiError
    ? `${error.status} ${error.code}: ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);

/** A final refusal, as recorded: `refused:<code>` */
const refusal = (error: unknown): string =>
  error instanceof CeyPassApiError
    ? `refused:${error.code}`
    : error instanceof DiditShareError
      ? `didit_refused:${error.status}`
      : 'refused';

/** A member whose Didit KYC we can hand over: approved by Didit here */
export const diditKycToPush = (q: Knex.QueryBuilder, alias = 'user') =>
  q
    .where(`${alias}.kyc_status`, KycStatus.APPROVED)
    .whereNotNull(`${alias}.kyc_session_id`)
    .where((w) => {
      void w
        .where(`${alias}.kyc_provider`, 'didit')
        .orWhereNull(`${alias}.kyc_provider`);
    })
    .whereNull(`${alias}.ceypass_kyc_import`);

/** KYC answers after which CeyPass holds a verified identity: banks may go */
const KYC_VERIFIED_ANSWERS = ['attached', 'already_verified'];

/** Final KYC answers a human should hear about */
const KYC_NOTICES: Record<string, string> = {
  conflict: 'its ID number is verified on another CeyPass account',
  expired:
    'the verification is too old; the member should verify again on CeyPass',
  declined: 'Didit declined this person on CeyPass',
};

/** A member whose Didit KYC is still to be pushed (same rule as diditKycToPush) */
const kycStillDue = (m: MemberRow): boolean =>
  m.kyc_status === KycStatus.APPROVED &&
  !!m.kyc_session_id &&
  (m.kyc_provider === 'didit' || m.kyc_provider === null) &&
  m.ceypass_kyc_import === null;

/**
 * Whether the member's bank accounts may go: CeyPass checks the holder
 * against a verified identity, so only once it has one. Our KYC push was
 * attached (or they were already verified there), our sync shows CeyPass
 * verified them, or there was no KYC of ours to push. Otherwise (a conflict,
 * expired, declined, in review, refused) they wait unrecorded, and go once a
 * later sync shows the member verified on CeyPass.
 */
export const banksMayGo = (m: MemberRow): boolean =>
  (m.ceypass_kyc_import !== null &&
    KYC_VERIFIED_ANSWERS.includes(m.ceypass_kyc_import)) ||
  (m.kyc_provider === 'ceypass' && m.kyc_status === KycStatus.APPROVED) ||
  (m.ceypass_kyc_import === null && !kycStillDue(m));

/** banksMayGo, or CeyPass verified them itself (read live; false when it can't be read) */
async function mayPushBanks(
  deps: ImportPushDeps,
  member: MemberRow,
): Promise<boolean> {
  if (banksMayGo(member)) return true;
  if (!deps.verifiedOnCeyPass) return false;
  try {
    return await deps.verifiedOnCeyPass(member);
  } catch (error) {
    deps.log(
      `CeyPass KYC for ${member.id} not read, bank accounts wait: ${describe(error)}`,
    );
    return false;
  }
}

/** banksMayGo as SQL, on the member row `"<alias>"` */
const banksMayGoSql = (knex: Knex, alias = 'user') =>
  knex.raw(
    `(??.ceypass_kyc_import in ('attached', 'already_verified')
      or (??.kyc_provider = 'ceypass' and ??.kyc_status = ?)
      or (??.ceypass_kyc_import is null and not (
        coalesce(??.kyc_status::text, '') = ? and ??.kyc_session_id is not null
        and coalesce(??.kyc_provider, 'didit') = 'didit')))`,
    [
      alias,
      alias,
      alias,
      KycStatus.APPROVED,
      alias,
      alias,
      KycStatus.APPROVED,
      alias,
      alias,
    ],
  );

/** Bank accounts we verified ourselves and haven't pushed */
export const banksToPush = (knex: Knex, memberId: string) =>
  knex('user_bank_account')
    .where('user_id', memberId)
    .where('status', BankAccountStatus.VERIFIED)
    .where('is_active', true)
    .whereNull('ceypass_bank_account_id')
    .whereNotNull('statement_key')
    .whereNull('ceypass_import')
    .orderBy('created_at', 'asc')
    .select<
      BankRow[]
    >('id', 'bank_code', 'account_number', 'account_name', 'statement_key', 'reviewed_at');

/**
 * Linked (link working: no `ceypass_state`), not retired members with something still to push (their Didit KYC,
 * or a bank account we verified once banksMayGo), oldest first.
 */
export async function membersWithImportsToPush(knex: Knex): Promise<string[]> {
  return knex('user')
    .whereNotNull('user.ceypass_link_id')
    .whereNull('user.ceypass_state')
    .whereNull('user.retired_at')
    .where((w) => {
      void w
        .where((k) => void diditKycToPush(k))
        .orWhereExists((b) => {
          void b
            .select(knex.raw('1'))
            .from('user_bank_account as b')
            .whereRaw('b.user_id = "user".id')
            .where('b.status', BankAccountStatus.VERIFIED)
            .where('b.is_active', true)
            .whereNull('b.ceypass_bank_account_id')
            .whereNotNull('b.statement_key')
            .whereNull('b.ceypass_import')
            .where(banksMayGoSql(knex));
        });
    })
    .orderBy('user.created_at', 'asc')
    .pluck('user.id');
}

/**
 * Pushes to CeyPass what we verified for a linked member: their Didit KYC
 * (as a Didit share token CeyPass redeems), then each bank account we
 * verified ourselves, with its statement. CeyPass attaches them to the
 * member's CeyPass account and sends its usual webhooks.
 *
 * Each final answer is recorded (`user.ceypass_kyc_import`,
 * `user_bank_account.ceypass_import`) and never sent again; an attached or
 * duplicate account also gets CeyPass's id in `ceypass_bank_account_id`, so
 * the bank sync knows it. Anything not final (no answer, 5xx, setup missing)
 * records nothing and sets `retryLater`. Bank accounts wait until the KYC is
 * final, and then only go when CeyPass holds a verified identity
 * (banksMayGo); otherwise they stay unrecorded and are looked at again on
 * the next push (a local check). Throws only on our own DB errors.
 */
export async function pushImports(
  deps: ImportPushDeps,
  memberId: string,
): Promise<ImportPushResult> {
  const result: ImportPushResult = {
    kyc: null,
    banks: [],
    retryLater: false,
    notices: [],
  };
  const member = await deps
    .knex<MemberRow>('user')
    .where('id', memberId)
    .first();
  // A dead or held link: nothing is sent (or recorded) until it works again
  if (!member?.ceypass_link_id || member.retired_at || member.ceypass_state) {
    return result;
  }
  const linkId = member.ceypass_link_id;

  const kycDue = !!(await diditKycToPush(
    deps.knex('user').where('user.id', memberId),
  ).first('user.id'));
  if (kycDue) {
    const kyc = await pushKyc(deps, member, linkId, result);
    if (kyc === null) {
      // Not final: the bank accounts wait for it
      result.retryLater = true;
      return result;
    }
    result.kyc = kyc;
  }

  // Nothing to send: CeyPass's KYC isn't read
  const banks = await banksToPush(deps.knex, memberId);
  if (banks.length === 0) return result;
  const current = await deps
    .knex<MemberRow>('user')
    .where('id', memberId)
    .first();
  if (!current || !(await mayPushBanks(deps, current))) return result;

  for (const bank of banks) {
    const recorded = await pushBank(deps, memberId, linkId, bank, result);
    if (recorded === null) result.retryLater = true;
    else result.banks.push({ id: bank.id, result: recorded });
  }
  return result;
}

/** Their link is still this one, and works */
const linkedTo = async (knex: Knex, memberId: string, linkId: string) =>
  !!(await knex('user')
    .where({ id: memberId, ceypass_link_id: linkId })
    .whereNull('ceypass_state')
    .whereNull('retired_at')
    .first('id'));

/** The recorded answer, or null when it wasn't final */
async function pushKyc(
  deps: ImportPushDeps,
  member: MemberRow,
  linkId: string,
  result: ImportPushResult,
): Promise<string | null> {
  if (!deps.diditAppId) {
    result.notices.push({
      code: 'didit_app_missing',
      message:
        "CEYPASS_DIDIT_APP_ID isn't set, so members' Didit KYC can't be handed to CeyPass",
    });
    return null;
  }
  let recorded: string;
  try {
    const token = await deps.didit.createShareToken(
      member.kyc_session_id!,
      deps.diditAppId,
    );
    if (!(await linkedTo(deps.knex, member.id, linkId))) return null;
    const answer = await deps.ceypass.importKyc(linkId, token);
    // Their own CeyPass verification is under way: ask again later
    if (answer === 'in_progress') {
      deps.log(`KYC push for ${member.id}: in_progress, retried later`);
      return null;
    }
    recorded = answer;
    if (KYC_NOTICES[recorded]) {
      result.notices.push({
        code: `kyc_${recorded}`,
        message: `CeyPass didn't attach member ${member.id}'s Didit KYC: ${KYC_NOTICES[recorded]}`,
      });
    }
  } catch (error) {
    if (retryable(error)) {
      const setup = setupNotice(error);
      if (setup) result.notices.push(setup);
      deps.log(`KYC push for ${member.id} not answered: ${describe(error)}`);
      return null;
    }
    recorded = refusal(error);
    result.notices.push({
      code: recorded,
      message: `CeyPass import of member ${member.id}'s KYC refused: ${describe(error)}`,
    });
  }
  await deps
    .knex('user')
    .where({ id: member.id, ceypass_link_id: linkId })
    .whereNull('ceypass_kyc_import')
    .update({
      ceypass_kyc_import: recorded,
    });
  deps.log(`KYC push for ${member.id}: ${recorded}`);
  if (KYC_VERIFIED_ANSWERS.includes(recorded) && deps.kycAttached) {
    // Every gate reads KYC from CeyPass: show it verified at once
    await deps.kycAttached(linkId).catch((error: unknown) => {
      deps.log(
        `CeyPass KYC cache for ${member.id} not cleared: ${describe(error)}`,
      );
    });
  }
  return recorded;
}

/** The recorded answer, or null when it wasn't final */
async function pushBank(
  deps: ImportPushDeps,
  memberId: string,
  linkId: string,
  bank: BankRow,
  result: ImportPushResult,
): Promise<string | null> {
  const record = async (value: string, ceypassId: string | null = null) => {
    const update = deps
      .knex('user_bank_account')
      .where({ id: bank.id, is_active: true })
      .whereNull('ceypass_bank_account_id')
      .whereNull('ceypass_import')
      // An answer about a link they no longer have says nothing
      .whereExists(
        deps
          .knex('user')
          .select(deps.knex.raw('1'))
          .where({ id: memberId, ceypass_link_id: linkId }),
      );
    try {
      await update.clone().update({
        ceypass_import: value,
        ...(ceypassId ? { ceypass_bank_account_id: ceypassId } : {}),
      });
    } catch (error) {
      // CeyPass's account is already another active row's here (unique):
      // keep the answer, without the id
      if (!ceypassId || (error as { code?: string }).code !== '23505') {
        throw error;
      }
      await update.clone().update({ ceypass_import: value });
    }
    deps.log(`Bank account ${bank.id} push for ${memberId}: ${value}`);
    return value;
  };

  // An unknown review date is never made up
  if (!bank.reviewed_at) {
    result.notices.push({
      code: 'bank_no_review_date',
      message: `Bank account ${bank.id} of member ${memberId} not pushed to CeyPass: it has no review date`,
    });
    return record('skipped:no_review_date');
  }

  let statement: { body: Buffer; contentType: string | undefined };
  try {
    const found = await deps.storage.getObject(
      bank.statement_key,
      MAX_STATEMENT_BYTES,
    );
    if (!found) return record('skipped:statement_missing');
    if ('tooLarge' in found) return record('skipped:statement_too_large');
    statement = found;
  } catch (error) {
    deps.log(
      `Statement of bank account ${bank.id} not read: ${describe(error)}`,
    );
    return null;
  }

  // Support may have taken the link off meanwhile: nothing more goes there
  if (!(await linkedTo(deps.knex, memberId, linkId))) return null;
  try {
    const answer = await deps.ceypass.importBankAccount({
      linkId,
      externalId: bank.id,
      bankCode: Number(bank.bank_code),
      accountNumber: bank.account_number,
      accountName: bank.account_name,
      verifiedAt: new Date(bank.reviewed_at),
      statement: {
        contentType: statement.contentType ?? 'application/pdf',
        data: statement.body,
      },
    });
    if (answer.status === 'limit' || answer.status === 'name_mismatch') {
      result.notices.push({
        code: `bank_${answer.status}`,
        message: `CeyPass didn't attach bank account ${bank.id} of member ${memberId}: ${answer.status}`,
      });
    }
    return record(answer.status, answer.bankAccountId);
  } catch (error) {
    if (retryable(error)) {
      const setup = setupNotice(error);
      if (setup) result.notices.push(setup);
      deps.log(
        `Bank account ${bank.id} push for ${memberId} not answered: ${describe(error)}`,
      );
      return null;
    }
    const recorded = refusal(error);
    result.notices.push({
      code: recorded,
      message: `CeyPass import of bank account ${bank.id} (member ${memberId}) refused: ${describe(error)}`,
    });
    return record(recorded);
  }
}
