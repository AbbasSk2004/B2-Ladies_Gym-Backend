import { describe, expect, it, jest } from "@jest/globals";
import { connect, createServer, type Socket } from "node:net";
import nodemailer from "nodemailer";
import { MailService } from "../src/core/mail/mail.service";
import type { AppConfig } from "../src/core/config/app-config";

describe("password-reset SMTP downgrade protection", () => {
  it("refuses cleartext authentication and message delivery when STARTTLS fails", async () => {
    const commands: string[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.write("220 localhost test SMTP\r\n");
      let pending = "";
      socket.on("data", (data) => {
        pending += data.toString();
        while (pending.includes("\r\n")) {
          const boundary = pending.indexOf("\r\n");
          const line = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          commands.push(line);
          if (line.startsWith("EHLO "))
            socket.write("250-localhost\r\n250 AUTH PLAIN LOGIN\r\n");
          else if (line === "STARTTLS") socket.write("454 TLS unavailable\r\n");
          else socket.write("500 Unexpected test command\r\n");
        }
      });
    });

    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "localhost", resolve),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Missing localhost SMTP port");
      const transport = nodemailer.createTransport({
        host: "localhost",
        port: address.port,
        secure: false,
        requireTLS: true,
        auth: { user: "test-user", pass: "test-password" },
        connectionTimeout: 2_000,
        greetingTimeout: 2_000,
        socketTimeout: 2_000,
        getSocket: (_options, callback) => {
          const connection = connect({ host: "localhost", port: address.port });
          connection.once("connect", () => callback(null, { connection }));
          connection.once("error", (error) => callback(error, false));
        },
      });
      jest
        .spyOn(nodemailer, "createTransport")
        .mockReturnValue(transport as never);
      const mail = new MailService({
        mail: {
          transport: "smtp",
          from: "no-reply@example.com",
          smtp: {
            host: "localhost",
            port: address.port,
            secure: false,
            user: "test-user",
            password: "test-password",
          },
        },
        reset: { codeTtlMs: 15 * 60_000 },
      } as AppConfig);

      await expect(
        mail.sendPasswordResetCode("member@example.com", "012345"),
      ).rejects.toMatchObject({ code: "ETLS" });
      expect(commands.some((line) => line === "STARTTLS")).toBe(true);
      expect(commands.some((line) => /^(AUTH|MAIL|RCPT|DATA)/.test(line))).toBe(
        false,
      );
      expect(commands.join("\n")).not.toContain("012345");
    } finally {
      jest.restoreAllMocks();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
