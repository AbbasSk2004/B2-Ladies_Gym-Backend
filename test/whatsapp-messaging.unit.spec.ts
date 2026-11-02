import { jest } from "@jest/globals";
import { loadConfiguration } from "../src/core/config/app-config";
import {
  encryptWhatsAppToken,
  decryptWhatsAppToken,
  whatsAppSyncProgress,
} from "../src/domain/whatsapp/whatsapp-connection.service";
import {
  WhatsAppGraphClient,
  WhatsAppGraphError,
} from "../src/domain/whatsapp/whatsapp-graph";
import { isUsableWhatsAppTemplate } from "../src/domain/whatsapp/whatsapp-messaging.service";

describe("WhatsApp credential encryption and template safety", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  it("encrypts, authenticates, and binds tokens to the verified phone and WABA", () => {
    const token = "test-provider-secret";
    const encrypted = encryptWhatsAppToken(token, key, "waba:phone");
    expect(encrypted).not.toContain(token);
    expect(decryptWhatsAppToken(encrypted, key, "waba:phone")).toBe(token);
    expect(() => decryptWhatsAppToken(encrypted, key, "other:phone")).toThrow();
    expect(() =>
      decryptWhatsAppToken(
        encrypted,
        Buffer.alloc(32, 8).toString("base64"),
        "waba:phone",
      ),
    ).toThrow();
    expect(encryptWhatsAppToken(token, key, "waba:phone")).not.toBe(encrypted);
  });
  it("rejects missing keys, unauthenticated ciphertext and malformed envelopes", () => {
    expect(() => encryptWhatsAppToken("secret", "", "account")).toThrow();
    expect(() =>
      decryptWhatsAppToken("v1.bad.bad.bad", key, "account"),
    ).toThrow();
  });
  const template = {
    name: "approved_example",
    language: "en_US",
    status: "APPROVED",
    category: "MARKETING",
    components: [
      { type: "BODY", text: "Hello {{1}}, your membership ends {{2}}." },
    ],
  };
  it("uses only the approved template and language with the exact supported parameters", () => {
    expect(
      isUsableWhatsAppTemplate(template, "approved_example", "en_US", 2),
    ).toBe(true);
    expect(isUsableWhatsAppTemplate(template, "other", "en_US", 2)).toBe(false);
    expect(
      isUsableWhatsAppTemplate(template, "approved_example", "ar", 2),
    ).toBe(false);
    expect(
      isUsableWhatsAppTemplate(template, "approved_example", "en_US", 1),
    ).toBe(false);
    expect(
      isUsableWhatsAppTemplate(
        { ...template, status: "PENDING" },
        "approved_example",
        "en_US",
        2,
      ),
    ).toBe(false);
  });
  it("rejects named parameters and media/header or dynamic URL fields this sender cannot supply", () => {
    expect(
      isUsableWhatsAppTemplate(
        { ...template, components: [{ type: "BODY", text: "Hello {{name}}" }] },
        "approved_example",
        "en_US",
        1,
      ),
    ).toBe(false);
    expect(
      isUsableWhatsAppTemplate(
        {
          ...template,
          components: [
            ...template.components,
            { type: "HEADER", format: "IMAGE" },
          ],
        },
        "approved_example",
        "en_US",
        2,
      ),
    ).toBe(false);
    expect(
      isUsableWhatsAppTemplate(
        {
          ...template,
          components: [
            ...template.components,
            {
              type: "BUTTONS",
              buttons: [{ type: "URL", url: "https://example.com/{{1}}" }],
            },
          ],
        },
        "approved_example",
        "en_US",
        2,
      ),
    ).toBe(false);
  });
});

describe("Coexistence history batch progress", () => {
  it("handles official partial phase and chunk payloads without treating the phase as completion", () => {
    expect(
      whatsAppSyncProgress({
        history: [
          { metadata: { phase: 2, chunk_order: 3, progress: 55 }, threads: [] },
        ],
      }),
    ).toEqual({ progress: 55, denied: false, phases: { "2": 3 } });
  });
  it("reads overall complete progress and history-not-shared errors", () => {
    expect(
      whatsAppSyncProgress({
        history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 } }],
      }).progress,
    ).toBe(100);
    expect(whatsAppSyncProgress({ errors: [{ code: 2593109 }] }).denied).toBe(
      true,
    );
    expect(
      whatsAppSyncProgress({ history: [{ errors: [{ code: 2593109 }] }] })
        .denied,
    ).toBe(true);
  });
  it("does not invent contact synchronization completion", () => {
    expect(
      whatsAppSyncProgress({
        state_sync: [
          {
            type: "contact",
            action: "add",
            contact: { phone_number: "96171111111" },
          },
        ],
      }).progress,
    ).toBe(0);
  });
});

describe("WhatsApp Graph request failures", () => {
  let originalFetch: typeof fetch;
  const loaded = loadConfiguration();
  const config = {
    ...loaded,
    whatsapp: { ...loaded.whatsapp, graphApiVersion: "v26.0" },
  };
  const graph = new WhatsAppGraphClient(config);
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  it("sends bearer authorization and keeps timeout failures ambiguous for sends", async () => {
    const mock = jest
      .fn<typeof fetch>()
      .mockRejectedValue(
        new Error("potential secret in transport diagnostics"),
      );
    globalThis.fetch = mock;
    await expect(
      graph.request("123/messages", "private-token", {
        method: "POST",
        body: { type: "text" },
      }),
    ).rejects.toMatchObject({
      code: "TRANSPORT",
      ambiguous: true,
      retryable: false,
    });
    expect(mock.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer private-token",
    });
    await expect(graph.request("123", "private-token")).rejects.toMatchObject({
      ambiguous: false,
      retryable: true,
    });
  });
  it("allows a definite rate-limited rejection to retry with bounded backoff", async () => {
    globalThis.fetch = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 130429 } }), {
        status: 429,
        headers: { "retry-after": "120" },
      }),
    );
    await expect(
      graph.request("123/messages", "private-token", { method: "POST" }),
    ).rejects.toMatchObject({
      code: "130429",
      ambiguous: false,
      retryable: true,
      retryAfterSeconds: 120,
    });
  });
  it("treats server send failures as unknown and rejects expired authorization without retries", async () => {
    globalThis.fetch = jest
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 2, is_transient: true } }),
          { status: 503 },
        ),
      );
    await expect(
      graph.request("123/messages", "secret", { method: "POST" }),
    ).rejects.toMatchObject({ ambiguous: true, retryable: false });
    globalThis.fetch = jest
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 190, message: "token is secret" } }),
          { status: 401 },
        ),
      );
    try {
      await graph.request("123/messages", "secret", { method: "POST" });
    } catch (error) {
      expect(error).toBeInstanceOf(WhatsAppGraphError);
      expect(error).toMatchObject({
        code: "190",
        retryable: false,
        ambiguous: false,
      });
      expect(String(error)).not.toContain("token is secret");
    }
  });
  it("does not follow provider next URLs to untrusted hosts", async () => {
    const mock = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: "1" }],
            paging: {
              next: "https://evil.invalid/leak",
              cursors: { after: "cursor" },
            },
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: "2" }] })),
      );
    globalThis.fetch = mock;
    expect(await graph.list("123/phone_numbers", "secret", "id")).toEqual([
      { id: "1" },
      { id: "2" },
    ]);
    expect(String(mock.mock.calls[1]?.[0])).toContain(
      "https://graph.facebook.com/v26.0/123/phone_numbers",
    );
    expect(String(mock.mock.calls[1]?.[0])).toContain("after=cursor");
  });
});
