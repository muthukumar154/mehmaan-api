/**
 * Meal plans as guests read them. Indian hotel rate plans use the codes
 * EP / CP / MAP / AP ("Best available rate with CP meal plan"); guests see
 * "With breakfast", not "CP".
 */

const PLANS: Array<[RegExp, string]> = [
  [/\bEP\b|european plan|room only/i, 'Room only'],
  [/\bCP\b|continental plan|with breakfast|bed\s*(?:&|and)\s*breakfast|\bB&B\b/i, 'With breakfast'],
  [
    /\bMAP\b|modified american|half board|breakfast\s*(?:&|and|\+)\s*(?:dinner|lunch)/i,
    'Breakfast & dinner',
  ],
  [/\bAP\b|american plan|full board|all meals/i, 'All meals'],
];

/** "With breakfast" for a CP plan; the plan's own name when no code matches; null without a name. */
export function mealPlanLabel(ratePlanName: string | null | undefined): string | null {
  const name = ratePlanName?.trim();
  if (!name) return null;
  for (const [pattern, label] of PLANS) if (pattern.test(name)) return label;
  return name.length <= 40 ? name : null;
}

/** "Dlx · With breakfast": one room and meal plan, as shown on a card and tapped. */
export function optionLabel(option: {
  roomName?: string | null;
  ratePlanName?: string | null;
}): string {
  const room = option.roomName?.trim() || 'Room';
  const meal = mealPlanLabel(option.ratePlanName);
  return meal ? `${room} · ${meal}` : room;
}
