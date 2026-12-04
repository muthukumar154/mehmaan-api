import { splitMessage } from '../../../src/channels/split';
import { buildReplyPrompt } from '../../../src/agent/prompt';
import { parseInstagramWebhook } from '../../../src/instagram/payload';
import { expiryWarning } from '../../../src/instagram/token-expiry.service';
import { assert, assertEqual } from '../assert';

/** Instagram webhook parsing, reply splitting and the length hint. No database. */

const ACCOUNT = '17841400000000001';
const GUEST = '5550001112223334';

function webhook(...events: unknown[]) {
  return {
    object: 'instagram',
    entry: [{ id: ACCOUNT, time: 1_733_000_000_000, messaging: events }],
  };
}

function event(message: Record<string, unknown>, fromBusiness = false) {
  return {
    sender: { id: fromBusiness ? ACCOUNT : GUEST },
    recipient: { id: fromBusiness ? GUEST : ACCOUNT },
    timestamp: 1_733_000_000_000,
    message: { mid: `mid.${Math.random().toString(36).slice(2)}`, ...message },
  };
}

export const instagramWebhookCase = {
  name: 'instagram-webhook',
  run(): Promise<void> {
    // ── Parsing ────────────────────────────────────────────────────────
    const parsed = parseInstagramWebhook(
      webhook(
        event({ text: 'Do you have parking?' }),
        event({ attachments: [{ type: 'image', payload: { url: 'https://x/y.jpg' } }] }),
        event({ attachments: [{ type: 'story_mention', payload: { url: 'https://x/s' } }] }),
        event({ text: 'Looks lovely!', reply_to: { story: { id: 's1', url: 'https://x/s' } } }),
        event({ text: 'Hi, this is Riya from the front desk', is_echo: true }, true),
        event({ text: 'gone', is_deleted: true }),
        event({ is_unsupported: true }),
        { sender: { id: GUEST }, recipient: { id: ACCOUNT }, timestamp: 1, read: { mid: 'm' } },
        {
          sender: { id: GUEST },
          recipient: { id: ACCOUNT },
          reaction: { mid: 'm', action: 'react' },
        },
      ),
    );

    assertEqual(parsed.messages.length, 5, 'five message events kept');
    assertEqual(parsed.ignored, 4, 'deleted, unsupported, read and reaction ignored');

    const [text, media, mention, storyReply, echo] = parsed.messages;
    assertEqual(text.kind, 'text', 'text DM');
    assertEqual(text.userId, GUEST, 'guest is the sender');
    assertEqual(text.accountId, ACCOUNT, 'routed by entry id');
    assertEqual(text.receivedAt.getTime(), 1_733_000_000_000, 'millisecond timestamps');
    assertEqual(media.kind, 'media', 'image is media');
    assertEqual(media.mediaType, 'image', 'media type kept');
    assertEqual(mention.kind, 'story', 'story mention');
    assertEqual(storyReply.kind, 'story', 'story reply, even with text');
    assertEqual(echo.kind, 'echo', 'echo flagged');
    assertEqual(echo.userId, GUEST, 'echo guest is the recipient');

    const unflaggedEcho = parseInstagramWebhook(webhook(event({ text: 'from the app' }, true)));
    assertEqual(unflaggedEcho.messages[0]?.kind, 'echo', 'business sender is an echo');

    assertEqual(
      parseInstagramWebhook({ object: 'page', entry: [] }).messages.length,
      0,
      'other objects',
    );
    assertEqual(parseInstagramWebhook(null).messages.length, 0, 'garbage body');

    // The shape Meta's dashboard "Test" button sends: entry.changes[].value.
    const changesShape = parseInstagramWebhook({
      object: 'instagram',
      entry: [
        {
          id: ACCOUNT,
          time: 1_796_307_877,
          changes: [
            {
              field: 'messages',
              value: {
                sender: { id: GUEST },
                recipient: { id: ACCOUNT },
                timestamp: '1527459824',
                message: { mid: 'random_mid', text: 'random_text' },
              },
            },
          ],
        },
      ],
    });
    assertEqual(changesShape.messages.length, 1, 'changes-shaped message parsed');
    assertEqual(changesShape.messages[0]?.kind, 'text', 'changes-shaped text DM');
    assertEqual(changesShape.messages[0]?.userId, GUEST, 'changes-shaped guest id');

    // Unified Login: same messaging[] shape; our own sends echo with the Meta app id.
    const META_APP_ID = '2210160166477951';
    const unified = parseInstagramWebhook(
      webhook(
        event({ text: 'Is breakfast included?' }),
        event({ text: 'Yes, from 7 to 10.', is_echo: true, app_id: Number(META_APP_ID) }, true),
      ),
    );
    assertEqual(unified.messages[0]?.kind, 'text', 'unified DM parsed');
    assertEqual(unified.messages[1]?.kind, 'echo', 'unified echo parsed');
    assertEqual(unified.messages[1]?.appId, META_APP_ID, 'numeric app_id read as the Meta app id');

    // ── Token expiry warning ───────────────────────────────────────────
    const now = Date.UTC(2026, 11, 3);
    const day = 24 * 60 * 60 * 1_000;
    const info = (over: Partial<Parameters<typeof expiryWarning>[0]>) => ({
      valid: true,
      expiresAt: null,
      neverExpires: true,
      scopes: [],
      error: null,
      ...over,
    });
    assertEqual(expiryWarning(info({}), now), null, 'never-expiring token is fine');
    assertEqual(
      expiryWarning(info({ neverExpires: false, expiresAt: new Date(now + 30 * day) }), now),
      null,
      '30 days left is fine',
    );
    assert(
      expiryWarning(
        info({ neverExpires: false, expiresAt: new Date(now + 3 * day) }),
        now,
      )?.includes('3 days left') === true,
      '3 days left warns',
    );
    assert(
      expiryWarning(info({ valid: false, error: 'Session expired' }), now)?.includes(
        'Session expired',
      ) === true,
      'invalid token warns with the reason',
    );

    // ── Splitting ──────────────────────────────────────────────────────
    assertEqual(splitMessage('short', 1000).length, 1, 'short stays whole');

    const paragraph = 'The pool is open from seven to nine. '.repeat(12).trim();
    const long = [paragraph, paragraph, paragraph, paragraph, paragraph, paragraph].join('\n\n');
    const parts = splitMessage(long, 1000);
    assert(long.length > 2_500, 'fixture is long');
    assert(parts.length === 3, `split into three parts (${parts.length})`);
    assert(
      parts.every((part) => part.length <= 1000),
      'every part within the limit',
    );
    assertEqual(parts.join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' '), 'no text lost');
    assertEqual(splitMessage(long, 1000).join('|'), parts.join('|'), 'deterministic');

    const sentences = 'Breakfast is included. '.repeat(80).trim();
    assert(
      splitMessage(sentences, 1000).every((part) => part.endsWith('.')),
      'sentence boundaries preferred',
    );
    const url = `https://example.com/${'a'.repeat(2_100)}`;
    assert(
      splitMessage(url, 1000).every((part) => part.length <= 1000),
      'unbreakable text is hard-cut',
    );

    // ── Length hint ────────────────────────────────────────────────────
    const hotel = {
      name: 'Eval',
      timezone: 'Asia/Kolkata',
      persona: {
        agentName: 'Asha',
        tone: 'warm',
        defaultLocale: 'en',
        locales: ['en'],
        useEmoji: false,
      },
      provider: { showPrices: false },
    };
    const withHint = buildReplyPrompt({
      hotel,
      context: '',
      history: [],
      message: 'hi',
      maxReplyChars: 800,
    });
    const without = buildReplyPrompt({ hotel, context: '', history: [], message: 'hi' });
    assert(withHint.system.includes('under 800 characters'), 'Instagram prompt has the hint');
    assert(!without.system.includes('characters;'), 'default prompt unchanged');

    console.log('  parsing, echoes, stories, splitting and length hint verified');
    return Promise.resolve();
  },
};
