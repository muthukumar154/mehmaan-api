import {
  buildReplyPrompt,
  MAX_HISTORY_TURNS,
  normalizeLocale,
  type PromptHotel,
  type PromptTurn,
} from '../../../src/agent/prompt';
import { buildContext, type RankedChunk } from '../../../src/knowledge/retrieval.service';
import { assert, assertEqual } from '../assert';

const HOTEL: PromptHotel = {
  name: 'Test House',
  timezone: 'Asia/Kolkata',
  address: { city: 'Pune' },
  persona: {
    agentName: 'Asha',
    tone: 'warm and concise',
    greeting: null,
    signOff: null,
    defaultLocale: 'en',
    locales: ['en', 'hi'],
    useEmoji: false,
  },
  provider: { showPrices: false },
};

function chunk(id: string, title: string, content: string): RankedChunk {
  return {
    id,
    sourceId: `s-${id}`,
    sourceTitle: title,
    sourceType: 'faq',
    chunkIndex: 0,
    content,
    score: 1,
    ranks: [1, null, null],
  };
}

const NOW = new Date('2026-12-02T09:30:00.000Z');

export const promptCase = {
  name: 'prompt',
  run(): void {
    const context = buildContext(
      [
        chunk(
          'c1',
          'Dining',
          'Dining at Test House > Breakfast\nBreakfast is from 7:00 am to 10:30 am.',
        ),
        chunk(
          'c2',
          'Pets',
          'Pets and smoking > Pets\nPets are not allowed, except assistance dogs.',
        ),
      ],
      [{ id: 'o1', title: 'Pool closed', body: 'The pool is closed until 5 December.' }],
    );

    const history: PromptTurn[] = Array.from({ length: MAX_HISTORY_TURNS + 4 }, (_, index) => ({
      role: index % 2 === 0 ? 'guest' : 'agent',
      text: `turn ${index + 1}`,
    }));

    const prompt = buildReplyPrompt({
      hotel: HOTEL,
      context: context.text,
      history,
      message: 'What time is breakfast?',
      now: NOW,
    });

    // Identity and facts come from the hotel argument, never from code.
    assert(prompt.system.includes('You are Asha'), 'agent identity');
    assert(prompt.system.includes('Test House in Pune'), 'hotel name and city');
    assert(prompt.system.includes('warm and concise'), 'persona tone');
    assert(prompt.system.includes('Asia/Kolkata'), 'timezone');
    assert(prompt.system.includes('English'), 'default locale');

    // Rules that protect the guest from invented facts.
    assert(prompt.system.includes('Never invent prices'), 'no-invention rule');
    assert(prompt.system.includes('set needsHuman true'), 'handoff rule');
    assert(
      prompt.system.includes('Do not quote room availability or nightly rates'),
      'price guard when the provider hides prices',
    );
    assert(prompt.system.includes('No markdown'), 'format rule');
    assert(prompt.system.includes('Never ask for card numbers'), 'payment data rule');
    assert(!prompt.system.includes('showPrices'), 'internal field names are not leaked');

    // Output contract lists every intent exactly once.
    for (const intent of [
      'rooms',
      'rates',
      'dining',
      'amenities',
      'policy',
      'location',
      'booking',
      'smalltalk',
      'complaint',
      'other',
    ]) {
      assert(prompt.system.includes(`"${intent}"`), `intent ${intent} in contract`);
    }
    assert(prompt.system.includes('"needsHuman": false'), 'JSON contract');

    // The rendered context is passed through unchanged, notices first.
    assert(prompt.system.includes('CURRENT HOTEL NOTICES'), 'notices present');
    assert(prompt.system.includes('Pool closed'), 'notice body');
    assert(
      prompt.system.indexOf('Pool closed') < prompt.system.lastIndexOf('KNOWLEDGE BASE EXCERPTS'),
      'notices precede excerpts',
    );
    assert(prompt.system.includes('Breakfast is from 7:00 am'), 'excerpt preserved');

    // History is capped and mapped to chat roles; the new message comes last.
    assertEqual(prompt.includedHistory, MAX_HISTORY_TURNS, 'history capped');
    assertEqual(prompt.messages.length, MAX_HISTORY_TURNS + 1, 'history plus current');
    assertEqual(prompt.messages[0].content, 'turn 5', 'oldest turns dropped');
    assertEqual(prompt.messages[0].role, 'user', 'guest maps to user');
    assertEqual(prompt.messages[1].role, 'assistant', 'agent maps to assistant');
    assertEqual(prompt.messages.at(-1)?.content, 'What time is breakfast?', 'current message last');
    assert(
      !prompt.messages.some((message) => message.content === 'turn 4'),
      'oldest turns dropped',
    );
    assert(
      prompt.messages.some((message) => message.content === 'turn 12'),
      'most recent history retained',
    );

    // Staff turns are part of the conversation the guest saw.
    const withStaff = buildReplyPrompt({
      hotel: HOTEL,
      context: '',
      history: [{ role: 'staff', text: 'I have upgraded your room.' }],
      message: 'Thanks',
    });
    assertEqual(withStaff.messages[0].role, 'assistant', 'staff maps to assistant');

    // Guest name and locale hints.
    const hinglish = buildReplyPrompt({
      hotel: HOTEL,
      context: '',
      history: [],
      message: 'Breakfast kab tak hai?',
      locale: 'hinglish',
      guestName: 'Riya',
    });
    assert(hinglish.system.includes('Hinglish'), 'hinglish instruction');
    assert(hinglish.system.includes('Riya'), 'guest name');
    assert(hinglish.system.includes('NO HOTEL MATERIAL MATCHED'), 'empty context notice');

    // Unknown or unavailable locales fall back deterministically.
    assertEqual(normalizeLocale('fr', HOTEL.persona), 'en', 'unknown locale falls back');
    assertEqual(normalizeLocale(null, HOTEL.persona), 'en', 'missing locale falls back');
    assertEqual(normalizeLocale('hi', HOTEL.persona), 'hi', 'supported locale kept');
    assertEqual(normalizeLocale('hinglish', HOTEL.persona), 'hinglish', 'hinglish allowed');

    // Price visibility flips the guard, not the rest of the prompt.
    const priced = buildReplyPrompt({
      hotel: { ...HOTEL, provider: { showPrices: true } },
      context: '',
      history: [],
      message: 'Rate for the suite?',
    });
    assert(priced.system.includes('Room rates may be quoted'), 'priced guard');

    // Interactive replies are opt-in per channel, and the example must show a
    // filled choice. An empty "options": [] example makes the model copy it and
    // never propose buttons, which is invisible until a real guest asks.
    const plain = buildReplyPrompt({
      hotel: HOTEL,
      context: '',
      history: [],
      message: 'Which rooms?',
    });
    assert(!plain.system.includes('INTERACTIVE REPLIES'), 'text-only channel has no choices');
    assert(!plain.system.includes('"options"'), 'text-only contract has no options field');

    const interactive = buildReplyPrompt({
      hotel: HOTEL,
      context: '',
      history: [],
      message: 'Which rooms?',
      supportsInteractive: true,
    });
    assert(interactive.system.includes('INTERACTIVE REPLIES'), 'interactive section present');
    assert(
      interactive.system.includes('"options": [{"title":'),
      'output example shows a filled choice, not an empty array',
    );
    assert(!interactive.system.includes('HOTEL LINKS'), 'no links means no CTA rule');
    assert(
      !interactive.system.includes('The Flow collects dates'),
      'no published Flow means no Flow rule',
    );

    const withLinks = buildReplyPrompt({
      hotel: {
        ...HOTEL,
        address: { city: 'Pune', mapsUrl: 'https://maps.example/hotel' },
        contact: { website: 'https://hotel.example' },
      },
      context: '',
      history: [],
      message: 'Where are you?',
      supportsInteractive: true,
    });
    assert(withLinks.system.includes('HOTEL LINKS'), 'hotel links section');
    assert(withLinks.system.includes('https://hotel.example'), 'website offered');
    assert(withLinks.system.includes('a HOTEL LINKS url'), 'CTA rule present with links');

    const withForm = buildReplyPrompt({
      hotel: HOTEL,
      context: '',
      history: [],
      message: 'I want to book',
      supportsInteractive: true,
    });
    assert(
      withForm.system.includes('"bookingForm": true'),
      'booking form rule on interactive channels',
    );
    const noForm = buildReplyPrompt({
      hotel: HOTEL,
      context: '',
      history: [],
      message: 'I want to book',
    });
    assert(
      !noForm.system.includes('bookingForm'),
      'no booking form rule without interactive replies',
    );
  },
};
