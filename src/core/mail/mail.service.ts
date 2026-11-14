import { Inject, Injectable, Logger } from "@nestjs/common";
import { isEmail } from "class-validator";
import nodemailer, { type Transporter } from "nodemailer";
import { APP_CONFIG, type AppConfig } from "../config/app-config";

/**
 * Outbound mail. Used only for password-reset codes.
 *
 * The `log` transport prints the message instead of sending it, which is the
 * development default so a reset can be completed without an SMTP server.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private getTransporter(): Transporter {
    if (this.transporter) return this.transporter;
    const { host, port, secure, user, password } = this.config.mail.smtp;
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      // A password-reset code must never fall back to cleartext SMTP.
      requireTLS: !secure,
      auth: user ? { user, pass: password } : undefined,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    return this.transporter;
  }

  async sendPasswordResetCode(to: string, code: string): Promise<void> {
    const recipient = to.trim();
    if (
      !isEmail(recipient, { allow_display_name: false }) ||
      /[<>\p{Cc}]/u.test(to)
    ) {
      // Nodemailer normalizes angle brackets and controls even inside quoted
      // local parts. Reject those inputs instead of sending to a changed mailbox.
      // No address or reset code belongs in an operational error.
      throw new Error(
        "Password-reset recipient must be a single valid email address.",
      );
    }
    const minutes = Math.round(this.config.reset.codeTtlMs / 60_000);
    const subject = "Your password reset code";
    const text =
      `Your Ladies Gym password reset code is ${code}.\n\n` +
      `It expires in ${minutes} minutes and can be used once.\n` +
      `If you did not request this, you can ignore this message.`;

    if (this.config.mail.transport === "log") {
      // Unreachable in production, and not because of anything in this file:
      // `loadConfiguration()` refuses `MAIL_TRANSPORT=log` when NODE_ENV is
      // production, so a deployment that reaches this line cannot have come up
      // with a log transport. The code below is a live credential for the
      // account it belongs to, which is why that guard is a startup failure
      // rather than a warning.
      this.logger.warn(
        `[DEV MAIL] to=${recipient} subject="${subject}" code=${code}`,
      );
      return;
    }

    await this.getTransporter().sendMail({
      from: this.config.mail.from,
      to: { name: "", address: recipient },
      subject,
      text,
    });
  }
}
