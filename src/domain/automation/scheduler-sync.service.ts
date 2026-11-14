import { Inject, Injectable, Logger } from "@nestjs/common";
import { AsyncLocalStorage } from "node:async_hooks";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import { PrismaService } from "../../core/prisma/prisma.service";
import type { TxContext } from "../../core/prisma/db";
import { schedulerSignature } from "./scheduler-auth";

/** Best-effort acceleration after commit. Cloudflare reconciliation supplies durable recovery. */
@Injectable()
export class SchedulerSyncService {
  private readonly logger = new Logger(SchedulerSyncService.name);
  private readonly suppression = new AsyncLocalStorage<boolean>();
  private inFlight: Promise<void> | undefined;
  private again = false;
  lastSuccessAt: string | null = null;
  lastFailureAt: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  afterCommit(tx: TxContext): void {
    if (!this.config.scheduler.enabled || this.suppression.getStore()) return;
    this.prisma.afterCommit(tx, "automation-scheduler", () => this.signal());
  }

  withoutNotifications<T>(work: () => Promise<T>): Promise<T> {
    return this.suppression.run(true, work);
  }

  signal(): void {
    if (!this.config.scheduler.enabled || this.suppression.getStore()) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.again = false;
    const work = this.notify().finally(() => {
      this.inFlight = undefined;
      if (this.again) this.signal();
    });
    this.inFlight = work;
    // No lifetime guard or interval. Losing this bounded acceleration is repaired by the external cron.
    if (this.config.env === "production") {
      void import("@prisma/compute")
        .then(({ waitUntil }) =>
          waitUntil(work, { signal: AbortSignal.timeout(10_000) }),
        )
        .catch(() =>
          this.logger.warn(
            "Scheduler notification lifetime unavailable; reconciliation remains active",
          ),
        );
    }
  }

  private async notify(): Promise<void> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      const response = await fetch(`${this.config.scheduler.workerUrl}/sync`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
        body: "{}",
        headers: {
          "content-type": "application/json",
          "x-scheduler-timestamp": timestamp,
          "x-scheduler-signature": schedulerSignature(
            this.config.scheduler.syncSecret,
            timestamp,
            "POST",
            "/sync",
            "{}",
          ),
        },
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error("SCHEDULER_SYNC_FAILED");
      this.lastSuccessAt = new Date().toISOString();
    } catch {
      this.lastFailureAt = new Date().toISOString();
      this.logger.error(
        "Scheduler synchronization failed; persisted work will be recovered by Cloudflare reconciliation",
      );
    }
  }
}
