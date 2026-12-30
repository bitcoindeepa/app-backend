import { Injectable } from '@nestjs/common';

/**
 * Brings the member up to date after a CeyPass event about them; throws to
 * have it sent again. `data`: the event's ids or names (e.g. `changed`)
 */
export type CeyPassEventHandler = (
  userId: string,
  linkId: string,
  data: Record<string, string>,
) => Promise<void>;

/**
 * Who handles which CeyPass webhook event. Modules that CeyPassModule can't
 * import (they import it) register here when they start, e.g. bank accounts
 * for `bank_account.updated`. Several may handle one type: each runs, in the
 * order they registered, and the first that throws has the event sent again.
 */
@Injectable()
export class CeyPassEventsService {
  private readonly handlers = new Map<string, CeyPassEventHandler[]>();

  on(type: string, handler: CeyPassEventHandler): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }

  handlerFor(type: string): CeyPassEventHandler | undefined {
    const handlers = this.handlers.get(type);
    if (!handlers?.length) return undefined;
    return async (userId, linkId, data) => {
      for (const handler of handlers) await handler(userId, linkId, data);
    };
  }
}
