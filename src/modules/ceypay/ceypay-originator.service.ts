import { stableMemberRef } from '../user/member-id';
import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { DiditService } from '../didit/didit.service';
import { CeyPayService, type CeyPayUser } from './ceypay.service';
import {
  OriginatorUnavailableError,
  originatorFromCeyPass,
  originatorFromDecision,
} from './originator';
import {
  CeyPassApiError,
  CeyPassApiService,
} from '../ceypass/ceypass-api.service';

interface MemberRow {
  id: string;
  /** CeyPay's externalUserId is stableMemberRef: kept across the re-key */
  telegram_id: string | null;
  kyc_status: string;
  kyc_session_id: string | null;
  ceypass_link_id: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
}

/**
 * Posts a member to CeyPay with the originator record built from their
 * verified ID (creating the CeyPay user, or updating it): read from CeyPass
 * when it runs the member's KYC (`ceypass` given and on, member linked), else
 * from their approved Didit decision.
 * Throws OriginatorUnavailableError when the member's KYC can't supply one,
 * and CeyPay / Didit errors as they come. Holds no DB lock or transaction.
 *
 * A function as well as a service, so the backfill script can run it.
 */
export async function postCeyPayOriginator(
  knex: Knex,
  didit: DiditService,
  ceyPay: CeyPayService,
  userId: string,
  ceypass?: CeyPassApiService,
): Promise<CeyPayUser> {
  const member = await knex<MemberRow>('user')
    .where('id', userId)
    .first(
      'id',
      'telegram_id',
      'kyc_status',
      'kyc_session_id',
      'ceypass_link_id',
      'address',
      'city',
      'country',
    );
  if (!member) throw new OriginatorUnavailableError('member not found');
  if (ceypass?.isEnabled()) {
    // CeyPass runs KYC: its verified record is the only one (not in CeyPass
    // = unverified; a Didit approval no longer counts)
    if (!member.ceypass_link_id) {
      throw new OriginatorUnavailableError('not connected to CeyPass');
    }
    const kyc = await ceypass
      .getKyc(member.ceypass_link_id)
      .catch((error: unknown) => {
        // Not allowed to read it (linked before KYC was asked for)
        if (error instanceof CeyPassApiError && error.status === 403) {
          return null;
        }
        throw error;
      });
    if (kyc?.status !== 'VERIFIED') {
      throw new OriginatorUnavailableError(
        `KYC on CeyPass is ${kyc?.status ?? 'not readable'}`,
      );
    }
    return ceyPay.upsertUser(
      stableMemberRef(member),
      originatorFromCeyPass(kyc, member),
    );
  }
  if (member.kyc_status !== 'APPROVED') {
    throw new OriginatorUnavailableError(`KYC is ${member.kyc_status}`);
  }
  if (!member.kyc_session_id) {
    throw new OriginatorUnavailableError('no Didit session on record');
  }
  const decision = await didit.getDecision(member.kyc_session_id);
  const originator = originatorFromDecision(
    decision,
    member.kyc_session_id,
    member,
  );
  return ceyPay.upsertUser(stableMemberRef(member), originator);
}

@Injectable()
export class CeyPayOriginatorService {
  constructor(
    private readonly knexService: KnexService,
    private readonly didit: DiditService,
    private readonly ceyPay: CeyPayService,
    private readonly ceypass: CeyPassApiService,
  ) {}

  post(userId: string): Promise<CeyPayUser> {
    return postCeyPayOriginator(
      this.knexService.knex,
      this.didit,
      this.ceyPay,
      userId,
      this.ceypass,
    );
  }
}
