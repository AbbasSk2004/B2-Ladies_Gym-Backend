import {
  schedulerSignature,
  verifySchedulerSignature,
  DISPATCH_PATH,
} from "../src/domain/automation/scheduler-auth";

describe("scheduler request signatures", () => {
  const secret = "c".repeat(32);
  const timestamp = "1794895200";
  const now = Number(timestamp) * 1000;
  const body = Buffer.from("{}");
  const signature =
    "97012af843b867210b57751d4dd6400f42f3b04821208c117173632115e2e5c0";

  it("matches the documented newline-delimited SHA256/HMAC protocol", () => {
    expect(
      schedulerSignature(secret, timestamp, "POST", DISPATCH_PATH, body),
    ).toBe(signature);
    expect(
      verifySchedulerSignature(
        secret,
        timestamp,
        signature,
        "POST",
        DISPATCH_PATH,
        body,
        now,
      ),
    ).toBe(true);
  });

  it.each([
    [
      "different raw JSON bytes",
      secret,
      timestamp,
      signature,
      "POST",
      DISPATCH_PATH,
      Buffer.from("{ }"),
    ],
    ["wrong method", secret, timestamp, signature, "GET", DISPATCH_PATH, body],
    [
      "query string",
      secret,
      timestamp,
      signature,
      "POST",
      `${DISPATCH_PATH}?force=1`,
      body,
    ],
    [
      "wrong secret",
      "d".repeat(32),
      timestamp,
      signature,
      "POST",
      DISPATCH_PATH,
      body,
    ],
    [
      "short secret",
      "short",
      timestamp,
      signature,
      "POST",
      DISPATCH_PATH,
      body,
    ],
    [
      "duplicate timestamps",
      secret,
      [timestamp, timestamp],
      signature,
      "POST",
      DISPATCH_PATH,
      body,
    ],
    [
      "duplicate signatures",
      secret,
      timestamp,
      [signature, signature],
      "POST",
      DISPATCH_PATH,
      body,
    ],
    [
      "malformed timestamp",
      secret,
      `${timestamp}.0`,
      signature,
      "POST",
      DISPATCH_PATH,
      body,
    ],
    [
      "non-hex signature",
      secret,
      timestamp,
      "z".repeat(64),
      "POST",
      DISPATCH_PATH,
      body,
    ],
  ] as const)(
    "rejects %s",
    (_label, key, time, signed, method, path, bytes) => {
      expect(
        verifySchedulerSignature(key, time, signed, method, path, bytes, now),
      ).toBe(false);
    },
  );

  it("bounds both past and future replay windows to five minutes", () => {
    for (const offset of [-300, 300]) {
      expect(
        verifySchedulerSignature(
          secret,
          timestamp,
          signature,
          "POST",
          DISPATCH_PATH,
          body,
          now + offset * 1000,
        ),
      ).toBe(true);
    }
    for (const offset of [-301, 301]) {
      expect(
        verifySchedulerSignature(
          secret,
          timestamp,
          signature,
          "POST",
          DISPATCH_PATH,
          body,
          now + offset * 1000,
        ),
      ).toBe(false);
    }
  });
});
