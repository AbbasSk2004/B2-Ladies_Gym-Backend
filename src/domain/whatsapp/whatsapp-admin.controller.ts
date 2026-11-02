import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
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
  constructor(private readonly connection: WhatsAppConnectionService) {}

  @Get()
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
