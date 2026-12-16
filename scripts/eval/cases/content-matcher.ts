import {
  chunkCards,
  planRich,
  readContentPayload,
  type ContentPayload,
} from '../../../src/channels/rich';
import { WHATSAPP_RICH_LIMITS } from '../../../src/whatsapp/adapter';
import { buildRichPayload, WHATSAPP_CARD_BODY_MAX } from '../../../src/whatsapp/transport';
import { INSTAGRAM_RICH_LIMITS } from '../../../src/instagram/adapter';
import { instagramRichPayload } from '../../../src/instagram/transport';
import { parseInstagramWebhook } from '../../../src/instagram/payload';
import {
  matchContent,
  wordsMatch,
  type MatchCategory,
  type MatchItem,
} from '../../../src/content/matcher';
import {
  categoryReply,
  cutAtSentence,
  intentFor,
  itemReply,
  skipReason,
  slugify,
} from '../../../src/content/content.service';
import { checkUpload, safeFileName } from '../../../src/content/files';
import { assert, assertEqual } from '../assert';

/**
 * Structured content without a database: which messages the catalogue
 * answers, what each channel is sent, and the upload checks. No model.
 */

const categories: MatchCategory[] = [
  {
    id: 'cat-dining',
    slug: 'restaurants',
    name: 'Restaurants',
    description: 'Where to eat at the hotel',
  },
  { id: 'cat-spa', slug: 'spa', name: 'Spa', description: null },
  { id: 'cat-act', slug: 'activities', name: 'Activities', description: null },
];

const items: MatchItem[] = [
  {
    id: 'neem',
    categoryId: 'cat-dining',
    title: 'Neem Restaurant',
    shortDescription: 'All-day dining with Indian and continental food',
    details:
      'Neem is open 7 am to 11 pm. Pure vegetarian kitchen. Breakfast buffet 7:00 to 10:30 am.',
  },
  {
    id: 'tulsi',
    categoryId: 'cat-dining',
    title: 'Tulsi Restaurant',
    shortDescription: 'Rooftop grill and bar',
    details: 'Tulsi serves dinner from 7 pm. Live music on Saturdays.',
  },
  {
    id: 'massage',
    categoryId: 'cat-spa',
    title: 'Ayurvedic Massage',
    shortDescription: 'Traditional 60 minute abhyanga',
    details: 'Book at the front desk. Rs 2500 per session.',
  },
  {
    id: 'climb',
    categoryId: 'cat-act',
    title: 'Free Hand Climbing',
    shortDescription: 'Guided bouldering on the hotel wall',
    details: 'Ages 12 and up. Shoes provided.',
  },
  {
    id: 'cycle',
    categoryId: 'cat-act',
    title: 'Village Cycling Tour',
    shortDescription: 'Morning ride through nearby villages',
    details: 'Starts 6:30 am from the lobby.',
  },
];

const catalogue = { categories, items };

interface WaCard {
  header: { image: { link: string } };
  body: { text: string };
  action: { buttons: Array<{ quick_reply: { id: string } }> };
}

interface IgElement {
  buttons: Array<{ payload: string }>;
}
const kind = (message: string) => {
  const match = matchContent(message, catalogue);
  if (!match) return null;
  return match.kind === 'category' ? `category:${match.category.id}` : `item:${match.item.id}`;
};

export const contentMatcherCase = {
  name: 'content-matcher',
  run() {
    // ── Browse a category
    assertEqual(kind('Show me your restaurants'), 'category:cat-dining', 'browse restaurants');
    assertEqual(
      kind('what restaurants do you have?'),
      'category:cat-dining',
      'browse with question',
    );
    assertEqual(kind('restaurnts'), 'category:cat-dining', 'one typo tolerated');
    assertEqual(kind('spa'), 'category:cat-spa', 'single-word category');
    assertEqual(kind('activities dikhao'), 'category:cat-act', 'Hinglish browse');

    // ── One item
    assertEqual(kind('Tell me about Neem'), 'item:neem', 'named item');
    assertEqual(kind('neem restaurant'), 'item:neem', 'item with its category word');
    assertEqual(kind('Is Neem vegetarian?'), 'item:neem', 'attribute in the item details');
    assertEqual(kind('Tell me about Tulsi Restaurant'), 'item:tulsi', 'sibling item');
    assertEqual(kind('Neem menu please'), 'item:neem', 'menu request still finds the item');
    assert(matchContent('Neem menu please', catalogue)?.wants.document === true, 'menu wish noted');
    assert(matchContent('photos of the spa', catalogue)?.wants.photos === true, 'photo wish noted');

    // ── Guards: no card when unsure
    assertEqual(kind('Is there a war in Iran?'), null, 'off-topic does not match');
    assertEqual(kind('Is the wifi free?'), null, '"free" must not pick Free Hand Climbing');
    assertEqual(kind('restaurant timings for the pool'), null, 'mostly unrelated words');
    assertEqual(kind('Does Neem have a kids menu and parking'), null, 'leftover word not in item');
    assertEqual(
      kind('Tell me about the restaurant'),
      'category:cat-dining',
      'category word alone browses, never picks an item',
    );
    assertEqual(kind('Neem timings? And spa price?'), null, 'two questions go to the agents');
    assertEqual(
      kind('How much is the Ayurvedic massage?'),
      'item:massage',
      'price question with a price',
    );
    assertEqual(kind('How much does Neem cost?'), null, 'price question without a price');
    assertEqual(kind('hello'), null, 'greeting');
    assertEqual(kind(''), null, 'empty');

    // ── The turn gate
    assertEqual(skipReason('Book Neem for 12 Jan', null), 'booking', 'booking goes to the agents');
    assertEqual(
      skipReason('I want to talk to the manager', null),
      'escalation',
      'escalation skipped',
    );
    assertEqual(skipReason('hi', null), 'smalltalk', 'greeting skipped');
    assertEqual(
      skipReason('which restaurants are available', null),
      null,
      '"available" alone is a browse',
    );
    assertEqual(
      skipReason('2', { context: { stage: 'booking', pendingFields: ['adults'] } } as never),
      'booking_in_progress',
      'mid-booking answers stay in booking',
    );

    // ── Words and text helpers
    assert(wordsMatch('restaurants', 'restaurant'), 'plural matches');
    assert(!wordsMatch('free', 'tree'), 'short words need an exact match');
    assertEqual(slugify('Spa & Wellness'), 'spa-wellness', 'slug');
    assertEqual(intentFor('Restaurants'), 'dining', 'dining intent');
    assertEqual(intentFor('Suites'), 'rooms', 'rooms intent');
    assertEqual(intentFor('Things to do nearby'), 'location', 'location intent');
    const long = 'First sentence here. '.repeat(80);
    assert(cutAtSentence(long, 200).endsWith('.'), 'cut at a sentence');
    assert(
      itemReply({ title: 'X', shortDescription: 's', details: long }).length < 1_000,
      'item reply bounded',
    );
    const reply = categoryReply({ name: 'Restaurants' } as never, items.slice(0, 2) as never);
    assert(reply.includes('• Neem Restaurant — All-day dining'), 'category reply lists items');

    // ── Rich plans
    const card = (n: number, image = true) => ({
      id: `c${n}`,
      itemId: `i${n}`,
      title: `Item ${n}`,
      subtitle: 'Short text',
      imageUrl: image ? `https://media.example/${n}.jpg` : null,
      value: `Tell me about Item ${n}`,
    });
    const category = (count: number, image = true): ContentPayload => ({
      kind: 'category',
      categoryId: 'cat',
      categoryName: 'Activities',
      itemIds: [],
      intro: 'Here are our Activities. Tap Explore on any card for details.',
      cards: Array.from({ length: count }, (_, i) => card(i + 1, image)),
      images: [],
      document: null,
    });

    const wa = planRich(category(3), 'reply', WHATSAPP_RICH_LIMITS);
    assertEqual(wa?.messages.length, 1, 'WhatsApp: one carousel');
    assertEqual(wa?.stored?.kind, 'cards', 'card taps stored');
    assertEqual(wa?.stored?.options?.[1].value, 'Tell me about Item 2', 'tap value stored');
    // One card is not a carousel: its photo goes above the text with one button.
    const single = planRich(category(1), 'reply', WHATSAPP_RICH_LIMITS);
    const photo = single?.messages[0];
    assert(
      single?.messages.length === 1 &&
        photo?.kind === 'photoButton' &&
        photo.buttons[0].id === 'c1' &&
        photo.buttons[0].title === 'Explore' &&
        photo.body.includes('Item 1'),
      'WhatsApp: one card → photo + Explore button',
    );
    assertEqual(
      single?.stored?.options?.[0].value,
      'Tell me about Item 1',
      'single card tap stored',
    );
    assertEqual(
      planRich(category(1, false), 'reply', WHATSAPP_RICH_LIMITS),
      null,
      'a single card without a photo stays text',
    );
    assertEqual(
      planRich(category(3, false), 'reply', WHATSAPP_RICH_LIMITS),
      null,
      'cards need photos',
    );

    const many = planRich(category(18), 'reply', WHATSAPP_RICH_LIMITS);
    const sizes = many?.messages.map((message) =>
      message.kind === 'cards' ? message.cards.length : 0,
    );
    assertEqual(JSON.stringify(sizes), '[10,8]', '18 cards → 10 + 8');
    assertEqual(
      JSON.stringify(chunkCards([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 10, 2).map((b) => b.length)),
      '[9,2]',
      'no lone last card',
    );

    const first = many?.messages[0];
    assert(first?.kind === 'cards', 'first message is cards');
    if (first?.kind === 'cards') {
      const payload = buildRichPayload('9199', first) as {
        interactive: { type: string; action: { cards: WaCard[] } };
      };
      assertEqual(payload.interactive.type, 'carousel', 'WhatsApp carousel payload');
      const firstCard = payload.interactive.action.cards[0];
      assertEqual(firstCard.header.image.link, 'https://media.example/1.jpg', 'image by link');
      assertEqual(firstCard.action.buttons[0].quick_reply.id, 'c1', 'button carries the card id');
      assert(firstCard.body.text.length <= WHATSAPP_CARD_BODY_MAX, 'card body under 160');
      const longCard = buildRichPayload('9199', {
        ...first,
        cards: first.cards.slice(0, 2).map((c) => ({ ...c, subtitle: 'x'.repeat(300) })),
      }) as { interactive: { action: { cards: Array<{ body: { text: string } }> } } };
      assert(
        longCard.interactive.action.cards[0].body.text.length <= WHATSAPP_CARD_BODY_MAX,
        'long subtitle capped',
      );
    }

    const ig = planRich(category(3), 'reply', INSTAGRAM_RICH_LIMITS);
    assertEqual(ig?.messages[0].kind, 'text', 'Instagram: intro text before cards');
    const igCards = ig?.messages[1];
    if (igCards?.kind === 'cards') {
      const payload = instagramRichPayload(igCards) as {
        attachment: { payload: { template_type: string; elements: IgElement[] } };
      };
      assertEqual(payload.attachment.payload.template_type, 'generic', 'generic template');
      assertEqual(payload.attachment.payload.elements[2].buttons[0].payload, 'c3', 'postback id');
    } else {
      assert(false, 'Instagram cards planned');
    }
    assertEqual(
      planRich(category(1), 'reply', INSTAGRAM_RICH_LIMITS)?.messages.length,
      2,
      'IG allows one card',
    );

    const item: ContentPayload = {
      kind: 'item',
      categoryId: 'cat',
      categoryName: 'Restaurants',
      itemIds: ['neem'],
      intro: 'Neem',
      cards: [],
      images: [{ url: 'https://media.example/neem.jpg', caption: null }],
      document: {
        url: 'https://media.example/neem.pdf',
        filename: 'neem.pdf',
        label: 'Neem menu (PDF)',
      },
    };
    const waItem = planRich(item, 'Neem Restaurant\n\nOpen 7 am.', WHATSAPP_RICH_LIMITS);
    assertEqual(
      waItem?.messages.map((m) => m.kind).join(','),
      'image,document',
      'WhatsApp item: captioned photo, then the PDF',
    );
    const igItem = planRich(item, 'Neem Restaurant\n\nOpen 7 am.', INSTAGRAM_RICH_LIMITS);
    assertEqual(
      igItem?.messages.map((m) => m.kind).join(','),
      'image,text,link',
      'Instagram item: photo, text, menu link button',
    );
    const docPayload = buildRichPayload('9199', {
      kind: 'document',
      url: 'https://media.example/neem.pdf',
      filename: 'neem.pdf',
      caption: 'Menu',
    }) as { type: string; document: { link: string; filename: string } };
    assertEqual(docPayload.type, 'document', 'document payload');
    assertEqual(docPayload.document.filename, 'neem.pdf', 'document filename');
    assertEqual(
      planRich({ ...item, images: [], document: null }, 'x', WHATSAPP_RICH_LIMITS),
      null,
      'plain item → text path',
    );

    const stored = readContentPayload({ content: item });
    assertEqual(stored?.document?.label, 'Neem menu (PDF)', 'payload reads back');
    assertEqual(
      readContentPayload({ content: { kind: 'other' } }),
      null,
      'malformed payload ignored',
    );

    // ── Instagram card tap
    const tap = parseInstagramWebhook({
      object: 'instagram',
      entry: [
        {
          id: '1785',
          messaging: [
            {
              sender: { id: '556' },
              recipient: { id: '1785' },
              timestamp: 1_765_000_000_000,
              postback: { mid: 'mid.pb.1', title: 'Explore', payload: 'c2' },
            },
          ],
        },
      ],
    });
    assertEqual(tap.messages[0]?.choiceId, 'c2', 'postback → choice id');
    assertEqual(tap.messages[0]?.kind, 'text', 'postback read as a text turn');

    // ── Upload checks
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    const pdf = Buffer.from('%PDF-1.7\n');
    assertEqual(checkUpload(jpeg, 'image/jpeg').ok, true, 'jpeg accepted');
    assertEqual(checkUpload(png, 'image/png').ok, true, 'png accepted');
    assertEqual(checkUpload(pdf, 'application/pdf').ok, true, 'pdf accepted');
    assertEqual(checkUpload(pdf, 'image/png').ok, false, 'type mismatch refused');
    assertEqual(
      checkUpload(Buffer.from('<script>'), 'application/pdf').ok,
      false,
      'fake PDF refused',
    );
    assertEqual(checkUpload(Buffer.alloc(0), 'image/png').ok, false, 'empty refused');
    const big = Buffer.concat([jpeg, Buffer.alloc(6 * 1024 * 1024)]);
    assertEqual(checkUpload(big, 'image/jpeg').ok, false, 'photo over 5 MB refused');
    assertEqual(
      safeFileName('../../Neem Menu (2026).PDF', 'pdf'),
      'Neem-Menu-2026.pdf',
      'safe file name',
    );
    assertEqual(safeFileName(undefined, 'jpg'), 'file.jpg', 'default file name');
  },
};
