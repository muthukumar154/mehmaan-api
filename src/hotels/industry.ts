/**
 * What kind of business a tenant is. The `Hotel` record is the tenant for every
 * industry; only this field says which product it runs.
 *
 * A record without the field is a hotel: every business created before other
 * industries existed is one.
 */
export const INDUSTRIES = ['hotel', 'retail', 'realty'] as const;
export type Industry = (typeof INDUSTRIES)[number];

export function industryOf(business: { industry?: string | null }): Industry {
  if (business.industry === 'retail' || business.industry === 'realty') return business.industry;
  return 'hotel';
}
