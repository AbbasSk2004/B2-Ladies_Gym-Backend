import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class InitiatePaymentDto {
  /**
   * Where the provider should return the member.
   *
   * Validated against the configured CORS origins in the controller rather than
   * here, because the allow-list is configuration and a DTO has no access to it.
   * Without that check this field is an open redirect: a provider will happily
   * bounce a member — and the reference in the query string — anywhere.
   */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2048)
  returnUrl?: string;
}

export class RefundPaymentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  reason?: string;
}
