import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { APP_CONFIG, type AppConfig } from '../config/app-config';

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
      auth: user ? { user, pass: password } : undefined,
    });
    return this.transporter;
  }

  async sendPasswordResetCode(to: string, code: string): Promise<void> {
    const minutes = Math.round(this.config.reset.codeTtlMs / 60_000);
    const subject = 'Your password reset code';
    const text =
      `Your Ladies Gym password reset code is ${code}.\n\n` +
      `It expires in ${minutes} minutes and can be used once.\n` +
      `If you did not request this, you can ignore this message.`;

    if (this.config.mail.transport === 'log') {
      // Never logged in production: the transport defaults to smtp there.
      this.logger.warn(`[DEV MAIL] to=${to} subject="${subject}" code=${code}`);
      return;
    }

    await this.getTransporter().sendMail({
      from: this.config.mail.from,
      to,
      subject,
      text,
    });
  }
}
