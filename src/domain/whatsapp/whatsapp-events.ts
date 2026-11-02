import { Injectable } from '@nestjs/common';
import { AppError } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';

export interface WhatsAppWebhookEvent {
  readonly kind: 'message' | 'status' | 'change';
  /** Stable across deliveries. Status transitions have distinct keys. */
  readonly eventKey: string;
  readonly businessAccountId: string;
  readonly phoneNumberId: string | null;
  readonly occurredAt: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export const WHATSAPP_EVENT_ACCEPTOR = Symbol('WHATSAPP_EVENT_ACCEPTOR');

/**
 * The seam for a future database inbox. Resolve only after the ENTIRE batch is
 * durably saved, with uniqueness enforced by storage using `eventKey`. Existing
 * events must be harmless on retries, including after a partial batch failure.
 * Background business processing belongs after acceptance, outside HTTP.
 */
export interface WhatsAppEventAcceptor {
  accept(events: readonly WhatsAppWebhookEvent[]): Promise<void>;
}

/** Never acknowledge an event while there is nowhere durable to put it. */
@Injectable()
export class UnavailableWhatsAppEventAcceptor implements WhatsAppEventAcceptor {
  async accept(_events: readonly WhatsAppWebhookEvent[]): Promise<void> {
    throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
      message:
        'WhatsApp event storage is not configured; delivery has not been accepted',
    });
  }
}
