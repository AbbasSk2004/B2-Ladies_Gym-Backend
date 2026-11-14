import { Inject, Injectable } from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";

/** Provider failures deliberately retain only codes, never tokens or payloads. */
export class WhatsAppGraphError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly ambiguous: boolean,
    readonly retryAfterSeconds = 60,
  ) {
    super(`WhatsApp provider request failed (${code})`);
    this.name = "WhatsAppGraphError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

@Injectable()
export class WhatsAppGraphClient {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async request(
    path: string,
    token: string,
    options: {
      method?: "GET" | "POST";
      query?: Record<string, string>;
      body?: Record<string, unknown>;
      deadlineAt?: number;
    } = {},
  ): Promise<Record<string, unknown>> {
    if (!/^[a-zA-Z0-9_/]+$/.test(path))
      throw new WhatsAppGraphError("INVALID_PATH", false, false);
    const method = options.method ?? "GET";
    const remaining =
      options.deadlineAt === undefined
        ? 15_000
        : options.deadlineAt - Date.now();
    if (remaining <= 0) throw new WhatsAppGraphError("DEADLINE", true, false);
    const url = new URL(
      `https://graph.facebook.com/${this.config.whatsapp.graphApiVersion}/${path}`,
    );
    for (const [name, value] of Object.entries(options.query ?? {}))
      url.searchParams.set(name, value);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(15_000, Math.floor(remaining))),
        ),
        redirect: "error",
      });
    } catch {
      // A timed out send can already have reached Meta. Retrying it risks a duplicate.
      throw new WhatsAppGraphError(
        "TRANSPORT",
        method === "GET",
        method === "POST",
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new WhatsAppGraphError(
        "INVALID_RESPONSE",
        method === "GET",
        method === "POST",
      );
    }
    if (!response.ok || (isRecord(payload) && isRecord(payload.error))) {
      const error =
        isRecord(payload) && isRecord(payload.error) ? payload.error : {};
      const code =
        typeof error.code === "number"
          ? String(error.code)
          : `HTTP_${response.status}`;
      const rateLimited =
        response.status === 429 ||
        ["4", "17", "32", "613", "130429", "131056"].includes(code);
      const transient = response.status >= 500 || error.is_transient === true;
      const retryAfter = Number(response.headers.get("retry-after"));
      throw new WhatsAppGraphError(
        code,
        rateLimited || (method === "GET" && transient),
        method === "POST" && transient && !rateLimited,
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter, 3600)
          : 60,
      );
    }
    if (!isRecord(payload))
      throw new WhatsAppGraphError(
        "INVALID_RESPONSE",
        false,
        method === "POST",
      );
    return payload;
  }

  /** Cursor pagination never follows provider-controlled URLs with a bearer token. */
  async list(
    path: string,
    token: string,
    fields: string,
    deadlineAt?: number,
  ): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      const payload = await this.request(path, token, {
        query: { fields, limit: "100", ...(after ? { after } : {}) },
        ...(deadlineAt === undefined ? {} : { deadlineAt }),
      });
      if (!Array.isArray(payload.data) || !payload.data.every(isRecord))
        throw new WhatsAppGraphError("INVALID_LIST", false, false);
      rows.push(...payload.data);
      const paging = isRecord(payload.paging) ? payload.paging : {};
      if (!paging.next) return rows;
      const cursors = isRecord(paging.cursors) ? paging.cursors : {};
      if (typeof cursors.after !== "string" || cursors.after === after)
        throw new WhatsAppGraphError("INVALID_CURSOR", false, false);
      after = cursors.after;
    }
    throw new WhatsAppGraphError("PAGINATION_LIMIT", false, false);
  }
}
