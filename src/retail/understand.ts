import { isGreeting } from '../common/intents';
import { phrase } from './product-match';
import { normaliseSize } from './products/product-types';

/**
 * What a customer's message asks for, read with word lists in English,
 * Hinglish and Tanglish. No model: the same message always means the same
 * thing, and anything not recognised is left in `unknown` for the knowledge
 * base instead of being guessed at. Pure.
 */

export type HandoffReason =
  'customer_asked' | 'payment' | 'order_problem' | 'complaint' | 'bulk_order' | 'wants_to_order';

export interface Measurement {
  part: 'bust' | 'waist' | 'hip';
  /** As the customer said it: a man's chest is measured like a bust. */
  word: string;
  inches: number;
}

export interface Understood {
  handoff: HandoffReason | null;
  greeting: boolean;
  /** "ok", "thanks", "I'll think about it": nothing to answer. */
  closing: boolean;
  bargaining: boolean;
  /** The most they want to pay, in rupees. */
  budget: number | null;
  /** Shipping, COD, exchange, address…: the shop's own information. */
  policy: boolean;
  /** Only asks about the shop: nothing went wrong, so nobody has to step in. */
  shopQuestion: boolean;
  price: boolean;
  /** Price words, even next to a question about the shop ("evlo? COD irukka?"). */
  mentionsPrice: boolean;
  stock: boolean;
  sizes: boolean;
  colours: boolean;
  photos: boolean;
  size: string | null;
  colour: string | null;
  measurement: Measurement | null;
  /** Names a kind of product ("kurti", "saree"). */
  productWord: boolean;
  /** What it is for, as the shop's occasion options name it: "Wedding". A reception is two. */
  occasions: string[];
  /** The size was said in words ("small"), which may not be about size at all ("small bag"). */
  sizeInWords: boolean;
  /** Words no rule recognised. */
  unknown: string[];
}

const COLOURS: Record<string, string> = {
  ...Object.fromEntries(
    (
      'red blue green yellow pink black white orange purple violet brown grey maroon navy cream beige gold golden ' +
      'silver peach lavender mustard teal turquoise magenta wine rust olive mint coral ivory khaki'
    )
      .split(' ')
      .map((colour) => [colour, colour]),
  ),
  gray: 'grey',
  lal: 'red',
  laal: 'red',
  neela: 'blue',
  neeli: 'blue',
  hara: 'green',
  hari: 'green',
  peela: 'yellow',
  peeli: 'yellow',
  gulabi: 'pink',
  kala: 'black',
  kali: 'black',
  safed: 'white',
  sivappu: 'red',
  neelam: 'blue',
  pachai: 'green',
  manjal: 'yellow',
  karuppu: 'black',
  vellai: 'white',
};

const PRODUCT_WORDS =
  'kurti kurtis kurta kurtas saree sarees sari saris lehenga lehengas lehnga gown gowns dress dresses top tops shirt ' +
  'shirts tshirt jeans anarkali anarkalis skirt skirts suit suits blouse blouses dupatta coord set sets piece pieces ' +
  'item items product products model design designs collection ' +
  'salwar salwars churidar churidars palazzo palazzos legging leggings pant pants trouser trousers jean tshirts ' +
  'dupattas shawl shawls nighty nighties nightwear nightdress pyjama pyjamas pajama pajamas ' +
  'veshti veshtis vesti dhoti dhotis mundu frock frocks pavadai ' +
  'jewellery jewelry earring earrings jhumka jhumkas necklace necklaces bangle bangles valayal bracelet bracelets ' +
  'anklet anklets kolusu ring rings bag bags handbag handbags purse purses clutch wallet wallets ' +
  'footwear shoe shoes sandal sandals chappal chappals slipper slippers heels jutti juttis';

const INTENT_WORDS =
  'price prices cost rate rates rs rupees inr much many kitna kitne kitni evlo evalo evvalavu vilai amount ' +
  'available availability stock left size sizes colour colours color colors colur rang photo photos pic pics picture ' +
  'pictures image images code details detail year years yr yrs saal month months mahine vayasu iruka irukka iruku irukku irukuma irukum milega milegi kidaikuma ' +
  'kidaikkuma bust chest waist hip hips inch inches fit fits correct free extra large medium small';

/** What a product is for, read into the shop's occasion options. */
const OCCASIONS: Array<[RegExp, string]> = [
  [
    /\b(weddings?|marriages?|kalyanam|kalyaanam|kalyanathuku|shaadi|shadi|vivah|reception|engagement|nichayathartham|muhurtham|bridal|bride)\b/,
    'Wedding',
  ],
  [/\b(party|parties|partywear|birthday|cocktail|sangeet|reception)\b/, 'Party'],
  [
    /\b(festivals?|festive|diwali|deepavali|pongal|eid|navratri|navaratri|onam|pooja|puja|functions?)\b/,
    'Festive',
  ],
  [/\b(office|formal|formals|interview)\b/, 'Office'],
  [/\b(daily|everyday|casual|casuals|college)\b/, 'Daily wear'],
];

/** Words of someone shopping without naming a product. */
const SHOPPING_WORDS =
  'wear wears outfit outfits something anything suggest suggestion suggestions recommend options collection ' +
  'gift gifts present latest arrivals kuch edhavadhu ethavathu mom mother wife husband dad father appa amma ' +
  'occasion function functions ' +
  OCCASIONS.map(([pattern]) => pattern.source.replace(/\\b|[()?]/g, '').replace(/\|/g, ' ')).join(
    ' ',
  );

/** Filler in the three languages. Everything here says nothing on its own. */
const FILLER =
  'a an the is are was be it its this that these those there one ones what which how do does did you your u ur can ' +
  'could would will shall have has had i im me my we us for in on of to at and or but with from any some please pls ' +
  'plz want need looking show tell send give get know about still now today also just only ok okay hi hello hey hii ' +
  'sir madam mam maam dear bro sis yes no not new same like buy ' +
  'hai hain kya ka ki ke ko mein main me se aur ya bhi toh to na ji haan nahi nahin hoga hogi chahiye mujhe muje ' +
  'batao bataiye bata bataye dikhao dikhaiye bhejo bhejiye do dijiye kaunsa kaunsi konsa wala wali wale yeh ye woh wo ' +
  'iska iski iske isme is us uska mera meri bhaiya bhai didi bhabhi aap apke aapke pas paas abhi sab koi lena ' +
  'akka anna pa ma ah aa la ku than dhan dhaan indha intha andha antha adhu athu idhu ithu edhu enna venum venam ' +
  'enaku enakku sollunga solunga anupunga anuppunga kaattunga kattunga kaatunga illa illaya irundha oru konjam konja ' +
  'varum varuma enoda unga ungal ungakitta kitta appo ippo romba nalla podunga';

const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));
const KNOWN = new Set([
  ...words(PRODUCT_WORDS),
  ...words(INTENT_WORDS),
  ...words(FILLER),
  ...[...words(SHOPPING_WORDS)].map((word) => word.replace(/s$/, '')),
  ...words(SHOPPING_WORDS),
  ...Object.keys(COLOURS),
]);
const PRODUCT_WORD_SET = words(PRODUCT_WORDS.replace(/\b(sets?|pieces?)\b/g, ''));

/** Words that say nothing about which kind of product is meant. */
const ANY_PRODUCT = words(
  'set sets piece pieces item items product products model design designs collection',
);

/** "kurti", "shoes": names a kind of product. */
export const isProductNoun = (word: string) => PRODUCT_WORD_SET.has(word) && !ANY_PRODUCT.has(word);

export const isKnownWord = (word: string) => KNOWN.has(word);

/** Words worth reading through a typing mistake. */
const OFTEN_MISTYPED =
  'price prices colour colours color colors photo photos available discount'.split(' ');
/** Real words one letter away from those: a "prince cut" blouse has no price. */
const NOT_A_TYPO = words('prince prime pride');

/** One letter wrong, missing, added, or two swapped. */
function oneSlip(a: string, b: string): boolean {
  let start = 0;
  while (start < a.length && a[start] === b[start]) start += 1;
  const [restA, restB] = [a.slice(start), b.slice(start)];
  return (
    restA.slice(1) === restB.slice(1) ||
    restA.slice(1) === restB ||
    restA === restB.slice(1) ||
    (restA.length > 1 && restA[1] + restA[0] + restA.slice(2) === restB)
  );
}

/** "prise" is "price". The first letter is nearly always right. */
function corrected(word: string, own: Set<string>): string {
  if (word.length < 4 || KNOWN.has(word) || NOT_A_TYPO.has(word) || own.has(word)) return word;
  return OFTEN_MISTYPED.find((right) => right[0] === word[0] && oneSlip(word, right)) ?? word;
}

const BULK_FROM = 5;

const RULES = {
  customer_asked:
    /\b(talk|speak|connect|baat|pesanum|pesa|chat) (to|with|me to|kar\w*|pann\w*)? ?(the |a |your |real )*(shop|owner|human|person|someone|staff|agent|manager|seller)\b|\b(owner|shop|manager|staff) (se|kitta|ko|oda) (baat|pesanum|pesa|call|connect)|\breal (person|human)\b|\bcall (me|pannunga|karo|kijiye)\b|\bare you (a )?(bot|robot|human)\b/,
  payment:
    /\b(i|ive|have|already|just) (have )?(already )?(paid|transferred)\b|\bpaid (already|now|today|the|you|rs)\b|\bpayment (done|sent|made|completed|successful|failed|kar diya|ho gaya|ho gayi|pannit\w*|panniten|aachu|not)\b|\b(gpay|google pay|phonepe|paytm|upi|bank|account|qr)( code)? (number|id|no|details|code|anup\w*|send|bhejo)\b|\b(send|share|anup\w*|bhejo) (me )?(the |your |ur )?(gpay|google pay|phonepe|paytm|upi|bank|account|qr)\b|\butr\b|\b(payment )?screenshot\b|\bamount (debited|deducted|cut)\b|\bpaise (bhej|kat|cut)\w*/,
  order_problem:
    /\b(parcel|courier|package|order|delivery|shipment|tracking)\b.*\b(not|nahi|nahin|still|late|delay\w*|where|status|track|illa|varala|varla|varalai|abhi tak|yet|kahan|enga|reached|aaya|innum)\b|\b(where|track|kahan|enga|innum|status)\b.*\b(parcel|courier|package|order|delivery|shipment)\b|\border (number|no|id) \w*\d|\b(haven ?t|havent|have not|didnt|did not|not) (yet )?(received|receive|got|get|arrived|come)\b|\bnahi (aaya|aayi|mila|mili)\b|\bvarala\b/,
  complaint:
    /\b(want|need|give|do|process|chahiye|venum|kar\w*|pann\w*) (my |a |me |full |the )*refund\b|\brefund (chahiye|venum|karo|kar do|pannunga|me|now|please|pls)\b|\b(damaged?|torn|tore|stain\w*|defect\w*|broken|fraud|cheat\w*|fake|complain\w*|worst|pathetic|kharab|phata|kizhinj\w*|kilinj\w*)\b|\bwrong (colour|color|size|item|product|one|dress|saree|kurti|piece)\b|\b(too|very|romba|bahut) (tight|loose|small|big|short|long)\b|\b(return|exchange|replace) (it|this|my|the|pann\w*|kar\w*)\b|\b(i )?(dont|do not|didnt) (want|like) (this|it)\b/,
  bulk_order: /\b(bulk|wholesale|whole sale|resell\w*|reseller)\b/,
  wants_to_order:
    /\b(want|like|how|going|ready) (can i |do i |i )?to (order|buy|purchase|place)\b|\bhow (can|do) i (order|buy|purchase)\b|\b(i ll|ill|i will|will) (take|buy|order)\b|\b(place|confirm|book) (my |an |the |this |it )*(order|it|this|karo|kar do|pannunga|panniko\w*)\b|\border (now|this|it|karna|karni|karo|kar\w*|pannanum|pannalama|pannunga|pannren|place|confirm)\b|\b(vaanganum|vanganum|vaangikiren|vaangikaren|vangikiren|eduthukaren|eduthukiren|khareedna|kharidna|le lungi|le lunga|le lenge|lena hai|buy now|buy this|buy it)\b|\btake this one\b/,
} satisfies Record<HandoffReason, RegExp>;

/** Of the complaints, the ones that are never just a question. */
const SURELY_WRONG =
  /\brefund\b|\b(damaged?|torn|tore|stain\w*|defect\w*|broken|fraud|cheat\w*|fake|complain\w*|worst|pathetic|kharab|phata|kizhinj\w*|kilinj\w*|wrong)\b|\b(dont|do not|didnt) (want|like)\b/;
const GIVE_BACK = /\b(exchange|return|replace|change|maathi|mathi|badal\w*)\b/;
const CONDITION =
  /\b(if|in case|suppose|agar|irundha|irundhal|iruntha|irunthal|illana|illena)\b|\b(hua|hui|nikla|nikli) toh?\b/;
const MAY_I =
  /\b(can|could|may) (i|we|you)\b|\b(do|will|would) you\b|\b(possible|allowed|pannalama|panlama|mudiyuma|mudiyumaa|tharuv\w*|tharuviya|sakte|sakta|sakti|hoga|hogi|milega)\b/;
/** The customer already has it, or asks for it to be done. */
const HAPPENED =
  /\b(bought|purchased|received|recieved|got|came|arrived|ordered|delivered|yesterday|already|nethu|neththu|va{1,2}ng(un|in|it)\w*|vandhu\w*|vanthu\w*|liya|kharida|kharidi|khareeda|khareedi|mila|mili|mangaya|mangwaya|aaya|aayi)\b/;
const DO_IT =
  /\b(want|need|like) to (exchange|return|replace)\b|\b(exchange|return|replace) (pannanum|pannunga|karna|karni|karo|kar do|kar dijiye)\b/;
const DOES_NOT_FIT =
  /\b(too|very|romba|bahut) (tight|loose|small|big|short|long)\b|\b(tight|loose|small|big|chinna\w*|perus\w*|chhota|chota|chhoti|choti|bada|badi) (ah |a )?(iruku|irukku|hai)\b/;

/**
 * "Can I exchange it if it does not fit?" before buying is a question about
 * the shop. "It is too tight, can I exchange it?" is a problem to settle.
 */
function asksAboutExchange(said: string): boolean {
  if (/ (policy|policies|rule|rules) /.test(said)) return true;
  if (!GIVE_BACK.test(said) || SURELY_WRONG.test(said) || HAPPENED.test(said)) return false;
  if (CONDITION.test(said)) return true;
  return MAY_I.test(said) && !DO_IT.test(said) && !DOES_NOT_FIT.test(said);
}

const QUESTION =
  /\b(what|whats|which|when|where|how|do|does|is|are|can|could|will|policy|policies|rule|rules|kya|kab|kaise|kahan|kaha|kitna|kitne|kitni|enna|eppo|eppadi|enga|evlo|iruka|irukka|irukuma|mudiyuma|pannalama|milega|milegi|hoga|hogi)\b/;
/** About an order or a purchase of their own. */
const THEIRS = /\b(my|mine|mera|mere|meri|ennoda|enoda|order|ordered)\b/;

/** A plain question about the shop, which the assistant can stay on for. */
function onlyAsksAboutShop(said: string): boolean {
  return (
    QUESTION.test(said) &&
    ![THEIRS, SURELY_WRONG, HAPPENED, DO_IT, DOES_NOT_FIT].some((rule) => rule.test(said))
  );
}

const BARGAIN =
  /\b(discount|discounts|bargain|negotiable|negotiate|costly|expensive|mehnga|mehenga|mahanga|kammi|korach\w*|koracha|kuraichi\w*|kurainga|kuraiyum\w*|concession|offer|offers)\b|\b(best|final|last|lowest|fixed) (price|rate)\b|\b(reduce|lower|less) (the |your |it|price|rate|pann\w*|kar\w*)\b|\b(price|rate) (less|kam|reduce|jyada|zyada|jaasti|adhigam)\b|\b(thoda|kuch) (kam|less)\b|\bkam (karo|kar|kijiye|karna|karke|karenge|kardo|hoga)\b|\bjaasti\b|\btoo (much|high|costly)\b|\b\d{3,} (me|mein|mai|ku|ukku|for|at) (de|dedo|dijiye|do|dena|kudunga|kudupeengala|kudukka|tharuveengala|tharalama|thara|give|possible)\b|\bcan you (do|give|make) (it )?(for|at) (rs )?\d{3,}\b/;
const PRICE =
  /\b(price|prices|cost|rate|rates|amount|how much|kitna|kitne|kitni|evlo|evalo|evvalavu|vilai|rs)\b/;
/** "1500 se kam", "less than 1500", "1500 kulla": a budget, not bargaining. */
const BUDGET =
  /\b(?:under|below|within|less than|upto|up to|around) (?:rs |inr )?(\d{3,})|(\d{3,}) (?:rs |rupees )?(?:se kam|ke andar|ke under|kulla|ulla|tak|range|budget)\b/;

const POLICY =
  /\b(cod|cash on delivery|shipping|ship|delivery|deliver|delivered|courier|exchange|return|returns|refund|policy|policies|address|location|located|map|timing|timings|open|close|closed|sunday|holiday|warranty|guarantee|gst|bill|invoice|upi|gpay|phonepe|paytm|card|emi|payment|pay|advance|trust|genuine|review|reviews|branch|branches|contact|phone|number|whatsapp|wash|washing|iron|pincode|pin code|international|abroad|gift (?:wrap\w*|pack\w*|box\w*)|packing|alteration|alter|stitching|badal\w*)\b|\b(size|colour|color) change\b|\bchange (pann\w*|kar\w*)\b|\bma{1,2}thi (thar|tar|kudu)\w*|\b(shop|store|kadai|dukan) (kahan|kaha|enga|where|address|timing)\b|\bwhere is (your|the) (shop|store)\b|\b(kitne|kitna|evlo|how many|how long) (din|days|day|naal|time)\b|\b(kitne|kab|evlo|ethana|ethanai|enna|what) (baje|mani|time)\b|\bkhul(ta|ti|te|ega|egi|enge|a)\b|\bthira(kk|k)\w*|\b(shop|store|kadai|dukan) band\b/;

const GREETING =
  /^ ((hi+|hello+|hey+|hii+|vanakkam|namaste|namaskar|good|morning|afternoon|evening|sir|madam|mam|maam|ji|akka|anna|bhaiya|didi) )+$/;

const CLOSING =
  /^ ((ok|okay|okk|k|thanks|thank|thankyou|thanku|tnx|thx|ty|you|u|nandri|shukriya|dhanyavaad|dhanyavad|super|nice|great|good|cool|fine|sari|seri|theek|thik|accha|acha|hai|ma|akka|anna|bhaiya|didi|ji|so|much|very|bye|paravala|done|noted|hmm|hm) )+$|\b(sochke|soch ke|soch kar) bata\w*|\byosichu sol\w*|\b(will|ll|ill|let me) (think|check|see|get back|tell you|let you know)\b|\bjust (looking|seeing|browsing)\b/;

const SIZE_WORDS: Array<[RegExp, string]> = [
  [/\b(extra extra large|double xl|double extra large)\b/, 'XXL'],
  [/\b(extra large)\b/, 'XL'],
  [/\b(extra small)\b/, 'XS'],
  [/\b(free size|one size)\b/, 'Free size'],
  [/\blarge\b/, 'L'],
  [/\bmedium\b/, 'M'],
  [/\bsmall\b/, 'S'],
];

/**
 * `knownSizes`: sizes the product really has, so its own names are found too.
 * `ownTypes`: names of the shop's own product types ("Belt").
 * `knownColours`: the product's colours, so "White and Green" is not "white".
 */
export function understand(
  text: string,
  knownSizes: string[] = [],
  ownTypes: string[] = [],
  knownColours: string[] = [],
): Understood {
  // "1,500" is one number.
  const typed = phrase(text.replace(/(\d),(?=\d{3}(?!\d))/g, '$1')).replace(
    / i (ll|ve|m) /g,
    ' i$1 ',
  );
  const own = new Set(phrase([...knownSizes, ...ownTypes, ...knownColours].join(' ')).split(' '));
  const said = typed.replace(/[^ ]+/g, (word) => corrected(word, own));
  const tokens = said.trim().split(' ').filter(Boolean);
  const budget = BUDGET.exec(said);
  const policy = POLICY.test(said);
  const measurement = readMeasurement(said);
  const age = measurement ? null : readAge(said, knownSizes);
  const size = measurement ? null : (age?.size ?? readSize(text, said, tokens, knownSizes));
  const typeWords = new Set(
    ownTypes
      .flatMap((name) => phrase(name).trim().split(' '))
      .filter((word) => word.length > 2 && !KNOWN.has(word))
      .map(singular),
  );
  const colour = readColour(said, tokens, knownColours);
  const colourWords = new Set(colour ? phrase(colour).trim().split(' ') : []);
  const pieces = said.match(
    / (\d{1,4}) (pieces?|pcs|pairs?|sarees?|saris?|kurtis?|kurtas?|dress(?:es)?|lehengas?|sets?|tops?|shirts?|gowns?) /,
  );

  let handoff = (Object.keys(RULES) as HandoffReason[]).find((reason) => RULES[reason].test(said));
  // Many pieces is the owner's call, even when it is said as an order.
  if (
    (!handoff || handoff === 'wants_to_order') &&
    pieces &&
    Number(pieces[1]) >= BULK_FROM &&
    !/ (left|only) /.test(said)
  ) {
    handoff = 'bulk_order';
  }
  if (handoff === 'complaint' && asksAboutExchange(said)) handoff = undefined;

  return {
    handoff: handoff ?? null,
    greeting: isGreeting(text) || GREETING.test(said),
    // 👍, 🙏 or "!!" alone: an acknowledgement, not a question.
    closing: CLOSING.test(said) || (text.trim() !== '' && !/[\p{L}\p{N}]/u.test(text)),
    bargaining: !budget && BARGAIN.test(said),
    budget: budget ? Number(budget[1] ?? budget[2]) : null,
    policy,
    shopQuestion: policy && !handoff && onlyAsksAboutShop(said),
    price: !policy && PRICE.test(said),
    mentionsPrice: PRICE.test(said),
    stock:
      /\b(available|availability|stock|left|iruka|irukka|iruku|irukku|irukuma|milega|milegi|kidaikuma|kidaikkuma|hai kya|hai)\b/.test(
        said,
      ),
    // An age that fits no single size is answered with the sizes there are.
    sizes: /\b(size|sizes)\b/.test(said) || (age !== null && !age.size),
    colours: /\b(colour|colours|color|colors|colur|rang)\b/.test(said),
    photos: /\b(photo|photos|pic|pics|picture|pictures|image|images|dikhao|show)\b/.test(said),
    size,
    colour,
    measurement,
    occasions: OCCASIONS.filter(([pattern]) => pattern.test(said)).map(([, name]) => name),
    sizeInWords:
      size !== null &&
      SIZE_WORDS.some(([pattern, name]) => name === size && pattern.test(said)) &&
      !tokens.some((token) => token === size.toLowerCase()),
    productWord: tokens.some(
      (token) => PRODUCT_WORD_SET.has(token) || typeWords.has(singular(token)),
    ),
    unknown: tokens.filter(
      (token) =>
        !KNOWN.has(token) &&
        !colourWords.has(token) &&
        !typeWords.has(singular(token)) &&
        !/^\d+$/.test(token) &&
        !(size && normaliseSize(token).toLowerCase() === size.toLowerCase()),
    ),
  };
}

/** The product's own colour names first: "Navy Blue", "White and Green", "Burgundy". */
function readColour(said: string, tokens: string[], known: string[]): string | null {
  const own = known
    .filter((colour) => colour.includes(' ') && said.includes(phrase(colour)))
    .sort((a, b) => b.length - a.length)[0];
  if (own) return own;
  for (const token of tokens) {
    if (Object.hasOwn(COLOURS, token)) return COLOURS[token];
    const single = known.find((colour) => colour.toLowerCase() === token);
    if (single) return single;
  }
  return null;
}

const singular = (word: string) => (word.length > 3 ? word.replace(/s$/, '') : word);

/**
 * "5 years" or "5 saal" against sizes by age. A child of 5 wears "5-6 years".
 * Null when no age was said, or this product is not sold by age.
 */
function readAge(said: string, known: string[]): { size: string | null } | null {
  const sizes = known.flatMap((size) => {
    const match = /^(\d{1,2})\s*-\s*(\d{1,2}) (months|years)$/i.exec(size);
    if (!match) return [];
    const unit = match[3].toLowerCase() === 'years' ? 12 : 1;
    return [{ size, from: Number(match[1]) * unit, to: Number(match[2]) * unit }];
  });
  if (!sizes.length) return null;
  // "4-5 years" names the size itself.
  const named = sizes.find(({ size }) => said.includes(phrase(size)));
  if (named) return { size: named.size };
  const match =
    / (\d{1,2}) (?:(years?|yrs?|saal|sal|vayasu\w*|varusham)|(months?|mahine|mahina|maasam|masam)) /.exec(
      said,
    );
  if (!match) return null;
  const months = Number(match[1]) * (match[2] ? 12 : 1);
  const fitting = [
    ...new Set(
      sizes.filter(({ from, to }) => months >= from && months < to).map((item) => item.size),
    ),
  ];
  return { size: fitting.length === 1 ? fitting[0] : null };
}

function readMeasurement(said: string): Measurement | null {
  const part = '(bust|chest|waist|kamar|hips?|idupu)';
  const value = '(\\d{2}(?: 5)?)';
  const match =
    new RegExp(`\\b${part}(?: [a-z]+){0,3} ${value}\\b`).exec(said) ??
    new RegExp(`\\b${value}(?: (?:inch|inches|in))? ${part}\\b`).exec(said);
  if (!match) return null;
  const [word, number] = /^\d/.test(match[1]) ? [match[2], match[1]] : [match[1], match[2]];
  const inches = Number(number.replace(' ', '.'));
  if (inches < 20 || inches > 70) return null;
  const name = /^hip/.test(word) ? 'hip' : /^(waist|kamar|idupu)$/.test(word) ? 'waist' : 'bust';
  return { part: name, word: word === 'chest' ? 'chest' : name, inches };
}

function readSize(text: string, said: string, tokens: string[], known: string[]): string | null {
  // The product's own sizes first ("Free size", "38", "Kids 4-5").
  const own = [...known]
    .sort((a, b) => b.length - a.length)
    .find((size) => size.length > 1 && said.includes(phrase(size)));
  if (own) return own;

  const letters = tokens.find((token) => /^(xxs|xs|xl|xxl|xxxl|[2-9]xl)$/.test(token));
  if (letters) return normaliseSize(letters);
  for (const [pattern, size] of SIZE_WORDS) if (pattern.test(said)) return size;

  // One letter is a size only when it stands out: "M", "size m", "M iruka?".
  const single = / size (s|m|l) | (s|m|l) size /.exec(said);
  if (single) return (single[1] ?? single[2]).toUpperCase();
  const capital = /(?<![\p{L}\p{N}'’])([SML])(?![\p{L}\p{N}'’])/u.exec(text);
  if (capital) return capital[1];
  if (tokens.length === 1 && /^[sml]$/.test(tokens[0])) return tokens[0].toUpperCase();

  const number = / size (\d{2}) | (\d{2}) size /.exec(said);
  if (number) return number[1] ?? number[2];

  // Shoe sizes have one digit, which alone could also be a quantity.
  const digit =
    / (?:size|number|no) (\d) | (\d) (?:size|number|no|iruka|irukka|irukkuma|irukuma|available|milega|milegi|hai) /.exec(
      said,
    );
  // "Size 9" of a shoe that comes in 7 and 8 deserves a clear no.
  if (digit?.[1] && known.some((size) => /^\d$/.test(size))) return digit[1];
  const shoe = digit?.[1] ?? digit?.[2];
  return shoe && known.includes(shoe) ? shoe : null;
}
