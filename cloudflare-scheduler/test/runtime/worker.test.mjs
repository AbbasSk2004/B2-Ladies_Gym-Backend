import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { setDefaultResultOrder } from "node:dns";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";
import { signedHeaders, verify } from "../../src/auth.ts";

const syncSecret = "local-sync-secret-".repeat(4);
const callbackSecret = "local-callback-secret-".repeat(4);
// Bind localhost consistently with workerd's local network resolution on Windows.
setDefaultResultOrder("ipv4first");

// Test-only subclass is appended to the dry-run bundle, never to deployment source.
// It lets the native workerd runtime invoke alarms and inspect actual SQLite state.
const testSubclass = `
export class TestGymScheduler extends GymScheduler {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if(path === '/__alarm') { await this.alarm(); return new Response('ok'); }
    if(path === '/__storage') return Response.json(Object.fromEntries(await this.ctx.storage.list()));
    if(path === '/__sqlite') return Response.json([...this.ctx.storage.sql.exec('SELECT name FROM sqlite_master')]);
    return super.fetch(request);
  }
}`;

test(
  "Worker and singleton SQLite Durable Object run in workerd",
  { timeout: 90000 },
  async (t) => {
    let nextWakeAt = null;
    let backendEnabled = true;
    let backendStatus = 200;
    let dispatches = 0;
    let requests = 0;
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        const request = new Request(`http://localhost${req.url}`, {
          method: req.method,
          headers: req.headers,
          body: req.method === "GET" ? undefined : body,
        });
        assert.equal(await verify(request, callbackSecret, body), true);
        requests++;
        if (req.method === "POST") {
          assert.equal(req.url, "/api/v1/internal/automation/dispatch");
          assert.equal(body, "{}");
          dispatches++;
          nextWakeAt = null;
        } else assert.equal(req.url, "/api/v1/internal/automation/schedule");
        res.writeHead(backendStatus, {
          "content-type": "application/json",
          ...(backendStatus === 302 ? { location: "/must-not-follow" } : {}),
        });
        res.end(
          JSON.stringify({
            enabled: backendEnabled,
            nextWakeAt,
            privateMember: "never persist this",
          }),
        );
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "test backend assertion failed" }));
        throw error;
      }
    });
    server.listen(0, "localhost");
    await once(server, "listening");
    let mf;
    try {
      const script = await readFile(
        new URL("../../dist/worker.js", import.meta.url),
        "utf8",
      );
      mf = new Miniflare(
        convertV4MiniflareOptions({
          host: "localhost",
          port: 0,
          cf: false,
          telemetry: { enabled: false },
          modules: true,
          script: script + testSubclass,
          compatibilityDate: "2026-11-12",
          log: new Log(LogLevel.ERROR),
          durableObjects: {
            SCHEDULER: { className: "TestGymScheduler", useSQLite: true },
          },
          bindings: {
            SCHEDULER_ENABLED: "true",
            BACKEND_BASE_URL: `http://localhost:${server.address().port}`,
            SCHEDULER_SYNC_SECRET: syncSecret,
            SCHEDULER_CALLBACK_SECRET: callbackSecret,
          },
        }),
      );
      await mf.ready;
      const namespace = await mf.getDurableObjectNamespace("SCHEDULER");
      const stub = namespace.get(namespace.idFromName("singleton"));
      const invoke = (path, method = "POST") =>
        stub.fetch(`http://localhost${path}`, { method });
      const status = async () => {
        const result = await invoke("/status", "GET");
        return result.json();
      };
      const publicRequest = async (
        path = "/sync",
        method = "POST",
        body = "{}",
        headers = {},
      ) =>
        mf.dispatchFetch(`http://localhost${path}`, {
          method,
          body: method === "GET" ? undefined : body,
          headers: {
            ...(await signedHeaders(syncSecret, method, path, body)),
            ...headers,
          },
        });

      await t.test("health makes no backend or storage request", async () => {
        const result = await mf.dispatchFetch("http://localhost/health");
        assert.deepEqual(await result.json(), { status: "ok", enabled: true });
        assert.equal(requests, 0);
      });
      await t.test(
        "public unauthenticated, malformed and internal routes fail closed",
        async () => {
          assert.equal(
            (
              await mf.dispatchFetch("http://localhost/sync", {
                method: "POST",
                body: "{}",
              })
            ).status,
            401,
          );
          assert.equal(
            (await publicRequest("/sync", "POST", '{"at":1}')).status,
            400,
          );
          assert.equal(
            (await mf.dispatchFetch("http://localhost/status")).status,
            401,
          );
          assert.equal(
            (
              await mf.dispatchFetch("http://localhost/reconcile", {
                method: "POST",
              })
            ).status,
            404,
          );
          assert.equal(
            (
              await mf.dispatchFetch("http://localhost/__alarm", {
                method: "POST",
              })
            ).status,
            404,
          );
          assert.equal(requests, 0);
        },
      );
      await t.test(
        "signed notification persists an alarm and SQLite backing is active",
        async () => {
          const result = await publicRequest();
          assert.equal(result.status, 202);
          const value = await status();
          assert.ok(value.nextAlarmAt > Date.now() - 1000);
          const sqlite = await invoke("/__sqlite", "GET");
          assert.ok(Array.isArray(await sqlite.json()));
        },
      );
      await t.test(
        "reconciliation removes idle alarm then schedules earlier authoritative work",
        async () => {
          await invoke("/reconcile");
          assert.equal((await status()).nextAlarmAt, null);
          nextWakeAt = new Date(Date.now() + 7200000).toISOString();
          await invoke("/reconcile");
          assert.equal((await status()).nextAlarmAt, Date.parse(nextWakeAt));
          nextWakeAt = new Date(Date.now() + 3600000).toISOString();
          await invoke("/reconcile");
          assert.equal((await status()).nextAlarmAt, Date.parse(nextWakeAt));
          assert.equal(dispatches, 0);
        },
      );
      await t.test(
        "real alarm dispatcher honors signatures and duplicate execution",
        async () => {
          nextWakeAt = new Date(Date.now() - 1000).toISOString();
          await invoke("/__alarm");
          await invoke("/__alarm");
          assert.equal(dispatches, 1);
          assert.equal((await status()).nextAlarmAt, null);
        },
      );
      await t.test(
        "persistent storage includes no backend payloads or customer state",
        async () => {
          const result = await invoke("/__storage", "GET");
          const stored = await result.json();
          assert.deepEqual(Object.keys(stored), ["scheduler"]);
          assert.equal(
            JSON.stringify(stored).includes("never persist this"),
            false,
          );
          assert.deepEqual(
            Object.keys(stored.scheduler).sort(),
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
        },
      );
      await t.test(
        "callback errors persist a cooldown that notifications do not bypass",
        async () => {
          backendStatus = 503;
          await invoke("/__alarm");
          const failed = await status();
          assert.equal(failed.lastError, "backend_http_503");
          assert.ok(failed.nextAlarmAt > Date.now() + 59000);
          await publicRequest();
          assert.equal((await status()).nextAlarmAt, failed.nextAlarmAt);
        },
      );
      await t.test(
        "redirect responses are rejected without following their target",
        async () => {
          backendStatus = 302;
          const before = requests;
          await invoke("/reconcile");
          assert.equal((await status()).lastError, "backend_http_302");
          assert.equal(requests, before + 1);
        },
      );
      await t.test(
        "backend disabled removes the alarm and records no delivery",
        async () => {
          backendStatus = 200;
          backendEnabled = false;
          nextWakeAt = null;
          await invoke("/reconcile");
          assert.equal((await status()).nextAlarmAt, null);
          assert.equal(dispatches, 1);
        },
      );
      await t.test("signed status exposes only operational state", async () => {
        const result = await publicRequest("/status", "GET", "");
        assert.equal(result.status, 200);
        const value = await result.json();
        assert.ok(value.lastSyncAt);
        assert.ok(value.lastDispatchAt);
        assert.equal(JSON.stringify(value).includes("secret"), false);
      });
    } finally {
      try {
        if (mf) await mf.dispose();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    }
  },
);
