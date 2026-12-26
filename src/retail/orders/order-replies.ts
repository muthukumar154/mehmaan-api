import type { Lang } from '../language';

/**
 * What the assistant says while taking an order, and what the customer is
 * told when the shop decides, in three languages. Amounts are put in by code.
 * Pure.
 */

/** What a button sends back. Fixed English, so the flow reads every language the same. */
export const ORDER_TAPS = {
  addMore: 'Add more',
  checkout: 'Checkout',
  delivery: 'Delivery',
  pickup: 'Pickup',
  send: 'Send order',
  change: 'Change order',
  cancel: 'Cancel order',
} as const;

const TEXT = {
  en: {
    whichProduct: () => 'Which product would you like to order? Send its code or name.',
    whichSize: (name: string, sizes: string) => `Which size of ${name}? In stock: ${sizes}.`,
    whichColour: (name: string, colours: string) => `Which colour of ${name}? ${colours}.`,
    notMade: (what: string, sizes: string) =>
      `Sorry, this one doesn't come in ${what}. In stock: ${sizes}.`,
    soldOut: (what: string, sizes: string) => `Sorry, ${what} is sold out. In stock: ${sizes}.`,
    allSoldOut: (name: string) => `Sorry, ${name} is sold out right now.`,
    onlyLeft: (count: number, what: string) =>
      `Only ${count} left in ${what}. How many would you like?`,
    added: (line: string, total: string) =>
      `Added: ${line}.\nOrder so far: ${total}. Add more, or checkout?`,
    addMore: () => "Sure. Send a product code, or tell me what you're looking for.",
    askFulfilment: () => 'Delivery to your address, or pickup from the shop?',
    askName: () => 'Your name, please?',
    askPhone: () => 'Your 10-digit phone number?',
    badPhone: () => "That doesn't look like a 10-digit phone number. Please send it again.",
    askAddress: () => 'Your full delivery address?',
    askPin: () => 'And the 6-digit PIN code?',
    badPin: () => 'Please send a 6-digit PIN code.',
    check: () => 'Please check your order:',
    subtotal: (amount: string) => `Subtotal: ${amount}`,
    deliveryTo: (who: string) => `Delivery to: ${who}`,
    pickupBy: (who: string) => `Pickup by: ${who}`,
    willConfirm: (shop: string, delivery: boolean) =>
      delivery
        ? `${shop} will confirm the delivery charge and the total.`
        : `${shop} will confirm the total.`,
    sent: (code: string, shop: string, hours: number) =>
      `Order ${code} sent to ${shop}. They'll confirm within ${hours} hours and send the total and payment details here.`,
    cancelled: () => "Okay, I've cancelled this order.",
    changed: () => 'Okay, your items are kept. Add more, or checkout again?',
    removed: (line: string) => `Removed ${line}.`,
    empty: () => 'Your order is empty now. Send a product code to start again.',
    gone: (line: string) => `Sorry, ${line} just sold out, so I've taken it out.`,
    // What the shop decided.
    confirmed: (code: string, shop: string) => `${shop} confirmed your order ${code}:`,
    removedByShop: (line: string) => `Not available: ${line}`,
    deliveryCharge: (amount: string) => `Delivery: ${amount}`,
    total: (amount: string) => `Total: ${amount}`,
    payTo: (amount: string, upi: string) =>
      `Please pay ${amount} to UPI ID ${upi} and send the payment screenshot here.`,
    payShop: (shop: string) => `${shop} will tell you how to pay.`,
    pickupAt: (address: string) => `Pickup from: ${address}`,
    rejected: (code: string, shop: string) => `Sorry, ${shop} could not take your order ${code}.`,
    expired: (code: string, shop: string) =>
      `Sorry, ${shop} could not confirm your order ${code} in time. Message us here to order again.`,
    cancelledByShop: (code: string, shop: string) => `${shop} cancelled your order ${code}.`,
    note: (text: string) => `Note from the shop: ${text}`,
    buttons: {
      addMore: 'Add more',
      checkout: 'Checkout',
      delivery: 'Delivery',
      pickup: 'Pickup',
      send: 'Send order',
      change: 'Change',
      cancel: 'Cancel',
      order: 'Order',
    },
  },
  hinglish: {
    whichProduct: () => 'Kaunsa product order karna hai? Uska code ya naam bhejiye.',
    whichSize: (name: string, sizes: string) => `${name} ka kaunsa size? Stock mein: ${sizes}.`,
    whichColour: (name: string, colours: string) => `${name} ka kaunsa colour? ${colours}.`,
    notMade: (what: string, sizes: string) =>
      `Sorry ji, yeh ${what} mein nahi aata. Stock mein: ${sizes}.`,
    soldOut: (what: string, sizes: string) =>
      `Sorry ji, ${what} sold out hai. Stock mein: ${sizes}.`,
    allSoldOut: (name: string) => `Sorry ji, ${name} abhi sold out hai.`,
    onlyLeft: (count: number, what: string) =>
      `${what} mein sirf ${count} bache hain. Kitne chahiye?`,
    added: (line: string, total: string) =>
      `Add kar diya: ${line}.\nAbhi tak ka order: ${total}. Aur add karein, ya checkout?`,
    addMore: () => 'Zaroor. Product code bhejiye, ya bataiye kya dekhna hai.',
    askFulfilment: () => 'Ghar pe delivery, ya shop se pickup?',
    askName: () => 'Aapka naam?',
    askPhone: () => 'Aapka 10-digit phone number?',
    badPhone: () => 'Yeh 10-digit phone number nahi lag raha. Phir se bhejiye.',
    askAddress: () => 'Delivery ka poora address?',
    askPin: () => 'Aur 6-digit PIN code?',
    badPin: () => '6-digit PIN code bhejiye.',
    check: () => 'Apna order check kijiye:',
    subtotal: (amount: string) => `Subtotal: ${amount}`,
    deliveryTo: (who: string) => `Delivery: ${who}`,
    pickupBy: (who: string) => `Pickup: ${who}`,
    willConfirm: (shop: string, delivery: boolean) =>
      delivery
        ? `${shop} delivery charge aur total confirm karenge.`
        : `${shop} total confirm karenge.`,
    sent: (code: string, shop: string, hours: number) =>
      `Order ${code} ${shop} ko bhej diya. ${hours} ghante mein confirm karke total aur payment details yahin bhejenge.`,
    cancelled: () => 'Theek hai, yeh order cancel kar diya.',
    changed: () => 'Theek hai, items rakhe hain. Aur add karein, ya phir se checkout?',
    removed: (line: string) => `Hata diya: ${line}.`,
    empty: () => 'Order abhi khaali hai. Phir se shuru karne ke liye product code bhejiye.',
    gone: (line: string) => `Sorry ji, ${line} abhi sold out ho gaya, isliye hata diya.`,
    confirmed: (code: string, shop: string) => `${shop} ne aapka order ${code} confirm kiya:`,
    removedByShop: (line: string) => `Available nahi: ${line}`,
    deliveryCharge: (amount: string) => `Delivery: ${amount}`,
    total: (amount: string) => `Total: ${amount}`,
    payTo: (amount: string, upi: string) =>
      `${amount} UPI ID ${upi} pe bhejiye aur payment screenshot yahin bhejiye.`,
    payShop: (shop: string) => `${shop} payment ke baare mein batayenge.`,
    pickupAt: (address: string) => `Pickup: ${address}`,
    rejected: (code: string, shop: string) =>
      `Sorry ji, ${shop} aapka order ${code} nahi le paaye.`,
    expired: (code: string, shop: string) =>
      `Sorry ji, ${shop} aapka order ${code} time pe confirm nahi kar paaye. Phir se order ke liye yahin message kijiye.`,
    cancelledByShop: (code: string, shop: string) => `${shop} ne aapka order ${code} cancel kiya.`,
    note: (text: string) => `Shop ka message: ${text}`,
    buttons: {
      addMore: 'Aur add karein',
      checkout: 'Checkout',
      delivery: 'Delivery',
      pickup: 'Pickup',
      send: 'Order bhejiye',
      change: 'Badlein',
      cancel: 'Cancel',
      order: 'Order',
    },
  },
  tanglish: {
    whichProduct: () => 'Endha product order pannanum? Adhoda code illa name anupunga.',
    whichSize: (name: string, sizes: string) => `${name} ku endha size? Stock la: ${sizes}.`,
    whichColour: (name: string, colours: string) => `${name} ku endha colour? ${colours}.`,
    notMade: (what: string, sizes: string) => `Sorry, idhu ${what} la varadhu. Stock la: ${sizes}.`,
    soldOut: (what: string, sizes: string) =>
      `Sorry, ${what} sold out aagiduchu. Stock la: ${sizes}.`,
    allSoldOut: (name: string) => `Sorry, ${name} ippo sold out.`,
    onlyLeft: (count: number, what: string) => `${what} la ${count} dhaan iruku. Evlo venum?`,
    added: (line: string, total: string) =>
      `Add pannitten: ${line}.\nIppo varaikum order: ${total}. Innum add pannanuma, illa checkout?`,
    addMore: () => 'Sari. Product code anupunga, illa enna venum nu sollunga.',
    askFulfilment: () => 'Veetuku delivery ah, illa shop la pickup ah?',
    askName: () => 'Unga peru?',
    askPhone: () => 'Unga 10-digit phone number?',
    badPhone: () => 'Idhu 10-digit phone number maadhiri illa. Thirumba anupunga.',
    askAddress: () => 'Delivery ku full address?',
    askPin: () => '6-digit PIN code?',
    badPin: () => '6-digit PIN code anupunga.',
    check: () => 'Unga order check pannunga:',
    subtotal: (amount: string) => `Subtotal: ${amount}`,
    deliveryTo: (who: string) => `Delivery: ${who}`,
    pickupBy: (who: string) => `Pickup: ${who}`,
    willConfirm: (shop: string, delivery: boolean) =>
      delivery
        ? `${shop} delivery charge um total um confirm pannuvaanga.`
        : `${shop} total confirm pannuvaanga.`,
    sent: (code: string, shop: string, hours: number) =>
      `Order ${code} ${shop} ku anupitten. ${hours} mani neram kulla confirm panni total um payment details um inga anupuvaanga.`,
    cancelled: () => 'Sari, indha order cancel pannitten.',
    changed: () => 'Sari, items apdiye iruku. Innum add pannanuma, illa thirumba checkout?',
    removed: (line: string) => `Eduthutten: ${line}.`,
    empty: () => 'Order ippo kaali. Thirumba start panna product code anupunga.',
    gone: (line: string) => `Sorry, ${line} ippo dhaan sold out aachu, adhanaala eduthutten.`,
    confirmed: (code: string, shop: string) => `${shop} unga order ${code} confirm pannitaanga:`,
    removedByShop: (line: string) => `Available illa: ${line}`,
    deliveryCharge: (amount: string) => `Delivery: ${amount}`,
    total: (amount: string) => `Total: ${amount}`,
    payTo: (amount: string, upi: string) =>
      `${amount} ah UPI ID ${upi} ku anupi, payment screenshot inga anupunga.`,
    payShop: (shop: string) => `${shop} payment pathi solluvaanga.`,
    pickupAt: (address: string) => `Pickup: ${address}`,
    rejected: (code: string, shop: string) =>
      `Sorry, ${shop} unga order ${code} ah edukka mudiyala.`,
    expired: (code: string, shop: string) =>
      `Sorry, ${shop} unga order ${code} ah time kulla confirm panna mudiyala. Thirumba order panna inga message pannunga.`,
    cancelledByShop: (code: string, shop: string) =>
      `${shop} unga order ${code} ah cancel pannitaanga.`,
    note: (text: string) => `Shop oda message: ${text}`,
    buttons: {
      addMore: 'Innum add',
      checkout: 'Checkout',
      delivery: 'Delivery',
      pickup: 'Pickup',
      send: 'Order anupunga',
      change: 'Maathanum',
      cancel: 'Cancel',
      order: 'Order',
    },
  },
} as const;

export function orderText(lang: Lang) {
  return TEXT[lang];
}
