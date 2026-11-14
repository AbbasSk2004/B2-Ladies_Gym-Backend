import { afterEach, describe, expect, it, jest } from "@jest/globals";
import nodemailer from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import type StreamTransport from "nodemailer/lib/stream-transport";
import { MailService } from "../src/core/mail/mail.service";
import type { AppConfig } from "../src/core/config/app-config";

function mailConfig(secure = false): AppConfig {
  return {
    mail: {
      transport: "smtp",
      from: "B2 Ladies Gym <no-reply@example.com>",
      smtp: {
        host: "localhost",
        port: secure ? 465 : 587,
        secure,
        user: "test-user",
        password: "test-password",
      },
    },
    reset: { codeTtlMs: 15 * 60_000 },
  } as AppConfig;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("password-reset mail transport", () => {
  it.each([false, true])(
    "preserves SMTP authentication and enforces encrypted delivery (secure=%s)",
    async (secure) => {
      const sendMail = jest.fn(async (_message: unknown) => ({}));
      const create = jest
        .spyOn(nodemailer, "createTransport")
        .mockReturnValue({ sendMail } as never);
      const mail = new MailService(mailConfig(secure));

      await mail.sendPasswordResetCode("member@example.com", "012345");
      await mail.sendPasswordResetCode("member2@example.com", "654321");

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        host: "localhost",
        port: secure ? 465 : 587,
        secure,
        requireTLS: !secure,
        auth: { user: "test-user", pass: "test-password" },
        disableFileAccess: true,
        disableUrlAccess: true,
      } satisfies SMTPTransport.Options);
      expect(sendMail.mock.calls[0]?.[0]).toMatchObject({
        from: "B2 Ladies Gym <no-reply@example.com>",
        to: { name: "", address: "member@example.com" },
        subject: "Your password reset code",
        text: "Your Ladies Gym password reset code is 012345.\n\nIt expires in 15 minutes and can be used once.\nIf you did not request this, you can ignore this message.",
      });
      expect(sendMail.mock.calls[0]?.[0]).not.toHaveProperty("html");
    },
  );

  it("propagates SMTP failure instead of reporting that the reset code was delivered", async () => {
    const sendMail = jest.fn(async () => {
      throw new Error("SMTP unavailable");
    });
    jest
      .spyOn(nodemailer, "createTransport")
      .mockReturnValue({ sendMail } as never);
    await expect(
      new MailService(mailConfig()).sendPasswordResetCode(
        "member@example.com",
        "012345",
      ),
    ).rejects.toThrow("SMTP unavailable");
  });

  it.each([
    "Member <member@example.com>",
    "member@example.com,attacker@evil.example",
    "member@example.com;attacker@evil.example",
    "member@example.com (attacker@evil.example)",
    "Group:member@example.com;",
    "member@example.com\r\nBcc:attacker@evil.example",
    "member@exa\u0000mple.com",
    '"member>name"@example.com',
    '"member<name"@example.com',
    '"member\u0001name"@example.com',
    "not-an-address",
    "",
  ])(
    "rejects a malformed or multi-recipient stored address before creating SMTP transport: %j",
    async (address) => {
      const create = jest.spyOn(nodemailer, "createTransport");
      await expect(
        new MailService(mailConfig()).sendPasswordResetCode(address, "012345"),
      ).rejects.toThrow("single valid email address");
      expect(create).not.toHaveBeenCalled();
    },
  );
});

describe("patched Nodemailer recipient and message generation", () => {
  it.each([
    ["member@example.com", "member@example.com"],
    ["member+reset@example.com", "member+reset@example.com"],
    ["  member@example.com  ", "member@example.com"],
    ["member@bücher.de", "member@xn--bcher-kva.de"],
    ['"member.name"@example.com', '"member.name"@example.com'],
    ['"member name"@example.com', '"member name"@example.com'],
    ['"member;name"@example.com', '"member;name"@example.com'],
  ])(
    "delivers only the intended envelope mailbox for %j",
    async (address, expectedEnvelope) => {
      // Uses the real MIME/address parser; stream transport never opens a socket.
      const transport = nodemailer.createTransport({
        streamTransport: true,
        buffer: true,
        newline: "unix",
      });
      const send = jest.spyOn(transport, "sendMail");
      jest
        .spyOn(nodemailer, "createTransport")
        .mockReturnValue(transport as never);

      await new MailService(mailConfig()).sendPasswordResetCode(
        address,
        "012345",
      );

      const result = (await send.mock.results[0]
        ?.value) as StreamTransport.SentMessageInfo;
      expect(result?.envelope.to).toEqual([expectedEnvelope]);
      expect(result?.envelope.from).toBe("no-reply@example.com");
      const message = result?.message.toString();
      expect(message).toContain("Content-Type: text/plain; charset=utf-8");
      expect(message).toContain(
        "Your Ladies Gym password reset code is 012345.",
      );
      expect(message).not.toContain("Bcc:");
      transport.close();
    },
  );
});
