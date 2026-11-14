import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SCHEDULE_PATH = "/api/v1/internal/automation/schedule";
export const DISPATCH_PATH = "/api/v1/internal/automation/dispatch";
export const STATUS_PATH = "/api/v1/internal/automation/status";

export function schedulerSignature(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: Buffer | string,
): string {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret)
    .update(`${timestamp}\n${method}\n${path}\n${digest}`)
    .digest("hex");
}

export function verifySchedulerSignature(
  secret: string,
  timestamp: unknown,
  signature: unknown,
  method: string,
  path: string,
  body: Buffer,
  now = Date.now(),
): boolean {
  if (
    Buffer.byteLength(secret) < 32 ||
    typeof timestamp !== "string" ||
    !/^\d{10}$/.test(timestamp) ||
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    return false;
  return timingSafeEqual(
    Buffer.from(signature, "hex"),
    Buffer.from(
      schedulerSignature(secret, timestamp, method, path, body),
      "hex",
    ),
  );
}
