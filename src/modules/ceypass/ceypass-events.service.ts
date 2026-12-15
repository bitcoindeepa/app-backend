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
 * for `bank_account.updated`.
 */
@Injectable()
export class CeyPassEventsService {
  private readonly handlers = new Map<string, CeyPassEventHandler>();

  on(type: string, handler: CeyPassEventHandler): void {
    this.handlers.set(type, handler);
  }

  handlerFor(type: string): CeyPassEventHandler | undefined {
    return this.handlers.get(type);
  }
}
