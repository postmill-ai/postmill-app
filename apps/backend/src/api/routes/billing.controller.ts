import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { Organization, User } from '@prisma/client';
import { BillingSubscribeDto } from '@postmill-ai/nestjs-libraries/dtos/billing/billing.subscribe.dto';
import { CancelSubscriptionDto } from '@postmill-ai/backend/dtos/billing/cancel-subscription.dto';
import { LifetimeCodeDto } from '@postmill-ai/backend/dtos/billing/lifetime-code.dto';
import { RefundChargesDto } from '@postmill-ai/backend/dtos/billing/refund-charges.dto';
import { AddSubscriptionDto } from '@postmill-ai/backend/dtos/billing/add-subscription.dto';
import { NativeVerifyDto } from '@postmill-ai/nestjs-libraries/dtos/billing/native-verify.dto';
import { ChangePlanDto } from '@postmill-ai/nestjs-libraries/dtos/billing/change-plan.dto';
import { ManageAddonsDto } from '@postmill-ai/nestjs-libraries/dtos/billing/manage-addons.dto';
import {
  ADDONS,
  AddonType,
} from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { ApiTags } from '@nestjs/swagger';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { BillingCancellationService } from '@postmill-ai/nestjs-libraries/payments/billing-cancellation.service';
import { CancellationFeedbackDto } from '@postmill-ai/nestjs-libraries/dtos/billing/cancellation-feedback.dto';
import { Request } from 'express';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { SuperAdminGuard } from '@postmill-ai/backend/services/auth/rbac/super-admin.guard';

@ApiTags('Billing')
@Controller('/billing')
@UseGuards(OrgRbacGuard)
export class BillingController {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _payments: PaymentsService,
    private _cancellation: BillingCancellationService
  ) {}

  // Plan grants and refunds move money / open paid capacity, so they are platform-operator
  // operations, not tenant self-service. `@RequirePermission('billing', 'manage')` only proves
  // the caller owns the org; it does not make them an operator. SuperAdminGuard is the
  // structural gate; this explicit check is the in-handler defense in depth.
  private _assertSuperAdmin(user: User) {
    if (!user?.isSuperAdmin) {
      throw new ForbiddenException('Super admin access required');
    }
  }

  /** Deployment + org payment configuration the billing UI branches on (no secrets). */
  @Get('/config')
  @RequirePermission('billing', 'read')
  getConfig(@GetOrgFromRequest() org: Organization) {
    return this._payments.getConfig(org);
  }

  @Get('/check/:id')
  @RequirePermission('billing', 'read')
  async checkId(
    @GetOrgFromRequest() org: Organization,
    @Param('id') body: string,
    // Providers whose webhooks lag the checkout redirect append their own
    // subscription ref to the return URL; the poll reconciles from it.
    @Query('ref') ref?: string
  ) {
    return {
      status: await this._payments.checkSubscription(org, body, ref || undefined),
    };
  }

  @Get('/check-discount')
  @RequirePermission('billing', 'read')
  async checkDiscount(@GetOrgFromRequest() org: Organization) {
    return {
      offerCoupon: !(await this._payments.checkDiscount(org))
        ? false
        : AuthService.signJWT({ discount: true }),
    };
  }

  @Post('/apply-discount')
  @RequirePermission('billing', 'manage')
  async applyDiscount(@GetOrgFromRequest() org: Organization) {
    if (!(await this._payments.applyDiscount(org))) {
      throw new BadRequestException('Discount is not available for this subscription');
    }
  }

  @Post('/finish-trial')
  @RequirePermission('billing', 'manage')
  async finishTrial(@GetOrgFromRequest() org: Organization) {
    // Only acknowledge once the provider has actually ended the trial. Let
    // config/provider errors reach the client instead of reporting success for
    // an unchanged subscription.
    await this._payments.finishTrial(org);
    return {
      finish: true,
    };
  }

  @Get('/is-trial-finished')
  @RequirePermission('billing', 'read')
  async isTrialFinished(@GetOrgFromRequest() org: Organization) {
    if (org.isTrailing) {
      return { finished: false };
    }
    const subscription = await this._subscriptionService.getSubscription(org.id);
    const gracePeriodEnd = subscription?.gracePeriodEnd;
    return {
      finished: true,
      // The trial is over, but its first charge may have failed and the
      // subscription may still be dunning. A surviving grace marker means the
      // failure has not been cleared by a verified recovery or manual grant,
      // even after the grace timestamp lapses; the lapsed row only loses paid
      // access. The dialog must not turn an unpaid trial into a charge.
      paymentFailed: !!gracePeriodEnd,
    };
  }

  @Post('/embedded')
  @RequirePermission('billing', 'manage')
  embedded(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: BillingSubscribeDto,
    @Req() req: Request
  ) {
    const uniqueId = req?.cookies?.track;
    return this._payments.startCheckout(
      'embedded',
      uniqueId,
      org.id,
      user.id,
      body,
      org.allowTrial
    );
  }

  @Post('/subscribe')
  @RequirePermission('billing', 'manage')
  subscribe(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: BillingSubscribeDto,
    @Req() req: Request
  ) {
    const uniqueId = req?.cookies?.track;
    return this._payments.startCheckout(
      'hosted',
      uniqueId,
      org.id,
      user.id,
      body,
      org.allowTrial
    );
  }

  @Get('/portal')
  @RequirePermission('billing', 'manage')
  async modifyPayment(@GetOrgFromRequest() org: Organization) {
    return this._payments.portalUrl(org.id);
  }

  @Get('/')
  @RequirePermission('billing', 'read')
  getCurrentBilling(@GetOrgFromRequest() org: Organization) {
    return this._subscriptionService.getSubscriptionByOrganizationId(org.id);
  }

  @Post('/cancel')
  @RequirePermission('billing', 'manage')
  cancel(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: CancelSubscriptionDto
  ) {
    return this._cancellation.cancel(org, user, body);
  }

  @Post('/resume')
  @RequirePermission('billing', 'manage')
  resume(@GetOrgFromRequest() org: Organization) {
    return this._cancellation.resume(org.id);
  }

  @Post('/cancellation-feedback')
  @RequirePermission('billing', 'manage')
  submitCancellationFeedback(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: CancellationFeedbackDto
  ) {
    return this._cancellation.submitFeedback(org.id, user.id, body);
  }

  @Post('/prorate')
  @RequirePermission('billing', 'manage')
  prorate(
    @GetOrgFromRequest() org: Organization,
    @Body() body: BillingSubscribeDto
  ) {
    return this._payments.prorate(org.id, body);
  }

  @Post('/lifetime')
  @RequirePermission('billing', 'manage')
  async lifetime(
    @GetOrgFromRequest() org: Organization,
    @Body() body: LifetimeCodeDto
  ) {
    return this._payments.lifetimeDeal(org.id, body.code);
  }

  @Get('/charges')
  @RequirePermission('billing', 'manage')
  async getCharges(
    @GetOrgFromRequest() org: Organization
  ) {
    return this._payments.getCharges(org.id);
  }

  @Post('/refund-charges')
  @RequirePermission('billing', 'manage')
  @UseGuards(SuperAdminGuard)
  async refundCharges(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization,
    @Body() body: RefundChargesDto
  ) {
    this._assertSuperAdmin(user);
    return this._payments.refundCharges(
      org.id,
      body.chargeIds,
      body.cancelSubscription ?? true
    );
  }

  @Post('/cancel-subscription')
  @RequirePermission('billing', 'manage')
  async cancelSubscription(
    @GetOrgFromRequest() org: Organization
  ) {
    return this._payments.cancelSubscription(org.id);
  }

  @Post('/add-subscription')
  @RequirePermission('billing', 'manage')
  @UseGuards(SuperAdminGuard)
  async addSubscription(
    @Body() body: AddSubscriptionDto,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    this._assertSuperAdmin(user);
    await this._payments.grantSubscription(
      org.id,
      user.id,
      body.subscription
    );
  }

  @Post('/change-plan')
  @RequirePermission('billing', 'manage')
  async changePlan(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Body() body: ChangePlanDto
  ) {
    return this._payments.changePlan(org.id, user.id, body.tier);
  }

  @Post('/addons')
  @RequirePermission('billing', 'manage')
  async manageAddons(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ManageAddonsDto
  ) {
    return this._payments.createOrUpdateAddon(
      org.id,
      body.type,
      body.packs
    );
  }

  @Delete('/addons/:type')
  @RequirePermission('billing', 'manage')
  async cancelAddon(
    @GetOrgFromRequest() org: Organization,
    @Param('type') type: AddonType
  ) {
    if (!Object.prototype.hasOwnProperty.call(ADDONS, type)) {
      throw new BadRequestException('Invalid add-on type');
    }
    return this._payments.cancelAddon(org.id, type);
  }

  /** Mobile app hands over a store purchase; the server verifies it with the store. */
  @Post('/native/verify')
  @RequirePermission('billing', 'manage')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  async verifyNativePurchase(
    @GetOrgFromRequest() org: Organization,
    @Body() body: NativeVerifyDto
  ) {
    return this._payments.verifyNativePurchase(org, body.provider, body.payload);
  }
}
