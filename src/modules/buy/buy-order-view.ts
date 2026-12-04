import { toApiNumber } from '../../common/money';
import type { Status } from '../transaction/transaction.service';

export type BuyOrderStatus = 'AWAITING_PAYMENT' | Status;

/** A one-time buy as the app sees it (`GET /buy/orders/:id`, pending history items) */
export interface BuyOrderView {
  order_id: string;
  amount_lkr: number;
  currency: string;
  created_at: Date;
  /** AWAITING_PAYMENT until PayHere notifies us */
  status: BuyOrderStatus;
  payhere_pay_id: string | null;
  satoshis: number | null;
  settled: boolean;
  /** Paid, but held for a manual check before the sats are sent */
  held: boolean;
  /** A held buy we refunded in PayHere instead: its sats are never sent */
  refunded: boolean;
  /** Until then the checkout can be paid */
  expires_at: Date;
}

/** The buy_order columns a view is built from */
export interface PendingBuyOrderRow {
  order_id: string;
  amount: string;
  currency: string;
  created_at: Date;
  expires_at: Date;
}

/** The view of an order no payment has been recorded for yet. */
export function unpaidBuyOrderView(order: PendingBuyOrderRow): BuyOrderView {
  return {
    order_id: order.order_id,
    amount_lkr: toApiNumber(order.amount), // API serialization
    currency: order.currency,
    created_at: order.created_at,
    status: 'AWAITING_PAYMENT',
    payhere_pay_id: null,
    satoshis: null,
    settled: false,
    held: false,
    refunded: false,
    expires_at: order.expires_at,
  };
}
