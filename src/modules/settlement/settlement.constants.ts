/**
 * Settlement attempts per payment before it waits for a human. Lives here,
 * not in transaction.service, so review-queues (which transaction.service
 * imports) can read it without an import cycle.
 */
export const MAX_SETTLEMENT_ATTEMPTS = 5;
