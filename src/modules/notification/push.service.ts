import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { KnexService } from '../knex/knex.service';
import { errorMessage } from '../../common/error-message';
import {
  buildPushRequest,
  checkVapidKeys,
  type PushRequest,
  type VapidKeys,
} from './web-push';
import {
  DEFAULT_PUSH_CATEGORIES,
  type NotificationCategory,
  type PushCategories,
  type PushPayload,
  type PushPlatform,
  type PushSubscriptionRow,
} from './notification.types';

export interface PushDeviceInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  platform: PushPlatform;
  userAgent?: string | null;
}

export interface PushDeviceResponse {
  endpoint: string;
  platform: PushPlatform;
  categories: PushCategories;
}

/**
 * Hosts of the browser push services (FCM for Chrome/Edge/Android, Mozilla,
 * Apple, Windows). The server POSTs to whatever endpoint a client registers,
 * so anything else is refused: a registered "endpoint" must never point the
 * server at an internal address.
 */
const PUSH_SERVICE_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];

export function isPushServiceUrl(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) {
      return false;
    }
    const host = url.hostname.toLowerCase();
    return PUSH_SERVICE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/** A day: a "your sats arrived" that shows up later than that is noise */
const TTL_SECONDS = 24 * 60 * 60;
const SEND_TIMEOUT_MS = 5_000;
/** Devices per member; registering one more drops the least recently registered */
export const MAX_DEVICES_PER_MEMBER = 10;
/** A device whose every push has failed for this long is dropped */
export const DROP_FAILING_AFTER_DAYS = 7;
/**
 * Refusals that end a subscription: 404/410 the browser dropped it; 403 it
 * was made with another VAPID key (after a key change) or the push service
 * no longer accepts it. The app subscribes again on its next start.
 */
const GONE_STATUSES = new Set([403, 404, 410]);
/**
 * A 403 that blames our own credentials, not the device: Apple answers
 * `{"reason":"BadJwtToken"}` (or ExpiredJwtToken, InvalidProviderToken...)
 * when our VAPID token is wrong. Deleting on that would drop every iOS
 * device after a bad key or subject, so it counts as a failure instead.
 */
const OUR_CREDENTIALS_REASON = /jwt|providertoken/i;
/** The most of a refusal's body we read for its reason */
const MAX_REASON_CHARS = 1_000;

/** The reason in a push service's refusal: Apple's JSON `reason`, else the text */
export function refusalReason(body: string): string | null {
  const text = body.trim().slice(0, MAX_REASON_CHARS);
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as { reason?: unknown }).reason === 'string'
    ) {
      return (parsed as { reason: string }).reason;
    }
  } catch {
    // Not JSON: the text is the reason
  }
  return text;
}

/** True when a refusal ends the subscription (see GONE_STATUSES) */
export function isGone(status: number, reason: string | null): boolean {
  if (!GONE_STATUSES.has(status)) return false;
  return !(status === 403 && reason && OUR_CREDENTIALS_REASON.test(reason));
}

/**
 * Web Push delivery (like CeyFi's CeyfiPushService). One row per browser /
 * installed PWA, tied to the session that registered it: only devices whose
 * session is live get pushes, so a logout (one device or all), a revoked or
 * an expired session stops them. Delivery is best effort: a dead
 * subscription (403/404/410 from the push service, but not a 403 that
 * blames our own VAPID token) is deleted, anything else
 * is logged and kept for up to DROP_FAILING_AFTER_DAYS of failures. Without
 * VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY nothing is sent and `GET /push/key`
 * answers null, so the app hides the switch.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private keys: VapidKeys | null | undefined;

  constructor(private readonly knexService: KnexService) {}

  private get knex() {
    return this.knexService.knex;
  }

  /** The VAPID public key the app subscribes with, or null when push is off */
  publicKey(): string | null {
    return this.vapid()?.publicKey ?? null;
  }

  private vapid(): VapidKeys | null {
    if (this.keys !== undefined) return this.keys;
    const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
    const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
    if (!publicKey || !privateKey) {
      this.logger.warn(
        'VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set: push notifications are off',
      );
      this.keys = null;
      return null;
    }
    const keys = {
      publicKey,
      privateKey,
      subject:
        process.env.VAPID_SUBJECT?.trim() || 'mailto:support@bitcoindeepa.com',
    };
    try {
      checkVapidKeys(keys);
      this.keys = keys;
    } catch (error) {
      this.logger.error(
        `Invalid VAPID keys, push notifications are off: ${errorMessage(error)}`,
      );
      this.keys = null;
    }
    return this.keys;
  }

  /**
   * Register (or refresh) this device. The app calls it on every start, so
   * it is an upsert on the endpoint: one signed in to another member moves
   * to this one with every category on; the same member keeps its switches.
   */
  async subscribe(
    userId: string,
    sessionId: string,
    input: PushDeviceInput,
  ): Promise<PushDeviceResponse> {
    if (!this.vapid()) {
      throw new ServiceUnavailableException(
        'Push notifications are not available',
      );
    }
    if (!isPushServiceUrl(input.endpoint)) {
      throw new BadRequestException('Not a browser push service endpoint');
    }
    const fields = {
      user_id: userId,
      session_id: sessionId,
      p256dh: input.p256dh,
      auth: input.auth,
      platform: input.platform,
      user_agent: input.userAgent?.slice(0, 500) ?? null,
      failed_at: null,
      failing_since: null,
      registered_at: this.knex.fn.now(),
    };
    const row = await this.knex.transaction(async (trx) => {
      const existing = await trx<PushSubscriptionRow>('push_subscription')
        .where({ endpoint: input.endpoint })
        .forUpdate()
        .first();
      let saved: PushSubscriptionRow;
      if (existing) {
        const moved = existing.user_id !== userId;
        [saved] = await trx('push_subscription')
          .where({ id: existing.id })
          .update({
            ...fields,
            ...(moved
              ? { categories: JSON.stringify(DEFAULT_PUSH_CATEGORIES) }
              : {}),
          })
          .returning<PushSubscriptionRow[]>('*');
      } else {
        [saved] = await trx('push_subscription')
          .insert({ ...fields, endpoint: input.endpoint })
          .onConflict('endpoint')
          .merge(fields)
          .returning<PushSubscriptionRow[]>('*');
      }
      // Keep the newest devices only
      const stale = await trx('push_subscription')
        .where({ user_id: userId })
        .orderBy('registered_at', 'desc')
        .offset(MAX_DEVICES_PER_MEMBER)
        .pluck('id');
      if (stale.length)
        await trx('push_subscription').whereIn('id', stale).delete();
      return saved;
    });
    return this.toResponse(row);
  }

  /** Forget this device (sign-out, or the member switched push off). Idempotent. */
  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.knex('push_subscription')
      .where({ endpoint, user_id: userId })
      .delete();
  }

  async updateCategories(
    userId: string,
    endpoint: string,
    categories: Partial<PushCategories>,
  ): Promise<PushDeviceResponse> {
    const existing = await this.own(userId, endpoint);
    const next: PushCategories = {
      ...DEFAULT_PUSH_CATEGORIES,
      ...existing.categories,
    };
    for (const key of Object.keys(
      DEFAULT_PUSH_CATEGORIES,
    ) as (keyof PushCategories)[]) {
      const value = categories[key];
      if (typeof value === 'boolean') next[key] = value;
    }
    const [row] = await this.knex('push_subscription')
      .where({ id: existing.id })
      .update({ categories: JSON.stringify(next) })
      .returning<PushSubscriptionRow[]>('*');
    return this.toResponse(row);
  }

  /** A sample push to the calling device only, from Settings › Notifications */
  async sendTest(
    userId: string,
    endpoint: string,
  ): Promise<{ delivered: boolean }> {
    const sub = await this.own(userId, endpoint);
    const delivered = await this.deliver(sub, {
      id: null,
      kind: 'TEST',
      category: 'SYSTEM',
      title: 'Notifications are on',
      body: 'This is how Bitcoin Deepa will tell you when your sats arrive.',
      url: '/dashboard',
      tag: 'test',
    });
    return { delivered };
  }

  /**
   * Every device of the member that has the category on and whose session is
   * still live. Returns how many were reached.
   */
  async sendToUser(userId: string, payload: PushPayload): Promise<number> {
    if (!this.vapid()) return 0;
    const subs = await this.liveDevices().where('p.user_id', userId);
    const targets = subs.filter((s) => this.wants(s, payload.category));
    const results = await Promise.all(
      targets.map((s) => this.deliver(s, payload)),
    );
    return results.filter(Boolean).length;
  }

  /** Devices whose registering session is still live (not revoked or expired) */
  private liveDevices() {
    const now = new Date();
    return this.knex<PushSubscriptionRow>('push_subscription as p')
      .join('user_session as s', 's.id', 'p.session_id')
      .whereNull('s.revoked_at')
      .where('s.idle_expires_at', '>', now)
      .where('s.absolute_expires_at', '>', now)
      .select<PushSubscriptionRow[]>('p.*');
  }

  private wants(
    sub: PushSubscriptionRow,
    category: NotificationCategory,
  ): boolean {
    if (category === 'SYSTEM') return true;
    return sub.categories?.[category] !== false;
  }

  /** The HTTP call to the push service; a seam for tests */
  protected async post(
    request: PushRequest,
  ): Promise<{ status: number; reason?: string | null }> {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: new Uint8Array(request.body),
      redirect: 'error',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (response.ok) return { status: response.status };
    const body = await response.text().catch(() => '');
    return { status: response.status, reason: refusalReason(body) };
  }

  private async deliver(
    sub: PushSubscriptionRow,
    payload: PushPayload,
  ): Promise<boolean> {
    const keys = this.vapid();
    if (!keys) return false;
    let status: number | null = null;
    let reason: string | null = null;
    try {
      const request = buildPushRequest(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        JSON.stringify(payload),
        keys,
        {
          ttlSeconds: TTL_SECONDS,
          urgency: payload.category === 'MONEY' ? 'high' : 'normal',
        },
      );
      const answer = await this.post(request);
      status = answer.status;
      reason = answer.reason ?? null;
      if (status >= 200 && status < 300) {
        await this.knex('push_subscription').where({ id: sub.id }).update({
          last_sent_at: this.knex.fn.now(),
          failed_at: null,
          failing_since: null,
        });
        return true;
      }
    } catch (error) {
      this.logger.warn(
        `Push to ${sub.platform} device ${sub.id} failed: ${errorMessage(error)}`,
      );
    }
    try {
      if (status !== null && isGone(status, reason)) {
        // The browser dropped the subscription (uninstalled, permission
        // revoked, expired), or it was made with another VAPID key
        await this.knex('push_subscription').where({ id: sub.id }).delete();
      } else {
        if (status !== null) {
          this.logger.warn(
            `Push to ${sub.platform} device ${sub.id} refused (HTTP ${status}${reason ? `: ${reason.slice(0, 200)}` : ''})`,
          );
        }
        await this.knex('push_subscription')
          .where({ id: sub.id })
          .update({
            failed_at: this.knex.fn.now(),
            failing_since: this.knex.raw('coalesce(failing_since, now())'),
          });
        // Nothing has got through for a week: stop retrying it on every event
        await this.knex('push_subscription')
          .where({ id: sub.id })
          .where(
            'failing_since',
            '<',
            new Date(
              Date.now() - DROP_FAILING_AFTER_DAYS * 24 * 60 * 60 * 1000,
            ),
          )
          .delete();
      }
    } catch (error) {
      this.logger.error(
        `Failed to record push failure: ${errorMessage(error)}`,
      );
    }
    return false;
  }

  private async own(
    userId: string,
    endpoint: string,
  ): Promise<PushSubscriptionRow> {
    const row = await this.knex<PushSubscriptionRow>('push_subscription')
      .where({ endpoint, user_id: userId })
      .first();
    if (!row) {
      throw new NotFoundException(
        'This device is not registered for notifications',
      );
    }
    return row;
  }

  private toResponse(row: PushSubscriptionRow): PushDeviceResponse {
    return {
      endpoint: row.endpoint,
      platform: row.platform,
      categories: { ...DEFAULT_PUSH_CATEGORIES, ...row.categories },
    };
  }
}
