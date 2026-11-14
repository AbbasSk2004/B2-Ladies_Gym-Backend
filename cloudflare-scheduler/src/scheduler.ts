import { signedHeaders, validSecret } from "./auth.ts";

export const SCHEDULE_PATH = "/api/v1/internal/automation/schedule";
export const DISPATCH_PATH = "/api/v1/internal/automation/dispatch";
export const MIN_ALARM_DELAY_MS = 1_000;
export const MAX_BACKOFF_MS = 300_000;
export const REQUEST_TIMEOUT_MS = 50_000;
export const STATE_KEY = "scheduler";

export interface Environment {
  SCHEDULER_ENABLED?: string;
  BACKEND_BASE_URL?: string;
  SCHEDULER_SYNC_SECRET?: string;
  SCHEDULER_CALLBACK_SECRET?: string;
}

export interface State {
  nextAlarmAt: number | null;
  cooldownUntil: number;
  failures: number;
  lastSyncAt: number | null;
  lastDispatchAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
}

export interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface Schedule {
  enabled: boolean;
  nextWakeAt: string | null;
  retryNotBefore?: string | null;
}
type Dependencies = {
  now?: () => number;
  random?: () => number;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const initialState = (): State => ({
  nextAlarmAt: null,
  cooldownUntil: 0,
  failures: 0,
  lastSyncAt: null,
  lastDispatchAt: null,
  lastErrorAt: null,
  lastError: null,
});

class CallbackError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** PostgreSQL owns all task state. This object stores one wakeup and operational counters. */
export class Scheduler {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly storage: Storage;
  private readonly env: Environment;

  constructor(
    storage: Storage,
    env: Environment,
    dependencies: Dependencies = {},
  ) {
    this.storage = storage;
    this.env = env;
    this.now = dependencies.now ?? Date.now;
    this.random = dependencies.random ?? Math.random;
    this.fetcher = dependencies.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = dependencies.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }

  enabled() {
    return this.env.SCHEDULER_ENABLED === "true";
  }

  private async state() {
    return (await this.storage.get<State>(STATE_KEY)) ?? initialState();
  }

  private async save(state: State, alarm: number | null) {
    // Persist the replacement alarm before metadata. A crash between writes can cause
    // an extra wakeup, never loss of a future task; reconciliation repairs metadata.
    if (alarm === null) await this.storage.deleteAlarm();
    else await this.storage.setAlarm(alarm);
    state.nextAlarmAt = alarm;
    await this.storage.put(STATE_KEY, state);
  }

  private async disabled(state: State) {
    state.cooldownUntil = 0;
    state.failures = 0;
    await this.save(state, null);
    return { enabled: false, nextAlarmAt: null };
  }

  /** Persist a near-term refresh before acknowledging the business transaction's notification. */
  notify() {
    return this.serial(async () => {
      const state = await this.state();
      if (!this.enabled()) return this.disabled(state);
      const existing = await this.storage.getAlarm();
      const requested = Math.max(
        this.now() + MIN_ALARM_DELAY_MS,
        state.cooldownUntil,
      );
      const next = Math.max(
        existing === null ? requested : Math.min(existing, requested),
        state.cooldownUntil,
      );
      await this.save(state, next);
      return { enabled: true, nextAlarmAt: next };
    });
  }

  /** Cron repairs registration failures; it only reads the schedule and sets an alarm. */
  reconcile() {
    return this.serial(() => this.run(false));
  }

  /** Re-read authoritative state even for duplicate/stale alarms before dispatching. */
  alarm() {
    return this.serial(() => this.run(true));
  }

  status() {
    return this.serial(async () => ({
      enabled: this.enabled(),
      ...(await this.state()),
      nextAlarmAt: await this.storage.getAlarm(),
    }));
  }

  private async run(mayDispatch: boolean) {
    const state = await this.state();
    if (!this.enabled()) return this.disabled(state);
    try {
      const schedule = await this.callback(false);
      state.lastSyncAt = this.now();
      if (!schedule.enabled) {
        state.lastError = null;
        return this.disabled(state);
      }
      let next =
        schedule.nextWakeAt === null ? null : Date.parse(schedule.nextWakeAt);
      if (
        mayDispatch &&
        next !== null &&
        next <= this.now() &&
        state.cooldownUntil <= this.now()
      ) {
        const result = await this.callback(true);
        state.lastDispatchAt = this.now();
        next =
          result.enabled && result.nextWakeAt !== null
            ? Date.parse(result.nextWakeAt)
            : null;
        // Preserve the backend's no-progress cooldown against intervening sync/cron calls.
        state.cooldownUntil = result.retryNotBefore
          ? Math.min(Date.parse(result.retryNotBefore), this.now() + 60_000)
          : 0;
      }
      state.failures = 0;
      state.lastError = null;
      const alarm =
        next === null
          ? null
          : Math.max(
              next,
              this.now() + MIN_ALARM_DELAY_MS,
              state.cooldownUntil,
            );
      await this.save(state, alarm);
      console.info(
        JSON.stringify({
          event: mayDispatch
            ? "scheduler_alarm_completed"
            : "scheduler_reconciled",
          nextAlarmAt: alarm,
          lastDispatchAt: state.lastDispatchAt,
        }),
      );
      return { enabled: true, nextAlarmAt: alarm };
    } catch (error) {
      state.failures = Math.min(state.failures + 1, 32);
      state.lastErrorAt = this.now();
      state.lastError =
        error instanceof CallbackError ? error.code : "callback_unavailable";
      const base = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (state.failures - 1));
      const delay = Math.min(
        MAX_BACKOFF_MS,
        Math.floor(base * (1 + this.random() * 0.2)),
      );
      state.cooldownUntil = this.now() + delay;
      await this.save(state, state.cooldownUntil);
      // Only enumerated codes are logged; never upstream bodies, URLs, headers or members.
      console.warn(
        JSON.stringify({
          event: "scheduler_callback_failed",
          code: state.lastError,
          failures: state.failures,
          retryAt: state.cooldownUntil,
        }),
      );
      return {
        enabled: true,
        nextAlarmAt: state.cooldownUntil,
        error: state.lastError,
      };
    }
  }

  private async callback(dispatch: boolean): Promise<Schedule> {
    if (!validSecret(this.env.SCHEDULER_CALLBACK_SECRET))
      throw new CallbackError("invalid_configuration");
    let origin: URL;
    try {
      origin = new URL(this.env.BACKEND_BASE_URL ?? "");
    } catch {
      throw new CallbackError("invalid_configuration");
    }
    if (
      (origin.protocol !== "https:" &&
        !(origin.protocol === "http:" && origin.hostname === "localhost")) ||
      origin.username ||
      origin.password ||
      origin.pathname !== "/" ||
      origin.search ||
      origin.hash
    )
      throw new CallbackError("invalid_configuration");
    const path = dispatch ? DISPATCH_PATH : SCHEDULE_PATH;
    const method = dispatch ? "POST" : "GET";
    const body = dispatch ? "{}" : "";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(new URL(path, origin), {
        method,
        body: dispatch ? body : undefined,
        headers: await signedHeaders(
          this.env.SCHEDULER_CALLBACK_SECRET,
          method,
          path,
          body,
          this.now(),
        ),
        // workerd supports manual/follow, not redirect:"error". Non-2xx below
        // rejects redirects without sending the signed headers to their target.
        redirect: "manual",
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new CallbackError(`backend_http_${response.status}`);
      }
      if (
        !response.headers
          .get("content-type")
          ?.toLowerCase()
          .includes("application/json")
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new CallbackError("invalid_response");
      }
      const value = await readLimited(response, 16_384);
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new CallbackError("invalid_response");
      }
      if (!parsed || typeof parsed !== "object")
        throw new CallbackError("invalid_response");
      const record = parsed as Record<string, unknown>;
      if (
        typeof record.enabled !== "boolean" ||
        (record.nextWakeAt !== null &&
          (typeof record.nextWakeAt !== "string" ||
            !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(
              record.nextWakeAt,
            ) ||
            !Number.isFinite(Date.parse(record.nextWakeAt))))
      )
        throw new CallbackError("invalid_response");
      if (
        record.retryNotBefore !== undefined &&
        record.retryNotBefore !== null &&
        (typeof record.retryNotBefore !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(
            record.retryNotBefore,
          ) ||
          !Number.isFinite(Date.parse(record.retryNotBefore)))
      )
        throw new CallbackError("invalid_response");
      return {
        enabled: record.enabled,
        nextWakeAt: record.nextWakeAt as string | null,
        retryNotBefore: record.retryNotBefore as string | null | undefined,
      };
    } catch (error) {
      if (controller.signal.aborted) throw new CallbackError("backend_timeout");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export async function readLimited(
  message: Request | Response,
  limit: number,
): Promise<string> {
  const reader = message.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let result = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new CallbackError("invalid_response");
      result += decoder.decode(value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
