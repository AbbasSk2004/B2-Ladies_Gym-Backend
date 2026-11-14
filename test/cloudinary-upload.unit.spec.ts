import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
  CloudinaryService,
  CloudinaryNotConfiguredError,
} from "../src/core/media/cloudinary.service";
import type { AppConfig } from "../src/core/config/app-config";

const config = {
  cloudinary: {
    cloudName: "test-cloud",
    apiKey: "test-key",
    apiSecret: "test-secret",
  },
} as AppConfig;
const input = {
  section: "hero" as const,
  buffer: Buffer.from("image-bytes"),
  filename: "photo.png",
  mimeType: "image/png",
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe("Cloudinary upload request and responses", () => {
  it("preserves signed folder upload, byte contents and returned media metadata", async () => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          secure_url:
            "https://res.cloudinary.com/test-cloud/image/upload/b2-gym/hero/photo.png",
          public_id: "b2-gym/hero/photo",
          width: 600,
          height: 400,
        }),
      ),
    );
    const uploaded = await new CloudinaryService(config).upload(input);
    expect(uploaded).toEqual({
      url: "https://res.cloudinary.com/test-cloud/image/upload/b2-gym/hero/photo.png",
      publicId: "b2-gym/hero/photo",
      width: 600,
      height: 400,
    });
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.cloudinary.com/v1_1/test-cloud/image/upload");
    expect(options?.method).toBe("POST");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    const form = options?.body as FormData;
    expect(form.get("api_key")).toBe("test-key");
    expect(form.get("folder")).toBe("b2-gym/hero");
    expect(form.get("signature")).toMatch(/^[a-f0-9]{40}$/);
    expect(form.has("public_id")).toBe(false);
    const file = form.get("file") as File;
    expect(file.type).toBe("image/png");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(input.buffer);
  });

  it("rejects an unconfigured upload before making a request", async () => {
    const fetch = jest.spyOn(globalThis, "fetch");
    const service = new CloudinaryService({
      cloudinary: { cloudName: "", apiKey: "", apiSecret: "" },
    } as AppConfig);
    await expect(service.upload(input)).rejects.toBeInstanceOf(
      CloudinaryNotConfiguredError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("propagates provider failure instead of returning a false successful upload", async () => {
    jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "Image rejected" } }), {
          status: 400,
        }),
      );
    await expect(new CloudinaryService(config).upload(input)).rejects.toThrow(
      "Cloudinary upload failed (400): Image rejected",
    );
  });

  it("rejects a successful provider response with missing asset identity", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    await expect(new CloudinaryService(config).upload(input)).rejects.toThrow(
      "returned no secure_url",
    );
  });

  it("propagates an aborted upload", async () => {
    jest
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new DOMException("Timed out", "TimeoutError"));
    await expect(
      new CloudinaryService(config).upload(input),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
