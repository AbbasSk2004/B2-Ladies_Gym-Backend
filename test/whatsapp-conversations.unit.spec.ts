import {
  conversationContent,
  parseBusinessAppEchoes,
} from "../src/domain/whatsapp/whatsapp-conversations.service";

const businessPhone = "96170000000";
const echo = (
  type = "text",
  content: Record<string, unknown> = { body: "Training message" },
) => ({
  from: businessPhone,
  to: "96171111111",
  id: "wamid.synthetic-echo",
  timestamp: "1793786400",
  type,
  [type]: content,
});
const value = (messages: unknown[]) => ({
  messaging_product: "whatsapp",
  message_echoes: messages,
});

describe("Business App echo validation against documented shapes", () => {
  it("does not report an empty batch as successful echo processing", () => {
    expect(parseBusinessAppEchoes(value([]), businessPhone)).toEqual({
      messages: [],
      invalid: 1,
    });
  });
  it("accepts text plus supported non-text types and missing optional content", () => {
    const messages = [
      echo(),
      echo("image", { caption: "Photo caption", id: "synthetic-media" }),
      echo("video", { caption: "Video caption" }),
      echo("audio", { id: "synthetic-audio" }),
      echo("document", { filename: "training.pdf" }),
      echo("sticker", { id: "synthetic-sticker" }),
      echo("location", { latitude: 33.8, longitude: 35.5 }),
      echo("interactive", { button_reply: { title: "Confirm" } }),
      echo("button", { text: "Confirm" }),
      echo("reaction", { emoji: "👍" }),
      {
        ...echo("contacts"),
        contacts: [{ name: { formatted_name: "Training contact" } }],
      },
      {
        from: businessPhone,
        to: "96171111111",
        id: "wamid.missing-optional",
        timestamp: "1793786400",
        type: "image",
      },
    ];
    expect(parseBusinessAppEchoes(value(messages), businessPhone)).toEqual({
      messages,
      invalid: 0,
    });
  });
  it("preserves individual valid echoes when malformed items share a batch", () => {
    const valid = echo();
    const result = parseBusinessAppEchoes(
      value([null, { ...echo(), to: "invalid" }, valid, { ...echo(), id: "" }]),
      businessPhone,
    );
    expect(result).toEqual({ messages: [valid], invalid: 3 });
  });
  it.each(["", "+96171111111", "not-a-contact", "1".repeat(16)])(
    "rejects invalid recipient %s",
    (to) => {
      expect(
        parseBusinessAppEchoes(value([{ ...echo(), to }]), businessPhone)
          .invalid,
      ).toBe(1);
    },
  );
  it.each(["", "id with spaces", "id\nwith-control", "x".repeat(513)])(
    "rejects invalid message identifier %#",
    (id) => {
      expect(
        parseBusinessAppEchoes(value([{ ...echo(), id }]), businessPhone)
          .invalid,
      ).toBe(1);
    },
  );
  it("rejects required identifiers and timestamps supplied as numeric JSON", () => {
    for (const item of [
      { ...echo(), id: 123 },
      { ...echo(), from: 96170000000 },
      { ...echo(), to: 96171111111 },
      { ...echo(), timestamp: 1793786400 },
      { ...echo(), type: 123 },
    ]) {
      expect(parseBusinessAppEchoes(value([item]), businessPhone)).toEqual({
        messages: [],
        invalid: 1,
      });
    }
  });
  it("rejects a sender different from the primary business number", () => {
    expect(
      parseBusinessAppEchoes(
        value([{ ...echo(), from: "96179999999" }]),
        businessPhone,
      ),
    ).toEqual({ messages: [], invalid: 1 });
  });
  it("accepts the safe timestamp ceiling and rejects overflow/negative/fractional values", () => {
    const ceiling = { ...echo(), timestamp: "253402300799" };
    expect(
      parseBusinessAppEchoes(value([ceiling]), businessPhone).messages,
    ).toEqual([ceiling]);
    for (const timestamp of [
      "253402300800",
      "9999999999999999",
      "-1",
      "1793786400.5",
      "NaN",
    ]) {
      expect(
        parseBusinessAppEchoes(value([{ ...echo(), timestamp }]), businessPhone)
          .invalid,
      ).toBe(1);
    }
  });
  it("rejects missing/non-array echoes and a different messaging product", () => {
    for (const payload of [
      {},
      { messaging_product: "whatsapp", message_echoes: {} },
      { messaging_product: "facebook", message_echoes: [echo()] },
    ]) {
      expect(parseBusinessAppEchoes(payload, businessPhone)).toEqual({
        messages: [],
        invalid: 1,
      });
    }
    expect(parseBusinessAppEchoes(value([]), businessPhone)).toEqual({
      messages: [],
      invalid: 1,
    });
  });
});

describe("Allowlisted bounded conversation content", () => {
  it.each([
    ["text", { body: "مرحبا" }, "مرحبا"],
    [
      "image",
      { caption: "Photo caption", url: "https://private.invalid/image" },
      "Photo caption",
    ],
    ["video", { caption: "Video caption" }, "Video caption"],
    [
      "document",
      { caption: "Document caption", filename: "training.pdf" },
      "Document caption",
    ],
    ["document", { filename: "training.pdf" }, "training.pdf"],
    ["button", { text: "Confirm", payload: "private-payload" }, "Confirm"],
    ["reaction", { emoji: "👍", message_id: "wamid.original" }, "👍"],
    [
      "interactive",
      { button_reply: { title: "Confirm", id: "private-button-id" } },
      "Confirm",
    ],
    [
      "interactive",
      { list_reply: { title: "Option", id: "private-list-id" } },
      "Option",
    ],
    ["template", { name: "training_template" }, "training_template"],
  ])(
    "shows available %s content without raw private metadata",
    (type, body, expected) => {
      expect(conversationContent({ type, [type as string]: body })).toBe(
        expected,
      );
    },
  );
  it("shows location names/address and numeric coordinates only within geographical bounds", () => {
    expect(
      conversationContent({
        type: "location",
        location: {
          name: "Training venue",
          address: "Example street",
          latitude: 33.8,
          longitude: 35.5,
          url: "https://private.invalid/map",
        },
      }),
    ).toBe("Training venue · Example street · 33.8, 35.5");
    for (const location of [
      { latitude: "33.8", longitude: 35.5 },
      { latitude: 91, longitude: 0 },
      { latitude: 0, longitude: -181 },
      { latitude: NaN, longitude: 0 },
    ]) {
      expect(conversationContent({ type: "location", location })).toBeNull();
    }
  });
  it("keeps media-only, unknown and absent optional content safe", () => {
    for (const message of [
      {
        type: "audio",
        audio: { id: "synthetic-media", url: "https://private.invalid/audio" },
      },
      { type: "sticker", sticker: { id: "synthetic-media" } },
      { type: "image" },
      { type: "future_type", future_type: { body: "unknown" } },
      { type: "text", text: { body: 123 } },
    ]) {
      expect(conversationContent(message)).toBeNull();
    }
  });
  it("bounds text and document names rather than exposing unlimited payloads", () => {
    expect(
      conversationContent({ type: "text", text: { body: "x".repeat(5000) } }),
    ).toHaveLength(4096);
    expect(
      conversationContent({
        type: "document",
        document: { filename: "x".repeat(500) },
      }),
    ).toHaveLength(256);
  });
  it("does not reflect unrelated fields such as access tokens", () => {
    expect(
      conversationContent({
        type: "text",
        text: { body: "Safe text" },
        access_token: "private-token",
        payload: "private-data",
      }),
    ).toBe("Safe text");
  });
});
