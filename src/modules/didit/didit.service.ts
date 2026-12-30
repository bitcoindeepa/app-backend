import { Injectable, Logger, HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreateSessionResponse } from './dto/create-session.dto';
import { DiditStatusType } from '../user/enums/kyc-status.enum';
import { verifiedNameFrom } from './verified-name.util';
import { documentExpiryFrom } from './document-expiry.util';
import { DIDIT_TIMEOUT_MS, isTimeoutError } from '../../common/http-timeout';

export interface DiditSession {
  status: DiditStatusType | null;
  url: string | null;
  /** Name read from the member's ID, once Didit has one */
  verifiedName: string | null;
  /** When the verified ID document expires (YYYY-MM-DD), once Didit has read it */
  documentExpiresOn: string | null;
}

/** Minting a share token failed. `status` 0 = no answer */
export class DiditShareError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DiditShareError';
  }
}

@Injectable()
export class DiditService {
  private readonly logger = new Logger(DiditService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly workflowId: string;
  private readonly redirectUrl: string;

  constructor(private configService: ConfigService) {
    this.apiKey = this.configService.get<string>('DIDIT_API_KEY') || '';
    this.redirectUrl =
      this.configService.get<string>('DIDIT_REDIRECT_URL') || '';
    this.baseUrl =
      this.configService.get<string>('DIDIT_BASE_URL') ||
      'https://verification.didit.me';

    this.workflowId = this.configService.get<string>('DIDIT_WORKFLOW_ID') || '';

    if (!this.apiKey || !this.workflowId) {
      this.logger.warn(
        'DIDIT_API_KEY or DIDIT_WORKFLOW_ID not configured - KYC functionality will be disabled',
      );
    }
  }

  async createVerificationSession(
    userId: string,
  ): Promise<CreateSessionResponse> {
    if (!this.apiKey || !this.workflowId) {
      throw new HttpException(
        'Didit API not configured',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const payload = {
      workflow_id: this.workflowId,
      vendor_data: userId,
      callback: this.redirectUrl,
    };

    try {
      const response = await fetch(`${this.baseUrl}/v3/session/`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(DIDIT_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Failed to create Didit session: ${response.status} ${errorText}`,
        );
        throw new HttpException(
          `Failed to create verification session: ${response.statusText}`,
          response.status,
        );
      }

      const result = await response.json();
      this.logger.log(
        `Created Didit session ${result.session_id} for user ${userId}`,
      );

      return result;
    } catch (error) {
      this.logger.error(
        `Error creating Didit session for user ${userId}:`,
        error,
      );
      if (error instanceof HttpException) {
        throw error;
      }
      if (isTimeoutError(error)) throw this.unavailable();
      throw new HttpException(
        'Failed to create verification session',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /** Status, resume URL, verified name and document expiry of a session, or null if Didit doesn't know it. */
  async getSession(sessionId: string): Promise<DiditSession | null> {
    const result = await this.getDecision(sessionId);
    if (!result) return null;
    return {
      status: (result.status as DiditStatusType | undefined) ?? null,
      url:
        (result.session_url as string | undefined) ??
        (result.url as string | undefined) ??
        null,
      verifiedName: verifiedNameFrom(result),
      documentExpiresOn: documentExpiryFrom(result),
    };
  }

  /**
   * The raw decision of a session (GET /v3/session/{id}/decision/), or null
   * if Didit doesn't know it. Holds the ID details (`id_verifications[]`).
   */
  async getDecision(
    sessionId: string,
  ): Promise<Record<string, unknown> | null> {
    if (!this.apiKey) {
      throw new HttpException(
        'Didit API not configured',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    try {
      const response = await fetch(
        `${this.baseUrl}/v3/session/${sessionId}/decision/`,
        {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'x-api-key': this.apiKey,
          },
          signal: AbortSignal.timeout(DIDIT_TIMEOUT_MS),
        },
      );

      if (response.status === 404) {
        this.logger.warn(`Didit session ${sessionId} not found`);
        return null;
      }
      if (!response.ok) {
        const errorText = await response.text();
        this.logger.error(
          `Failed to get Didit session ${sessionId}: ${response.status} ${errorText}`,
        );
        throw new HttpException(
          `Failed to get session: ${response.statusText}`,
          response.status,
        );
      }

      return (await response.json()) as Record<string, unknown>;
    } catch (error) {
      this.logger.error(`Error getting Didit session ${sessionId}:`, error);
      if (error instanceof HttpException) {
        throw error;
      }
      if (isTimeoutError(error)) throw this.unavailable();
      throw new HttpException(
        'Failed to get session',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Reusable KYC: a share token for a finished session, for another Didit
   * application (`POST /v3/session/{id}/share/`; CeyPass redeems it with its
   * own key). The token is a credential: never store or log it. Throws a
   * DiditShareError: `status` 0 = no answer, 503 = not configured.
   * Not tried against the real API yet: dry run on dev first.
   */
  async createShareToken(
    sessionId: string,
    forApplicationId: string,
    ttlSeconds = 600,
  ): Promise<string> {
    if (!this.apiKey) {
      throw new DiditShareError(503, 'Didit API not configured');
    }
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/v3/session/${encodeURIComponent(sessionId)}/share/`,
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-api-key': this.apiKey,
          },
          body: JSON.stringify({
            for_application_id: forApplicationId,
            ttl_in_seconds: ttlSeconds,
          }),
          signal: AbortSignal.timeout(DIDIT_TIMEOUT_MS),
        },
      );
    } catch (error) {
      throw new DiditShareError(
        0,
        isTimeoutError(error)
          ? 'Didit did not answer in time'
          : 'Could not reach Didit',
      );
    }
    const body = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!response.ok) {
      const detail = typeof body.detail === 'string' ? `: ${body.detail}` : '';
      throw new DiditShareError(
        response.status,
        `Didit refused to share session ${sessionId} (${response.status})${detail}`,
      );
    }
    if (typeof body.share_token !== 'string' || !body.share_token) {
      throw new DiditShareError(502, 'Didit answered without a share token');
    }
    return body.share_token;
  }

  /** Didit didn't answer within DIDIT_TIMEOUT_MS. */
  private unavailable(): HttpException {
    return new HttpException(
      'Identity verification is not responding. Please try again shortly.',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}
