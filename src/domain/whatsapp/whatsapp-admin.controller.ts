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

/** Existing admin audience, role and browser CSRF guards apply to every action. */
@Controller("admin/whatsapp")
@Audience("ADMIN")
@Roles("ADMIN")
export class WhatsAppAdminController {
  constructor(
    private readonly connection: WhatsAppConnectionService,
    private readonly conversations: WhatsAppConversationsService,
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
}
