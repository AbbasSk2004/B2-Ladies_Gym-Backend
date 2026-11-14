import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  HttpCode,
  Inject,
  Injectable,
  Post,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { RawBodyRequest } from "@nestjs/common";
import type { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import { APP_CONFIG, type AppConfig } from "../../core/config/app-config";
import {
  Public,
  SkipCsrf,
  SKIP_SESSION,
} from "../../core/auth/auth.decorators";
import { AutomationSchedulerService } from "./automation-scheduler.service";
import {
  DISPATCH_PATH,
  SCHEDULE_PATH,
  STATUS_PATH,
  verifySchedulerSignature,
} from "./scheduler-auth";

@Injectable()
export class SchedulerAuthGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<Request>>();
    const path = request.originalUrl;
    const body = request.rawBody ?? Buffer.alloc(0);
    const allowed =
      request.method === "POST"
        ? path === DISPATCH_PATH && body.toString("utf8") === "{}"
        : request.method === "GET" &&
          [SCHEDULE_PATH, STATUS_PATH].includes(path) &&
          body.length === 0;
    if (
      !allowed ||
      !verifySchedulerSignature(
        this.config.scheduler.callbackSecret,
        request.headers["x-scheduler-timestamp"],
        request.headers["x-scheduler-signature"],
        request.method,
        path,
        body,
      )
    )
      throw new UnauthorizedException("Invalid scheduler request");
    return true;
  }
}

/** Cookie sessions never authenticate this narrowly scoped, signed machine API. */
@Controller("internal/automation")
@Public()
@SkipCsrf()
@SetMetadata(SKIP_SESSION, true)
@UseGuards(SchedulerAuthGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class AutomationSchedulerController {
  constructor(private readonly scheduler: AutomationSchedulerService) {}
  @Get("schedule")
  @Header("Cache-Control", "no-store")
  schedule() {
    return this.scheduler.schedule();
  }

  @Post("dispatch")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  dispatch() {
    return this.scheduler.dispatch();
  }

  @Get("status")
  @Header("Cache-Control", "no-store")
  status() {
    return this.scheduler.status();
  }
}
