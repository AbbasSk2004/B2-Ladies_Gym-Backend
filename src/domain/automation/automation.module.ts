import { Module } from "@nestjs/common";
import { AutomationService } from "./automation.service";
import { SchedulerSyncService } from "./scheduler-sync.service";

/** No timers or scheduler are registered here. An explicitly configured trigger owns execution. */
@Module({
  providers: [AutomationService, SchedulerSyncService],
  exports: [AutomationService, SchedulerSyncService],
})
export class AutomationModule {}
