import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { sign, signedHeaders, verify, validSecret } from "../src/auth.ts";

const secret = "sync-test-secret-".repeat(4);
const now = Date.UTC(2026, 10, 12, 8);
const timestamp = String(now / 1000);
const body = "{}";
const request = async (overrides = {}) =>
  new Request(overrides.url ?? "https://worker.example/sync", {
    method: "POST",
    body: overrides.body ?? body,
    headers: {
      ...(await signedHeaders(secret, "POST", "/sync", body, now)),
      ...overrides.headers,
    },
  });

test("HMAC matches independently implemented backend protocol", async () => {
  const digest = createHash("sha256").update(body).digest("hex");
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}\nPOST\n/sync\n${digest}`)
    .digest("hex");
  assert.equal(await sign(secret, timestamp, "POST", "/sync", body), expected);
  assert.equal(await verify(await request(), secret, body, now), true);
});
test("body tampering fails signature", async () =>
  assert.equal(await verify(await request(), secret, "[]", now), false));
test("path tampering fails signature", async () =>
  assert.equal(
    await verify(
      await request({ url: "https://worker.example/status" }),
      secret,
      body,
      now,
    ),
    false,
  ));
test("query strings are rejected even with an otherwise valid signature", async () =>
  assert.equal(
    await verify(
      await request({ url: "https://worker.example/sync?x=1" }),
      secret,
      body,
      now,
    ),
    false,
  ));
test("wrong directional secret is rejected", async () =>
  assert.equal(
    await verify(await request(), "other-secret-".repeat(5), body, now),
    false,
  ));
test("expired signature is rejected", async () =>
  assert.equal(
    await verify(await request(), secret, body, now + 301_000),
    false,
  ));
test("future signature outside replay window is rejected", async () =>
  assert.equal(
    await verify(await request(), secret, body, now - 301_000),
    false,
  ));
test("repeated valid notifications within the replay window are harmless and authorized", async () => {
  assert.equal(
    await verify(await request(), secret, body, now + 300_000),
    true,
  );
  assert.equal(
    await verify(await request(), secret, body, now + 300_000),
    true,
  );
});
test("malformed timestamps and signatures are rejected", async () => {
  for (const timestamp of ["", "12", "1794470400.0", "-1794470400"]) {
    assert.equal(
      await verify(
        await request({ headers: { "x-scheduler-timestamp": timestamp } }),
        secret,
        body,
        now,
      ),
      false,
    );
  }
  for (const signature of [
    "",
    "f".repeat(63),
    "A".repeat(64),
    "z".repeat(64),
  ]) {
    assert.equal(
      await verify(
        await request({ headers: { "x-scheduler-signature": signature } }),
        secret,
        body,
        now,
      ),
      false,
    );
  }
});
test("short or missing secrets fail closed", async () => {
  assert.equal(validSecret(undefined), false);
  assert.equal(validSecret("a".repeat(31)), false);
  assert.equal(await verify(await request(), "short", body, now), false);
  await assert.rejects(sign("short", timestamp, "POST", "/sync", body));
});
