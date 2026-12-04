import { Injectable } from '@nestjs/common';
import type { Knex } from 'knex';
import { KnexService } from '../knex/knex.service';
import { DiditService } from '../didit/didit.service';
import { CeyPayService, type CeyPayUser } from './ceypay.service';
import {
  OriginatorUnavailableError,
  originatorFromDecision,
} from './originator';

interface MemberRow {
  id: string;
  kyc_status: string;
  kyc_session_id: string | null;
  address: string | null;
  city: string | null;
  country: string | null;
}

/**
 * Posts a member to CeyPay with the originator record built from their
 * approved Didit decision (creating the CeyPay user, or updating it).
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
): Promise<CeyPayUser> {
  const member = await knex<MemberRow>('user')
    .where('id', userId)
    .first('id', 'kyc_status', 'kyc_session_id', 'address', 'city', 'country');
  if (!member) throw new OriginatorUnavailableError('member not found');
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
  return ceyPay.upsertUser(member.id, originator);
}

@Injectable()
export class CeyPayOriginatorService {
  constructor(
    private readonly knexService: KnexService,
    private readonly didit: DiditService,
    private readonly ceyPay: CeyPayService,
  ) {}

  post(userId: string): Promise<CeyPayUser> {
    return postCeyPayOriginator(
      this.knexService.knex,
      this.didit,
      this.ceyPay,
      userId,
    );
  }
}
