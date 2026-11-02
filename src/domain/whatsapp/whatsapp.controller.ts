import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  type RawBodyRequest,
} from "@nestjs/common";
import type { Request } from "express";
import { Public, SkipCsrf } from "../../core/auth/auth.decorators";
import { WhatsAppWebhookService } from "./whatsapp.service";

/** This exact machine callback is excluded from the /api/v1 application prefix. */
@Public()
@Controller("api/whatsapp/webhook")
export class WhatsAppWebhookController {
  constructor(private readonly webhooks: WhatsAppWebhookService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header("Content-Type", "text/plain; charset=utf-8")
  @Header("Cache-Control", "no-store")
  verify(
    @Query("hub.mode") mode: unknown,
    @Query("hub.verify_token") token: unknown,
    @Query("hub.challenge") challenge: unknown,
  ): string {
    return this.webhooks.verify(mode, token, challenge);
  }

  @Post()
  @SkipCsrf()
  @HttpCode(HttpStatus.OK)
  receive(
    @Req() request: RawBodyRequest<Request>,
  ): Promise<{ received: true }> {
    return this.webhooks.receive(
      request.rawBody,
      request.headers["x-hub-signature-256"],
    );
  }
}
