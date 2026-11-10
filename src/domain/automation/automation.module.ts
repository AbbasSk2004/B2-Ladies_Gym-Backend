import { Module } from "@nestjs/common";
import { AutomationService } from "./automation.service";

/** No timers or scheduler are registered here. An explicitly configured trigger owns execution. */
@Module({ providers: [AutomationService], exports: [AutomationService] })
export class AutomationModule {}
