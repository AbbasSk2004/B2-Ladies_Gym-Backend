import { jest } from "@jest/globals";
import { loadConfiguration } from "../src/core/config/app-config";
import { PrismaService } from "../src/core/prisma/prisma.service";
import { WhatsAppConnectionService } from "../src/domain/whatsapp/whatsapp-connection.service";
import { WhatsAppMessagingService } from "../src/domain/whatsapp/whatsapp-messaging.service";
import { WhatsAppGraphClient } from "../src/domain/whatsapp/whatsapp-graph";
import { AutomationService } from "../src/domain/automation/automation.service";

describe("WhatsApp event processing and stable readiness", () => {
  const loaded = loadConfiguration();
  const config = {
    ...loaded,
    whatsapp: {
      ...loaded.whatsapp,
      appSecret: "test",
      webhookVerifyToken: "test",
    },
  };
  const graph = {} as WhatsAppGraphClient;
  it("caches successful table discovery while reading live connection state on each status check", async () => {
    const prisma = new PrismaService();
    const query = jest
      .fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>()
      .mockResolvedValueOnce([{ ready: true }])
      .mockResolvedValueOnce([{ ready: true }])
      .mockResolvedValue([]);
    jest
      .spyOn(prisma, "runtime")
      .mockReturnValue({ query } as unknown as ReturnType<
        PrismaService["runtime"]
      >);
    const connection = new WhatsAppConnectionService(prisma, graph, config);
    await connection.getStatus();
    await connection.getStatus();
    expect(query).toHaveBeenCalledTimes(4); // First: schema/directory/connection. Next: connection only.
  });
  it("retries negative discovery so an additive deployment can become ready", async () => {
    const prisma = new PrismaService();
    const query = jest
      .fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>()
      .mockResolvedValueOnce([{ ready: false }])
      .mockResolvedValue([{ ready: true }]);
    jest
      .spyOn(prisma, "runtime")
      .mockReturnValue({ query } as unknown as ReturnType<
        PrismaService["runtime"]
      >);
    const connection = new WhatsAppConnectionService(prisma, graph, config);
    expect(await connection.webhookReady()).toBe(false);
    expect(await connection.webhookReady()).toBe(true);
    expect(await connection.webhookReady()).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
  });
  it("coalesces event signals into a bounded drain and allows another signal after completion", async () => {
    const prisma = new PrismaService();
    const production = { ...config, env: "production" as const };
    const connection = new WhatsAppConnectionService(prisma, graph, production);
    const messages = new WhatsAppMessagingService(
      prisma,
      connection,
      graph,
      production,
      new AutomationService(prisma, production),
    );
    let finish!: (value: number) => void;
    const pending = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const process = jest
      .spyOn(messages, "processPending")
      .mockReturnValue(pending);
    messages.signalPending();
    messages.signalPending();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(process).toHaveBeenCalledTimes(1);
    expect(process.mock.calls[0]?.[1]).toMatchObject({ limit: 3 });
    expect(process.mock.calls[0]?.[1]?.deadlineAt).toBeGreaterThan(Date.now());
    finish(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process).toHaveBeenCalledTimes(2); // The signal received during work schedules a follow-up drain.
    messages.signalPending();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(process).toHaveBeenCalledTimes(3);
  });
});
