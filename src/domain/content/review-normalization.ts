import { normalizePhone } from "../../core/util/normalize";
import { toWhatsAppUrl } from "./social";

export function normalizeReviewName(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

/** Reuses contact validation and the content module's Lebanese dialing rules. */
export function normalizeReviewPhone(value: string): string | null {
  const validated = normalizePhone(value);
  if (!validated) return null;
  // A country code without + is also a common way to paste a Lebanese number.
  const international = /^961\d{7,8}$/.test(validated)
    ? `+${validated}`
    : validated;
  const url = toWhatsAppUrl(international);
  const digits = url?.split("/").pop();
  if (!digits || !/^[1-9]\d{6,14}$/.test(digits)) return null;
  if (digits.startsWith("961") && !/^961\d{7,8}$/.test(digits)) return null;
  return `+${digits}`;
}
