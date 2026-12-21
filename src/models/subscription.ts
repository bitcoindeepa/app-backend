export enum PaymentProcessor {
  PAYHERE = 'PAYHERE',
  CEYPAY = 'CEYPAY',
}

export interface Subscription {
  payhere_sub_id: string; // Primary key
  payhere_order_id?: string | null; // PayHere order_id the subscription was created with
  user_id: string;
  /** The wallet its sats go to (member_wallet; null = the member's own) */
  wallet_id?: string | null;
  package_id: string;
  is_active: boolean;
  payment_processor: PaymentProcessor;
  /** When the plan was turned off (null while active, and for plans ended before this was recorded) */
  ended_at?: Date | null;
  ended_reason?: SubscriptionEndReason | null;
  /** The plan that replaced this one in a plan switch */
  replaced_by_payhere_sub_id?: string | null;
  /** When PayHere confirmed it stopped billing this plan */
  payhere_cancelled_at?: Date | null;
  created_at?: Date;
  updated_at?: Date;
}

/**
 * Why a plan ended. SWITCHED and DUPLICATE are ended by us after the member
 * paid another checkout, so PayHere has to be told to stop billing them.
 */
export type SubscriptionEndReason =
  | 'SWITCHED'
  | 'DUPLICATE'
  | 'CANCELLED_BY_MEMBER'
  | 'STOPPED_BY_PAYHERE';

export interface SubscriptionDetails {
  payhere_sub_id: string;
  user_id: string;
  package_id: string;
  is_active: boolean;
  payment_processor: PaymentProcessor;
  /** The wallet the plan is bound to (member_wallet.id); null for old rows */
  wallet_id: string | null;
  created_at?: Date;
  updated_at?: Date;
  subscription_start_date: Date;
  dca_price: number;
  next_billing_date: Date;
  package_name: string;
  frequency: 'weekly' | 'monthly';
  /**
   * When this plan last paid out (its latest successful charge), whichever
   * wallet the request works with; null before the first one
   */
  last_reward_at: Date | null;
}
