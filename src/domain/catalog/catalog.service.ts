import { Injectable } from '@nestjs/common';
import type { ContentStatus, EntitlementMode, MembershipPeriod } from '@prisma/client';
import { errors } from '../../core/errors/app-error';
import { PrismaService } from '../../core/prisma/prisma.service';

export interface PlanView {
  id: string;
  name: unknown;
  description: unknown;
  period: MembershipPeriod;
  durationDays: number;
  priceMinor: string;
  currency: string;
  usdEquivalentDisplay: string | null;
  entitlementMode: EntitlementMode;
  includedPerCycle: number | null;
  perClassPriceMinor: string | null;
  benefits: unknown;
  limitations: unknown;
  featured: boolean;
  position: number;
}

/**
 * The membership catalogue.
 *
 * BigInt is serialised as a string so a JavaScript consumer cannot silently
 * lose precision — relevant for LBP, where the per-visit price is 400000.
 */
@Injectable()
export class CatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async list(status: ContentStatus = 'PUBLISHED'): Promise<PlanView[]> {
    const plans = await this.prisma.membershipPlan.findMany({
      where: { status },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
    return plans.map((plan) => this.toView(plan));
  }

  async getById(id: string): Promise<PlanView> {
    const plan = await this.prisma.membershipPlan.findUnique({ where: { id } });
    if (!plan) throw errors.notFound('plan');
    return this.toView(plan);
  }

  /** The plan row as the snapshot source. Never used to price an existing subscription. */
  async requireSellable(id: string) {
    const plan = await this.prisma.membershipPlan.findFirst({
      where: { id, status: 'PUBLISHED' },
    });
    if (!plan) throw errors.notFound('plan');
    return plan;
  }

  toView(plan: {
    id: string;
    name: unknown;
    description: unknown;
    period: MembershipPeriod;
    durationDays: number;
    priceMinor: bigint;
    currencyCode: string;
    usdEquivalentDisplay: unknown;
    entitlementMode: EntitlementMode;
    includedPerCycle: number | null;
    perClassPriceMinor: bigint | null;
    benefits: unknown;
    limitations: unknown;
    featured: boolean;
    position: number;
  }): PlanView {
    return {
      id: plan.id,
      name: plan.name,
      description: plan.description,
      period: plan.period,
      durationDays: plan.durationDays,
      priceMinor: plan.priceMinor.toString(),
      currency: plan.currencyCode,
      usdEquivalentDisplay:
        plan.usdEquivalentDisplay === null || plan.usdEquivalentDisplay === undefined
          ? null
          : String(plan.usdEquivalentDisplay),
      entitlementMode: plan.entitlementMode,
      includedPerCycle: plan.includedPerCycle,
      perClassPriceMinor:
        plan.perClassPriceMinor === null ? null : plan.perClassPriceMinor.toString(),
      benefits: plan.benefits,
      limitations: plan.limitations,
      featured: plan.featured,
      position: plan.position,
    };
  }
}
