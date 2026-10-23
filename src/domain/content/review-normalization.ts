import { normalizePhone } from "../../core/util/normalize";

export function normalizeReviewName(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

/** Shares canonical contact normalization; reviews require a complete country code. */
export function normalizeReviewPhone(value: string): string | null {
  const phone = normalizePhone(value);
  if (!phone || !/^\+[1-9]\d{6,14}$/.test(phone)) return null;
  if (phone.startsWith('+961') && !/^\+961\d{7,8}$/.test(phone)) return null;
  return phone;
}
