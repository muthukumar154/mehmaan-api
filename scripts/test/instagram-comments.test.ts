import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Hotel } from '../../src/generated/prisma-mongo';
import type { InstagramCommentJobPayload } from '../../src/instagram/jobs';
import { parseInstagramWebhook } from '../../src/instagram/payload';
import { InstagramApiError } from '../../src/instagram/transport';
import { CommentReplyService } from '../../src/retail/instagram/comment-reply.service';
import { commentAsks } from '../../src/retail/instagram/comments';
import { business } from './support/flow-harness';
import { fakeCatalogue, productInput } from './support/fake-catalogue';

const ACCOUNT = '17841400000000001';

// ── Which comments are questions ───────────────────────────────────────

for (const text of [
  'Price?',
  'price pls',
  'PP',
  'Rate?',
  'DM',
  'Details please',
  'Interested',
  'XL available?',
  'Kitne ka hai?',
  'evlo?',
  'Enna vilai?',
  'Is this cotton?',
  'Red colour iruka',
  'COD available?',
  '@meena_fashions how much',
  'WhatsApp me the price',
  'Send me this post price',
  'Any offer or promotion on this?',
  'Is the link in bio?',
]) {
  void test(`comments: "${text}" is a question`, () => {
    assert.ok(commentAsks(text));
  });
}

for (const text of [
  '😍😍😍',
  'Beautiful',
  'So pretty ❤️',
  '@priya_k look at this',
  'Nice collection',
  'Wow',
  '🔥🔥',
  '',
  'Thanks',
  'SeNd mE ThIs PoSt on WhatsApp link in bio',
  'Send pic for promotion',
  'DM us to get featured 💫',
  '𝗗𝗠 𝗳𝗼𝗿 𝗽𝗿𝗼𝗺𝗼𝘁𝗶𝗼𝗻',
  'Promote it on @fashion_page',
  'Earn money daily, DM me',
  'Best price here https://spam.example',
]) {
  void test(`comments: "${text}" is left alone`, () => {
    assert.equal(commentAsks(text), null);
  });
}

// ── The webhook ────────────────────────────────────────────────────────

void test("comments: parsed from changes; the shop's own and replies are skipped", () => {
  const change = (value: Record<string, unknown>) => ({ field: 'comments', value });
  const parsed = parseInstagramWebhook({
    object: 'instagram',
    entry: [
      {
        id: ACCOUNT,
        time: 1_765_000_000,
        changes: [
          change({
            id: 'c1',
            text: 'Price?',
            from: { id: '901', username: 'priya' },
            media: { id: '1801', media_product_type: 'FEED' },
          }),
          change({ id: 'c2', text: 'Thanks!', from: { id: ACCOUNT }, media: { id: '1801' } }),
          change({
            id: 'c3',
            text: 'XL?',
            from: { id: '902' },
            media: { id: '1801' },
            parent_id: 'c1',
          }),
          change({ id: 'c4', from: { id: '903' }, media: { id: '1801' } }),
        ],
      },
    ],
  });
  assert.equal(parsed.messages.length, 0);
  assert.deepEqual(
    parsed.comments.map(({ commentId, mediaId, text, fromId, username }) => ({
      commentId,
      mediaId,
      text,
      fromId,
      username,
    })),
    [{ commentId: 'c1', mediaId: '1801', text: 'Price?', fromId: '901', username: 'priya' }],
  );
  assert.equal(parsed.ignored, 3);
});

// ── Answering ──────────────────────────────────────────────────────────

async function setup(
  options: { linked?: boolean; hidden?: boolean; refuse?: boolean; industry?: string } = {},
) {
  const base = business({ industry: options.industry ?? 'retail', name: 'Meena Fashions' });
  const shop = {
    ...base,
    status: 'active',
    channel: { ...base.channel, instagramAccountId: ACCOUNT, instagramEnabled: true },
  } as unknown as Hotel;
  const { service: products } = fakeCatalogue();
  const product = await products.create(
    shop,
    productInput({
      code: 'KUR-501',
      offerPrice: 129_900,
      active: !options.hidden,
      variants: [
        { colour: 'Mustard', size: 'M' },
        { colour: 'Mustard', size: 'L' },
      ],
    }),
  );

  const sends: Array<{ kind: string; to: string; body: string }> = [];
  const messages: Array<Record<string, unknown>> = [];
  const turns: unknown[] = [];
  const jobs: Array<{ type: string; payload: Record<string, string> }> = [];
  const gaps: string[] = [];
  const conversation = { id: 'conv1', retail: null };
  let retail: unknown = null;

  const service = new CommentReplyService(
    { findById: () => Promise.resolve(shop) } as never,
    {
      find: (_shopId: string, mediaId: string) =>
        Promise.resolve(
          options.linked !== false && mediaId === '1801'
            ? { mediaId, productId: product.id }
            : null,
        ),
    } as never,
    products,
    { instagram: () => Promise.resolve({ token: 't' }) } as never,
    {
      ensure: (input: { channelUserId: string }) => {
        assert.equal(input.channelUserId, 'igsid-901');
        return Promise.resolve(conversation);
      },
      appendTurn: (_id: string, turn: unknown) => {
        turns.push(turn);
        return Promise.resolve({});
      },
      setRetailState: (_id: string, state: unknown) => {
        retail = state;
        return Promise.resolve();
      },
    } as never,
    {
      create: (row: Record<string, unknown>) => {
        messages.push(row);
        return Promise.resolve(row);
      },
      findByProviderMessageId: (id: string) =>
        Promise.resolve(messages.find((row) => row.providerMessageId === id) ?? null),
    } as never,
    {
      record: (gap: { question: string }) => {
        gaps.push(gap.question);
        return Promise.resolve();
      },
    } as never,
    {
      enqueue: (job: { type: string; payload: Record<string, string> }) => {
        jobs.push(job);
        return Promise.resolve(job);
      },
    } as never,
    {
      privateReply: (call: { to: string }, body: string) => {
        if (options.refuse) {
          return Promise.reject(new InstagramApiError('outside window', 400, 10));
        }
        sends.push({ kind: 'private', to: call.to, body });
        return Promise.resolve({ messageId: 'mid-1', recipientId: 'igsid-901' });
      },
      replyToComment: (call: { to: string }, body: string) => {
        sends.push({ kind: 'public', to: call.to, body });
        return Promise.resolve('reply-1');
      },
    } as never,
  );
  const comment = (text: string, extra: Partial<InstagramCommentJobPayload> = {}) =>
    service.handle({
      hotelId: shop.id,
      accountId: ACCOUNT,
      commentId: 'c1',
      mediaId: '1801',
      text,
      fromId: '901',
      username: 'priya',
      receivedAt: new Date().toISOString(),
      ...extra,
    });
  return { service, comment, product, sends, messages, turns, jobs, gaps, retail: () => retail };
}

void test('comments: a question on a linked post is answered by DM, then in public', async () => {
  const run = await setup();
  assert.equal(await run.comment('Price? M available?'), 'answered');
  assert.equal(run.sends.length, 1);
  const dm = run.sends[0];
  assert.equal(dm.to, 'c1');
  assert.match(dm.body, /Blue Anarkali \(KUR-501\)/);
  assert.match(dm.body, /1,299/);
  assert.match(dm.body, /Reply here with your size/);

  // The comment and the DM start a chat about this product.
  assert.deepEqual(
    run.messages.map((row) => [row.direction, row.providerMessageId]),
    [
      ['inbound', 'comment:c1'],
      ['outbound', 'mid-1'],
    ],
  );
  assert.equal(run.turns.length, 2);
  assert.equal((run.retail() as { productId: string }).productId, run.product.id);

  // The public reply is its own job, so a failure there never resends the DM.
  assert.equal(run.jobs.length, 1);
  assert.equal(run.jobs[0].payload.text, 'Sent you a DM 😊');
  await run.service.replyInPublic(run.jobs[0].payload as never);
  assert.deepEqual(run.sends[1], { kind: 'public', to: 'c1', body: 'Sent you a DM 😊' });
  assert.doesNotMatch(run.sends[1].body, /₹/);

  // The same comment again changes nothing.
  assert.equal(await run.comment('Price? M available?'), 'already_answered');
  assert.equal(run.sends.length, 2);
});

void test('comments: the reply is in the language of the comment', async () => {
  const run = await setup();
  await run.comment('Kitne ka hai ji?');
  assert.match(run.sends[0].body, /size yahin bhejiye/);
  assert.equal(run.jobs[0].payload.text, 'Aapko DM kiya hai 😊');
});

void test('comments: praise, old comments and hotels get nothing', async () => {
  const run = await setup();
  assert.equal(await run.comment('😍😍 Beautiful'), 'not_a_question');
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000).toISOString();
  assert.equal(await run.comment('Price?', { receivedAt: old }), 'too_old');
  const hotel = await setup({ industry: 'hotel' });
  assert.equal(await hotel.comment('Price?'), 'not_a_shop');
  assert.equal(run.sends.length + hotel.sends.length, 0);
});

void test('comments: an unlinked or hidden post is left for the owner', async () => {
  const unlinked = await setup({ linked: false });
  assert.equal(await unlinked.comment('Price?'), 'told_owner');
  assert.equal(unlinked.sends.length, 0);
  assert.match(unlinked.gaps[0], /@priya commented "Price\?".*not linked/);

  const hidden = await setup({ hidden: true });
  assert.equal(await hidden.comment('Price?'), 'told_owner');
  assert.match(hidden.gaps[0], /hidden.*Show to customers/);
  assert.doesNotMatch(hidden.gaps[0], /Link the post/);
});

void test('comments: a refused private reply is not retried and the owner is told', async () => {
  const run = await setup({ refuse: true });
  assert.equal(await run.comment('Price?'), 'refused');
  assert.equal(run.jobs.length, 0);
  assert.match(run.gaps[0], /refused/);
});
