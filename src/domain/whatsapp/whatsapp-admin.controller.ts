import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Param,
  Query,
  Header,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  IsBoolean,
  IsInt,
  Min,
  Max,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from "class-validator";
import { Audience, CurrentUser, Roles } from "../../core/auth/auth.decorators";
import type { SessionUser } from "../../core/auth/session.service";
import { WhatsAppConnectionService } from "./whatsapp-connection.service";
import { WhatsAppConversationsService } from "./whatsapp-conversations.service";
import { PaginationQuery } from "../../core/http/pagination";
import { AutomationService } from "../automation/automation.service";
import { WhatsAppMessagingService } from "./whatsapp-messaging.service";
import { WhatsAppInboxService } from "./whatsapp-inbox.service";

class CompleteSignupDto {
  @IsUUID() attemptId!: string;
  @IsString() @MinLength(1) @MaxLength(4096) code!: string;
  @IsString() @Matches(/^\d{1,30}$/) wabaId!: string;
  @IsOptional() @IsString() @Matches(/^\d{1,30}$/) phoneNumberId?: string;
  @IsBoolean() historySharing!: boolean;
}
class SyncDto {
  @IsBoolean() historySharing!: boolean;
}
class AutomationsDto {
  @IsBoolean() enabled!: boolean;
}
class DispatchDto {
  @IsOptional() @IsInt() @Min(1) @Max(50) limit?: number;
}
class BootstrapDto {
  @IsOptional() @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsUUID() afterId?: string;
}
class ProcessEventsDto {
  @IsOptional() @IsInt() @Min(1) @Max(50) inboxLimit?: number;
  @IsOptional() @IsInt() @Min(1) @Max(20) outboxLimit?: number;
}

/** Existing admin audience, role and browser CSRF guards apply to every action. */
@Controller("admin/whatsapp")
@Audience("ADMIN")
@Roles("ADMIN")
export class WhatsAppAdminController {
  constructor(
    private readonly connection: WhatsAppConnectionService,
    private readonly conversations: WhatsAppConversationsService,
    private readonly tasks: AutomationService,
    private readonly messages: WhatsAppMessagingService,
    private readonly inbox: WhatsAppInboxService,
  ) {}

  @Get("conversations")
  @Header("Cache-Control", "private, no-store")
  listConversations(@Query() query: PaginationQuery) {
    return this.conversations.conversations(query);
  }

  @Get("conversations/:contactId/messages")
  @Header("Cache-Control", "private, no-store")
  listMessages(
    @Param("contactId") contactId: string,
    @Query() query: PaginationQuery,
  ) {
    return this.conversations.messages(contactId, query);
  }

  @Get()
  @Header("Cache-Control", "private, no-store")
  status() {
    return this.connection.getStatus();
  }

  @Post("signup/start")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  start(@CurrentUser() admin: SessionUser) {
    return this.connection.startSignup(admin.userId);
  }

  @Post("signup/complete")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  complete(
    @CurrentUser() admin: SessionUser,
    @Body() input: CompleteSignupDto,
  ) {
    return this.connection.completeSignup(admin.userId, input);
  }

  @Post("sync")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  sync(@Body() input: SyncDto) {
    return this.connection.requestSync(input);
  }

  @Post("automations")
  @HttpCode(HttpStatus.OK)
  automations(@Body() input: AutomationsDto) {
    return this.connection.setAutomations(input.enabled);
  }

  /** Manual authenticated entry point; no production clock is registered. */
  @Post("tasks/dispatch")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async dispatch(@Body() input: DispatchDto) {
    const result = await this.tasks.dispatchDue(input.limit);
    if (result.queued) this.messages.signalPending();
    return result;
  }

  /** Explicit, paginated rollout operation for accounts that predate the task hooks. */
  @Post("tasks/bootstrap")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  bootstrap(@Body() input: BootstrapDto) {
    return this.tasks.bootstrapMembers(input.limit, input.afterId);
  }

  /** Explicit recovery for interrupted/retryable work while scheduling is deferred. */
  @Post("events/process")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async processEvents(@Body() input: ProcessEventsDto) {
    await this.inbox.processPending({
      maxEvents: input.inboxLimit ?? 20,
      deadlineAt: Date.now() + 15_000,
    });
    const outboxProcessed = await this.messages.processPending(new Date(), {
      limit: input.outboxLimit ?? 3,
      deadlineAt: Date.now() + 15_000,
    });
    return { outboxProcessed };
  }
}
