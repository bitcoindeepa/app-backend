import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { errorMessage } from '../../common/error-message';
import {
  CeyPassApiError,
  CeyPassApiService,
  type CeyPassKyc,
  type CeyPassUser,
} from './ceypass-api.service';
import { liveCeyPassLink } from './ceypass-state';
import { RedisService } from '../redis/redis.service';

/** What we keep of a member's contact details ourselves */
export interface StoredContact {
  first_name: string | null;
  last_name: string | null;
  /** Read only while CeyPass is off (it holds the email) */
  email: string | null;
  /** Ours: CeyPass doesn't verify phone numbers */
  phone: string | null;
  /** Typed at checkout, used only until CeyPass has the address on their ID */
  address: string | null;
  city: string | null;
  country: string | null;
  ceypass_link_id?: string | null;
  ceypass_state?: string | null;
}

/** A detail the checkout needs that nobody has yet */
export type MissingContactField = 'email' | 'phone' | 'address';

/** What a checkout gets: everything known */
export type CheckoutContact = MemberContact & {
  email: string;
  phone: string;
  address: string;
  city: string;
};

/** A member's contact details, from CeyPass plus the phone we keep */
export interface MemberContact {
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  country: string;
  /** Which of email, phone, address the checkout would still ask for */
  missing: MissingContactField[];
}

const DEFAULT_COUNTRY = 'Sri Lanka';

/** CeyPass sends no event when a name or email changes: it shows within a minute */
const PROFILE_CACHE_SECONDS = 60;
const profileCacheKey = (linkId: string) => `dca:ceypass-profile:${linkId}`;

/**
 * A member's contact details, read live: name and email from CeyPass
 * (`GET /v1/user`), the address on their ID from CeyPass (`GET /v1/kyc`
 * `address`), and the phone from our `user.phone` (CeyPass doesn't verify
 * phones). The address they typed at checkout (`user.address` / `city`) is
 * used only until CeyPass has one. While CeyPass is off, our own columns.
 * CeyPass errors are plain errors: no fallback to old copies.
 */
@Injectable()
export class MemberContactService {
  private readonly logger = new Logger(MemberContactService.name);

  constructor(
    private readonly api: CeyPassApiService,
    private readonly redis: RedisService,
  ) {}

  /** CeyPass holds members' details (its API is set up) */
  isOn(): boolean {
    return this.api.isEnabled();
  }

  async contactFor(member: StoredContact): Promise<MemberContact> {
    if (!this.api.isEnabled()) return resolveContact(member, null, null);
    const linkId = liveCeyPassLink(member);
    if (!linkId) {
      // Every member is linked once CeyPass is on (the Mini App gate), or
      // must connect again (needs_reconnect)
      throw new ConflictException({
        code: 'ceypass_required',
        message: 'Connect CeyPass first.',
      });
    }
    try {
      const [user, kyc] = await Promise.all([
        this.api.getUser(linkId),
        this.api.getKyc(linkId),
      ]);
      return resolveContact(member, user, kyc);
    } catch (error) {
      throw this.ceypassFailure(error);
    }
  }

  /**
   * The name and verified email a member has on CeyPass, read live
   * (`GET /v1/user`, cached for a minute in Redis), so a change on CeyPass
   * shows here too. null while CeyPass is off, the link is dead or CeyPass
   * can't be read; `name` null when CeyPass has none: the caller keeps our
   * own copy of the name (never written to).
   */
  async profileFor(member: StoredContact): Promise<{
    name: { first_name: string; last_name: string } | null;
    email: string | null;
  } | null> {
    if (!this.api.isEnabled()) return null;
    const linkId = liveCeyPassLink(member);
    if (!linkId) return null;
    try {
      const profile = await this.redis.getOrSet<
        Pick<CeyPassUser, 'name' | 'email'>
      >(profileCacheKey(linkId), PROFILE_CACHE_SECONDS, async () => {
        const user = await this.api.getUser(linkId);
        return { name: user.name, email: user.email };
      });
      if (!profile) return null;
      const { name, email } = profile;
      if (!name) return { name: null, email };
      const [first_name, last_name] = splitName(name);
      return { name: { first_name, last_name }, email };
    } catch (error) {
      this.logger.warn(`CeyPass profile read failed: ${errorMessage(error)}`);
      return null;
    }
  }

  /** What they share changed: read it fresh next time */
  async forget(linkId: string): Promise<void> {
    await this.redis.del(profileCacheKey(linkId));
  }

  /**
   * The details a PayHere checkout needs. 409 `checkout_details_required`
   * with `missing` when the phone or address isn't known (the app asks for
   * them, saves them and tries again) or CeyPass has no verified email.
   */
  async forCheckout(member: StoredContact): Promise<CheckoutContact> {
    const contact = await this.contactFor(member);
    if (!isComplete(contact)) {
      throw new ConflictException({
        code: 'checkout_details_required',
        missing: contact.missing,
        message: contact.missing.includes('email')
          ? 'Confirm your email on CeyPass before paying.'
          : `Add your ${contact.missing.join(' and ')} to continue.`,
      });
    }
    return contact;
  }

  private ceypassFailure(error: unknown): Error {
    if (error instanceof CeyPassApiError && error.status === 403) {
      return new ConflictException({
        code: 'ceypass_consent_required',
        message: 'Allow Bitcoin Deepa to read your details on CeyPass.',
      });
    }
    this.logger.error(`CeyPass contact read failed: ${errorMessage(error)}`);
    return new ServiceUnavailableException({
      code: 'ceypass_unavailable',
      message: 'Your details are not available right now. Try again soon.',
    });
  }
}

/**
 * Put a member's contact details together. `user` / `kyc` null = CeyPass is
 * off (our columns only). The ID address wins over one typed at checkout;
 * the city is the one they typed, else the ID address's last part.
 */
export function resolveContact(
  member: StoredContact,
  user: CeyPassUser | null,
  kyc: CeyPassKyc | null,
): MemberContact {
  const onCeyPass = user !== null;
  const [first, last] =
    onCeyPass && user.name
      ? splitName(user.name)
      : [member.first_name ?? '', member.last_name ?? ''];
  const email = onCeyPass ? user.email : member.email;
  const idAddress =
    kyc?.status === 'VERIFIED' && kyc.address?.trim()
      ? kyc.address.trim()
      : null;
  const address = idAddress ?? (member.address?.trim() || null);
  const city = idAddress
    ? member.city?.trim() || lastPart(idAddress)
    : member.city?.trim() || null;
  const phone = member.phone?.trim() || null;

  const missing: MissingContactField[] = [];
  if (!email) missing.push('email');
  if (!phone) missing.push('phone');
  if (!address || !city) missing.push('address');
  return {
    first_name: first,
    last_name: last,
    email,
    phone,
    address,
    city,
    country: member.country?.trim() || DEFAULT_COUNTRY,
    missing,
  };
}

function isComplete(contact: MemberContact): contact is CheckoutContact {
  return (
    !contact.missing.length &&
    !!contact.email &&
    !!contact.phone &&
    !!contact.address &&
    !!contact.city
  );
}

/** "Nimal Kumara Perera" → ["Nimal", "Kumara Perera"] */
function splitName(name: string): [string, string] {
  const parts = name.trim().split(/\s+/);
  return [parts[0] ?? '', parts.slice(1).join(' ')];
}

/** "12 Galle Road, Colombo 03" → "Colombo 03" */
function lastPart(address: string): string | null {
  const parts = address
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : null;
}
