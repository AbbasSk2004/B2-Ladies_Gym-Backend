import { Injectable } from '@nestjs/common';
import type { ContentStatus, EntitlementMode, MembershipPeriod } from '../../core/prisma/types';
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
  /**
   * 2 for USD, 0 for LBP. What the screen divides by to print the amount.
   *
   * Sent rather than looked up: a consumer that had to know the exponent itself
   * would either hard-code a rate table — a second place the same fact lives,
   * and a second place it can be wrong — or print 5500 cents as $5,500.
   */
  currencyExponent: number;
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
    const plans = await this.prisma.orm.public.MembershipPlans
      .where((plan) => plan.status.eq(status))
      .orderBy([(plan) => plan.position.asc(), (plan) => plan.createdAt.asc()])
      .include('currencies')
      .all();
    return plans.map((plan) => this.toView(plan));
  }

  async getById(id: string): Promise<PlanView> {
    const plan = await this.prisma.orm.public.MembershipPlans
      .where((candidate) => candidate.id.eq(id))
      .include('currencies')
      .first();
    if (!plan) throw errors.notFound('plan');
    return this.toView(plan);
  }

  /** The plan row as the snapshot source. Never used to price an existing subscription. */
  async requireSellable(id: string) {
    const plan = await this.prisma.orm.public.MembershipPlans
      .where((candidate) => candidate.id.eq(id))
      .where((candidate) => candidate.status.eq('PUBLISHED'))
      .first();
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
    currencies: { exponent: number };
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
      currencyExponent: plan.currencies.exponent,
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
