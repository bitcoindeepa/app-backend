/**
 * MONEY: buys, DCA purchases, sales. ACCOUNT: identity verification, payout
 * bank accounts. SYSTEM: announcements and the test push; always delivered
 * to a subscribed device (the member turns push off to stop them).
 */
export type NotificationCategory = 'MONEY' | 'ACCOUNT' | 'SYSTEM';

/** Per-device switches; SYSTEM has none */
export type PushCategories = Record<
  Exclude<NotificationCategory, 'SYSTEM'>,
  boolean
>;

export const DEFAULT_PUSH_CATEGORIES: PushCategories = {
  MONEY: true,
  ACCOUNT: true,
};

export const PUSH_PLATFORMS = [
  'ios_pwa',
  'android',
  'desktop',
  'browser',
] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

export interface PushSubscriptionRow {
  id: string;
  user_id: string;
  /** The session that last registered the device; pushes need it live */
  session_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  platform: PushPlatform;
  user_agent: string | null;
  categories: Partial<PushCategories> | null;
  registered_at: Date;
  last_sent_at: Date | null;
  failed_at: Date | null;
  failing_since: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface NotificationRow {
  id: string;
  user_id: string;
  kind: string;
  category: NotificationCategory;
  source_id: string;
  title: string;
  body: string;
  url: string;
  read_at: Date | null;
  created_at: Date;
}

/** What the service worker receives; it shows title/body and opens url on tap */
export interface PushPayload {
  /** notification id, so a tap can mark it read (null for the test push) */
  id: string | null;
  kind: string;
  category: NotificationCategory;
  title: string;
  body: string;
  /** App path, resolved against the app's own origin by the service worker */
  url: string;
  /** Notifications with the same tag replace each other (one per payment, order, ...) */
  tag: string;
}
