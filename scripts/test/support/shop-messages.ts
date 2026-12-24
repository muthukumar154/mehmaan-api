/**
 * Customer messages in three languages with what must happen to each. Most
 * come from the shop's sample chats. Every message starts a fresh chat unless
 * `after` lists what the customer said before it.
 */
export type Outcome =
  /** Answered from product data. */
  | 'product'
  | 'ask'
  /** Asked the shop's information; the model decides. */
  | 'info'
  | 'smalltalk'
  | 'fixed-price'
  | `handoff:${string}`;

export interface ShopMessage {
  say: string;
  after?: string[];
  expect: Outcome;
  /** The reply must match all of these. */
  has?: RegExp[];
  not?: RegExp[];
}

const ANARKALI = ['KUR-101'];

export const SHOP_MESSAGES: ShopMessage[] = [
  // ── No product named: ask once ──────────────────────────────────────
  { say: 'Price?', expect: 'ask', has: [/Which product/] },
  { say: 'price pls', expect: 'ask' },
  // Real chat: an emoji alone is an acknowledgement, never a question for the owner.
  { say: '👍', after: ANARKALI, expect: 'smalltalk' },
  { say: '🙏🙏', expect: 'smalltalk' },
  // Real chat: the price is said even when shop questions come with it.
  { say: 'KUR-101 evlo? COD irukka?', expect: 'info', has: [/₹1,299/] },
  // Real chat: an amount the customer wants to pay is bargaining.
  { say: '1200 me de do na', after: ANARKALI, expect: 'fixed-price', has: [/fixed hai/] },
  { say: 'can you do it for 1000?', after: ANARKALI, expect: 'fixed-price' },
  { say: '1000 ku kudunga', after: ANARKALI, expect: 'fixed-price' },
  {
    say: '1200 me de do na',
    after: [...ANARKALI, 'last price kya hai?'],
    expect: 'handoff:bargaining',
  },
  // Real chat: after a wrong code and a few shop questions, opening hours went to the owner.
  { say: 'shop kitne baje khulta hai?', expect: 'info' },
  { say: 'kadai ethana mani ku thirakkum?', expect: 'info' },
  // "Which product?" is about the next message only.
  { say: 'Price?', after: ['KUR-999 price?', 'ok thanks'], expect: 'ask' },
  { say: 'How much is this?', expect: 'ask' },
  { say: 'Is this available?', expect: 'ask' },
  { say: 'Kitne ka hai?', expect: 'ask', has: [/Kaunsa product/] },
  { say: 'Pink wala', expect: 'ask', has: [/Kaunsa product/] },
  { say: 'Evlo?', expect: 'ask', has: [/Endha product/] },
  { say: 'Idhu iruka?', expect: 'ask', has: [/Endha product/] },
  { say: 'black saree chahiye', expect: 'ask' },
  { say: 'Is the green silk saree from your story available?', expect: 'ask' },
  { say: 'the pink one', after: ['Price?'], expect: 'handoff:product_unclear' },
  { say: 'reel wala', after: ['Price?'], expect: 'handoff:product_unclear' },

  // ── Described instead of named: what is in stock like that ──────────
  {
    say: 'andha blue kurti la XL iruka?',
    expect: 'product',
    has: [/Iruku, Blue \/ XL/, /KUR-101/],
  },
  { say: 'blue kurti XL under 1500', expect: 'product', has: [/KUR-101/, /₹1,299/] },
  {
    say: 'blue kurti under 1,000',
    expect: 'product',
    has: [/no kurtis under ₹1,000/, /start at ₹1,299/],
    not: [/KUR-101/],
  },
  {
    say: 'blue kurti L',
    expect: 'product',
    has: [/Blue Anarkali \(KUR-101\) is sold out in Blue \/ L/, /Sizes in stock: M, XL/],
    not: [/KUR-102/, /exactly/],
  },
  { say: 'red kurtis', expect: 'product', has: [/nothing in stock is exactly/], not: [/KUR-102/] },
  { say: 'anarkali price', expect: 'product', has: [/KUR-101/] },
  { say: 'do you have sarees?', expect: 'product', has: [/SAR-101/], not: [/KUR/] },
  { say: 'show me sarees', after: ANARKALI, expect: 'product', has: [/SAR-101/], not: [/KUR/] },
  { say: 'saree iruka?', after: ANARKALI, expect: 'product', has: [/SAR-101/] },
  { say: 'dress evlo?', after: ANARKALI, expect: 'product', has: [/KUR-101/, /₹1,299/] },
  { say: 'kurti price?', after: ANARKALI, expect: 'product', has: [/KUR-101/] },

  // ── A code the shop does not have ───────────────────────────────────
  { say: 'KUR-999 price?', expect: 'product', has: [/can't find the code KUR-999/], not: [/₹/] },
  { say: 'KUR-999 price?', after: ANARKALI, expect: 'product', has: [/KUR-999/], not: [/₹/] },
  { say: 'kur 999 iruka?', after: ['Price?'], expect: 'product', has: [/KUR-999 code kidaikala/] },
  { say: 'KUR-1011', expect: 'product', has: [/can't find the code KUR-1011/] },

  // ── A code, however it is typed ─────────────────────────────────────
  { say: 'KUR-101', expect: 'product', has: [/KUR-101/, /₹1,299/, /₹1,450/, /M, XL/] },
  { say: 'kur 101 price?', expect: 'product', has: [/₹1,299/] },
  { say: 'KUR101 kitne ka hai', expect: 'product', has: [/₹1,299/, /Colours|Sizes/] },
  { say: 'Price of #kur-101 please', expect: 'product', has: [/₹1,299/] },
  { say: 'SAR-101 and KUR-101 price', expect: 'product', has: [/₹4,500/, /₹1,299/] },
  { say: 'KUR-101', after: ['Price?'], expect: 'product', has: [/₹1,299/] },

  // ── Small typing mistakes ───────────────────────────────────────────
  { say: 'KUR-101 prise?', expect: 'product', has: [/₹1,299/] },
  { say: 'what is the pirce of KUR-101', expect: 'product', has: [/₹1,299/] },
  { say: 'prce?', after: ANARKALI, expect: 'product', has: [/₹1,299/] },
  { say: 'pric evlo?', after: ANARKALI, expect: 'product', has: [/₹1,299/] },
  { say: 'XL avaliable?', after: ANARKALI, expect: 'product', has: [/Yes, XL is available/] },
  { say: 'is it availble', after: ANARKALI, expect: 'product', has: [/Yes, it is available/] },
  { say: 'which colurs?', after: ANARKALI, expect: 'product', has: [/Navy Blue/] },
  { say: 'send phtos', after: ANARKALI, expect: 'product', has: [/KUR-101/] },
  { say: 'prise?', expect: 'ask' },
  { say: 'anarkali prise', expect: 'product', has: [/KUR-101/] },
  { say: 'any discont?', after: ANARKALI, expect: 'fixed-price', has: [/fixed/] },
  // Real words that only look like one.
  { say: 'is it prince cut?', after: ANARKALI, expect: 'info', not: [/₹/] },
  { say: 'collar type?', after: ANARKALI, expect: 'info' },
  { say: 'side slit iruka?', after: ANARKALI, expect: 'info' },

  // ── An exact name ───────────────────────────────────────────────────
  { say: 'blue anarkali price', expect: 'product', has: [/KUR-101/, /₹1,299/] },
  { say: 'Peacock silk saree iruka?', expect: 'product', has: [/Iruku/, /SAR-101/] },

  // ── Follow-ups about the same product are text ──────────────────────
  { say: 'XL iruka?', after: ANARKALI, expect: 'product', has: [/Iruku, XL/, /2 dhaan iruku/] },
  { say: 'L available?', after: ANARKALI, expect: 'product', has: [/L is sold out/, /M, XL/] },
  {
    say: 'M size hai kya?',
    after: ANARKALI,
    expect: 'product',
    has: [/Haan ji, M/],
    not: [/bache/],
  },
  { say: 'XXL?', after: ANARKALI, expect: 'product', has: [/doesn't come in XXL/] },
  {
    say: 'red colour available?',
    after: ANARKALI,
    expect: 'product',
    has: [/doesn't come in Red/],
  },
  { say: 'Price evlo?', after: ANARKALI, expect: 'product', has: [/₹1,299/] },
  { say: 'What sizes do you have?', after: ANARKALI, expect: 'product', has: [/M, XL/] },
  { say: 'photo bhejo', after: ANARKALI, expect: 'product', has: [/KUR-101/] },

  // ── Size advice from the chart only ─────────────────────────────────
  {
    say: 'bust 40 varum, XL correct ah?',
    after: ANARKALI,
    expect: 'product',
    has: [/XL size correct/],
  },
  { say: 'my bust is 41', after: ANARKALI, expect: 'product', has: [/size XL should fit/] },
  {
    say: '38 inch chest',
    after: ANARKALI,
    expect: 'product',
    has: [/size L should fit/, /L is sold out/],
  },
  { say: 'bust 60', after: ANARKALI, expect: 'product', has: [/no size for bust 60/] },
  { say: 'waist 32', after: ANARKALI, expect: 'info', has: [/I'll check/] },

  // ── Sold out ────────────────────────────────────────────────────────
  { say: 'KUR-102 available?', expect: 'product', has: [/KUR-102\) is sold out/, /KUR-101/] },
  { say: 'WES-101', expect: 'product', has: [/sold out/], not: [/KUR|SAR/] },

  // ── Bargaining ──────────────────────────────────────────────────────
  {
    say: 'Thoda kam karo na',
    after: ANARKALI,
    expect: 'fixed-price',
    has: [/fixed/, /₹1,299/, /offer price/, /₹1,450/],
  },
  { say: 'any discount?', expect: 'fixed-price', has: [/fixed/] },
  { say: 'romba jaasti', after: ANARKALI, expect: 'fixed-price' },
  { say: 'last price?', after: [...ANARKALI, 'discount?'], expect: 'handoff:bargaining' },

  // ── Only a person can settle these ──────────────────────────────────
  { say: 'ku same design la 12 saree venum', expect: 'handoff:bulk_order' },
  { say: 'Bulk ah eduthaa discount iruka?', expect: 'handoff:bulk_order' },
  { say: 'Bhaiya, parcel abhi tak nahi aaya. Kal function hai!', expect: 'handoff:order_problem' },
  { say: 'Where is my order?', expect: 'handoff:order_problem' },
  { say: 'Nahi aaya toh refund chahiye.', expect: 'handoff:order_problem' },
  { say: 'Ok akka, GPay number anupunga', expect: 'handoff:payment' },
  { say: "I've paid. Please ship today.", expect: 'handoff:payment' },
  { say: 'I already sent the screenshot.', expect: 'handoff:payment' },
  { say: 'The photo showed maroon, but I got the wrong colour', expect: 'handoff:complaint' },
  { say: "I don't want this one.", expect: 'handoff:complaint' },
  {
    say: 'the dress I bought yesterday is too tight. Can I exchange it?',
    expect: 'handoff:complaint',
  },
  { say: 'it is too small, can I exchange it?', expect: 'handoff:complaint' },
  { say: 'nethu vaanguna kurti chinnadha iruku exchange pannalama?', expect: 'handoff:complaint' },
  { say: 'size chinnadha iruku exchange pannalama?', expect: 'handoff:complaint' },
  { say: 'Can I return this? it came torn', expect: 'handoff:complaint' },
  { say: 'damaged ah irundha return pannalama?', expect: 'handoff:complaint' },
  { say: 'I received it, can I return it?', expect: 'handoff:complaint' },
  { say: 'I want to exchange this', expect: 'handoff:complaint' },
  { say: 'exchange pannanum', expect: 'handoff:complaint' },
  { say: 'exchange karna hai', expect: 'handoff:complaint' },
  { say: 'please exchange it', expect: 'handoff:complaint' },
  { say: 'Talk to shop', expect: 'handoff:customer_asked' },
  { say: 'call me', expect: 'handoff:customer_asked' },
  { say: 'I want to order this', after: ANARKALI, expect: 'handoff:wants_to_order' },
  { say: 'order pannanum', after: ANARKALI, expect: 'handoff:wants_to_order' },

  // ── The shop's own information ──────────────────────────────────────
  { say: 'COD hai kya?', expect: 'info' },
  { say: 'COD hai kya?', after: ANARKALI, expect: 'info' },
  { say: 'What is your exchange policy?', expect: 'info' },
  { say: 'size chinnadha irundha exchange pannalama?', expect: 'info' },
  { say: 'exchange pannalama?', expect: 'info' },
  { say: 'can I exchange it if it does not fit?', expect: 'info' },
  { say: 'if it is too small can I return it?', expect: 'info' },
  { say: 'size chhota hua toh exchange kar sakte hain?', expect: 'info' },
  { say: 'agar fit nahi hua to return kar sakte hai?', expect: 'info' },
  { say: 'do you exchange the size?', expect: 'info' },
  { say: 'romba tight ah irundha maathi tharuveengala?', expect: 'info' },
  { say: 'can i return it?', expect: 'info' },
  { say: 'can i return it?', after: ANARKALI, expect: 'info' },
  { say: 'shipping charge evlo?', expect: 'info' },
  { say: 'size change panna mudiyuma?', expect: 'info' },
  { say: 'size change ho jayega kya?', after: ANARKALI, expect: 'info' },
  { say: 'kitne din mein delivery hogi?', expect: 'info' },
  { say: 'Wash panna color pogumaa?', after: ANARKALI, expect: 'info' },
  { say: 'blouse piece included?', after: ['SAR-101'], expect: 'info' },
  { say: 'Trust kaise karun? ', expect: 'info' },

  // ── Without a product word: the whole shop ──────────────────────────
  { say: 'something for a wedding', expect: 'product', has: [/SAR-101/], not: [/KUR-101/] },
  { say: 'kalyanathuku edhavadhu venum', expect: 'product', has: [/SAR-101/], not: [/KUR/] },
  { say: 'shaadi ke liye kuch dikhao', expect: 'product', has: [/SAR-101/], not: [/KUR/] },
  { say: 'reception ku edhavadhu', expect: 'product', has: [/SAR-101/] },
  { say: 'show me something for diwali', expect: 'product', has: [/KUR-101/], not: [/SAR/] },
  { say: 'festival ku dress venum', expect: 'product', has: [/KUR-101/], not: [/WES/] },
  { say: 'show me dresses', expect: 'product', has: [/KUR-101/, /SAR-101/], not: [/WES/] },
  {
    say: 'party wear under 2000',
    expect: 'product',
    has: [/nothing in stock is exactly/, /KUR-101/],
    not: [/SAR/],
  },
  { say: 'office wear for ladies', expect: 'product', has: [/nothing in stock is exactly/] },
  { say: 'gift for amma', expect: 'product', has: [/SAR-101/, /KUR-101/] },
  { say: 'gift for my husband', expect: 'product', has: [/nothing for men/], not: [/₹/] },
  {
    say: 'show me your collection',
    expect: 'product',
    has: [/SAR-101/, /KUR-101/],
    not: [/KUR-102|WES/],
  },
  { say: 'any new arrivals?', expect: 'product', has: [/SAR-101/, /KUR-101/] },
  { say: 'something under 2000', expect: 'product', has: [/KUR-101/], not: [/SAR/] },
  {
    say: 'anything under 500?',
    expect: 'product',
    has: [/nothing under ₹500/, /start at ₹1,299/],
    not: [/KUR-101/],
  },
  { say: 'kuch 1000 ke andar hai?', expect: 'product', has: [/₹1,000 se kam mein kuch nahi/] },
  {
    say: 'under 2000',
    after: ['show me your collection'],
    expect: 'product',
    has: [/KUR-101/],
    not: [/SAR/],
  },
  {
    say: 'under 500',
    after: ['show me your collection'],
    expect: 'product',
    has: [/nothing under ₹500/],
  },
  {
    say: 'XXL',
    after: ['show me your collection'],
    expect: 'product',
    has: [/nothing in XXL/, /Sizes in stock: M, XL, Free size/],
  },
  { say: 'something for a wedding', after: ANARKALI, expect: 'product', has: [/SAR-101/] },
  // A new wish after a list is a new search, not a narrower one.
  {
    say: 'gift for amma',
    after: ['anything under 500?'],
    expect: 'product',
    has: [/SAR-101/, /KUR-101/],
  },
  {
    say: 'under 1000',
    after: ANARKALI,
    expect: 'product',
    has: [/nothing under ₹1,000/, /start at ₹1,299/],
  },

  // ── Occasion and details: ranked, and relaxed with a notice ─────────
  { say: 'wedding saree', expect: 'product', has: [/SAR-101/], not: [/exactly/] },
  { say: 'weddings ku saree', expect: 'product', has: [/SAR-101/] },
  { say: 'festive kurti', expect: 'product', has: [/KUR-101/], not: [/exactly/] },
  { say: 'wedding kurti', expect: 'product', has: [/nothing in stock is exactly/, /KUR-101/] },
  { say: 'mirror work kurti', expect: 'product', has: [/KUR-101/], not: [/exactly/] },
  { say: 'georgette saree', expect: 'product', has: [/nothing in stock is exactly/, /SAR-101/] },

  // ── Never relaxed: type, who it is for, size, budget ────────────────
  {
    say: 'XXL kurti',
    expect: 'product',
    has: [/no kurtis in XXL/, /Sizes in stock: M, XL/],
    not: [/₹/],
  },
  { say: 'kurti XXL iruka?', expect: 'product', has: [/XXL la kurtis illa/, /M, XL/] },
  { say: 'kurti XXL hai kya?', expect: 'product', has: [/XXL mein kurtis nahi/] },
  { say: 'kurti for men', expect: 'product', has: [/no kurtis for men/], not: [/₹/] },
  {
    say: 'saree under 1000',
    expect: 'product',
    has: [/no sarees under ₹1,000/, /start at ₹4,500/],
    not: [/SAR-101/],
  },
  {
    say: 'saree for wedding under 3000',
    expect: 'product',
    has: [/no sarees under ₹3,000/, /₹4,500/],
  },
  { say: 'saree 1000 ke andar', expect: 'product', has: [/se kam mein sarees nahi/, /₹4,500 se/] },
  { say: 'saree 1000 kulla iruka?', expect: 'product', has: [/₹1,000 kulla sarees illa/] },
  { say: 'kurti under 1500', expect: 'product', has: [/KUR-101/, /₹1,299/], not: [/Sorry/] },
  { say: 'lehenga iruka?', expect: 'product', has: [/lehengas illa/], not: [/₹/] },
  { say: 'jeans available?', expect: 'product', has: [/don't have jeans/] },
  { say: 'any gowns?', expect: 'product', has: [/don't have gowns/] },

  // ── Nothing to answer ───────────────────────────────────────────────
  { say: 'Hello??', expect: 'smalltalk' },
  { say: 'Sochke batati hoon', after: ANARKALI, expect: 'smalltalk', has: [/Shukriya/] },
  { say: 'ok thanks', after: ANARKALI, expect: 'smalltalk' },
  { say: 'Nandri akka', expect: 'smalltalk', has: [/Nandri/] },
];
