/**
 * The settings a brand-new hotel starts with. Shared by the seed script and
 * the platform admin's "create hotel" flow so both produce the same document.
 */
export const HOTEL_DEFAULTS = {
  address: {
    line1: null,
    line2: null,
    city: null,
    state: null,
    pincode: null,
    country: 'India',
    mapsUrl: null,
    latitude: null,
    longitude: null,
  },
  contact: { phone: null, whatsapp: null, email: null, website: null },
  persona: {
    agentName: 'Mehmaan',
    tone: 'warm, concise and helpful',
    greeting: null,
    signOff: null,
    welcomeImageUrl: null,
    defaultLocale: 'en',
    locales: ['en', 'hi'],
    useEmoji: true,
  },
  provider: { type: 'none', defaultRoomId: null, showPrices: false },
  channel: {
    whatsappEnabled: false,
    whatsappDisplayName: null,
    whatsappPhoneNumberId: null,
    flowEnabled: false,
    flowId: null,
    instagramEnabled: false,
    instagramAccountId: null,
    instagramUsername: null,
  },
};
