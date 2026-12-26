import { Injectable } from '@nestjs/common';
import { ConfigService } from '../config/config.service';

export type CallAction = 'pre_accept' | 'accept' | 'reject' | 'terminate';

/**
 * WhatsApp Cloud API calling: answering and ending a call the customer
 * started (`POST /{phone-number-id}/calls`). The audio itself flows over
 * WebRTC; this only signals.
 */
@Injectable()
export class CallSignalingClient {
  constructor(private readonly config: ConfigService) {}

  async send(input: {
    token: string;
    phoneNumberId: string;
    callId: string;
    action: CallAction;
    /** Our SDP answer, for pre_accept and accept. */
    sdp?: string;
  }): Promise<void> {
    const url = `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}/${input.phoneNumberId}/calls`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${input.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        call_id: input.callId,
        action: input.action,
        ...(input.sdp ? { session: { sdp_type: 'answer', sdp: input.sdp } } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string; code?: number };
      } | null;
      throw new Error(
        `WhatsApp ${input.action} failed (${response.status}${body?.error?.code ? ` / ${body.error.code}` : ''}): ${body?.error?.message ?? 'no detail'}`,
      );
    }
  }
}
