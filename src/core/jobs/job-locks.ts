/**
 * Advisory lock keys for scheduled jobs.
 *
 * Every job is written to be idempotent, so running one twice is harmless; the
 * lock exists so that a second instance — or a run that overruns its interval —
 * does not perform the same work concurrently and produce interleaved writes.
 *
 * Values are arbitrary but must be unique across the application.
 */
export const JOB_LOCKS = {
  MEMBERSHIP_EXPIRY: 1_001,
  MEMBERSHIP_REMINDERS: 1_002,
  CLASS_COMPLETION: 1_003,
  PAYMENT_RECONCILIATION: 1_004,
  WHATSAPP_INBOX: 1_005,
  WHATSAPP_OUTBOX: 1_006,
} as const;
