/**
 * Normalises a guest-supplied phone number to digits with a country code.
 * Pure and dependency-free so evals can exercise it without a DB or an LLM.
 */
export function normalizePhone(
  raw: string | null | undefined,
  defaultCountryCode = '91',
): string | null {
  if (!raw) return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;

  // An explicit international prefix: trust the digits, require a sane length.
  if (trimmed.startsWith('+')) {
    return digits.length >= 8 && digits.length <= 15 ? digits : null;
  }

  // Local 10-digit number (India default).
  if (digits.length === 10) {
    return `${defaultCountryCode}${digits}`;
  }

  // Trunk-prefixed local number: 0XXXXXXXXXX.
  if (digits.length === 11 && digits.startsWith('0')) {
    return `${defaultCountryCode}${digits.slice(1)}`;
  }

  // Already carries a country code.
  if (digits.length >= 11 && digits.length <= 15) {
    return digits;
  }

  return null;
}

/** Formats stored digits back to E.164 for outbound API calls. */
export function toE164(raw: string | null | undefined, defaultCountryCode = '91'): string | null {
  const normalized = normalizePhone(raw, defaultCountryCode);
  return normalized ? `+${normalized}` : null;
}
