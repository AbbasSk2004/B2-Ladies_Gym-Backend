import { jest } from "@jest/globals";
import { Logger } from "@nestjs/common";
import {
  loadConfiguration,
  type AppConfig,
} from "../src/core/config/app-config";
import { db, type TxContext } from "../src/core/prisma/db";
import { PrismaService } from "../src/core/prisma/prisma.service";
import { SchedulerSyncService } from "../src/domain/automation/scheduler-sync.service";
import { verifySchedulerSignature } from "../src/domain/automation/scheduler-auth";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("scheduler synchronization after transaction commit", () => {
  let config: AppConfig;
  let prisma: PrismaService;
  let sync: SchedulerSyncService;
  const tx = {} as TxContext;

  beforeEach(() => {
    config = { ...loadConfiguration(), env: "test" };
    config.scheduler = {
      enabled: true,
      workerUrl: "https://scheduler.example.test",
      syncSecret: "s".repeat(32),
      callbackSecret: "c".repeat(32),
    };
    prisma = new PrismaService();
    sync = new SchedulerSyncService(prisma, config);
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
  });
  afterEach(() => jest.restoreAllMocks());

  it("coalesces transaction hooks and sends signed empty content only after COMMIT", async () => {
    const committed = deferred<void>();
    jest.spyOn(db, "transaction").mockImplementation(async (work) => {
      const result = await work(tx);
      await committed.promise;
      return result;
    });
    const result = prisma.runInTransaction(async (context) => {
      sync.afterCommit(context);
      sync.afterCommit(context);
      return "business-result";
    });
    await flush();
    expect(fetch).not.toHaveBeenCalled();
    committed.resolve();
    expect(await result).toBe("business-result");
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = jest.mocked(fetch).mock.calls[0]!;
    expect(url).toBe("https://scheduler.example.test/sync");
    expect(options).toMatchObject({
      method: "POST",
      body: "{}",
      redirect: "error",
    });
    const headers = options!.headers as Record<string, string>;
    expect(
      verifySchedulerSignature(
        config.scheduler.syncSecret,
        headers["x-scheduler-timestamp"],
        headers["x-scheduler-signature"],
        "POST",
        "/sync",
        Buffer.from("{}"),
      ),
    ).toBe(true);
    expect(sync.lastSuccessAt).not.toBeNull();
    expect(sync.lastFailureAt).toBeNull();
  });

  it.each(["callback", "commit"])(
    "does not notify after a %s rollback",
    async (stage) => {
      jest.spyOn(db, "transaction").mockImplementation(async (work) => {
        const result = await work(tx);
        if (stage === "commit") throw new Error("commit rejected");
        return result;
      });
      await expect(
        prisma.runInTransaction(async (context) => {
          sync.afterCommit(context);
          if (stage === "callback") throw new Error("business rollback");
        }),
      ).rejects.toThrow();
      await flush();
      expect(fetch).not.toHaveBeenCalled();
      expect(() => sync.afterCommit(tx)).toThrow(
        "Post-commit hooks require PrismaService.runInTransaction",
      );
    },
  );

  it("coalesces overlapping signals into one follow-up and observes HTTP/network failures", async () => {
    const first = deferred<Response>();
    jest
      .mocked(fetch)
      .mockReset()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockRejectedValueOnce(new Error("sensitive-network-detail"))
      .mockResolvedValue(new Response("{}", { status: 200 }));
    sync.signal();
    sync.signal();
    sync.signal();
    expect(fetch).toHaveBeenCalledTimes(1);
    first.resolve(new Response("{}", { status: 200 }));
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sync.lastSuccessAt).not.toBeNull();
    expect(sync.lastFailureAt).not.toBeNull();
    sync.signal();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(
      JSON.stringify(jest.mocked(Logger.prototype.error).mock.calls),
    ).not.toContain("sensitive-network-detail");
    expect(
      JSON.stringify(jest.mocked(Logger.prototype.error).mock.calls),
    ).not.toContain(config.scheduler.syncSecret);
    sync.signal();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("never notifies from disabled or dispatch-suppressed contexts and restores later notifications", async () => {
    const registration = jest.spyOn(prisma, "afterCommit");
    config.scheduler.enabled = false;
    sync.signal();
    sync.afterCommit(tx);
    config.scheduler.enabled = true;
    await sync.withoutNotifications(async () => {
      await flush();
      sync.signal();
      sync.afterCommit(tx);
    });
    expect(registration).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    sync.signal();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
