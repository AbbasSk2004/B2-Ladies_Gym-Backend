import { DurableObject } from "cloudflare:workers";
import { verify, validSecret } from "./auth.ts";
import { readLimited, Scheduler, type Environment } from "./scheduler.ts";

export interface Env extends Environment {
  SCHEDULER: DurableObjectNamespace<GymScheduler>;
}

function json(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export class GymScheduler extends DurableObject<Env> {
  private readonly scheduler: Scheduler;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.scheduler = new Scheduler(ctx.storage, env);
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/notify")
      return json(await this.scheduler.notify(), 202);
    if (request.method === "POST" && path === "/reconcile")
      return json(await this.scheduler.reconcile());
    if (request.method === "GET" && path === "/status")
      return json(await this.scheduler.status());
    return json({ error: "not_found" }, 404);
  }
  async alarm() {
    await this.scheduler.alarm();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health" && !url.search)
      return json({ status: "ok", enabled: env.SCHEDULER_ENABLED === "true" });
    const sync = request.method === "POST" && url.pathname === "/sync";
    const status = request.method === "GET" && url.pathname === "/status";
    if ((!sync && !status) || url.search)
      return json({ error: "not_found" }, 404);
    if (!validSecret(env.SCHEDULER_SYNC_SECRET))
      return json({ error: "not_configured" }, 503);
    let body: string;
    try {
      body = await readLimited(request, 2);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    if ((sync && body !== "{}") || (status && body !== ""))
      return json({ error: "invalid_request" }, 400);
    if (!(await verify(request, env.SCHEDULER_SYNC_SECRET, body)))
      return json({ error: "unauthorized" }, 401);
    const stub = env.SCHEDULER.get(env.SCHEDULER.idFromName("singleton"));
    return stub.fetch(
      new Request(`https://scheduler.internal/${sync ? "notify" : "status"}`, {
        method: sync ? "POST" : "GET",
      }),
    );
  },
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (env.SCHEDULER_ENABLED !== "true") return;
    const stub = env.SCHEDULER.get(env.SCHEDULER.idFromName("singleton"));
    const response = await stub.fetch(
      new Request("https://scheduler.internal/reconcile", { method: "POST" }),
    );
    if (!response.ok) throw new Error("scheduler_reconciliation_failed");
  },
} satisfies ExportedHandler<Env>;
