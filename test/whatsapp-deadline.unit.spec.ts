import { jest } from "@jest/globals";
import { loadConfiguration } from "../src/core/config/app-config";
import {
  WhatsAppGraphClient,
  WhatsAppGraphError,
} from "../src/domain/whatsapp/whatsapp-graph";

describe("bounded WhatsApp provider calls", () => {
  afterEach(() => jest.restoreAllMocks());

  it("never starts a send after the dispatch budget expires", async () => {
    const fetcher = jest.spyOn(globalThis, "fetch");
    const graph = new WhatsAppGraphClient(loadConfiguration());
    await expect(
      graph.request("123/messages", "test-token", {
        method: "POST",
        body: {},
        deadlineAt: Date.now() - 1,
      }),
    ).rejects.toMatchObject({
      code: "DEADLINE",
      retryable: true,
      ambiguous: false,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("treats a send interrupted at its deadline as ambiguous, preventing an automatic resend", async () => {
    jest.spyOn(globalThis, "fetch").mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener(
            "abort",
            () => reject(new Error("timeout")),
            { once: true },
          );
        }),
    );
    const graph = new WhatsAppGraphClient(loadConfiguration());
    const result = graph.request("123/messages", "test-token", {
      method: "POST",
      body: {},
      deadlineAt: Date.now() + 30,
    });
    await expect(result).rejects.toBeInstanceOf(WhatsAppGraphError);
    await expect(result).rejects.toMatchObject({
      code: "TRANSPORT",
      retryable: false,
      ambiguous: true,
    });
  });
});
