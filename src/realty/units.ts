/** Land and floor area units used in India, as square feet. */
export const AREA_UNITS = {
  sqft: 1,
  sqyd: 9,
  sqm: 10.7639,
  cent: 435.6,
  ground: 2400,
  gunta: 1089,
  acre: 43_560,
} as const;
export type AreaUnit = keyof typeof AREA_UNITS;

export function toSqft(value: number, unit: AreaUnit): number {
  return Math.round(value * AREA_UNITS[unit] * 100) / 100;
}

/** "1,200 sq ft" for buildings; plots also in cents when that reads better. */
export function areaText(sqft: number, plot = false): string {
  const feet = `${Math.round(sqft).toLocaleString('en-IN')} sq ft`;
  if (!plot || sqft < AREA_UNITS.cent) return feet;
  if (sqft >= AREA_UNITS.acre) return `${trim(sqft / AREA_UNITS.acre)} acres (${feet})`;
  return `${trim(sqft / AREA_UNITS.cent)} cents (${feet})`;
}

/** Paise → "₹45 lakh", "₹1.2 crore", "₹18,000". */
export function rupeesText(paise: number): string {
  const rupees = paise / 100;
  if (rupees >= 1_00_00_000) return `₹${trim(rupees / 1_00_00_000)} crore`;
  if (rupees >= 1_00_000) return `₹${trim(rupees / 1_00_000)} lakh`;
  return `₹${Math.round(rupees).toLocaleString('en-IN')}`;
}

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}
