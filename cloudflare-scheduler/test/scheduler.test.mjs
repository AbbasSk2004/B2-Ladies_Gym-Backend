import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import {
  Scheduler,
  STATE_KEY,
  SCHEDULE_PATH,
  DISPATCH_PATH,
  readLimited,
} from "../src/scheduler.ts";

class MemoryStorage {
  values = new Map();
  alarm = null;
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    this.values.set(key, structuredClone(value));
  }
  async getAlarm() {
    return this.alarm;
  }
  async setAlarm(value) {
    this.alarm = value;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}
const json = (value, status = 200) => Response.json(value, { status });
function setup({ enabled = true, fetcher, timeoutMs = 50, env = {} } = {}) {
  let now = Date.UTC(2026, 10, 12, 8);
  let next = null;
  const storage = new MemoryStorage();
  const calls = [];
  const config = {
    SCHEDULER_ENABLED: String(enabled),
    BACKEND_BASE_URL: "https://backend.example",
    SCHEDULER_CALLBACK_SECRET: "callback-test-secret-".repeat(4),
    ...env,
  };
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options });
    return fetcher
      ? fetcher(url, options)
      : json({ enabled: true, nextWakeAt: next });
  };
  const scheduler = new Scheduler(storage, config, {
    now: () => now,
    random: () => 0,
    fetch,
    timeoutMs,
  });
  return {
    scheduler,
    storage,
    calls,
    config,
    setNext: (offset) => {
      next = offset === null ? null : new Date(now + offset).toISOString();
    },
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
    fetch,
  };
}

test("notification persists a near-term alarm without contacting the backend", async () => {
  const f = setup();
  await f.scheduler.notify();
  assert.equal(f.storage.alarm, f.now() + 1000);
  assert.equal(f.calls.length, 0);
});
test("repeated notifications cannot postpone an existing earlier alarm", async () => {
  const f = setup();
  await f.scheduler.notify();
  const first = f.storage.alarm;
  f.advance(500);
  await f.scheduler.notify();
  assert.equal(f.storage.alarm, first);
});
test("no pending work removes the alarm", async () => {
  const f = setup();
  await f.scheduler.notify();
  await f.scheduler.reconcile();
  assert.equal(f.storage.alarm, null);
});
test("reconciliation schedules authoritative future work without dispatching", async () => {
  const f = setup();
  f.setNext(3600000);
  await f.scheduler.reconcile();
  assert.equal(f.storage.alarm, f.now() + 3600000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, "GET");
});
test("earlier pending task replaces a later wakeup", async () => {
  const f = setup();
  f.setNext(7200000);
  await f.scheduler.reconcile();
  f.setNext(3600000);
  await f.scheduler.reconcile();
  assert.equal(f.storage.alarm, f.now() + 3600000);
});
test("late and out-of-order notifications carry no timestamps and use current backend state", async () => {
  const f = setup();
  f.setNext(7200000);
  await f.scheduler.reconcile();
  f.setNext(30000);
  await f.scheduler.notify();
  await f.scheduler.notify();
  await f.scheduler.alarm();
  assert.equal(f.storage.alarm, f.now() + 30000);
  assert.ok(f.calls.every((call) => call.method === "GET"));
});
test("due alarm signs GET and POST and re-arms from dispatch response", async () => {
  const f = setup({
    fetcher: (_url, options) =>
      json({
        enabled: true,
        nextWakeAt:
          options.method === "GET"
            ? new Date(f.now() - 1).toISOString()
            : new Date(f.now() + 3600000).toISOString(),
      }),
  });
  await f.scheduler.alarm();
  assert.equal(f.calls.length, 2);
  assert.equal(f.storage.alarm, f.now() + 3600000);
  for (const call of f.calls) {
    const body = call.method === "POST" ? "{}" : "";
    const path = call.method === "POST" ? DISPATCH_PATH : SCHEDULE_PATH;
    assert.equal(new URL(call.url).pathname, path);
    const digest = createHash("sha256").update(body).digest("hex");
    const expected = createHmac("sha256", f.config.SCHEDULER_CALLBACK_SECRET)
      .update(
        `${Math.floor(f.now() / 1000)}\n${call.method}\n${path}\n${digest}`,
      )
      .digest("hex");
    assert.equal(call.headers["x-scheduler-signature"], expected);
    assert.equal(call.redirect, "manual");
  }
});
test("duplicate alarm rechecks task state and does not redispatch completed work", async () => {
  let delivered = false;
  const f = setup({
    fetcher: (_url, options) => {
      if (options.method === "POST") delivered = true;
      return json({
        enabled: true,
        nextWakeAt: delivered ? null : new Date(f.now() - 1).toISOString(),
      });
    },
  });
  await f.scheduler.alarm();
  await f.scheduler.alarm();
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
  assert.equal(f.storage.alarm, null);
});
test("concurrent reconciliation is serialized so stale responses cannot overwrite earlier work", async () => {
  let release;
  let count = 0;
  const first = new Promise((resolve) => {
    release = resolve;
  });
  const f = setup({
    fetcher: async () => {
      count++;
      if (count === 1) {
        await first;
        return json({
          enabled: true,
          nextWakeAt: new Date(f.now() + 7200000).toISOString(),
        });
      }
      return json({
        enabled: true,
        nextWakeAt: new Date(f.now() + 5000).toISOString(),
      });
    },
  });
  const a = f.scheduler.reconcile(),
    b = f.scheduler.reconcile();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(count, 1);
  release();
  await Promise.all([a, b]);
  assert.equal(f.storage.alarm, f.now() + 5000);
});
test("five-minute reconciliation repairs a missed notification", async () => {
  const f = setup();
  f.setNext(-300000);
  assert.equal(f.storage.alarm, null);
  await f.scheduler.reconcile();
  assert.equal(f.storage.alarm, f.now() + 1000);
  assert.equal(f.calls.length, 1);
});
test("HTTP failures persist bounded retry alarms beyond Cloudflare automatic retries", async () => {
  const f = setup({
    fetcher: () => json({ private: "must not be stored" }, 503),
  });
  for (let i = 0; i < 10; i++) {
    await f.scheduler.alarm();
    const delay = f.storage.alarm - f.now();
    assert.ok(delay >= 60000 && delay <= 300000);
    f.advance(delay);
  }
  const state = await f.storage.get(STATE_KEY);
  assert.equal(state.failures, 10);
  assert.equal(state.lastError, "backend_http_503");
  assert.ok(!JSON.stringify(state).includes("must not be stored"));
});
test("synchronization cannot bypass failure cooldown", async () => {
  const f = setup({ fetcher: () => json({}, 503) });
  await f.scheduler.alarm();
  const retry = f.storage.alarm;
  await f.scheduler.notify();
  assert.equal(f.storage.alarm, retry);
});
test("reconciliation cannot bypass backend no-progress cooldown", async () => {
  const f = setup({
    fetcher: (_url, options) =>
      json({
        enabled: true,
        nextWakeAt: new Date(
          f.now() + (options.method === "POST" ? 60000 : -1),
        ).toISOString(),
        retryNotBefore:
          options.method === "POST"
            ? new Date(f.now() + 60000).toISOString()
            : null,
      }),
  });
  await f.scheduler.alarm();
  const cooldown = f.storage.alarm;
  await f.scheduler.reconcile();
  assert.equal(f.storage.alarm, cooldown);
  await f.scheduler.notify();
  await f.scheduler.alarm();
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
});
test("an ordinary near-future task does not impose a cooldown on newly created due work", async () => {
  const f = setup({
    fetcher: (_url, options) =>
      json({
        enabled: true,
        nextWakeAt: new Date(
          f.now() + (options.method === "POST" ? 30000 : -1),
        ).toISOString(),
      }),
  });
  await f.scheduler.alarm();
  await f.scheduler.notify();
  assert.equal(f.storage.alarm, f.now() + 1000);
});
test("backend timeout re-arms recovery", async () => {
  const f = setup({
    fetcher: (_url, { signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      ),
    timeoutMs: 5,
  });
  await f.scheduler.alarm();
  const state = await f.storage.get(STATE_KEY);
  assert.equal(state.lastError, "backend_timeout");
  assert.equal(f.storage.alarm, f.now() + 60000);
});

test("rejected HTTP and content-type responses release their unread bodies", async () => {
  for (const [status, contentType, error] of [
    [503, "application/json", "backend_http_503"],
    [302, "application/json", "backend_http_302"],
    [200, "text/html", "invalid_response"],
  ]) {
    let cancelled = false;
    const f = setup({
      fetcher: () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status, headers: { "content-type": contentType } },
        ),
    });
    await f.scheduler.alarm();
    assert.equal(cancelled, true);
    assert.equal((await f.storage.get(STATE_KEY)).lastError, error);
    assert.equal(f.storage.alarm, f.now() + 60000);
  }
});
test("malformed successful backend responses do not lose wakeups", async () => {
  for (const value of [
    null,
    {},
    { enabled: true, nextWakeAt: "not-a-date" },
    { enabled: true, nextWakeAt: 123 },
  ]) {
    const f = setup({ fetcher: () => json(value) });
    await f.scheduler.alarm();
    assert.equal(f.storage.alarm, f.now() + 60000);
  }
});
test("a redirect or network error receives a safe generic failure code", async () => {
  const f = setup({
    fetcher: () => {
      throw new Error("https://secret:password@backend.example");
    },
  });
  await f.scheduler.alarm();
  assert.equal(
    (await f.storage.get(STATE_KEY)).lastError,
    "callback_unavailable",
  );
});
test("disabled Worker makes no backend requests and clears a stale alarm", async () => {
  const f = setup({ enabled: false });
  f.storage.alarm = f.now() + 1000;
  await f.scheduler.notify();
  await f.scheduler.reconcile();
  await f.scheduler.alarm();
  assert.equal(f.calls.length, 0);
  assert.equal(f.storage.alarm, null);
});
test("disabled backend clears future alarm and never dispatches", async () => {
  const f = setup({
    fetcher: () => json({ enabled: false, nextWakeAt: null }),
  });
  await f.scheduler.alarm();
  assert.equal(f.calls.length, 1);
  assert.equal(f.storage.alarm, null);
});
test("invalid backend origin and short callback secrets fail closed", async () => {
  for (const env of [
    { BACKEND_BASE_URL: "http://backend.example" },
    { BACKEND_BASE_URL: "https://backend.example/api" },
    { BACKEND_BASE_URL: "https://user:pass@backend.example" },
    { SCHEDULER_CALLBACK_SECRET: "short" },
  ]) {
    const f = setup({ env });
    await f.scheduler.alarm();
    assert.equal(f.calls.length, 0);
    assert.equal(
      (await f.storage.get(STATE_KEY)).lastError,
      "invalid_configuration",
    );
  }
});
test("restarted object uses durable retry cooldown", async () => {
  const f = setup({ fetcher: () => json({}, 503) });
  await f.scheduler.alarm();
  const alarm = f.storage.alarm;
  const restarted = new Scheduler(f.storage, f.config, {
    now: f.now,
    fetch: f.fetch,
  });
  await restarted.notify();
  assert.equal(f.storage.alarm, alarm);
});
test("retry jitter stays inside the five-minute ceiling", async () => {
  const f = setup({ fetcher: () => json({}, 503) });
  const jittered = new Scheduler(f.storage, f.config, {
    now: f.now,
    fetch: f.fetch,
    random: () => 1,
  });
  await jittered.alarm();
  assert.equal(f.storage.alarm - f.now(), 72_000);
  for (let count = 0; count < 6; count++) {
    f.advance(f.storage.alarm - f.now());
    await jittered.alarm();
    assert.ok(f.storage.alarm - f.now() <= 300_000);
  }
});
test("storage contains only fixed operational fields, never backend task or member fields", async () => {
  const f = setup({
    fetcher: () =>
      json({
        enabled: true,
        nextWakeAt: null,
        member: { name: "private" },
        message: "private",
        tasks: [{ id: "private" }],
      }),
  });
  await f.scheduler.reconcile();
  const state = await f.storage.get(STATE_KEY);
  assert.deepEqual(
    Object.keys(state).sort(),
    [
      "nextAlarmAt",
      "cooldownUntil",
      "failures",
      "lastSyncAt",
      "lastDispatchAt",
      "lastErrorAt",
      "lastError",
    ].sort(),
  );
  assert.equal(f.storage.values.size, 1);
  assert.ok(!JSON.stringify(state).includes("private"));
});
test("bounded response reader rejects oversized and handles empty bodies", async () => {
  await assert.rejects(readLimited(new Response("123"), 2));
  assert.equal(await readLimited(new Response(null), 2), "");
  assert.equal(await readLimited(new Response("{}"), 2), "{}");
});
