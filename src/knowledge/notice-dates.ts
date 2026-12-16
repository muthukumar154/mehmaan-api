/**
 * Dates for hotel notices.
 *
 * Staff pick calendar days in the hotel's own timezone. "Until 5 Dec" means
 * the whole of 5 Dec where the hotel is, so a date-only end becomes 23:59:59.999
 * in that timezone, and a date-only start becomes 00:00 there. A full ISO
 * timestamp is taken as given. No date library: Intl knows every IANA zone.
 */

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Offset of `timeZone` from UTC at `instant`, in milliseconds (IST → +19800000). */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const value = (type: string): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  const asUtc = Date.UTC(
    value('year'),
    value('month') - 1,
    value('day'),
    value('hour'),
    value('minute'),
    value('second'),
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * Parses a notice boundary. Returns null for empty input, undefined for an
 * unparseable one (the caller rejects it).
 */
export function parseNoticeDate(
  value: string | null | undefined,
  timeZone: string,
  edge: 'start' | 'end',
): Date | null | undefined {
  const text = value?.trim();
  if (!text) return null;

  const day = DATE_ONLY.exec(text);
  if (day) {
    const [, year, month, date] = day.map(Number);
    const wall =
      edge === 'start'
        ? Date.UTC(year, month - 1, date, 0, 0, 0, 0)
        : Date.UTC(year, month - 1, date, 23, 59, 59, 999);
    if (Number.isNaN(wall) || new Date(wall).getUTCDate() !== date) return undefined;
    // Two passes: the offset at the guessed instant, then at the corrected one,
    // so a boundary on a DST change still lands on the right wall-clock time.
    let instant = wall - zoneOffsetMs(new Date(wall), timeZone);
    instant = wall - zoneOffsetMs(new Date(instant), timeZone);
    return new Date(instant);
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export type NoticeState = 'scheduled' | 'live' | 'ended' | 'off';

export function noticeState(
  notice: { active: boolean; effectiveFrom: Date | null; effectiveTo: Date | null },
  now: Date = new Date(),
): NoticeState {
  if (!notice.active) return 'off';
  if (notice.effectiveTo && notice.effectiveTo.getTime() < now.getTime()) return 'ended';
  if (notice.effectiveFrom && notice.effectiveFrom.getTime() > now.getTime()) return 'scheduled';
  return 'live';
}
