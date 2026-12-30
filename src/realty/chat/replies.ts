import type { ContentCard, ContentPayload } from '../../channels/rich';
import type { Lang } from '../../retail/language';
import { areaText, rupeesText } from '../units';
import type { Question, Requirement } from './parse';
import { priceOf, type Hit, type Missing, type SearchListing } from './search';

/**
 * Everything the real-estate assistant says, in English, Hinglish and
 * Tanglish. Cards and texts are made from the public listing only: the
 * owner's name and phone are not in the type, so they cannot be shown.
 */

const KIND_NAME: Record<string, string> = {
  flat: 'flat',
  house: 'house',
  villa: 'villa',
  plot: 'plot',
  commercial: 'commercial space',
};

/** "₹18,000/month" or "₹45 lakh"; null when the business wrote no price. */
export function priceText(listing: Pick<SearchListing, 'deal' | 'price' | 'rent'>): string | null {
  const price = priceOf(listing);
  if (price === null) return null;
  return listing.deal === 'rent' ? `${rupeesText(price)}/month` : rupeesText(price);
}

function sizeText(listing: SearchListing): string | null {
  if (listing.kind === 'plot' && listing.areas?.plot) return areaText(listing.areas.plot, true);
  const size = listing.areas?.builtUp ?? listing.areas?.carpet ?? listing.areas?.plot;
  return size ? areaText(size) : null;
}

export function cardSubtitle(listing: SearchListing, km: number | null = null): string {
  return [
    priceText(listing),
    listing.bhk ? `${listing.bhk} BHK` : null,
    sizeText(listing),
    listing.address.locality,
    km !== null ? `${km} km away` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Ids of the two card buttons; they carry the code, so an old card keeps its meaning. */
export function realtyChoiceId(choice: 'details' | 'call', code: string): string {
  return `rl:${choice}:${code}`;
}

/** What the customer would have typed for a card button, or null for other buttons. */
export function realtyChoiceText(id: string): string | null {
  const match = /^rl:(details|call):(.{1,40})$/.exec(id);
  if (!match) return null;
  return match[1] === 'details' ? `Details ${match[2]}` : `Call me back about ${match[2]}`;
}

export function listingCard(hit: Hit, lang: Lang): ContentCard {
  const { listing, km } = hit;
  const t = say(lang);
  return {
    id: realtyChoiceId('details', listing.code),
    itemId: listing.id,
    title: `${listing.code} · ${listing.title}`.slice(0, 80),
    subtitle: cardSubtitle(listing, km),
    imageUrl: listing.photos[0]?.url ?? null,
    value: `Details ${listing.code}`,
    buttons: [
      {
        id: realtyChoiceId('details', listing.code),
        title: t.detailsButton,
        value: `Details ${listing.code}`,
      },
      {
        id: realtyChoiceId('call', listing.code),
        title: t.callButton,
        value: `Call me back about ${listing.code}`,
      },
    ],
  };
}

export function listingCards(hits: Hit[], intro: string, lang: Lang): ContentPayload {
  return {
    kind: hits.length === 1 ? 'product' : 'category',
    categoryId: 'listings',
    categoryName: 'Listings',
    itemIds: hits.map((hit) => hit.listing.id),
    intro,
    cards: hits.map((hit) => listingCard(hit, lang)),
    images: [],
    document: null,
  };
}

/** Everything a customer may know about one listing, as chat text. */
export function detailText(listing: SearchListing, lang: Lang): string {
  const t = say(lang);
  const address = [
    listing.address.line1,
    listing.address.locality,
    listing.address.city,
    listing.address.pincode,
  ]
    .filter(Boolean)
    .join(', ');
  const lines = [
    `${listing.code} · ${listing.title}`,
    [priceText(listing), listing.deal === 'rent' ? t.forRent : t.forSale]
      .filter(Boolean)
      .join(' · '),
    listing.deposit ? `Deposit: ${rupeesText(listing.deposit)}` : null,
    listing.maintenance ? `Maintenance: ${rupeesText(listing.maintenance)}/month` : null,
    listing.bhk
      ? `${listing.bhk} BHK${listing.bathrooms ? `, ${listing.bathrooms} bath` : ''}`
      : null,
    listing.areas?.builtUp ? `Built-up: ${areaText(listing.areas.builtUp)}` : null,
    listing.areas?.carpet ? `Carpet: ${areaText(listing.areas.carpet)}` : null,
    listing.areas?.plot ? `Plot: ${areaText(listing.areas.plot, true)}` : null,
    listing.floor !== null && listing.floor !== undefined
      ? `Floor: ${listing.floor}${listing.totalFloors ? ` of ${listing.totalFloors}` : ''}`
      : null,
    listing.facing ? `Facing: ${listing.facing}` : null,
    listing.furnishing
      ? `Furnishing: ${FURNISHING[listing.furnishing] ?? listing.furnishing}`
      : null,
    listing.parking ? `Parking: ${listing.parking}` : null,
    listing.possession
      ? `Possession: ${listing.possession === 'ready' ? 'Ready to move' : listing.possession}`
      : null,
    listing.project
      ? `Project: ${listing.project}${listing.builder ? ` by ${listing.builder}` : ''}`
      : null,
    listing.approvals.length ? `Approvals: ${listing.approvals.join(', ')}` : null,
    listing.amenities.length ? `Amenities: ${listing.amenities.join(', ')}` : null,
    `Address: ${address}`,
    listing.pin ? `Map: ${listing.pin.url}` : null,
    listing.description ? `\n${listing.description}` : null,
  ];
  return lines.filter(Boolean).join('\n');
}

const FURNISHING: Record<string, string> = {
  unfurnished: 'Unfurnished',
  semi: 'Semi-furnished',
  full: 'Fully furnished',
};

/** "2 BHK flat for rent in Anna Nagar under ₹25,000". */
export function wantText(want: Requirement): string {
  const kind = want.kinds?.length ? KIND_NAME[want.kinds[0]] : 'property';
  const parts = [
    want.bhk?.length ? `${want.bhk.join('/')} BHK` : null,
    kind,
    want.deal === 'rent' ? 'for rent' : want.deal === 'sale' ? 'for sale' : null,
    want.localities?.length
      ? `in ${want.localities.join(', ')}`
      : want.near
        ? `near ${want.near}`
        : null,
    want.budgetMin !== undefined && want.budgetMax !== undefined
      ? `${rupeesText(want.budgetMin)}–${rupeesText(want.budgetMax)}`
      : want.budgetMax !== undefined
        ? `under ${rupeesText(want.budgetMax)}`
        : want.budgetMin !== undefined
          ? `above ${rupeesText(want.budgetMin)}`
          : null,
  ];
  return parts.filter(Boolean).join(' ');
}

interface Words {
  detailsButton: string;
  callButton: string;
  forRent: string;
  forSale: string;
  found: (count: number, want: string) => string;
  overBudget: string;
  more: (count: number) => string;
  ask: Record<Question, string>;
  noKind: (want: string) => string;
  noArea: (places: string, elsewhere: string) => string;
  noneNear: (place: string, km: number, closest: { locality: string; km: number } | null) => string;
  noBhk: (bhk: string, available: string) => string;
  noBudget: (from: string, rent: boolean) => string;
  noBudgetAbove: (top: string) => string;
  unknownCode: (code: string) => string;
  notAvailable: (code: string) => string;
  callbackOn: (phone: string) => string;
  askPhone: string;
  badPhone: string;
  gotPhone: (phone: string) => string;
  willCheck: (business: string) => string;
  willCheckRest: (business: string) => string;
  pinThanks: (label: string) => string;
  start: string;
  noted: string;
  anythingElse: string;
  photoSure: (code: string) => string;
  photoSimilar: string;
  photoNone: string;
  photoUnread: string;
}

const EN: Words = {
  detailsButton: 'Details',
  callButton: 'Call me back',
  forRent: 'for rent',
  forSale: 'for sale',
  found: (count, want) =>
    count === 1 ? `I found 1 match for ${want}:` : `I found ${count} matches for ${want}:`,
  overBudget: 'Marked ones are a little over your budget.',
  more: (count) => `${count} more match. Tell me more so I can narrow it down.`,
  ask: {
    deal: 'Are you looking to buy or to rent?',
    area: 'Which area are you looking in? You can also send your location pin.',
    budget: 'What is your budget?',
    kind: 'What kind of property: a flat, house, villa, plot or commercial? How many bedrooms?',
    timeline: 'When are you planning to move or buy?',
    loan: 'Will you need a home loan?',
    purpose: 'Is it for your own use or an investment?',
    phone: 'Could you share your phone number? Our team will call you with more options.',
  },
  noKind: (want) => `We don't have any ${want} available right now.`,
  noArea: (places, elsewhere) =>
    `Nothing available in ${places} right now.${elsewhere ? ` We do have options in ${elsewhere}.` : ''}`,
  noneNear: (place, km, closest) =>
    `Nothing within ${km} km of ${place} right now.${closest ? ` The closest is in ${closest.locality}, about ${closest.km} km away.` : ''}`,
  noBhk: (bhk, available) =>
    `No ${bhk} BHK available there right now.${available ? ` We have ${available} BHK.` : ''}`,
  noBudget: (from, rent) =>
    `Nothing in that budget right now. ${rent ? 'Rents there start' : 'Prices there start'} at ${from}.`,
  noBudgetAbove: (top) => `Nothing that high right now. Our listings there go up to ${top}.`,
  unknownCode: (code) => `I couldn't find a listing with the code ${code}. Could you check it?`,
  notAvailable: (code) => `${code} is no longer available. I can show you similar options.`,
  callbackOn: (phone) => `Sure! Our team will call you on ${phone} soon.`,
  askPhone: 'Sure! Please share your phone number and our team will call you.',
  badPhone: 'That does not look like a mobile number. Could you send the 10-digit number?',
  gotPhone: (phone) => `Thanks! Our team will call you on ${phone}.`,
  willCheck: (business) => `Let me check with the ${business} team and get back to you.`,
  willCheckRest: (business) => `For the rest, the ${business} team will get back to you.`,
  pinThanks: (label) => `Got your location (${label}).`,
  start: 'Tell me what you are looking for: buy or rent, the area, and your budget.',
  photoSure: (code) => `That's our listing ${code}.`,
  photoSimilar: 'I could not find that exact property, but these look similar:',
  photoNone:
    'I could not find this property in our listings. Tell me the area, budget and what you are looking for, and I will show you options.',
  photoUnread:
    'I could not open that. Send the listing code, or tell me the area and budget you are looking for.',
  noted: 'Noted, thanks!',
  anythingElse:
    'Anything else you would like to know? You can also send a listing code for details.',
};

const HINGLISH: Words = {
  ...EN,
  callButton: 'Call back karo',
  found: (count, want) => `${want} ke liye ${count} option mile:`,
  overBudget: 'Kuch options budget se thode upar hain.',
  more: (count) => `${count} aur options hain. Thoda aur batao toh filter kar doon.`,
  ask: {
    deal: 'Aapko khareedna hai ya rent pe chahiye?',
    area: 'Kaunse area mein dekh rahe ho? Location pin bhi bhej sakte ho.',
    budget: 'Aapka budget kitna hai?',
    kind: 'Kaisi property chahiye: flat, house, villa, plot ya commercial? Kitne BHK?',
    timeline: 'Kab tak shift ya khareedna hai?',
    loan: 'Home loan chahiye hoga?',
    purpose: 'Khud rehne ke liye hai ya investment?',
    phone: 'Apna phone number share karoge? Hamari team aapko call karegi.',
  },
  noKind: (want) => `Abhi ${want} available nahi hai.`,
  noArea: (places, elsewhere) =>
    `${places} mein abhi kuch available nahi hai.${elsewhere ? ` ${elsewhere} mein options hain.` : ''}`,
  noneNear: (place, km, closest) =>
    `${place} ke ${km} km ke andar abhi kuch nahi hai.${closest ? ` Sabse paas ${closest.locality} mein hai, lagbhag ${closest.km} km door.` : ''}`,
  noBhk: (bhk, available) =>
    `Wahan abhi ${bhk} BHK nahi hai.${available ? ` ${available} BHK available hai.` : ''}`,
  noBudget: (from, rent) =>
    `Is budget mein abhi kuch nahi hai. ${rent ? 'Rent' : 'Price'} ${from} se shuru hai.`,
  noBudgetAbove: (top) => `Itne upar abhi kuch nahi hai. Listings ${top} tak hain.`,
  unknownCode: (code) => `${code} code ki koi listing nahi mili. Ek baar check karoge?`,
  notAvailable: (code) => `${code} ab available nahi hai. Similar options dikha sakta hoon.`,
  callbackOn: (phone) => `Zaroor! Hamari team aapko ${phone} pe jaldi call karegi.`,
  askPhone: 'Zaroor! Apna phone number bhejo, hamari team call karegi.',
  badPhone: 'Ye mobile number nahi lag raha. 10 digit number bhejoge?',
  gotPhone: (phone) => `Thanks! Hamari team aapko ${phone} pe call karegi.`,
  willCheck: (business) => `Main ${business} team se check karke batata hoon.`,
  willCheckRest: (business) => `Baaki ke liye ${business} team aapko batayegi.`,
  pinThanks: (label) => `Aapki location mil gayi (${label}).`,
  start: 'Batao kya chahiye: khareedna ya rent, area aur budget.',
  photoSure: (code) => `Ye hamari listing ${code} hai.`,
  photoSimilar: 'Exact property nahi mili, par ye milti-julti hain:',
  photoNone:
    'Ye property hamari listings mein nahi mili. Area, budget aur kya chahiye batao, options dikhata hoon.',
  photoUnread: 'Ye khul nahi raha. Listing code bhejo, ya area aur budget batao.',
  noted: 'Noted, thanks!',
  anythingElse: 'Aur kuch jaanna hai? Details ke liye listing code bhi bhej sakte ho.',
};

const TANGLISH: Words = {
  ...EN,
  callButton: 'Call pannunga',
  found: (count, want) => `${want} ku ${count} options irukku:`,
  overBudget: 'Sila options budget-a vida konjam adhigam.',
  more: (count) => `Innum ${count} options irukku. Konjam detail sonna filter panren.`,
  ask: {
    deal: 'Vaanga paakureengala, illa vaadagaikka?',
    area: 'Endha area la paakureenga? Location pin-um anupalaam.',
    budget: 'Unga budget evlo?',
    kind: 'Enna property venum: flat, house, villa, plot illa commercial? Evlo BHK?',
    timeline: 'Eppo shift panna illa vaanga plan?',
    loan: 'Home loan venuma?',
    purpose: 'Neenga thangradhukka illa investment-ukka?',
    phone: 'Unga phone number share panreengala? Engal team call pannuvanga.',
  },
  noKind: (want) => `Ippo ${want} available illa.`,
  noArea: (places, elsewhere) =>
    `${places} la ippo edhuvum available illa.${elsewhere ? ` ${elsewhere} la options irukku.` : ''}`,
  noneNear: (place, km, closest) =>
    `${place} la irundhu ${km} km kulla ippo edhuvum illa.${closest ? ` Pakkathula ${closest.locality} la irukku, sumar ${closest.km} km.` : ''}`,
  noBhk: (bhk, available) =>
    `Anga ippo ${bhk} BHK illa.${available ? ` ${available} BHK irukku.` : ''}`,
  noBudget: (from, rent) =>
    `Indha budget la ippo edhuvum illa. ${rent ? 'Rent' : 'Price'} ${from} la irundhu start aagudhu.`,
  noBudgetAbove: (top) => `Adhukku mela ippo illa. Listings ${top} varaikkum irukku.`,
  unknownCode: (code) => `${code} code la listing illa. Oru thadava check panreengala?`,
  notAvailable: (code) => `${code} ippo available illa. Similar options kaatava?`,
  callbackOn: (phone) => `Kandippa! Engal team ${phone} ku seekiram call pannuvanga.`,
  askPhone: 'Kandippa! Unga phone number anupunga, engal team call pannuvanga.',
  badPhone: 'Idhu mobile number maadhiri illa. 10 digit number anupreengala?',
  gotPhone: (phone) => `Thanks! Engal team ${phone} ku call pannuvanga.`,
  willCheck: (business) => `${business} team kitta check panni solren.`,
  willCheckRest: (business) => `Meedhi ${business} team solluvanga.`,
  pinThanks: (label) => `Unga location kedachiduchu (${label}).`,
  start: 'Enna venum nu sollunga: vaanga illa vaadagai, area, budget.',
  photoSure: (code) => `Idhu engal listing ${code}.`,
  photoSimilar: 'Andha property kedaikala, aana idhellam adhe maadhiri irukku:',
  photoNone:
    'Indha property engal listings la illa. Area, budget, enna venum nu sollunga, options kaatren.',
  photoUnread: 'Idha open panna mudiyala. Listing code anupunga, illa area budget sollunga.',
  noted: 'Sari, note pannikitten!',
  anythingElse: 'Vera edhavadhu therinjukanuma? Details ku listing code-um anupalaam.',
};

export function say(lang: Lang): Words {
  return lang === 'hinglish' ? HINGLISH : lang === 'tanglish' ? TANGLISH : EN;
}

/** One line for a search that found nothing, with one true fact. */
export function missingText(missing: Missing, want: Requirement, lang: Lang): string {
  const t = say(lang);
  switch (missing.rule) {
    case 'kind':
      return t.noKind(wantText({ kinds: want.kinds, deal: want.deal, bhk: want.bhk }));
    case 'area':
      if (missing.radiusKm !== undefined)
        return t.noneNear(missing.places[0], missing.radiusKm, missing.closest ?? null);
      return t.noArea(missing.places.join(', '), missing.elsewhere.join(', '));
    case 'bhk':
      return t.noBhk(missing.bhk.join('/'), missing.available.join(', '));
    case 'budget': {
      const amount = missing.tooLow ? missing.to : missing.from;
      const text = missing.deal === 'rent' ? `${rupeesText(amount)}/month` : rupeesText(amount);
      return missing.tooLow ? t.noBudgetAbove(text) : t.noBudget(text, missing.deal === 'rent');
    }
  }
}
