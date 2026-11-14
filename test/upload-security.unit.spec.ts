import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { request as httpRequest, type Server } from "node:http";
import { Test } from "@nestjs/testing";
import { Reflector } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Request } from "express";
import request from "supertest";
import { AdminContentController } from "../src/domain/content/admin-content.controller";
import { ContentService } from "../src/domain/content/content.service";
import { CloudinaryService } from "../src/core/media/cloudinary.service";
import {
  AuthenticationGuard,
  CsrfGuard,
  RolesGuard,
} from "../src/core/auth/auth.guards";
import { AllExceptionsFilter } from "../src/core/errors/all-exceptions.filter";
import type { AppConfig } from "../src/core/config/app-config";

const uploaded = {
  url: "https://res.cloudinary.com/test/image/upload/b2-gym/hero/image.png",
  publicId: "b2-gym/hero/image",
  width: 400,
  height: 300,
};
const upload = jest.fn(async (_input: unknown) => uploaded);
const cloudinary = { configured: true, upload };
let app: NestExpressApplication;
let baseUrl: string;

function administratorUpload() {
  return request(baseUrl)
    .post("/api/v1/admin/content/images")
    .set("x-test-session", "admin")
    .set("x-requested-with", "XMLHttpRequest");
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [AdminContentController],
    providers: [
      { provide: ContentService, useValue: {} },
      { provide: CloudinaryService, useValue: cloudinary },
    ],
  }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>();
  app.setGlobalPrefix("api/v1");
  const reflector = new Reflector();
  const sessions = {
    readToken: (req: Request) => req.headers["x-test-session"],
    verify: async (token: string, audience: string) =>
      token === "admin" && audience === "ADMIN"
        ? { userId: "test-admin", role: "ADMIN", audience: "ADMIN" }
        : null,
  };
  app.useGlobalGuards(
    new AuthenticationGuard(reflector, sessions as never),
    new RolesGuard(reflector),
    new CsrfGuard(reflector, {
      csrf: { headerName: "x-requested-with", headerValue: "XMLHttpRequest" },
    } as AppConfig),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.listen(0, "localhost");
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string")
    throw new Error("Missing localhost test port");
  baseUrl = `http://localhost:${address.port}`;
});

afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  upload.mockClear();
  cloudinary.configured = true;
});

describe("administrator multipart uploads through the current Nest/Multer interceptor", () => {
  it.each(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"])(
    "preserves accepted %s uploads in memory",
    async (contentType) => {
      const bytes = Buffer.from("bounded test image");
      const response = await administratorUpload()
        .field("section", "hero")
        .attach("file", bytes, { filename: "picture", contentType })
        .expect(201);
      expect(response.body).toEqual(uploaded);
      expect(upload).toHaveBeenCalledWith({
        section: "hero",
        buffer: bytes,
        filename: "picture",
        mimeType: contentType,
      });
      // This is memoryStorage: neither success nor interruption creates a disk file.
      expect(upload.mock.calls[0]?.[0]).not.toHaveProperty("path");
    },
  );

  it.each(["image/svg+xml", "application/javascript", "text/plain"])(
    "rejects unsupported %s before Cloudinary",
    async (contentType) => {
      const response = await administratorUpload()
        .field("section", "hero")
        .attach("file", Buffer.from("not a supported image"), {
          filename: "bad",
          contentType,
        })
        .expect(422);
      expect(response.body.error.code).toBe("VALIDATION");
      expect(upload).not.toHaveBeenCalled();
    },
  );

  it("requires an administrator session before parsing the image", async () => {
    await request(baseUrl)
      .post("/api/v1/admin/content/images")
      .set("x-requested-with", "XMLHttpRequest")
      .field("section", "hero")
      .attach("file", Buffer.from("image"), "image.png")
      .expect(401);
    expect(upload).not.toHaveBeenCalled();
  });

  it("retains CSRF protection", async () => {
    await request(baseUrl)
      .post("/api/v1/admin/content/images")
      .set("x-test-session", "admin")
      .field("section", "hero")
      .attach("file", Buffer.from("image"), "image.png")
      .expect(403);
    expect(upload).not.toHaveBeenCalled();
  });

  it("rejects a missing file", async () => {
    await administratorUpload().field("section", "hero").expect(422);
    expect(upload).not.toHaveBeenCalled();
  });

  it("rejects a section outside the existing folder allowlist", async () => {
    await administratorUpload()
      .field("section", "../../other-project")
      .attach("file", Buffer.from("image"), "image.png")
      .expect(422);
    expect(upload).not.toHaveBeenCalled();
  });

  it("preserves the ten MiB upload limit", async () => {
    await administratorUpload()
      .field("section", "hero")
      .attach("file", Buffer.alloc(10 * 1024 * 1024 + 1), "too-large.png")
      .expect(413);
    expect(upload).not.toHaveBeenCalled();
  });

  it("rejects extra files", async () => {
    await administratorUpload()
      .field("section", "hero")
      .attach("file", Buffer.from("one"), "one.png")
      .attach("file", Buffer.from("two"), "two.png")
      .expect(400);
    expect(upload).not.toHaveBeenCalled();
  });

  it("rejects too many fields", async () => {
    await administratorUpload()
      .field("section", "hero")
      .field("a", "1")
      .field("b", "2")
      .field("c", "3")
      .field("d", "4")
      .attach("file", Buffer.from("image"), "image.png")
      .expect(400);
    expect(upload).not.toHaveBeenCalled();
  });

  it("reports missing Cloudinary configuration without uploading", async () => {
    cloudinary.configured = false;
    await administratorUpload()
      .field("section", "hero")
      .attach("file", Buffer.from("image"), "image.png")
      .expect(409);
    expect(upload).not.toHaveBeenCalled();
  });

  it("releases an interrupted multipart stream without uploading and accepts the next request", async () => {
    const server = app.getHttpServer() as Server;
    const boundary = "b2-test-boundary";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="section"\r\n\r\nhero\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="interrupted.png"\r\nContent-Type: image/png\r\n\r\npartial-image`;
    const aborted = new Promise<void>((resolve) => {
      server.once("request", (incoming) => {
        incoming.once("aborted", resolve);
        incoming.once("data", () => client.destroy());
      });
    });
    const client = httpRequest(`${baseUrl}/api/v1/admin/content/images`, {
      method: "POST",
      headers: {
        "x-test-session": "admin",
        "x-requested-with": "XMLHttpRequest",
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": "1048576",
      },
    });
    client.on("error", () => undefined);
    client.write(body);
    await aborted;
    expect(upload).not.toHaveBeenCalled();
    await administratorUpload()
      .field("section", "hero")
      .attach("file", Buffer.from("complete"), "complete.png")
      .expect(201);
    expect(upload).toHaveBeenCalledTimes(1);
  });
});
