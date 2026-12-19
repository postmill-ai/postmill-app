import { ArrayNotEmpty, IsArray, IsBoolean, IsOptional, IsString } from 'class-validator';

export class RefundChargesDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  chargeIds!: string[];

  /**
   * Cancel the organization's vendor subscription immediately after a refund
   * succeeds. Defaults to true so a refunded customer cannot keep renewing;
   * pass false when the refund is a goodwill/partial refund that should leave
   * the subscription running.
   */
  @IsOptional()
  @IsBoolean()
  cancelSubscription?: boolean;
}
