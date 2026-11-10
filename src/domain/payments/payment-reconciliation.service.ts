import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../core/audit/audit.service';
import { AppError, errors } from '../../core/errors/app-error';
import { ErrorCode } from '../../core/errors/error-codes';
import { PrismaService } from '../../core/prisma/prisma.service';
import { PaymentEvents } from './payment-events';
import { PAYMENT_PROVIDER, compareProviderFigures, type PaymentProvider } from './payment-provider';
import { PaymentsService } from './payments.service';

export interface PaymentReconciliationResult {
  paymentId: string;
  outcome: 'settled' | 'already_settled' | 'pending' | 'not_payable' | 'unresolved' | 'rejected_amount' | 'rejected_currency';
  retryable: boolean;
}

/** Checks one known payment after its event or an explicit admin request. */
@Injectable()
export class PaymentReconciliationService {
  private readonly logger = new Logger(PaymentReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly events: PaymentEvents,
    private readonly audit: AuditService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async reconcilePayment(paymentId: string): Promise<PaymentReconciliationResult> {
    const result = (outcome: PaymentReconciliationResult['outcome'], retryable = false): PaymentReconciliationResult =>
      ({ paymentId, outcome, retryable });
    const payment = await this.prisma.orm.public.Payments
      .where({ id: paymentId })
      .select('id', 'status', 'memberId', 'purpose', 'amountMinor', 'currencyCode', 'subscriptionId', 'enrollmentId', 'provider')
      .include('paymentAttempts', (attempts) => attempts
        .where((attempt) => attempt.providerReference.isNotNull())
        .orderBy((attempt) => attempt.startedAt.desc()).limit(1).select('providerReference'))
      .first();
    if (!payment) throw errors.notFound('payment');

    if (payment.status === 'PAID') {
      return this.prisma.runInTransaction(async (tx) => {
        const current = await tx.orm.public.Payments.where({ id: paymentId })
          .select('id', 'status', 'memberId', 'purpose', 'amountMinor', 'currencyCode', 'subscriptionId', 'enrollmentId', 'provider')
          .forUpdate().first();
        if (!current || current.status !== 'PAID') return result('not_payable');
        await this.events.emitSettled({
          paymentId, purpose: current.purpose, memberId: current.memberId,
          subscriptionId: current.subscriptionId, enrollmentId: current.enrollmentId,
          provider: current.provider, amountMinor: current.amountMinor,
          currencyCode: current.currencyCode, settledAt: new Date(),
        }, tx);
        return result('already_settled');
      });
    }
    if (payment.status !== 'PENDING' && payment.status !== 'REQUIRED') return result('not_payable');
    const providerReference = payment.paymentAttempts[0]?.providerReference;
    if (!providerReference || payment.provider !== this.provider.name) return result('unresolved');

    let verified;
    try {
      // Provider I/O precedes the transaction; its figures never replace the
      // authoritative amount and currency stored on the obligation.
      verified = await this.provider.verify({
        providerReference, expectedAmountMinor: payment.amountMinor,
        expectedCurrencyCode: payment.currencyCode,
      });
    } catch {
      throw new AppError(ErrorCode.SERVICE_UNAVAILABLE, {
        message: 'Payment provider verification unavailable',
      });
    }
    if (verified.status !== 'PAID') {
      return result(verified.status === 'PENDING' || verified.status === 'UNKNOWN' ? 'pending' : 'unresolved',
        verified.status === 'PENDING' || verified.status === 'UNKNOWN');
    }
    const mismatch = compareProviderFigures(verified.amountMinor, verified.currencyCode, payment.amountMinor, payment.currencyCode);
    if (mismatch) {
      this.logger.error(`Refused provider settlement for payment ${paymentId}: ${mismatch}`);
      return result(mismatch);
    }

    try {
      return await this.prisma.runInTransaction(async (tx) => {
        const settled = await this.payments.settleFromProvider(tx, {
          paymentId, provider: this.provider.name, providerReference,
        });
        if (settled.changed) await this.audit.record({
          action: 'PAYMENT_ONLINE_SETTLED', entity: 'PAYMENT', entityId: paymentId,
          metadata: {
            provider: this.provider.name, providerReference, reconciled: true,
            amountMinor: settled.payment.amountMinor.toString(), currency: settled.payment.currencyCode,
          },
        }, tx);
        await this.events.emitSettled({
          paymentId, purpose: settled.payment.purpose, memberId: settled.payment.memberId,
          subscriptionId: settled.payment.subscriptionId, enrollmentId: settled.payment.enrollmentId,
          provider: this.provider.name, amountMinor: settled.payment.amountMinor,
          currencyCode: settled.payment.currencyCode, settledAt: new Date(),
        }, tx);
        return result(settled.changed ? 'settled' : 'already_settled');
      });
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.PAYMENT_NOT_PAYABLE) return result('not_payable');
      throw error;
    }
  }
}
