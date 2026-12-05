import { createHmac } from 'node:crypto';
import { parseWhatsappWebhook } from '../../../src/whatsapp/payload';
import {
  expectedSignature,
  verifyHandshakeToken,
  verifyMetaSignature,
} from '../../../src/whatsapp/signature';
import { whatsappStatusEventId } from '../../../src/whatsapp/jobs';
import { isOptOut } from '../../../src/whatsapp/opt-out';
import { normalizeQuestion } from '../../../src/common/text.util';
import { assert, assertEqual } from '../assert';

/**
 * Pure WhatsApp channel behaviour: signing, parsing, idempotency keys and
 * intent-ish text classification. No database, no network, no model — these
 * are the parts that must never vary between environments.
 */

const BODY = JSON.stringify({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba-1',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '919999999999', phone_number_id: 'pnid-1' },
            contacts: [{ profile: { name: 'Riya' }, wa_id: '919812345678' }],
            messages: [
              {
                from: '919812345678',
                id: 'wamid.text',
                timestamp: '1764745200',
                type: 'text',
                text: { body: 'What time is breakfast?' },
              },
              {
                from: '919812345678',
                id: 'wamid.button',
                timestamp: '1764745201',
                type: 'button',
                button: { text: 'Yes, book it', payload: 'book' },
              },
              {
                from: '919812345678',
                id: 'wamid.list',
                timestamp: '1764745202',
                type: 'interactive',
                context: { id: 'wamid.out.buttons' },
                interactive: {
                  type: 'list_reply',
                  list_reply: { id: 'deluxe', title: 'Deluxe room' },
                },
              },
              {
                from: '919812345678',
                id: 'wamid.flow',
                timestamp: '1764745205',
                type: 'interactive',
                context: { id: 'wamid.out.flow' },
                interactive: {
                  type: 'nfm_reply',
                  nfm_reply: {
                    name: 'flow',
                    body: 'Sent',
                    response_json:
                      '{"check_in":"2027-01-12","check_out":"2027-01-14","adults":"2","rooms":1,"room_type":"Deluxe Room"}',
                  },
                },
              },
              {
                from: '919812345678',
                id: 'wamid.image',
                timestamp: '1764745203',
                type: 'image',
                image: { id: 'media-1', mime_type: 'image/jpeg' },
              },
              {
                from: '919812345678',
                id: 'wamid.reaction',
                timestamp: '1764745204',
                type: 'reaction',
                reaction: { emoji: '👍', message_id: 'wamid.text' },
              },
            ],
            statuses: [
              {
                id: 'wamid.out',
                status: 'delivered',
                timestamp: '1764745300',
                recipient_id: '919812345678',
              },
            ],
          },
        },
      ],
    },
  ],
});

export const whatsappWebhookCase = {
  name: 'whatsapp-webhook',
  run(): void {
    // ── Signature ───────────────────────────────────────────────────────
    const secret = 'app-secret-for-eval';
    const raw = Buffer.from(BODY, 'utf8');
    const signature = expectedSignature(raw, secret);

    assertEqual(
      signature,
      `sha256=${createHmac('sha256', secret).update(BODY).digest('hex')}`,
      'signature matches an independent HMAC',
    );
    assert(
      verifyMetaSignature({ rawBody: raw, header: signature, appSecret: secret }),
      'valid signature accepted',
    );
    assert(
      !verifyMetaSignature({
        rawBody: Buffer.from(`${BODY} `, 'utf8'),
        header: signature,
        appSecret: secret,
      }),
      'tampered body rejected',
    );
    assert(
      !verifyMetaSignature({ rawBody: raw, header: signature, appSecret: 'wrong' }),
      'wrong secret rejected',
    );
    assert(
      !verifyMetaSignature({ rawBody: raw, header: undefined, appSecret: secret }),
      'missing header rejected',
    );

    // ── Handshake ───────────────────────────────────────────────────────
    assert(verifyHandshakeToken('token', 'token'), 'handshake token accepted');
    assert(!verifyHandshakeToken('token', 'other'), 'wrong handshake token rejected');
    assert(!verifyHandshakeToken(undefined, 'token'), 'missing handshake token rejected');

    // ── Payload normalisation ───────────────────────────────────────────
    const parsed = parseWhatsappWebhook(JSON.parse(BODY));
    assertEqual(parsed.wabaId, 'waba-1', 'waba id extracted');
    assertEqual(parsed.messages.length, 5, 'text, button, list, flow and media parsed');
    assertEqual(parsed.ignored, 1, 'reaction ignored');
    assertEqual(parsed.statuses.length, 1, 'status parsed');

    const [text, button, list, flow, media] = parsed.messages;
    assertEqual(text.phoneNumberId, 'pnid-1', 'receiving number id');
    assertEqual(text.waId, '919812345678', 'guest id');
    assertEqual(text.kind, 'text', 'text kind');
    assertEqual(text.text, 'What time is breakfast?', 'text body');
    assertEqual(text.contactName, 'Riya', 'contact name');
    assertEqual(text.replyToProviderMessageId, null, 'text has no reply context');
    assertEqual(
      text.receivedAt.toISOString(),
      new Date(1764745200_000).toISOString(),
      'timestamp in seconds',
    );

    assertEqual(button.kind, 'text', 'quick reply is text');
    assertEqual(button.text, 'Yes, book it', 'quick reply title used');
    assertEqual(button.choiceId, 'book', 'quick reply payload kept');
    assertEqual(list.kind, 'text', 'list reply is text');
    assertEqual(list.text, 'Deluxe room', 'list reply title used');
    assertEqual(list.choiceId, 'deluxe', 'list reply id kept');
    assertEqual(list.replyToProviderMessageId, 'wamid.out.buttons', 'reply context kept');
    assertEqual(flow.kind, 'flow', 'flow response is a flow');
    assertEqual(flow.text, null, 'flow response has no free text');
    assertEqual(flow.flowResponse?.check_in, '2027-01-12', 'flow response parsed');
    assertEqual(flow.flowResponse?.room_type, 'Deluxe Room', 'flow room type parsed');
    assert(flow.flowResponseRaw?.includes('check_out'), 'raw flow response kept');
    assertEqual(media.kind, 'media', 'image is media');
    assertEqual(media.mediaType, 'image', 'media type kept');
    assertEqual(media.mediaId, 'media-1', 'media id kept');
    assertEqual(media.text, null, 'media has no text');

    const [status] = parsed.statuses;
    assertEqual(status.status, 'delivered', 'status value');
    assertEqual(status.phoneNumberId, 'pnid-1', 'status carries the receiving number');
    assertEqual(
      whatsappStatusEventId(status),
      `status:wamid.out:delivered:${new Date(1764745300_000).getTime()}`,
      'status event id scheme',
    );

    assertEqual(
      parseWhatsappWebhook({ object: 'page' }).messages.length,
      0,
      'other objects ignored',
    );
    assertEqual(parseWhatsappWebhook(null).messages.length, 0, 'null payload tolerated');

    // ── Text classification ─────────────────────────────────────────────
    assert(isOptOut('STOP'), 'STOP opts out');
    assert(isOptOut('please stop messaging me'), 'natural opt-out detected');
    assert(isOptOut('mujhe message mat bhejo'), 'Hinglish opt-out detected');
    assert(!isOptOut('stop the booking process'), 'booking language is not opt-out');
    assert(!isOptOut('what time is check in'), 'normal question is not opt-out');

    assertEqual(normalizeQuestion('Is parking free?'), 'is parking free', 'normalisation');
    assertEqual(
      normalizeQuestion('  IS   Parking  FREE?! '),
      'is parking free',
      'same question normalises identically',
    );

    console.log('  signature, parsing, event ids and opt-out all verified');
  },
};
