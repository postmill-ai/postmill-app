import { Injectable } from '@nestjs/common';
import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { SubscriptionTier } from '@prisma/client';

@Injectable()
export class CancellationFeedbackRepository {
  constructor(
    private readonly _feedback: PrismaRepository<'subscriptionCancellationFeedback'>
  ) {}

  create(data: {
    organizationId: string;
    userId: string;
    plan: SubscriptionTier;
    reason: string;
    feedback?: string;
  }) {
    return this._feedback.model.subscriptionCancellationFeedback.create({ data });
  }
}
